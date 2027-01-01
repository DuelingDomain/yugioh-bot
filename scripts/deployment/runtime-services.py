"""Compare the private, resolved Compose model with live Docker containers."""
import hashlib
import json
import os
from pathlib import Path
import re
import ssl
import subprocess
import sys
import tempfile
import time

LABEL = "dev.duelingdomain.runtime"
REQUIRED = ("duel", "web", "worker", "ws")
REGISTRY = "ghcr.io/duelingdomain/yugioh-bot-"
MAX_UNVERIFIED_OLDER = 2
CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt"


def transfer():
    """Validate the complete attempt before passing any values through SSH."""
    root = Path(os.environ["RUNNER_TEMP"])
    source = root / "image-digests"
    refs, revisions, inputs = {}, {}, {}
    sentry = os.environ["DEPLOY_COMMIT"]
    if os.environ["DEPLOY_ROLLBACK"] != "true":
        services = list(REQUIRED)
        if re.search(r"^  bot:", Path("docker-compose.yml").read_text(), re.M):
            services.append("bot")
        for service in services:
            for key, dest in (("digest", refs), ("revision", revisions), ("inputs", inputs)):
                path = source / f"{service}.{key}"
                if key == "inputs" and os.environ["TESTED_IMAGES"] != "true":
                    continue
                record = records(path)
                if set(record) != {service}:
                    sys.exit("Incorrect image record for " + service)
                dest.update(record)
        validate(refs)
        sentry = (source / "sentry-release").read_text().strip()
        validate_builds(refs, revisions, inputs, sentry)
        if not inputs and set(revisions.values()) != {os.environ["DEPLOY_COMMIT"]}:
            sys.exit("Unverified build revision")
        maps = (source / "web-sourcemaps.tar.gz").read_bytes()
        expected = f'{refs["web"]} {sentry} {hashlib.sha256(maps).hexdigest()}'
        if not maps or (source / "web-maps.sha256").read_text().strip() != expected:
            sys.exit("Web source maps do not match this image")
    (root / "release/image-digests").write_text("".join(f"{s} {d}\n" for s, d in refs.items()))
    with open(os.environ["GITHUB_ENV"], "a") as env:
        print("DEPLOY_IMAGE_INPUTS=" + pairs(inputs), file=env)
        print("DEPLOY_IMAGE_REVISIONS=" + pairs(revisions), file=env)
        print("DEPLOY_SENTRY_RELEASE=" + sentry, file=env)


def pairs(values):
    return " ".join(f"{s}={v}" for s, v in values.items())


def build_values(key):
    return dict(item.split("=") for item in os.environ.get(key, "").split())


def validate_builds(refs, revisions, inputs, sentry):
    if revisions.keys() != refs.keys() or revisions["web"] != sentry or not all(
            re.fullmatch("[a-f0-9]{40}", v) for v in revisions.values()):
        sys.exit("Invalid build revisions or Sentry release")
    if inputs and (inputs.keys() != refs.keys() or not all(
            re.fullmatch("[a-f0-9]{64}", v) for v in inputs.values())):
        sys.exit("Invalid build inputs")


def stamp(model):
    # Seal the complete resolved service config, including non-env options
    # like memory limits. No environment values in logs or release records.
    revisions = build_values("DEPLOY_IMAGE_REVISIONS")
    for name, service in model["services"].items():
        # Compose interpolates a single web release. Assign each service its
        # actual build before stamping, including on mixed-revision rollbacks.
        if name in revisions:
            service.setdefault("environment", {})["SENTRY_RELEASE"] = revisions[name]
        digest = hashlib.sha256(json.dumps(service, sort_keys=True).encode())
        if name == "caddy":
            digest.update(Path("Caddyfile").read_bytes())
        service.setdefault("labels", {})[LABEL] = digest.hexdigest()
    return model


def environment(container):
    values = {}
    for entry in container["Config"]["Env"] or []:
        name, separator, value = entry.partition("=")
        values[name] = value if separator else None
    return values


