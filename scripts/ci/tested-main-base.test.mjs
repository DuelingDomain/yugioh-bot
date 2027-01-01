import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { changedLayers } from "./changed-layers.mjs";
import { deployedArtifact, latestDeployment, deployedCommit, resolveTestedMainBase } from "./tested-main-base.mjs";
import { confirmedDeployment, productionSha, releaseIdle } from "./release-idle.mjs";

const base = "a".repeat(40);
const head = "b".repeat(40);
const workflowRevision = "c".repeat(40);
const deployRun = { head_branch: "main", id: 10, run_attempt: 1, event: "workflow_run",
  display_title: `Deploy ${base} (Test success)`, head_sha: workflowRevision, status: "completed",
  updated_at: "2026-11-22T12:00:00Z" };
const healthy = [{ name: "Deploy to Production VM",
  steps: [{ name: "Deploy over SSH", conclusion: "success", completed_at: deployRun.updated_at }] }];

test("a superseded or failed Deploy cannot become a baseline", () => {
  for (const conclusion of ["skipped", "failure", "cancelled"]) {
    const jobs = [{ name: "Deploy to Production VM", steps: [{ name: "Deploy over SSH", conclusion }] }];
    assert.equal(deployedCommit(deployRun, jobs), undefined);
  }
  assert.equal(deployedCommit(deployRun, healthy), base);
  assert.equal(deployedCommit({ ...deployRun, display_title: `Deploy ${base} (Test failure)` }, healthy), "");
});

test("manual rollback and symbolic refs resolve to the actual deployment SHA", () => {
  const manual = { ...deployRun, event: "workflow_dispatch", display_title: "Deploy main", run_attempt: 2 };
  const artifacts = [
    { name: `production-deployed-${workflowRevision}-1` },
    { name: `production-deployed-${base}-2` },
  ];
  assert.equal(deployedCommit(manual, healthy, artifacts), base);
  assert.equal(deployedCommit(manual, healthy, artifacts.slice(0, 1)), "");
  assert.equal(deployedCommit({ ...manual, display_title: `Deploy ${base}` }, healthy), base);
});

test("baseline lookup uses the latest confirmed deployment and fetches only a verified ancestor", () => {
  const getBase = (status, manual = false, newerJobs = []) => {
    const newer = { ...deployRun, id: 11, status: "in_progress", display_title: `Deploy ${workflowRevision} (Test success)`,
      updated_at: "2026-11-22T12:10:00Z" };
    const runs = [manual ? { ...newer, event: "workflow_dispatch", display_title: "Deploy main" } : newer, deployRun];
    const replies = new Map([
      ["actions/workflows/deploy.yml/runs?per_page=100&page=1", { workflow_runs: runs }],
      ["actions/runs/11/attempts/1/jobs?per_page=100", { jobs: manual ? healthy : newerJobs }],
      ["actions/runs/11/artifacts?per_page=100", { artifacts: [] }],
      ["actions/runs/10/attempts/1/jobs?per_page=100", { jobs: healthy }],
      [`compare/${base}...${head}?per_page=1`, { status }],
      [`compare/${workflowRevision}...${head}?per_page=1`, { status }],
    ]);
    const fetched = [];
    const result = resolveTestedMainBase(path => {
      assert.ok(replies.has(path), path);
      return replies.get(path);
    }, head, sha => fetched.push(sha));
    return { result, fetched };
  };
  assert.deepEqual(getBase("ahead"), { result: base, fetched: [base] });
  assert.deepEqual(getBase("diverged"), { result: "", fetched: [] });
  assert.throws(() => getBase("ahead", true), /Cannot identify/);
  assert.deepEqual(getBase("ahead", false, healthy), { result: workflowRevision, fetched: [workflowRevision] });
});

