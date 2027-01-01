import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { balanceFiles, runVitestShard, verifyFiles } from "./test-shards.mjs";
import { selectionOutputs } from "./changed-layers.mjs";
import { WEB_FULL_SHARDS, WEB_TIMING_LANE } from "./web-test-plan.mjs";

test("places the longest files first and uses a default for new files", () => {
  assert.deepEqual(balanceFiles(["short", "long", "medium", "new"], 2, {
    short: 1, long: 11, medium: 7,
  }, 5).map(shard => shard.files), [["long", "short"], ["medium", "new"]]);
});

test("preserves a stable plan across inventory orders and accounts for work outside Vitest", () => {
  const expected = [["b", "d"], ["a", "c"]];
  for (const files of [["a", "b", "c", "d"], ["d", "b", "a", "c"]]) {
    assert.deepEqual(balanceFiles(files, 2, {}, 4, [3, 0]).map(shard => shard.files), expected);
  }
});

test("rejects omitted, duplicated and unexpected report files", () => {
  verifyFiles(["b", "a"], ["a", "b"]);
  assert.throws(() => verifyFiles(["a", "b"], ["a"]), /missing: b/);
  assert.throws(() => verifyFiles(["a", "b"], ["a", "b", "b"]), /duplicate: b/);
  assert.throws(() => verifyFiles(["a", "b"], ["a", "c"]), /unexpected: c/);
});

const root = fileURLToPath(new URL("../../", import.meta.url));
test("post-deploy Full Suite still writes timing artifacts for workflow_run", t => {
  const dir = mkdtempSync(join(tmpdir(), "suite-timings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workflow = parse(readFileSync(join(root, ".github/workflows/test.yml"), "utf8"));
  const env = { ...process.env, GITHUB_EVENT_NAME: "workflow_run", GITHUB_REF: "refs/heads/main",
    CI_FULL_SUITE: "true", RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, "outputs") };
  const check = workflow.jobs.changes.steps.find(step => step.id === "timings");
  execFileSync("bash", ["-ec", check.run], { cwd: root, env, stdio: "inherit" });
  assert.equal(readFileSync(env.GITHUB_OUTPUT, "utf8").trim(), "enabled=true");
  execFileSync(process.execPath, ["--input-type=module", "-e",
    'import { saveTimings } from "./scripts/ci/test-shards.mjs"; saveTimings("web", 1, { files: [] });'], { cwd: root, env, stdio: "inherit" });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "test-timings/web-1.json"))), { files: [] });
});

test("web matrix covers the data shards and the full or PR-selected shard list", () => {
  assert.equal(WEB_FULL_SHARDS, 5);
  const { jobs } = parse(readFileSync(join(root, ".github/workflows/test.yml"), "utf8"));
  const { shard } = jobs["unit-web"].strategy.matrix;
  const indices = size => Array.from({ length: size }, (_, index) => index + 1);
  const values = expression => [...expression.matchAll(/'(\[[\d,]+\])'/g)].map(([, json]) => JSON.parse(json));
  assert.deepEqual(values(shard), []);
  assert.match(shard, /needs\.changes\.outputs\.web_shards/);
  assert.deepEqual(values(jobs.changes.outputs.web_shards), [indices(WEB_FULL_SHARDS)]);
  for (const count of [1, 2, 5]) {
    const web = { files: indices(count).map(index => `tests/card-${index}.test.ts`) };
    const output = selectionOutputs({ routes: {}, smoke: {}, typecheck: [], engine_diff: [] }, { web });
    assert.deepEqual(JSON.parse(output.web_shards), indices(Math.min(count, WEB_FULL_SHARDS)));
  }
  assert.match(jobs["unit-web"].name, /strategy\.job-total/);
  const artifact = jobs["unit-web"].steps.find(step => step.name === "Upload web file timings").with;
  const fullName = value => value.replace("${{ strategy.job-total }}", WEB_FULL_SHARDS).replace("${{ matrix.shard }}", 1);
  assert.equal(fullName(artifact.name), `test-timings-${WEB_TIMING_LANE}-1`);
  assert.ok(fullName(artifact.path).endsWith(`/test-timings/${WEB_TIMING_LANE}-1.json`));
});

test("the full web plan covers every file and moves the slowest file off shard one", async () => {
  const { webTestPlan } = await import("./web-test-plan.mjs");
  const { files: timings } = JSON.parse(readFileSync(new URL("./test-timings/web.json", import.meta.url), "utf8"));
  const files = [...Object.keys(timings), "tests/new-web.test.ts"];
  const plan = webTestPlan(files, WEB_FULL_SHARDS, { full: true });
  assert.equal(plan.length, WEB_FULL_SHARDS);
  verifyFiles(files, plan.flatMap(shard => shard.files));
  assert.ok(!plan[0].files.includes("tests/bug-reports-route.test.ts"));
  assert.ok(plan[0].seconds < plan[1].seconds && plan[0].seconds < plan[2].seconds);
});

test("Vitest reports completed files, including files with intentionally skipped cases", async t => {
  const scratch = join(root, ".status");
  mkdirSync(scratch, { recursive: true });
  const directory = mkdtempSync(join(scratch, "test-shards-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = join(directory, "vitest.config.mjs");
  writeFileSync(config, `export default { root: ${JSON.stringify(directory)}, test: { globals: true } };\n`);
  writeFileSync(join(directory, "pass.test.js"), 'test("pass", () => expect(1).toBe(1));\n');
  writeFileSync(join(directory, "skip.test.js"), 'test.skip("skip", () => {});\n');
  const file = name => relative(join(root, "packages/web"), join(directory, name));
  const reports = await runVitestShard("web", [file("pass.test.js"), file("skip.test.js")], [`--config=${config}`]);
  assert.ok(reports.every(({ seconds }) => Number.isFinite(seconds) && seconds >= 0));
  await assert.rejects(runVitestShard("web", [file("pass.test.js"), file("absent.test.js")], [`--config=${config}`]), /missing: .*absent\.test\.js/);
});