def healthy(service, container):
    state = container["State"]
    if state["Status"] != "running" or container["RestartCount"] != 0:
        return False
    if service not in ("web", "caddy") and state.get("Health", {}).get("Status") != "healthy":
        return False
    return True


def matches(service, desired, image_id, container):
    if not container or not image_id or container["Image"] != image_id or not healthy(service, container):
        return False
    actual = container["Config"]
    if actual["Labels"].get(LABEL) != desired["labels"][LABEL]:
        return False
    env = environment(container)
    return all(env.get(key) == value for key, value in desired.get("environment", {}).items())


def docker(*args):
    return subprocess.check_output(["docker", *args], stdin=subprocess.DEVNULL, text=True)


def snapshot(model, refs):
    # Resolve each immutable release reference, never :latest or a self-reported
    # container label. Caddy is the only service outside the release registry.
    expected = {}
    for name, digest in refs.items():
        info, = json.loads(docker("image", "inspect", REGISTRY + name + "@" + digest))
        expected[name] = info["Id"]
    caddy = model["services"]["caddy"]["image"]
    try:
        edge, = json.loads(docker("image", "inspect", caddy))
        expected["caddy"] = edge["Id"]
    except subprocess.CalledProcessError:
        expected["caddy"] = None  # Compose can pull it on first start.
    return expected, running(model["name"])


def running(project):
    ids = docker("ps", "-q", "--no-trunc", "--filter", "label=com.docker.compose.project=" + project).split()
    containers = {}
    for container in json.loads(docker("inspect", *ids)) if ids else []:
        labels = container["Config"]["Labels"]
        name = labels.get("com.docker.compose.service")
        if name in (*REQUIRED, "bot", "caddy") and labels.get("com.docker.compose.oneoff", "").lower() != "true":
            if name in containers:
                sys.exit("Multiple running containers for " + name)
            containers[name] = container
    return containers


def records(path):
    pairs = [line.split() for line in path.read_text().splitlines()]
    values = dict(pairs)
    if len(values) != len(pairs):
        sys.exit("Duplicate release record")
    return values


def history():
    path = Path(os.environ["DEPLOY_RECEIPT"])
    if not path.exists():
        return []
    releases = json.loads(path.read_text())
    if not isinstance(releases, list) or not 1 <= len(releases) <= 10:
        sys.exit("Invalid release history")
    for release in releases:
        for key in ("commit", "sentry"):
            if not re.fullmatch("[a-f0-9]{40}", release[key]):
                sys.exit("Invalid confirmed revision")
        validate(release["digests"])
        if "revisions" in release:
            validate_builds(release["digests"], release["revisions"], release.get("inputs"), release["sentry"])
        if release["ids"].keys() != release["digests"].keys():
            sys.exit("Incomplete confirmed IDs")
    return releases


def validate(refs):
    if (set(refs) not in (set(REQUIRED), set(REQUIRED) | {"bot"}) or
            not all(re.fullmatch(r"sha256:[a-f0-9]{64}", d) for d in refs.values())):
        sys.exit("Invalid release digests")


def pending():
    return Path(os.environ["DEPLOY_RECEIPT"]).with_name("cutover-pending")


def registry_digests(name, image_id):
    image, = json.loads(docker("image", "inspect", image_id))
    prefix = REGISTRY + name + "@"
    digests = {ref[len(prefix):] for ref in image["RepoDigests"] if ref.startswith(prefix)}
    if image["Id"] != image_id or not digests or not all(
            re.fullmatch(r"sha256:[a-f0-9]{64}", d) for d in digests):
        sys.exit("Missing registry identity for " + name)
    return image, digests


