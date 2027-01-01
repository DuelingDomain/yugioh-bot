import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gh as runGh, releaseBusy, releaseIdle, waitForRelease } from "./release-idle.mjs";
import { BOT, runAutomerge } from "./card-data-automerge.mjs";

const repository = "Org/repo", sha = "a".repeat(40);
const branch = n => `chore/format-staples-${String(n).padStart(8, "0")}-deadbeef`;
const staples = ["packages/shared/data/staples/usage.json", "packages/shared/data/staples/bridge-observations.json"];
const pin = "packages/shared/src/cards/effects/artifact.ts";
const botCommit = { sha: "b".repeat(40), commit: { author: { ...BOT }, committer: { ...BOT } } };
const pull = (number, ref = branch(number), extra = {}) => ({ number, state: "open", draft: false, title: "chore(cards): data", body: "Refresh", labels: [],
  commits: 1, changed_files: 2, base: { ref: "main", sha: "c".repeat(40) }, head: { ref, sha, repo: { full_name: repository } }, ...extra });
const changed = paths => paths.map(filename => ({ filename, status: "modified" }));
const source = value => `export const CARD_EFFECT_ARTIFACT_VERSION = "${value.repeat(64)}";\nexport const OTHER = 1;\n`;

/** Fake gh: a nested tree built from paths, Test runs and pin file contents. */
function fakeGh({ pr, commits = [botCommit], files = changed(staples), open = [pr], runs = [{ id: 1, path: ".github/workflows/test.yml", status: "completed", conclusion: "success" }],
  modes = {}, contents = {} }) {
  const calls = [], trees = new Map([["root", []]]);
  for (const file of files) {
    const parts = file.filename.split("/");
    let dir = "root";
    parts.forEach((part, index) => {
      const leaf = index === parts.length - 1, id = parts.slice(0, index + 1).join("/");
      if (!trees.get(dir).some(entry => entry.path === part)) trees.get(dir).push({ path: part, sha: id, type: leaf ? "blob" : "tree", mode: leaf ? modes[file.filename] ?? "100644" : "040000" });
      if (!leaf && !trees.has(id)) trees.set(id, []);
      dir = id;
    });
  }
  const gh = (...args) => {
    calls.push(args);
    if (args[0] !== "api") return "";
    const path = args.at(-1);
    if (args.includes("Accept: application/vnd.github.raw")) return contents[path.includes(`ref=${sha}`) ? "head" : "base"];
    if (path.endsWith("/branches/main")) return JSON.stringify({ commit: { sha: pr.base.sha } });
    if (path.includes("/actions/workflows/deploy.yml/runs")) return JSON.stringify({ workflow_runs: [
      { id: 5, event: "workflow_run", head_branch: "main", run_attempt: 1, display_title: `Deploy ${pr.base.sha} (Test success)` },
    ] });
    if (path.includes("/actions/runs/5/attempts/1/jobs")) return JSON.stringify({ jobs: [
      { name: "Deploy to Production VM", steps: [{ name: "Deploy over SSH", conclusion: "success", completed_at: "2026-12-31T12:00:00Z" }] },
    ] });
    if (path.includes("/actions/runs?branch=main")) return JSON.stringify({ workflow_runs: [], total_count: 0 });
    if (path.includes("/actions/runs")) return JSON.stringify({ workflow_runs: runs });
    if (path.includes("/git/commits/")) return JSON.stringify({ tree: { sha: "root" } });
    if (path.includes("/git/trees/")) return JSON.stringify({ tree: trees.get(path.split("/git/trees/")[1]) });
    if (path.includes("/compare/")) return JSON.stringify({ merge_base_commit: { sha: "d".repeat(40) } });
    if (path.includes("/commits")) return JSON.stringify([commits]);
    if (path.includes("/files")) return JSON.stringify([files]);
    if (path.includes("head=")) return JSON.stringify([pr]);
    if (/pulls\/\d+$/.test(path)) return JSON.stringify(pr);
    return JSON.stringify([open]);
  };
  return { gh, calls };
}