test("stops at runs too old for a rerun, also when log expiry refreshed their date", () => {
  const latest = { ...deployRun, created_at: "2026-11-22T11:50:00Z" };
  const expired = { ...deployRun, id: 9, event: "push", display_title: "Old push", created_at: "2026-08-24T12:00:00Z", updated_at: "2026-11-22T13:00:00Z" };
  const deployment = latestDeployment(path => {
    if (path.includes("/workflows/")) {
      assert.match(path, /&page=1$/);
      return { workflow_runs: [latest, ...Array(99).fill(expired)] };
    }
    assert.match(path, /runs\/10\//);
    return { jobs: healthy };
  });
  assert.equal(deployment.run, 10);
});

test("reuse follows the SSH attempt, including after a reporting-only retry", () => {
  const latest = { ...deployRun, run_attempt: 2 };
  const previous = { ...deployRun, id: 8, updated_at: "2026-11-21T11:00:00Z" };
  const deployment = latestDeployment(path => {
    if (path.includes("workflows/deploy")) return { workflow_runs: [latest, previous] };
    if (path.includes("runs/10/attempts/2")) return { jobs: [] };
    if (path.includes("runs/10/attempts/1")) return { jobs: healthy };
    assert.fail("Older completed run should not need another jobs call: " + path);
  });
  assert.deepEqual(deployment, { sha: base, run: 10, attempt: 1, time: deployRun.updated_at });
  const valid = { id: 9, expired: false, name: `production-deployed-${base}-1`,
    workflow_run: { id: 10, repository_id: 123, head_repository_id: 123 } };
  const select = artifacts => deployedArtifact(path => {
    assert.equal(path, "actions/runs/10/artifacts?per_page=100");
    return { artifacts, total_count: artifacts.length };
  }, deployment, 123);
  const rerun = { ...valid, name: `production-deployed-${base}-2` };
  assert.deepEqual(select([rerun, valid]), { sha: base, run: 10, attempt: 1, artifact: 9 });
  const maps = { ...valid, name: `production-maps-${base}-1`, id: 11 };
  assert.equal(select([valid, maps]).maps, 11);
  assert.equal(select([valid, { ...maps, expired: true }]).maps, undefined);
  assert.equal(select([valid, maps, maps]).maps, undefined);
  for (const artifacts of [[], [rerun], [valid, valid], [{ ...valid, expired: true }],
    [{ ...valid, workflow_run: { ...valid.workflow_run, head_repository_id: 321 } }]]) {
    assert.throws(() => select(artifacts), /No unique/);
  }
});

test("CI-only and docs-only main pushes use the same layers as PRs", () => {
  for (const files of [["README.md"], [".github/workflows/test.yml", "scripts/ci/changed-layers.mjs"]]) {
    const layers = changedLayers(files, "push");
    assert.deepEqual(layers, changedLayers(files, "pull_request"));
    assert.equal(layers.full, false);
    assert.equal(layers.engine, false);
    assert.equal(layers.core, false);
  }
});

test("an absent diff leaves the full release gate selected", () => {
  const layers = changedLayers(null, "push");
  for (const flag of ["full", "web_build", "e2e", "vision", "duel_unit", "core", "effects"]) assert.equal(layers[flag], true, flag);
  assert.deepEqual(layers.engine_diff, []);
});

for (const event of ["push", "full_suite", "schedule", "workflow_dispatch"]) {
  test(`${event} CLI selects all groups without git history or a PR proof`, t => {
    const dir = mkdtempSync(join(tmpdir(), "full-ci-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const output = join(dir, "outputs");
    const result = spawnSync(process.execPath, [new URL("./changed-layers.mjs", import.meta.url).pathname], {
      cwd: dir, env: { ...process.env, EVENT: event, GITHUB_OUTPUT: output, PATH: "/no-vcs-available" }, encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const selected = Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map(line => line.split("=")));
    for (const flag of ["full", "engine", "core", "golden", "web", "effects"]) assert.equal(selected[flag], "true", flag);
    assert.equal(selected.scan, undefined);
    assert.equal(selected.engine_diff, "");
  });
}

test("rerunning a post-deploy job on an older release cannot regress the resolved baseline", () => {
  const older = {
    ...deployRun, id: 10, display_title: `Deploy ${base} (Test success)`,
    created_at: "2026-11-22T12:00:00Z", updated_at: "2026-11-22T15:00:00Z",
  };
  const newer = {
    ...deployRun, id: 11, display_title: `Deploy ${workflowRevision} (Test success)`,
    created_at: "2026-11-22T13:00:00Z", updated_at: "2026-11-22T13:05:00Z",
  };
  const replies = new Map([
    ["actions/workflows/deploy.yml/runs?per_page=100&page=1", { workflow_runs: [older, newer] }],
    ["actions/runs/11/attempts/1/jobs?per_page=100", {
      jobs: [{ name: "Deploy to Production VM", steps: [{ name: "Deploy over SSH", conclusion: "success", completed_at: "2026-11-22T13:04:00Z" }] }],
    }],
    ["actions/runs/10/attempts/1/jobs?per_page=100", {
      jobs: [{ name: "Deploy to Production VM", steps: [{ name: "Deploy over SSH", conclusion: "success", completed_at: "2026-11-22T12:04:00Z" }] }],
    }],
    [`compare/${workflowRevision}...${head}?per_page=1`, { status: "ahead" }],
  ]);
  const fetched = [];
  const resolved = resolveTestedMainBase(path => replies.get(path), head, sha => fetched.push(sha));
  assert.equal(resolved, workflowRevision);
  assert.deepEqual(fetched, [workflowRevision]);
});

test("the Test workflow resolves a deployed baseline and preserves both proofs", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/test.yml", import.meta.url), "utf8");
  assert.match(workflow, /node scripts\/ci\/tested-main-base\.mjs/);
  assert.match(workflow, /node scripts\/ci\/reuse-pr-result\.mjs/);
  assert.match(workflow, /pr-tested-tree-/);
  assert.match(workflow, /name: Build production image/);
  assert.match(workflow, /uses: \.\/\.github\/actions\/reuse-production-image/);
});

test("Full Suite uses successful SSH in this attempt even if retention or Sentry fails", () => {
  const run = { ...deployRun, run_attempt: 2, conclusion: "failure" };
  const time = "2026-11-22T12:00:00Z";
  const jobs = [{ ...healthy[0], steps: [{ ...healthy[0].steps[0], completed_at: time }] }];
  const resolve = result => confirmedDeployment(path => {
    assert.equal(path, "actions/runs/10/attempts/2/jobs?per_page=100");
    return { jobs: result };
  }, run);
  assert.deepEqual(resolve(jobs), { sha: base, time });
  assert.equal(resolve([{ name: "Report healthy release to Sentry" }]), undefined);
  for (const conclusion of ["failure", "skipped", "cancelled"]) {
    assert.equal(resolve([{ ...healthy[0], steps: [{ ...healthy[0].steps[0], conclusion }] }]), undefined);
  }
});

test("an older run retried for rollback takes precedence over a later-created automatic release", () => {
  const auto = { ...deployRun, head_branch: "main", run_attempt: 2 };
  const rollback = { ...auto, id: 9, event: "workflow_dispatch", display_title: "Deploy previous", conclusion: "failure" };
  const jobs = (time, target) => ({ jobs: [{ ...healthy[0], steps: [
    { name: `Validate prepare commit output ${target}`, conclusion: "success" },
    { ...healthy[0].steps[0], completed_at: `2026-11-22T${time}Z` },
  ] }] });
  const replies = new Map([
    ["branches/main", { commit: { sha: base } }],
    ["actions/workflows/deploy.yml/runs?per_page=100&page=1", { workflow_runs: [auto] }],
    ["actions/runs/10/attempts/2/jobs?per_page=100", { jobs: [] }],
    ["actions/runs/10/attempts/1/jobs?per_page=100", jobs("11:00:00", base)],
    ["actions/runs/9/attempts/2/jobs?per_page=100", jobs("11:30:00", head)],
  ]);
  const api = path => path.includes("&status=") ? { workflow_runs: [], total_count: 0 } : replies.get(path);
  assert.equal(releaseIdle(api), true);
  assert.equal(releaseIdle(path => path === "branches/main" ? { commit: { sha: head } } : api(path)), false, "Test to Deploy gap");
  replies.get("actions/workflows/deploy.yml/runs?per_page=100&page=1").workflow_runs.push(...Array(99).fill({
    ...auto, id: 8, updated_at: "2026-11-20T10:00:00Z",
  }));
  replies.set("actions/workflows/deploy.yml/runs?per_page=100&page=2", { workflow_runs: [rollback] });
  assert.equal(productionSha(api), head);
  assert.equal(releaseIdle(api), false);
  replies.set("actions/runs/9/attempts/2/jobs?per_page=100", jobs("10:30:00", head));
  assert.equal(productionSha(api), base, "later reporting on an old deployment cannot change production");
});