def bootstrap():
    # The previous workflow recorded only healthy image IDs and a SHA. An
    # earlier partial rollout may have kept images built at different SHAs.
    commit = Path("data/production-image-commit").read_text().strip()
    if not re.fullmatch("[a-f0-9]{40}", commit) or commit != subprocess.check_output(
            ["git", "rev-parse", "HEAD"], text=True, stdin=subprocess.DEVNULL).strip():
        sys.exit("Unverified legacy checkout")
    model = json.loads(docker("compose", "-f", "docker-compose.yml", "config", "--format", "json"))
    containers = running(model["name"])
    ids = records(Path("data/production-image-ids"))
    # Legacy Deploy could finish before the first bot heartbeat. Accept that
    # exception only for a healthy bot built for this exact checkout.
    unrecorded_bot = "bot" in containers and "bot" not in ids
    if unrecorded_bot:
        ids["bot"] = containers["bot"]["Image"]
    if set(containers) != set(model["services"]) or set(ids) != set(containers) - {"caddy"}:
        sys.exit("Incomplete legacy release")
    for name, container in containers.items():
        if not healthy(name, container):
            sys.exit("Unhealthy legacy service")
    refs = {}
    for name, image_id in ids.items():
        if containers[name]["Image"] != image_id or not re.fullmatch(r"sha256:[a-f0-9]{64}", image_id):
            sys.exit("Unconfirmed legacy image")
        image, digests = registry_digests(name, image_id)
        digest, = digests
        revision = image["Config"]["Labels"]["org.opencontainers.image.revision"]
        if (image["Os"], image["Architecture"]) != ("linux", "arm64") or not re.fullmatch("[a-f0-9]{40}", revision):
            sys.exit("Incompatible rollback image")
        if name == "bot" and unrecorded_bot and revision != commit:
            sys.exit("Unverified legacy bot")
        resolved, = json.loads(docker("image", "inspect", REGISTRY + name + "@" + digest))
        if resolved["Id"] != image_id:
            sys.exit("Legacy digest resolves to a different image")
        refs[name] = digest
    validate(refs)
    sentry = environment(containers["web"])["SENTRY_RELEASE"]
    if not re.fullmatch("[a-f0-9]{40}", sentry):
        sys.exit("Unknown web release")
    return dict(commit=commit, sentry=sentry, ids=ids, digests=refs, project=model["name"], attempt="legacy")


def prunable_history():
    releases = history()
    if pending().exists() or len({r["commit"] for r in releases}) < 2:
        sys.exit("Cleanup suspended: unresolved cutover or no confirmed predecessor")
    return releases


def manifest_error(ref, deadline):
    for attempt in range(3):
        remaining = deadline - time.monotonic()
        if attempt and remaining > 1:
            time.sleep(1)
            remaining = deadline - time.monotonic()
        if remaining <= 0:
            return "GHCR verification timed out at " + ref
        try:
            raw = subprocess.check_output(["docker", "manifest", "inspect", ref],
                                          stdin=subprocess.DEVNULL, timeout=min(10, remaining))
            manifest = json.loads(raw)
            if isinstance(manifest, dict) and manifest.get("schemaVersion") == 2:
                return None
        except (OSError, subprocess.SubprocessError, ValueError):
            continue
    return "cannot verify predecessor manifest in GHCR: " + ref


def recovery_set(releases):
    # Each backup belongs to the checkout BEFORE its deploy. Retries may
    # have saved the same checkout several times. Keep one copy per SHA.
    wanted = {r["commit"]: r["ids"] for r in releases}
    keep = {"prev", "recovery-" + releases[0]["attempt"]}
    for ids in wanted.values():
        keep.update(ids.values())
    root = Path(os.environ["DEPLOY_RECEIPT"]).parent
    for path in sorted(root.glob("pr2-????????-??????Z"), reverse=True):
        checkout = path / "checkout-commit"
        if path.is_symlink() or not checkout.is_file():
            continue
        commit = checkout.read_text().strip()
        if commit not in wanted or not any(path.glob("online/*.sqlite")):
            continue
        # A retry can save a mix of images from a failed cutover.
        inventory = path / "images.jsonl"
        if inventory.is_file():
            images = {i["service"]: i["imageId"] for i in map(json.loads, inventory.read_text().splitlines())}
            if not wanted[commit].items() <= images.items():
                continue
        keep.add(path.name)
        tag = path / "recovery-tag"
        if tag.is_file():
            keep.add(tag.read_text().strip())
        del wanted[commit]
    return keep