test("merges only a checked bot-made card-data PR with the PAT and closes superseded staples PRs", () => {
  const env = { GITHUB_REPOSITORY: repository, HEAD_BRANCH: branch(20), HEAD_SHA: sha, GH_TOKEN: "pat" };
  const pr = pull(20);
  const ok = fakeGh({ pr, open: [pull(10), pr, pull(30, branch(30), { draft: true }), pull(31, branch(31), { labels: [{ name: "no-automerge" }] })] });
  assert.deepEqual(runAutomerge({ env, gh: ok.gh }), { status: "merged", number: 20, closed: [10] });
  const merge = ok.calls.find(args => args[0] === "pr" && args[1] === "merge");
  assert.ok(merge.includes("--match-head-commit") && merge.includes(sha) && merge.includes("--merge"));
  assert.ok(ok.calls.some(args => args[0] === "pr" && args[1] === "close" && args[2] === "10"));

  const newer = fakeGh({ pr, open: [pr, pull(32)] });
  assert.deepEqual(runAutomerge({ env, gh: newer.gh }), { status: "superseded", number: 20, by: 32 });
  assert.ok(!newer.calls.some(args => args[1] === "merge"));

  const skipped = (options, pattern, extraEnv = {}) => {
    const result = runAutomerge({ env: { ...env, ...extraEnv }, gh: fakeGh({ pr, ...options }).gh });
    assert.equal(result.status, "skipped"); assert.match(result.reason, pattern);
  };
  skipped({ commits: [botCommit, { sha: "e".repeat(40), commit: { author: { name: "Owner", email: "o@example.test" }, committer: { ...BOT } } }], pr: pull(20, branch(20), { commits: 2 }) }, /not from the publish bot/);
  skipped({ pr: pull(20, branch(20), { commits: 3 }) }, /listed 1 of 3 commits/);
  skipped({ files: [...changed(staples), { filename: ".github/workflows/deploy.yml", status: "modified" }], pr: pull(20, branch(20), { changed_files: 3 }) }, /outside the staples allow-list/);
  skipped({ files: [{ filename: staples[0], status: "removed" }, { filename: staples[1], status: "modified" }] }, /status removed/);
  skipped({ modes: { [staples[0]]: "120000" } }, /mode 120000/);
  skipped({ runs: [{ id: 1, path: ".github/workflows/test.yml", status: "completed", conclusion: "success" }, { id: 2, path: ".github/workflows/test.yml", status: "in_progress", conclusion: null }] }, /Test run 2 is in_progress/);
  skipped({ pr: pull(20, branch(20), { labels: [{ name: "no-automerge" }] }) }, /no-automerge/);

  const effects = pull(20, "chore/effect-tags", { changed_files: 1 });
  const effectEnv = { HEAD_BRANCH: "chore/effect-tags" };
  skipped({ pr: pull(20, "chore/effect-tags", { body: "**Draft: bridge quality gate failed. Do not merge.**", changed_files: 1 }), files: changed([pin]) }, /do not merge/, effectEnv);
  skipped({ pr: effects, files: changed([pin]), contents: { base: source("1"), head: source("2").replace("OTHER = 1", "OTHER = 2") } }, /more than pin values/, effectEnv);
  const pinOnly = fakeGh({ pr: effects, files: changed([pin]), open: [effects], contents: { base: source("1"), head: source("2") } });
  assert.equal(runAutomerge({ env: { ...env, ...effectEnv }, gh: pinOnly.gh }).status, "merged");

  for (const other of ["chore/engine-data-update", "feat/x"]) assert.equal(runAutomerge({ env: { ...env, HEAD_BRANCH: other }, gh: () => { throw new Error("no gh call"); } }).status, "skipped");
  assert.throws(() => runAutomerge({ env: { ...env, GH_TOKEN: "" }, gh: ok.gh }), /ENGINE_DATA_PR_TOKEN/);
});

test("the final release check refuses a main push during validation before merge or sibling cleanup", () => {
  const pr = pull(20);
  const fake = fakeGh({ pr, open: [pull(10), pr] });
  let reads = 0;
  const gh = (...args) => args.at(-1).endsWith("/branches/main") && ++reads === 2
    ? JSON.stringify({ commit: { sha } }) : fake.gh(...args);
  const env = { GITHUB_REPOSITORY: repository, HEAD_BRANCH: pr.head.ref, HEAD_SHA: sha, GH_TOKEN: "pat" };
  assert.equal(runAutomerge({ env, gh }).status, "skipped");
  assert.equal(reads, 2);
  assert.ok(!fake.calls.some(args => args[0] === "pr"));
});

test("only main release work delays the suite, and the two waits have different limits", async () => {
  const busy = (path, event, status) => query => query.includes(`status=${status}`)
    ? { workflow_runs: [{ path: `.github/workflows/${path}.yml`, event }], total_count: 1 }
    : { workflow_runs: [], total_count: 0 };
  for (const status of ["queued", "requested", "pending", "waiting", "in_progress"]) {
    assert.equal(releaseBusy(busy("test", "push", status)), true);
    assert.equal(releaseBusy(busy("deploy", "workflow_dispatch", status)), true);
    for (const event of ["schedule", "workflow_dispatch", "pull_request"]) assert.equal(releaseBusy(busy("test", event, status)), false);
  }
  assert.equal(releaseBusy(() => ({ workflow_runs: [], total_count: 101 })), true);
  // A rollback that starts between two requests is queued first and in progress later.
  let asked = 0;
  assert.equal(releaseBusy(query => busy("deploy", "workflow_dispatch", ++asked <= 3 ? "queued" : "in_progress")(query)), true);
  assert.throws(() => releaseIdle(() => { throw new Error("API error"); }), /API error/);
  const blocked = path => path === "branches/main" ? { commit: { sha } } : busy("test", "push", "queued")(path);
  let waited = 0;
  const pause = async ms => { waited += ms; };
  await waitForRelease(blocked, true, pause);
  assert.equal(waited, 180_000);
  waited = 0;
  await assert.rejects(waitForRelease(blocked, false, pause), /still busy/);
  assert.equal(waited, 70 * 60_000);
});

test("the shared gh reader accepts a page of 100 large runs", t => {
  const dir = mkdtempSync(join(tmpdir(), "card-gh-"));
  const original = process.env.PATH;
  t.after(() => { process.env.PATH = original; rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, "page"), JSON.stringify({ workflow_runs: Array(100).fill({ text: "x".repeat(12_000) }) }));
  writeFileSync(join(dir, "gh"), '#!/bin/sh\ncat "$(dirname "$0")/page"\n', { mode: 0o755 });
  process.env.PATH = `${dir}:${original}`;
  assert.equal(JSON.parse(runGh("api", "fixture")).workflow_runs.length, 100);
});
