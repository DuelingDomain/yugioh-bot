"""Local deploy safety checks. No SSH, Docker daemon or production files are used."""
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from datetime import datetime, timedelta, timezone
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
GUARD = ROOT / "scripts/deployment/check-prod-activity.py"


class ProductionActivityTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "bot.sqlite"
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        self.db.executescript("""
            create table duels (status text, opening_json text);
            create table drafts (status text);
            create table tournaments (id integer, status text);
            create table tournament_matches (tournament_id integer, round_number integer, status text);
            create table duel_series (status text);
        """)

    def run_guard(self, force="false", live_only=False):
        command = ["python3", str(GUARD), str(self.path), "--force", force]
        if live_only:
            command.append("--live-only")
        return subprocess.run(
            command,
            text=True, capture_output=True, timeout=10,
        )

    def run_waiting_guard(self, wait, sleep_action=None, force="false", live_only=False):
        spec = importlib.util.spec_from_file_location("activity_guard", GUARD)
        guard = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(guard)
        clock = [0]

        def sleep(seconds):
            clock[0] += seconds
            if sleep_action:
                sleep_action()

        out, err = io.StringIO(), io.StringIO()
        command = [str(GUARD), str(self.path), "--wait-seconds", str(wait), "--force", force]
        if live_only:
            command.append("--live-only")
        with patch("sys.argv", command), \
                patch("time.monotonic", side_effect=lambda: clock[0]), \
                patch("time.sleep", side_effect=sleep) as slept, \
                redirect_stdout(out), redirect_stderr(err):
            try:
                result = guard.main()
            except SystemExit as error:
                result = error.code
        return result, out.getvalue(), err.getvalue(), slept

    def test_wait_rechecks_committed_activity_then_deploys_when_idle(self):
        self.db.execute("pragma journal_mode=wal")
        self.db.execute("insert into duels (status) values ('active')")
        self.db.commit()

        def finish_game():
            self.db.execute("update duels set status='completed'")
            self.db.commit()

        result, out, err, slept = self.run_waiting_guard(3600, finish_game)
        self.assertEqual(result, 0, err)
        slept.assert_called_once_with(15)
        self.assertIn("duels=1", out)
        self.assertIn("duels=0", out)

    def test_wait_times_out_after_an_hour_without_changing_active_games(self):
        self.db.execute("insert into drafts values ('active')")
        self.db.commit()
        result, out, err, slept = self.run_waiting_guard(3600)
        self.assertEqual(result, 1)
        self.assertEqual(slept.call_count, 240)
        self.assertEqual(sum(call.args[0] for call in slept.call_args_list), 3600)
        self.assertIn("still active after waiting 3600 seconds", err)
        self.assertIn("manual Deploy or the next merge", err)
        self.assertEqual(self.db.execute("select status from drafts").fetchone()[0], "active")

    def test_wait_uses_remaining_budget_and_manual_force_still_bypasses_only_activity(self):
        self.db.execute("insert into duel_series values ('between_games')")
        self.db.commit()
        result, _, _, slept = self.run_waiting_guard(16)
        self.assertEqual(result, 1)
        self.assertEqual([call.args[0] for call in slept.call_args_list], [15, 1])
        result, out, _, slept = self.run_waiting_guard(3600, force="true")
        self.assertEqual(result, 0)
        slept.assert_not_called()
        self.assertIn("Engine preflight still applies", out)

    def test_wait_fails_closed_immediately_when_activity_cannot_be_read(self):
        self.db.execute("drop table drafts")
        self.db.commit()
        result, _, err, slept = self.run_waiting_guard(3600)
        self.assertEqual(result, 1)
        self.assertIn("cannot read gameplay activity", err)
        slept.assert_not_called()

    def test_idle_database_passes_without_changes(self):
        self.db.executescript("""
            insert into duels (status) values ('lobby'), ('completed'), ('interrupted');
            insert into drafts values ('pending'), ('completed');
            insert into tournaments values (1, 'completed'), (2, 'pending');
            insert into tournament_matches values (1, 1, 'open'), (2, 1, 'open');
            insert into duel_series values ('completed'), ('cancelled');
        """)
        before = self.path.read_bytes()
        result = self.run_guard()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("duels=0 drafts=0 tournament_rounds=0 series=0", result.stdout)
        self.assertEqual(self.path.read_bytes(), before)

    def test_idle_rule_covers_every_kind_and_activity_fallback_without_writes(self):
        for column in ("kind", "last_activity_at", "started_at", "created_at"):
            self.db.execute(f"alter table duels add column {column} text")
        for kind in ("play", "replay-fork", "future-practice"):
            for activity_column in ("last_activity_at", "started_at", "created_at"):
                for minutes in (9, 11, 1800):
                    with self.subTest(kind=kind, activity_column=activity_column, minutes=minutes):
                        self.db.execute("delete from duels")
                        self.db.execute(f"""insert into duels (status, kind, {activity_column})
                            values ('active', ?, datetime('now', ?))""", (kind, f"-{minutes} minutes"))
                        self.db.commit()
                        before = self.path.read_bytes()
                        result = self.run_guard(live_only=True)
                        self.assertEqual(result.returncode, int(kind != "replay-fork" and minutes < 10), result.stderr)
                        self.assertEqual(self.path.read_bytes(), before)

    def test_forks_never_block_even_without_legacy_activity_columns(self):
        self.db.execute("alter table duels add column kind text")
        self.db.execute("insert into duels (status, kind) values ('active', 'replay-fork')")
        self.db.commit()
        result = self.run_guard()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("duels=0", result.stdout)

    def test_each_active_game_type_refuses_and_force_overrides(self):
        for statement in [
            "insert into duels (status) values ('active')",
            "insert into duels values ('lobby', '{\"phase\":\"rps\"}')",
            "insert into duels values ('lobby', '{\"phase\":\"dice\"}')",
            "insert into drafts values ('active')",
            "insert into duel_series values ('active')",
            "insert into duel_series values ('between_games')",
        ]:
            with self.subTest(statement=statement):
                self.db.execute(statement)
                self.db.commit()
                result = self.run_guard()
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("Production deploy refused", result.stderr)
                self.assertEqual(self.run_guard("true").returncode, 0)
                for table in ("duels", "drafts", "duel_series"):
                    self.db.execute(f"delete from {table}")
                self.db.commit()

    def test_open_and_pending_approval_rounds_refuse_without_a_duel(self):
        self.db.execute("insert into tournaments values (1, 'active')")
        for status in ("open", "pending_approval"):
            with self.subTest(status=status):
                self.db.execute("delete from tournament_matches")
                self.db.executemany(
                    "insert into tournament_matches values (1, ?, ?)", [(1, status), (1, status), (2, status)]
                )
                self.db.commit()
                result = self.run_guard()
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("tournament_rounds=2", result.stdout)

    def test_live_only_reports_open_rounds_and_series_without_blocking(self):
        self.db.executescript("""
            insert into tournaments values (1, 'active');
            insert into tournament_matches values (1, 1, 'open'), (1, 2, 'pending_approval');
            insert into duel_series values ('active'), ('between_games');
        """)
        before = self.path.read_bytes()
        result = self.run_guard(live_only=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("duels=0 drafts=0 (not blocking: tournament_rounds=2 series=2)", result.stdout)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertEqual(self.run_guard().returncode, 1)

    def test_live_only_still_refuses_live_duels_openings_and_drafts(self):
        for statement in [
            "insert into duels (status) values ('active')",
            "insert into duels values ('lobby', '{\"phase\":\"rps\"}')",
            "insert into duels values ('lobby', '{\"phase\":\"dice\"}')",
            "insert into drafts values ('active')",
        ]:
            with self.subTest(statement=statement):
                self.db.execute(statement)
                self.db.commit()
                result = self.run_guard(live_only=True)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn("Production deploy refused: gameplay is active", result.stderr)
                for table in ("duels", "drafts"):
                    self.db.execute(f"delete from {table}")
                self.db.commit()

    def test_live_only_wait_finishes_after_live_game_even_with_open_series(self):
        self.db.execute("pragma journal_mode=wal")
        self.db.executescript("""
            insert into duels (status) values ('active');
            insert into duel_series values ('between_games');
        """)

        def finish_game():
            self.db.execute("update duels set status='completed'")
            self.db.commit()

        result, out, err, slept = self.run_waiting_guard(3600, finish_game, live_only=True)
        self.assertEqual(result, 0, err)
        slept.assert_called_once_with(15)
        self.assertIn("duels=1", out)
        self.assertIn("duels=0 drafts=0 (not blocking: tournament_rounds=0 series=1)", out)

    def test_live_only_fails_closed_when_any_activity_count_cannot_be_read(self):
        for table in ("duels", "drafts", "tournaments", "tournament_matches", "duel_series"):
            with self.subTest(table=table):
                schema = self.db.execute("select sql from sqlite_master where name=?", (table,)).fetchone()[0]
                self.db.execute(f"drop table {table}")
                self.db.commit()
                result, _, err, slept = self.run_waiting_guard(3600, live_only=True)
                self.assertEqual(result, 1)
                self.assertIn("cannot read gameplay activity", err)
                slept.assert_not_called()
                self.db.execute(schema)
                self.db.commit()

    def test_committed_wal_activity_is_seen(self):
        self.db.execute("pragma journal_mode=wal")
        self.db.execute("insert into drafts values ('active')")
        self.db.commit()
        self.assertTrue(Path(str(self.path) + "-wal").exists())
        result = self.run_guard()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("drafts=1", result.stdout)
        self.assertEqual(self.db.execute("select count(*) from drafts").fetchone()[0], 1)

    def test_missing_corrupt_locked_and_incomplete_databases_fail_closed(self):
        missing = Path(self.tmp.name) / "missing.sqlite"
        result = subprocess.run(["python3", str(GUARD), str(missing)], capture_output=True)
        self.assertEqual(result.returncode, 1)
        self.assertFalse(missing.exists())
        self.db.execute("begin exclusive")
        self.assertEqual(self.run_guard().returncode, 1)
        self.db.rollback()
        self.db.execute("drop table drafts")
        self.db.commit()
        self.assertEqual(self.run_guard().returncode, 1)
        self.db.close()
        self.path.write_bytes(b"not a database")
        self.assertEqual(self.run_guard().returncode, 1)
        self.assertEqual(self.run_guard("true").returncode, 0)


class ProductionRuntimeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        controls = subprocess.run([
            "node", "--input-type=module", "-e", """
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
const { prepare, deploy } = parse(readFileSync('.github/workflows/deploy.yml', 'utf8')).jobs;
process.stdout.write(JSON.stringify({
    save: prepare.steps.find(step => step.name === 'Save deployment activity guard').run,
    remote: deploy.steps.find(step => step.name === 'Deploy over SSH').run,
}));
"""], cwd=ROOT, text=True, capture_output=True, check=True)
        cls.controls = json.loads(controls.stdout)

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.phases = self.root / "phases.log"
        self.log = self.root / "commands.log"
        self.saved = self.root / "controls"
        self.saved.mkdir()
        self.env = dict(os.environ, PATH=f"{self.bin}:{os.environ['PATH']}",
                        TEST_LOG=str(self.log), TEST_PHASES=str(self.phases),
                        RUNNER_TEMP=str(self.saved), release_dir=str(self.root),
                        DEPLOY_RECEIPT=str(self.root / "confirmed.json"), DEPLOY_ATTEMPT="7.2",
                        bundle_src=str(self.root), runtime_compose=str(self.root / "runtime.json"))
        subprocess.run(["sh", "-ec", self.controls["save"]], cwd=ROOT,
                       env=self.env, text=True, capture_output=True, check=True)
        self.env["DEPLOY_BACKUP"] = str(self.saved / "dueling-backup")
        self.env["DUELING_BACKUP_SRC"] = str(self.root / "data/bot.sqlite")
        self.env["DEPLOY_RUNTIME_PREPARE"] = str(self.saved / "prepare-runtime-data.sh")
        (self.root / "runtime.json").write_text('{"name":"production-fixture"}')
        data = self.root / "data"
        data.mkdir()
        with sqlite3.connect(data / "bot.sqlite") as db:
            db.execute("create table checks (value text)")
        (data / "bot.sqlite").chmod(0o600)
        backup = self.root / "scripts/backup/dueling-backup"
        backup.parent.mkdir(parents=True)
        backup.write_text("import os\nwith open(os.environ['TEST_PHASES'], 'a') as log: log.write('backup\\n')\n")
        installer = self.root / "packages/duel-server/scripts/install-engine-bundle.sh"
        installer.parent.mkdir(parents=True)
        installer.write_text('printf "installed\\n" >> "$TEST_PHASES"\n')
        # Ownership is recorded without requiring root in CI. The deployment shell
        # still executes the real helper and propagates its failure.
        self.command("chown", '''echo "chown $*" >> "$TEST_LOG"
for arg do path=$arg; done
if [ "$path" = data ]; then
  printf 'ownership\n' >> "$TEST_PHASES"
  count=$(awk '$0 == "ownership" { count++ } END { print count+0 }' "$TEST_PHASES")
  if [ "$count" = "${TEST_CHOWN_FAIL_AT:-0}" ]; then TEST_CHOWN_FAIL=1; fi
fi
if [ "${TEST_CHOWN_FAIL:-0}" = 1 ]; then
  echo "chown: fixture ownership failure" >&2
  exit 1
fi
''')
        self.command("docker", '''case "$*" in
  "ps "*) ;;
  *" stop "*) printf 'stopped\n' >> "$TEST_PHASES" ;;
  *" run "*) printf 'migrated\n' >> "$TEST_PHASES" ;;
  *" down "*) printf 'removed\n' >> "$TEST_PHASES" ;;
  *" up "*) printf 'started\n' >> "$TEST_PHASES" ;;
  *) echo "Unexpected fixture Docker command" >&2; exit 1 ;;
esac
''')

    def command(self, name, body):
        path = self.bin / name
        path.write_text("#!/bin/sh\n" + body)
        path.chmod(0o755)

    def run_cutover(self, **extra):
        remote = self.controls["remote"]
        start = remote.index("# Retire the bot container")
        end = remote.index('docker compose -f "$runtime_compose" --project-directory /opt/yugioh-bot ps', start)
        script = remote[start:end].replace("/opt/yugioh-bot/data/duel-engine", str(self.root / "data/duel-engine"))
        return subprocess.run(["sh", "-ec", "cleanup() { :; }\ncheck_prod_activity() { return 0; }\n" + script], cwd=self.root,
                              env=dict(self.env, **extra), text=True, capture_output=True, timeout=10)

    def test_installed_data_is_prepared_before_migration_and_again_before_start(self):
        result = self.run_cutover()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.phases.read_text().splitlines(), [
            "stopped", "backup", "installed", "ownership", "migrated",
            "removed", "ownership", "started",
        ])

    def test_drained_space_failure_precedes_marker_and_all_stops(self):
        remote = self.controls["remote"]
        self.assertLess(remote.index('DUELING_BACKUP_DIR="$release_dir/online"'), remote.index("--check-space"))
        # Simulate the remaining space after the online copy.
        check = self.root / "capacity.py"
        check.write_text("""import os, sys
assert sys.argv[1:] == ["--check-space"]
assert os.environ["DUELING_BACKUP_DIR"].endswith("/drained")
sys.exit("insufficient free space")
""")
        result = self.run_cutover(DEPLOY_BACKUP=str(check))
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("insufficient free space", result.stderr)
        self.assertFalse(self.phases.exists())
        self.assertFalse((self.root / "cutover-pending").exists())
        result = self.run_cutover(DEPLOY_BACKUP=str(check), partial="1", deploy_services="", edge_service="")
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_disk_slimming_runs_only_after_success_is_recorded_from_staged_scripts(self):
        remote = self.controls["remote"]
        drop = remote.index('"$DEPLOY_IMAGES" drop-prev')
        prune = remote.index('"$DEPLOY_BACKUP" --prune-releases')
        for record in ('python3 "$DEPLOY_RUNTIME_SERVICES" confirm',
                       'mv data/production-image-commit.tmp data/production-image-commit'):
            self.assertLess(remote.index(record), drop)
        self.assertLess(drop, prune)
        self.assertIn("trap - EXIT", remote[prune:])
        self.assertNotIn("python3 scripts/backup/dueling-backup --prune-releases", remote)

    def test_first_receipt_keeps_previous_tags_and_backups(self):
        remote = self.controls["remote"]
        start = remote.index("# Preserve the manual recovery set")
        block = remote[start:remote.index("cleanup\n", start)]
        runtime = self.runtime()
        pending = self.root / "cutover-pending"
        self.command("docker", """case "$1 $2" in
  "manifest inspect")
    echo "$3" >> manifests
    case "$3" in *worker@"$MISSING") exit 1 ;; esac
    echo '{"schemaVersion":2}' ;;
  "image ls")
    case "$*" in
      *--digests*) awk -v repo="$7@" 'index($1,repo)==1' images ;;
      *) awk -v repo="$5:" 'index($1,repo)==1 {print $1}' images ;;
    esac ;;
  "image inspect") awk -v ref="$5" '$1==ref {print $2}' images ;;
  "image rm") sed -i "\\|^$3 |d" images ;;
  "image prune") ;;
  *) exit 2 ;;
esac
""")
        images = self.root / "images"
        manifests = self.root / "manifests"
        base = datetime.now(timezone.utc) - timedelta(minutes=1)
        repo = runtime.REGISTRY + "worker"
        copies = {}
        for n in range(1, 15):
            attempt = f"{n}.1"
            with patch.dict(os.environ, DEPLOY_RECEIPT=self.env["DEPLOY_RECEIPT"],
                            DEPLOY_COMMIT=f"{n:040x}", DEPLOY_ATTEMPT=attempt, SENTRY_RELEASE="a"*40):
                runtime.confirm({s: f"sha256:{n:064x}" for s in runtime.REQUIRED},
                                {s: f"id-{n}" for s in runtime.REQUIRED}, "production")
            # Deploy n pins the checkout and database of n-1.
            release = self.root / (base + timedelta(seconds=n)).strftime("pr2-%Y%m%d-%H%M%SZ")
            copies[n] = release / "online" / "bot.sqlite"
            copies[n].parent.mkdir(parents=True)
            copies[n].touch()
            (release / "checkout-commit").write_text(f"{n-1:040x}")
            (release / "recovery-tag").write_text("recovery-" + attempt)
            (release / "images.jsonl").write_text("\n".join(
                json.dumps(dict(service=s, imageId=f"id-{n-1}")) for s in runtime.REQUIRED))
            with images.open("a") as out:
                print(f"yugioh-bot-worker:recovery-{attempt} id-{n-1}", file=out)
                print(f"{repo}:{n:040x} id-{n}", file=out)
                print(f"{repo}@sha256:{n:064x} id-{n}", file=out)
            pending.touch()
            manifests.write_text("")
            verified = self.root / "prune-verified"
            verified.unlink(missing_ok=True)
            result = subprocess.run(["sh", "-ec", block], cwd=self.root, text=True, capture_output=True,
                env=dict(self.env, pending=str(pending), transfer=str(self.root), MISSING=f"sha256:{1:064x}",
                         DEPLOY_RUNTIME_SERVICES=str(self.saved / "runtime-services.py"),
                         DEPLOY_IMAGES=str(self.saved / "production-images.sh"), DUELING_BACKUP_DIR=str(self.root)))
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertFalse(pending.exists())
            self.assertEqual(verified.exists(), n > 2)
            if n == 1:
                self.assertIn("manual recovery", result.stderr)
                self.assertTrue(copies[1].exists())
                continue
            checks = manifests.read_text().splitlines()
            # The running release first, then its predecessor.
            self.assertCountEqual(checks[:4], [runtime.REGISTRY + s + f"@sha256:{n:064x}" for s in runtime.REQUIRED])
            self.assertTrue(checks[4].endswith(f"@sha256:{n-1:064x}"))
            if n > 2:
                self.assertCountEqual(checks[4:8], [runtime.REGISTRY + s + f"@sha256:{n-1:064x}" for s in runtime.REQUIRED])
            if n <= 10:
                self.assertIn(repo + "@", result.stderr)
                self.assertEqual(checks.count(f"{repo}@sha256:{1:064x}"), 3)
            retained = {n, 2} if n <= 10 else {n}
            self.assertEqual({i for i, path in copies.items() if path.exists()}, retained)
            refs = {line.split()[0] for line in images.read_text().splitlines()}
            expected = {f"yugioh-bot-worker:recovery-{i}.1" for i in retained}
            for i in {n} | {j - 1 for j in retained}:
                expected.update([f"{repo}:{i:040x}", f"{repo}@sha256:{i:064x}"])
            self.assertEqual(refs, expected)

    def test_registry_check_retries_and_fails_closed_on_timeout_or_invalid_output(self):
        runtime = self.runtime()
        refs = {"worker": "sha256:" + "1"*64}
        prior = {"digests": refs}
        with patch.object(runtime, "prunable_history", return_value=[prior, prior, prior]), patch("time.sleep"):
            timeout = subprocess.TimeoutExpired("docker", 10)
            for failure in (timeout, FileNotFoundError(), b"", b"{}"):
                with self.subTest(failure=failure), patch.object(subprocess, "check_output",
                        side_effect=[failure]*3) as inspect:
                    with self.assertRaisesRegex(SystemExit, "worker@"):
                        runtime.can_prune()
                    self.assertEqual(inspect.call_count, 3)
            with patch.object(subprocess, "check_output", side_effect=[timeout, b'{"schemaVersion":2}']) as inspect:
                runtime.can_prune()
                self.assertEqual(inspect.call_count, 2)
            with patch("time.monotonic", side_effect=[0, 91]), patch.object(subprocess, "check_output") as inspect:
                with self.assertRaisesRegex(SystemExit, "timed out"):
                    runtime.can_prune()
                inspect.assert_not_called()

    def test_every_staged_helper_travels_in_the_release_artifact(self):
        # Helpers are copied in the prepare job but sent to the VM by the deploy job on another runner.
        import re
        workflow = (ROOT / ".github/workflows/deploy.yml").read_text()
        staged = set(re.findall(r'cp scripts/(?:deployment|backup)/[\w/.-]+ "\$RUNNER_TEMP/([\w.-]+)"', workflow))
        self.assertIn("dueling-backup", staged)
        for name in staged:
            self.assertIn("${{ runner.temp }}/" + name, workflow, name + " missing from the release artifact")
            self.assertIn('cp "$RUNNER_TEMP/release/' + name + '" "$RUNNER_TEMP/' + name + '"', workflow, name + " not restored in the deploy job")

    def runtime(self):
        spec = importlib.util.spec_from_file_location("runtime", self.saved / "runtime-services.py")
        runtime = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(runtime)
        return runtime

    def test_rendered_production_compose_unset_and_empty(self):
        runtime = self.runtime()
        env = dict(PATH=os.environ["PATH"], WEB_URL="https://site.test", SITE_DOMAIN="site.test",
                   NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY="test", CLERK_SECRET_KEY="test",
                   WS_INTERNAL_SECRET="test", DUEL_INTERNAL_SECRET="test", DISCORD_GUILD_ID="test")
        raw = subprocess.check_output(["docker", "compose", "--env-file", "/dev/null", "-f",
            "docker-compose.yml", "config", "--format", "json"], env=env, cwd=ROOT, text=True)
        model = runtime.stamp(json.loads(raw))
        key = "REMOTE_HYBRID_USER_IDS"
        web = model["services"]["web"]
        self.assertIsNone(web["environment"][key])
        ids, containers = {}, {}
        for name, service in model["services"].items():
            ids[name] = "id-" + name
            containers[name] = {"Id": name, "Image": ids[name], "RestartCount": 0,
                "State": {"Status": "running", "StartedAt": "start", "Health": {"Status": "healthy"}},
                "Config": {"Labels": service["labels"], "Env": [
                    k if v is None else f"{k}={v}" for k, v in service["environment"].items()]}}
        refs = {s: "sha256:" + "1"*64 for s in ids if s != "caddy"}
        with patch.object(runtime, "snapshot", return_value=(ids, containers)), \
                patch.object(runtime, "confirm") as confirm, \
                patch.object(subprocess, "check_output", side_effect=["ok\n200", "null\n200"]):
            runtime.check("confirm", model, refs)
            confirm.assert_called_once()
        actual = containers["web"]["Config"]["Env"]
        actual.remove(key)
        self.assertTrue(runtime.matches("web", web, ids["web"], containers["web"]))
        actual.append(key + "=")
        self.assertFalse(runtime.matches("web", web, ids["web"], containers["web"]))
        web["environment"][key] = ""
        self.assertTrue(runtime.matches("web", web, ids["web"], containers["web"]))
        actual[-1] = key
        self.assertFalse(runtime.matches("web", web, ids["web"], containers["web"]))

    def test_legacy_bootstrap_rollback_and_cleanup(self):
        runtime = self.runtime()
        commit, sentry = "a"*40, "b"*40
        services = [*runtime.REQUIRED, "bot"]
        ids = {s: f"sha256:{i:064x}" for i, s in enumerate(services)}
        digests = ids.copy()  # Docker 29 on the VM uses the manifest digest as the image ID.
        containers = {s: {"Image": ids.get(s, "edge"), "RestartCount": 0,
            "Config": {"Env": [f"SENTRY_RELEASE={sentry}"]},
            "State": {"Status": "running", "Health": {"Status": "healthy"}}}
            for s in services + ["caddy"]}
        images = {}
        for s, image_id in ids.items():
            ref = runtime.REGISTRY + s + "@" + digests[s]
            images[image_id] = {"Id": image_id, "Os": "linux", "Architecture": "arm64",
                "Config": {"Labels": {"org.opencontainers.image.revision": "d"*40}},
                "RepoDigests": [f"yugioh-bot-{s}@" + digests[s], ref]}
            images[ref] = {"Id": image_id}

        def docker(*args):
            if args[0] == "compose":
                return json.dumps({"name": "production", "services": containers})
            self.assertEqual(args[:2], ("image", "inspect"))
            return json.dumps([images[args[2]]])

        receipt = self.root / "confirmed.json"
        (self.root / "data/production-image-commit").write_text(commit)
        (self.root / "data/production-image-ids").write_text("".join(f"{s} {i}\n" for s, i in ids.items()))
        cwd = Path.cwd()
        self.addCleanup(os.chdir, cwd)
        os.chdir(self.root)
        with patch.dict(os.environ, DEPLOY_RECEIPT=str(receipt), DEPLOY_ROLLBACK="false",
                        DEPLOY_IMAGE_REFS=str(self.root / "image-digests"), DEPLOY_ATTEMPT="8.1",
                        DEPLOY_COMMIT="c"*40, SENTRY_RELEASE="c"*40), \
                patch.object(subprocess, "check_output", return_value=commit), \
                patch.object(runtime, "docker", side_effect=docker), \
                patch.object(runtime, "running", return_value=containers):
            for broken in [patch.dict(containers["bot"], Image="stale"),
                           patch.dict(images[ids["web"]], RepoDigests=[]),
                           patch.dict(images[runtime.REGISTRY + "ws@" + digests["ws"]], Id="wrong")]:
                with broken, redirect_stderr(io.StringIO()) as log:
                    runtime.prepare()
                    self.assertIn("manual recovery", log.getvalue())
                    self.assertFalse(receipt.exists())
            self.assertTrue((self.root / "keep-prev").exists())
            with patch.object(runtime, "records", return_value={s: ids[s] for s in runtime.REQUIRED}):
                with self.assertRaisesRegex(SystemExit, "Unverified legacy bot"):
                    runtime.bootstrap()
                with patch.dict(images[ids["bot"]]["Config"]["Labels"], {"org.opencontainers.image.revision": commit}):
                    self.assertEqual(runtime.bootstrap()["ids"], ids)
            with redirect_stderr(io.StringIO()):
                runtime.prepare()
            prior, = runtime.history()
            self.assertEqual(prior["ids"], ids)
            self.assertEqual(prior["digests"], digests)
            self.assertEqual(prior["commit"], commit)
            with self.assertRaises(SystemExit):
                runtime.prunable_history()
            replacement = dict(digests, worker="sha256:" + "e"*64)
            runtime.confirm(replacement, replacement, "production")
            self.assertEqual(runtime.history()[1], prior)
            # The local digest resolved during bootstrap. GHCR has since lost the worker.
            def registry(command, **kwargs):
                self.assertEqual(command[:3], ["docker", "manifest", "inspect"])
                self.assertLessEqual(kwargs["timeout"], 10)
                if command[-1] == runtime.REGISTRY + "worker@" + digests["worker"]:
                    raise subprocess.CalledProcessError(1, command)
                return '{"schemaVersion":2}'
            with patch("time.sleep"), patch.object(subprocess, "check_output", side_effect=registry):
                with self.assertRaisesRegex(SystemExit, "worker@"):
                    runtime.can_prune()
                # After a rollback the missing release runs and the complete one is its predecessor.
                with patch.object(runtime, "prunable_history", return_value=runtime.history()[1::-1]), \
                        self.assertRaisesRegex(SystemExit, "worker@"):
                    runtime.can_prune()
            with patch.dict(os.environ, DEPLOY_ROLLBACK="true", DEPLOY_COMMIT=commit), \
                    redirect_stdout(io.StringIO()) as out:
                runtime.prepare()
                self.assertEqual(out.getvalue().strip(), sentry)
                self.assertEqual(runtime.records(self.root / "rollback-digests"), digests)

            runtime.pending().touch()
            with self.assertRaisesRegex(SystemExit, "unresolved"):
                runtime.cleanup_snapshot()
            runtime.pending().unlink()
            containers["worker"]["Image"] = replacement["worker"]
            images[replacement["worker"]] = {"Id": replacement["worker"],
                "RepoDigests": [runtime.REGISTRY + "worker@" + replacement["worker"]]}
            with patch.dict(containers["duel"], Image="other"), self.assertRaises(SystemExit):
                runtime.cleanup_snapshot()
            alias = "sha256:" + "f"*64
            images[ids["web"]]["RepoDigests"].append(runtime.REGISTRY + "web@" + alias)
            with redirect_stdout(io.StringIO()) as out:
                runtime.cleanup_snapshot()
            self.assertEqual(set(json.loads(out.getvalue())["running"]), {*replacement.values(), alias})

    def test_https_prerequisites_and_bounded_retries(self):
        runtime = self.runtime()
        remote = self.controls["remote"]
        self.assertLess(remote.index('"$DEPLOY_RUNTIME_SERVICES" preflight'), remote.index('git reset --hard'))
        with patch.object(subprocess, "check_output", side_effect=FileNotFoundError), self.assertRaises(FileNotFoundError):
            runtime.preflight()
        with patch.object(subprocess, "check_output", return_value="Protocols: http https"), \
                patch.object(runtime, "CA_BUNDLE", str(self.root / "absent")), self.assertRaises(OSError):
            runtime.preflight()
        for route, body in [("/healthz", "ok"), ("/api/auth/session", "null")]:
            with patch("time.sleep"), patch.object(subprocess, "check_output", side_effect=[
                    subprocess.CalledProcessError(7, "curl"), "wrong\n200", body + "\n302", body + "\n200"
                    ]) as curl:
                runtime.probe("site.test", route, body)
                self.assertEqual(curl.call_count, 4)
                self.assertIn("--cacert", curl.call_args.args[0])
            with patch("time.sleep"), patch.object(subprocess, "check_output", return_value="bad\n200") as curl:
                with self.assertRaises(SystemExit):
                    runtime.probe("site.test", route, body)
                self.assertEqual(curl.call_count, 6)

    def test_preserve_actual_worker_and_fail_closed_on_inventory_error(self):
        remote = self.controls["remote"]
        block = remote[remote.index("# List once"):remote.index('DUELING_BACKUP_DIR="$release_dir/online"')]
        (self.root / "keep-prev").touch()
        (self.root / "previous-ids").touch()
        self.command("docker", """case "$*" in
  "image ls "*) echo 'yugioh-bot-worker:prev id-X' ;;
  "compose -f docker-compose.yml ps -aq") echo active; exit "$PS_STATUS" ;;
  "inspect -f "*oneoff*) echo False ;;
  "inspect -f "*'"imageId"'*) echo '{"service":"worker","imageId":"id-A"}' ;;
  "inspect -f "*service*) echo worker ;;
  "inspect -f {{.Image}} active") echo id-A ;;
  "image inspect --format "*) echo '[]' ;;
  "image inspect "*) exit 1 ;;
  "tag "*) echo "$*" >> "$TEST_LOG" ;;
  *) exit 2 ;;
esac""")
        for status in ["1", "0"]:
            result = subprocess.run(["sh", "-ec", block], cwd=self.root, text=True, capture_output=True,
                                    env=dict(self.env, transfer=str(self.root), PS_STATUS=status))
            if status == "1":
                self.assertNotEqual(result.returncode, 0)
                self.assertFalse(self.log.exists())
            else:
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.log.read_text().splitlines(), ["tag id-A yugioh-bot-worker:recovery-7.2"])
                self.assertEqual(json.loads((self.root / "images.jsonl").read_text())["imageId"], "id-A")
                self.assertEqual((self.root / "recovery-tag").read_text().strip(), "recovery-7.2")

    def test_refusal_restores_retry_tags_and_removes_new_tags(self):
        remote = self.controls["remote"]
        block = remote[remote.index("# List once"):remote.index("containers=$(docker compose")]
        (self.root / "keep-prev").touch()
        block += "preserve_previous_image web id-B yugioh-bot-web:prev\n"
        block += remote[remote.index("# A retry can start"):remote.index('git reset --hard "$DEPLOY_COMMIT"')]
        guard = remote[remote.index("# Recheck after the pulls"):remote.index('echo "Deploy phase: stop writers"')]
        (self.root / "checkout-commit").write_text("checkout-B")
        refs = self.root / "image-digests"
        refs.write_text("web digest-C\nbot digest-C\n")
        self.command("git", 'echo "$*" >> "$TEST_LOG"')
        self.command("docker", """case "$*" in
  "image ls "*) printf '%s\\n' 'yugioh-bot-web:prev id-A' 'yugioh-bot-web:latest id-B' ;;
  *) echo "$*" >> "$TEST_LOG" ;;
esac""")
        result = subprocess.run(["sh", "-ec", "cleanup() { :; }\ncheck_prod_activity() { return 1; }\n" +
            block + 'docker tag id-C yugioh-bot-web:latest\n' + guard], cwd=self.root,
            env=dict(self.env, transfer=str(self.root), DEPLOY_IMAGE_REFS=str(refs)), capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Do not run compose up", result.stderr)
        self.assertIn("reset --hard checkout-B", self.log.read_text())
        self.assertIn("tag id-B yugioh-bot-web:latest", self.log.read_text())
        self.assertIn("image rm yugioh-bot-bot:latest", self.log.read_text())
        self.assertNotIn("prev", self.log.read_text())
        self.assertFalse((self.root / "cutover-pending").exists())

    def test_partial_removal_stops_and_removes_only_the_old_bot(self):
        self.command("docker", """case "$*" in
  "ps "*project=production-fixture*service=bot*oneoff*) echo old-bot False; echo one-off True ;;
  *) echo "$*" >> "$TEST_LOG" ;;
esac""")
        result = self.run_cutover(partial="1", deploy_services="bot", edge_service="")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual([line for line in self.log.read_text().splitlines() if not line.startswith("chown ")],
                         ["stop old-bot", "rm old-bot"])
        self.assertTrue((self.root / "cutover-pending").exists())

    def test_transfer_checks_build_revisions_and_matching_web_maps(self):
        source = self.saved / "image-digests"
        source.mkdir()
        (self.saved / "release").mkdir()
        (self.root / "docker-compose.yml").write_text("services:\n  bot:\n")
        output = self.root / "environment"
        refs = self.saved / "release/image-digests"
        env = dict(self.env, DEPLOY_ROLLBACK="false", DEPLOY_COMMIT="e"*40, TESTED_IMAGES="true",
                   GITHUB_ENV=str(output))

        def transfer():
            return subprocess.run(["python3", str(self.saved / "runtime-services.py"), "transfer"],
                                  cwd=self.root, env=env, capture_output=True, text=True)

        services = (*self.runtime().REQUIRED, "bot")
        for i, name in enumerate(services):
            (source / (name + ".digest")).write_text(f"{name} sha256:{i:064x}\n")
            (source / (name + ".revision")).write_text(f"{name} {i:040x}\n")
            (source / (name + ".inputs")).write_text(f"{name} {i:064x}\n")
        maps = source / "web-sourcemaps.tar.gz"
        maps.write_bytes(b"maps")
        checksum = hashlib.sha256(maps.read_bytes()).hexdigest()
        (source / "web-maps.sha256").write_text(f"sha256:{1:064x} {1:040x} {checksum}\n")
        (source / "sentry-release").write_text(f"{1:040x}")
        result = transfer()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(refs.read_text(), "".join(f"{s} sha256:{i:064x}\n" for i, s in enumerate(services)))
        self.assertIn(f"DEPLOY_SENTRY_RELEASE={1:040x}", output.read_text())
        self.assertIn(f"DEPLOY_IMAGE_REVISIONS=duel={0:040x} web={1:040x}", output.read_text())
        for name, bad in [("sentry-release", "f"*40), ("web-sourcemaps.tar.gz", "different"),
                          ("web.digest", f"web sha256:{8:064x}"), ("worker.revision", "worker broken"),
                          ("ws.inputs", "ws injected\nANOTHER_VAR=value")]:
            path = source / name
            before = path.read_bytes()
            path.write_text(bad)
            self.assertNotEqual(transfer().returncode, 0, name)
            path.write_bytes(before)
        env["TESTED_IMAGES"] = "false"
        self.assertNotEqual(transfer().returncode, 0, "unhashed builds must be from the release commit")
        for name in services:
            (source / (name + ".revision")).write_text(f"{name} {1:040x}")
            (source / (name + ".inputs")).unlink()
        env["DEPLOY_COMMIT"] = f"{1:040x}"
        self.assertEqual(transfer().returncode, 0)

    def test_docs_and_web_only_plans_keep_unchanged_service_releases_and_rollback(self):
        runtime = self.runtime()
        services = (*runtime.REQUIRED, "bot")
        revisions = {s: f"{n:040x}" for n, s in enumerate(services)}
        inputs = {s: f"{n:064x}" for n, s in enumerate(services)}
        refs = {s: f"sha256:{v}" for s, v in inputs.items()}
        ids = {s: "id-" + s for s in services}
        receipt = self.root / "confirmed.json"
        env = dict(DEPLOY_COMMIT="a"*40, DEPLOY_ATTEMPT="22.1", DEPLOY_RECEIPT=str(receipt),
                   DEPLOY_IMAGE_REFS=str(self.root / "refs"), DEPLOY_IMAGE_REVISIONS=runtime.pairs(revisions),
                   DEPLOY_IMAGE_INPUTS=runtime.pairs(inputs), SENTRY_RELEASE=revisions["web"])

        def model():
            return runtime.stamp({"services": {
                s: {"environment": {"SENTRY_RELEASE": os.environ["SENTRY_RELEASE"]}} for s in services}})

        with patch.dict(os.environ, env):
            original = model()
            containers = {s: {"Image": ids[s], "RestartCount": 0,
                "State": {"Status": "running", "Health": {"Status": "healthy"}},
                "Config": {"Labels": original["services"][s]["labels"], "Env": ["SENTRY_RELEASE=" + revisions[s]]}}
                for s in services}
            runtime.confirm(refs, ids, "project")
            first, = runtime.history()
            self.assertEqual(first["revisions"], revisions)
            self.assertEqual(first["inputs"], inputs)
            os.environ["DEPLOY_COMMIT"] = "b"*40
            for web_changed in [False, True]:
                expected = ids.copy()
                if web_changed:
                    os.environ["SENTRY_RELEASE"] = "c"*40
                    os.environ["DEPLOY_IMAGE_REVISIONS"] = runtime.pairs(dict(revisions, web="c"*40))
                    expected["web"] = "rebuilt-web"
                out = io.StringIO()
                with patch.object(runtime, "snapshot", return_value=(expected, containers)), redirect_stdout(out):
                    runtime.check("plan", model(), refs)
                self.assertEqual(out.getvalue().split(), ["web"] if web_changed else [])
            os.environ.update(DEPLOY_ROLLBACK="true", DEPLOY_COMMIT=first["commit"])
            with redirect_stdout(io.StringIO()) as result:
                runtime.prepare()
            os.environ["SENTRY_RELEASE"] = result.getvalue().strip()
            os.environ["DEPLOY_IMAGE_REVISIONS"] = (self.root / "rollback-revisions").read_text()
            self.assertEqual((self.root / "rollback-inputs").read_text(), runtime.pairs(inputs))
            self.assertEqual(runtime.records(self.root / "rollback-digests"), refs)
            self.assertEqual(model(), original)

    def test_runtime_plan_and_confirmation_use_live_config_health_and_target_ids(self):
        helper = self.saved / "runtime-services.py"
        compose = self.root / "runtime.json"
        refs = self.root / "image-digests"
        receipt = self.root / "confirmed.json"
        self.env.update(DEPLOY_COMMIT="a"*40, SENTRY_RELEASE="b"*40, DEPLOY_RECEIPT=str(receipt),
                        DEPLOY_ATTEMPT="7.2", DEPLOY_ROLLBACK="false")
        services = ["duel", "web", "worker", "ws", "bot"]
        refs.write_text("".join(f"{s} sha256:{i:064x}\n" for i, s in enumerate(services)))
        self.command("curl", """
case "$*" in
  *"--max-time 10"*"--resolve site.test:443:127.0.0.1"*"/healthz")
    if [ -f after-probe ]; then mv after-probe containers; fi
    printf 'ok\\n%s' "${EDGE_STATUS:-200}" ;;
  *"/api/auth/session") [ -z "$HANG" ] || exit 28; printf 'null\\n200' ;;
  *) exit 1 ;;
esac
""")
        self.env["DEPLOY_IMAGE_REFS"] = str(refs)
        source = {"name": "fixture", "services": {
            s: {"image": s, "environment": {"SECRET": "old=secret"}, "mem_limit": "512m"}
            for s in services + ["caddy"]}}
        source["services"]["caddy"]["environment"]["SITE_DOMAIN"] = "site.test"
        (self.root / "Caddyfile").write_text("old")
        def invoke(mode, model=None):
            result = subprocess.run(["python3", str(helper), mode, str(compose)],
                input=json.dumps(model), cwd=self.root, env=self.env, text=True, capture_output=True, timeout=10)
            if mode == "stamp":
                self.assertEqual(result.returncode, 0, result.stderr)
                compose.write_text(result.stdout)
            else:
                self.assertNotIn("secret", result.stdout + result.stderr)
            return result

        target = json.loads(invoke("stamp", source).stdout)
        containers = {}
        for name, spec in target["services"].items():
            containers[name] = {"Id": name, "Image": "id-" + name, "RestartCount": 0,
                "State": {"Status": "running", "StartedAt": "start", "Health": {"Status": "healthy"}},
                "Config": {"Env": [k + "=" + v for k, v in spec["environment"].items()], "Labels": {
                    **spec["labels"], "com.docker.compose.service": name}}}
        self.command("docker", """
case "$1" in
  image)
    name=${3##*yugioh-bot-}
    name=${name%@*}
    echo '[{"Id":"id-'"$name"'"}]' ;;
  ps) echo fixture ;;
  inspect) cat containers ;;
  *) exit 3 ;;
esac
""")
        def live():
            (self.root / "containers").write_text(json.dumps(list(containers.values())))

        live()
        self.assertEqual(invoke("plan").stdout.split(), services)
        result = invoke("confirm")
        self.assertEqual(result.returncode, 0, result.stderr)
        healthy = receipt.read_bytes()
        self.env["DEPLOY_ATTEMPT"] = "7.3"
        self.assertEqual(invoke("plan").stdout, "\n")
        # A zero restart count alone cannot rule out a replacement during HTTPS.
        for change in [{"RestartCount": 1}, {"Id": "replacement"},
                       {"State": dict(containers["bot"]["State"], StartedAt="later")}]:
            changed = dict(containers, bot=dict(containers["bot"], **change))
            (self.root / "after-probe").write_text(json.dumps(list(changed.values())))
            result = invoke("confirm")
            self.assertIn("changed during HTTPS", result.stderr)
            self.assertEqual(receipt.read_bytes(), healthy)
            live()
        without_bot = json.loads(compose.read_text())
        del without_bot["services"]["bot"]
        compose.write_text(json.dumps(without_bot))
        all_refs = refs.read_text()
        refs.write_text(all_refs.split("bot ")[0])
        self.assertEqual(invoke("plan").stdout.strip(), "bot")
        self.assertNotEqual(invoke("confirm").returncode, 0)
        refs.write_text(all_refs)
        compose.write_text(json.dumps(target))
        source["services"]["web"]["environment"]["SECRET"] = "new-secret"
        source["services"]["worker"]["mem_limit"] = "1g"
        source["services"]["caddy"]["environment"]["RTC_DOMAIN"] = "new.example"
        invoke("stamp", source)
        self.assertEqual(invoke("plan").stdout.split(), ["web", "worker", "caddy"])
        compose.write_text(json.dumps(target))
        (self.root / "Caddyfile").write_text("new")
        # Even with the same env, a new bind-mounted file changes the desired stamp.
        caddy = target["services"]["caddy"].copy()
        caddy.pop("labels")
        new = json.loads(invoke("stamp", {"services": {"caddy": caddy}}).stdout)
        self.assertNotEqual(new["services"]["caddy"]["labels"], target["services"]["caddy"]["labels"])
        compose.write_text(json.dumps(target))
        # Simulate later failures after all background checks reported success.
        for name, change in [
            ("web", {"Image": "rebuilt-same-inputs"}),
            ("duel", {"RestartCount": 1}), ("ws", {"RestartCount": 1}),
            ("worker", {"State": {"Status": "running", "Health": {"Status": "unhealthy"}}}),
            ("caddy", {"State": {"Status": "exited"}}),
            ("web", {"Config": dict(containers["web"]["Config"], Env=["SECRET=stale-secret"])})
        ]:
            with self.subTest(service=name, failure=list(change)):
                original = containers[name]
                containers[name] = dict(original, **change)
                live()
                self.assertEqual(invoke("plan").stdout.strip(), name)
                result = invoke("confirm")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(name, result.stderr)
                self.assertEqual(receipt.read_bytes(), healthy)
                containers[name] = original
        bot = containers.pop("bot")
        live()
        self.assertNotEqual(invoke("confirm").returncode, 0)
        containers["bot"] = bot
        live()
        for key, value in [("EDGE_STATUS", "502"), ("EDGE_STATUS", "302"), ("HANG", "1")]:
            self.env[key] = value
            self.assertNotEqual(invoke("confirm").returncode, 0)
            del self.env[key]
            self.assertEqual(receipt.read_bytes(), healthy)
        self.env["DEPLOY_ROLLBACK"] = "true"
        self.env["DEPLOY_COMMIT"] = "c"*40
        self.assertNotEqual(invoke("prepare").returncode, 0)
        self.env["DEPLOY_COMMIT"] = "a"*40
        self.assertEqual(invoke("prepare").stdout.strip(), "b"*40)
        self.assertEqual((self.root / "rollback-digests").read_bytes(), refs.read_bytes())
        refs.write_text(refs.read_text().replace("0"*64, "f"*64))
        self.assertEqual(invoke("confirm").returncode, 0)
        current, = json.loads(receipt.read_bytes())
        self.assertEqual(current["attempt"], "7.3")
        self.assertEqual(current["digests"]["duel"], "sha256:" + "f"*64)
        self.assertIn("bot", current["digests"])

    def test_receipt_write_failure_and_reconfirmation_of_old_digests(self):
        spec = importlib.util.spec_from_file_location("runtime", self.saved / "runtime-services.py")
        runtime = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(runtime)
        path = self.root / "confirmed.json"
        with patch.dict(os.environ, DEPLOY_RECEIPT=str(path), SENTRY_RELEASE="f"*40, DEPLOY_ATTEMPT="7.2"):
            def deploy(n):
                os.environ["DEPLOY_COMMIT"] = f"{n:040x}"
                runtime.confirm({s: f"sha256:{n:064x}" for s in runtime.REQUIRED},
                                {s: f"id-{n}" for s in runtime.REQUIRED}, "fixture")

            for n in range(1, 11):
                deploy(n)
            previous = path.read_bytes()
            with patch.object(runtime.os, "replace", side_effect=OSError("disk full")):
                with self.assertRaisesRegex(OSError, "disk full"):
                    deploy(11)
            self.assertEqual(path.read_bytes(), previous)
            deploy(1)
            deploy(11)
            deploy(12)
            receipts = runtime.history()
            self.assertEqual([int(r["commit"], 16) for r in receipts], [12, 11, 1, 10, 9, 8, 7, 6, 5, 4])
            self.assertEqual(receipts[2]["digests"]["web"], f"sha256:{1:064x}")

    def test_bot_wait_retries_starting_and_times_out(self):
        remote = self.controls["remote"]
        wait = remote[remote.index("wait_service_health()"):remote.index("health_pids=")]
        self.assertIn("for service in duel ws worker $bot_service", remote)
        self.command("date", 'cat clock')
        self.command("sleep", 'echo $(( $(cat clock) + 90 )) > clock')
        self.command("docker", """
case "$1" in
  compose) echo bot ;;
  inspect)
    if [ "$(cat clock)" -ge "$READY" ]; then echo "running 0 healthy"; else echo "running 0 starting"; fi ;;
esac
""")
        for ready, expected in [("90", 0), ("999", 1)]:
            (self.root / "clock").write_text("0")
            result = subprocess.run(["sh", "-ec", wait + "wait_service_health bot"], cwd=self.root,
                env=dict(self.env, READY=ready), text=True, capture_output=True, timeout=5)
            self.assertEqual(result.returncode, expected, result.stderr)
            self.assertEqual(int((self.root / "clock").read_text()), 90 if expected == 0 else 180)

    def test_ownership_failure_leaves_consumers_stopped(self):
        for failed_preparation in (1, 2):
            with self.subTest(failed_preparation=failed_preparation):
                self.phases.unlink(missing_ok=True)
                result = self.run_cutover(TEST_CHOWN_FAIL_AT=str(failed_preparation))
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("chown: fixture ownership failure", result.stderr)
                phases = self.phases.read_text().splitlines()
                self.assertIn("stopped", phases)
                self.assertNotIn("started", phases)
                if failed_preparation == 1:
                    self.assertNotIn("migrated", phases)
                else:
                    self.assertIn("migrated", phases)


if __name__ == "__main__":
    unittest.main()