def can_prune(keep_path=None):
    releases = prunable_history()
    deadline = time.monotonic() + 90
    checked = {}
    unverified = []
    # Registry tags need both the running release and its predecessor. A rollback can
    # serve a release that exists only locally. Local cleanup does not depend on them.
    registry_error = None
    for index, release in enumerate(releases):
        for service, digest in release["digests"].items():
            ref = REGISTRY + service + "@" + digest
            if ref not in checked:
                checked[ref] = manifest_error(ref, deadline)
            if checked[ref]:
                if index <= 1:
                    registry_error = registry_error or checked[ref]
                else:
                    print("WARNING: " + checked[ref], file=sys.stderr)
                    unverified.append(release)
                break

    # Publish a complete local plan even when production-prev cannot be updated.
    if keep_path:
        protected = releases[:2] + unverified[:MAX_UNVERIFIED_OLDER]
        temp = keep_path.with_suffix(".tmp")
        temp.write_text(" ".join(sorted(recovery_set(protected))))
        temp.replace(keep_path)
    if registry_error:
        sys.exit("Keeping manual recovery: " + registry_error)


def cleanup_snapshot():
    releases = prunable_history()
    current = releases[0]
    containers = running(current["project"])
    if {s: c["Image"] for s, c in containers.items() if s != "caddy"} != current["ids"]:
        sys.exit("Cleanup suspended: running images differ from confirmation")
    live = set()
    for name, image_id in current["ids"].items():
        _, digests = registry_digests(name, image_id)
        live.update(digests)
    json.dump(dict(receipts=releases, running=sorted(live)), sys.stdout)


def prepare():
    # Only the VM chooses rollback digests. Materialize the current IDs for
    # preservation, and the requested release for both pull and promotion.
    releases = history()
    if not releases and os.environ["DEPLOY_ROLLBACK"] != "true":
        try:
            if pending().exists():
                sys.exit("Unresolved first cutover")
            predecessor = bootstrap()
            write_history([predecessor])
            releases = [predecessor]
            print("Recorded live predecessor " + predecessor["commit"], file=sys.stderr)
        except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.SubprocessError, SystemExit):
            # Never fabricate a receipt or block a forward deploy on legacy metadata.
            print("WARNING: cannot verify live predecessor. Keeping :prev and backups for manual recovery.",
                  file=sys.stderr)
    directory = Path(os.environ["DEPLOY_IMAGE_REFS"]).parent
    if len(releases) < 2:
        (directory / "keep-prev").touch()
    ids = releases[0]["ids"] if releases else {}
    (directory / "previous-ids").write_text("".join(f"{s} {v}\n" for s, v in ids.items()))
    if os.environ["DEPLOY_ROLLBACK"] == "true":
        for release in releases:
            if release["commit"] == os.environ["DEPLOY_COMMIT"]:
                refs = release["digests"]
                (directory / "rollback-digests").write_text("".join(f"{s} {d}\n" for s, d in refs.items()))
                # Older receipts have one shared Sentry release and no input proof.
                (directory / "rollback-revisions").write_text(pairs(release.get("revisions", {})))
                (directory / "rollback-inputs").write_text(pairs(release.get("inputs", {})))
                print(release["sentry"])
                return
        sys.exit("Rollback refused: no confirmed receipt for this SHA")


def confirm(refs, ids, project):
    commit = os.environ["DEPLOY_COMMIT"]
    release = dict(commit=commit, sentry=os.environ["SENTRY_RELEASE"], digests=refs,
                   ids=ids, project=project, attempt=os.environ["DEPLOY_ATTEMPT"])
    revisions = build_values("DEPLOY_IMAGE_REVISIONS")
    if revisions:
        inputs = build_values("DEPLOY_IMAGE_INPUTS")
        validate_builds(refs, revisions, inputs, release["sentry"])
        release.update(revisions=revisions, inputs=inputs)
    # A successful same-SHA rebuild replaces the whole set in one rename.
    previous = [r for r in history() if r["commit"] != commit]
    write_history([release, *previous[:9]])


def write_history(releases):
    path = Path(os.environ["DEPLOY_RECEIPT"])
    temp = tempfile.NamedTemporaryFile(dir=path.parent, delete=False, mode="w")
    try:
        with temp:
            json.dump(releases, temp)
            temp.flush()
            os.fsync(temp.fileno())
        os.replace(temp.name, path)
    except OSError:
        Path(temp.name).unlink(missing_ok=True)
        raise


def preflight():
    version = subprocess.check_output(["curl", "--disable", "--version"], stdin=subprocess.DEVNULL, text=True)
    if not any("https" in line.split() for line in version.splitlines() if line.startswith("Protocols:")):
        sys.exit("Install curl with HTTPS support before deploying")
    ssl.create_default_context(cafile=CA_BUNDLE)


def probe(host, route, body):
    for attempt in range(6):
        if attempt:
            time.sleep(1)
        try:
            response = subprocess.check_output([
                "curl", "--disable", "--silent", "--show-error", "--max-time", "10", "--noproxy", "*",
                "--cacert", CA_BUNDLE, "--resolve", f"{host}:443:127.0.0.1", "--write-out", "\n%{http_code}",
                f"https://{host}{route}"], stdin=subprocess.DEVNULL, text=True)
        except subprocess.CalledProcessError:
            continue
        content, _, status = response.rpartition("\n")
        if status == "200" and content.strip() == body:
            return
    sys.exit("Final Caddy/web check failed for " + route)


def inspect_services(model, refs):
    expected, containers = snapshot(model, refs)
    changed = [s for s in expected
               if not matches(s, model["services"][s], expected[s], containers.get(s))]
    changed.extend(sorted(containers.keys() - expected.keys()))
    return expected, containers, changed


def check(mode, model, refs):
    validate(refs)
    services = [*REQUIRED]
    if "bot" in model["services"]:
        services.append("bot")
    if set(services) != set(refs):
        sys.exit("Release digests do not match Compose services")
    expected, containers, changed = inspect_services(model, refs)
    if mode == "plan":
        releases = history()
        confirmed = releases[0]["ids"] if releases else {}
        for name in services:
            if confirmed.get(name) != expected[name] and name not in changed:
                changed.append(name)
        print(" ".join(changed))
        return

    if changed:
        sys.exit("Final health, configuration or image mismatch: " + ", ".join(changed))
    # Exercise the local TLS listener with production SNI and certificate checks.
    host = model["services"]["caddy"]["environment"]["SITE_DOMAIN"]
    for route, body in [("/healthz", "ok"), ("/api/auth/session", "null")]:
        probe(host, route, body)
    final, live, changed = inspect_services(model, refs)
    if changed or final != expected or any(
            live[s]["Id"] != c["Id"] or live[s]["State"]["StartedAt"] != c["State"]["StartedAt"]
            for s, c in containers.items()):
        sys.exit("Service changed during HTTPS checks")
    confirm(refs, {s: final[s] for s in services}, model["name"])


if __name__ == "__main__":
    mode = sys.argv[1]
    if mode == "transfer":
        transfer()
    elif mode == "stamp":
        json.dump(stamp(json.load(sys.stdin)), sys.stdout)
    elif mode == "preflight":
        preflight()
    elif mode == "cleanup":
        cleanup_snapshot()
    elif mode == "can-prune":
        can_prune(Path(sys.argv[2]) if len(sys.argv) > 2 else None)
    elif mode == "prepare":
        prepare()
    elif mode in ("plan", "confirm"):
        check(mode, json.loads(Path(sys.argv[2]).read_text()), records(Path(os.environ["DEPLOY_IMAGE_REFS"])))
    else:
        sys.exit("Invalid runtime check")
