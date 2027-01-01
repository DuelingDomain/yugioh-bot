import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { engineMatrix, PINNED_SHARDS, SURRENDER_FILES } from "./engine-test-plan.mjs";

const workflow = name => parse(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8"));
const testWorkflow = workflow("test");
const { jobs } = testWorkflow;
const runGate = (job, env) => {
  const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", jobs[job].steps[0].run], {
    env: { ...process.env, ...env, GITHUB_STEP_SUMMARY: '/dev/null' }, stdio: 'ignore',
  });
  assert.ifError(result.error);
  return result.status;
};

const areaJobs = {
  web: ['unit-web'], web_build: ['unit-web-build'], vision: ['small-checks'], shared: ['unit-shared'], bot: ['small-checks'],
  ws: ['small-checks'], worker: ['small-checks'], duel_unit: ['unit-duel'], e2e: ['small-checks'],
  ci_scripts: ['ci-scripts'], engine: ['cores', 'engine-shards', 'engine-legacy-shards', 'small-checks'],
  core: ['native', 'engine-differential'],
};
const gateJobs = () => Object.fromEntries(jobs['ci-result'].needs.map(name => [name, {
  result: name === 'changes' ? 'success' : 'skipped', outputs: {},
}]));
const gate = (results, event = 'workflow_dispatch', nightly = event === 'schedule') => runGate('ci-result', { RESULTS: JSON.stringify(results), EVENT: event, NIGHTLY: String(nightly) });

test('CI result accepts intentional skips and rejects failed or cancelled jobs and detection', () => {
  assert.deepEqual([...jobs['ci-result'].needs].sort(), Object.keys(jobs).filter(name => !['ci-result', 'image-prebuild', 'service-image-prebuild', 'duel-prebuild-inputs', 'duel-image-prebuild'].includes(name)).sort());
  assert.equal(jobs['ci-result'].if, 'always()');
  assert.equal(gate(gateJobs()), 0);
  for (const name of jobs['ci-result'].needs) {
    for (const result of ['failure', 'cancelled', '']) {
      const results = gateJobs();
      results[name].result = result;
      assert.notEqual(gate(results), 0, `${name}: ${result}`);
    }
  }
  const results = gateJobs();
  results.changes.result = 'skipped';
  assert.notEqual(gate(results), 0);
});

test('CI result requires every selected group, including all engine suites', () => {
  for (const [area, names] of Object.entries(areaJobs)) {
    const results = gateJobs();
    const outputs = results.changes.outputs;
    outputs[area] = 'true';
    for (const name of names) results[name].result = 'success';
    if (area === 'engine') {
      assert.notEqual(gate(results), 0, `${area} requires a cache lookup`);
      outputs.core_status = 'failure';
      assert.notEqual(gate(results), 0, `${area} rejects a failed cache lookup`);
      outputs.core_status = 'success';
    }
    assert.equal(gate(results), 0, area);
    for (const name of names) {
      results[name].result = 'skipped';
      assert.notEqual(gate(results), 0, name);
      results[name].result = 'success';
    }
  }
});

test('TS engine changes allow skipped core checks; core selection requires both jobs', () => {
  const results = gateJobs();
  results.changes.outputs = { engine: 'true', core: 'false', core_status: 'success' };
  for (const name of areaJobs.engine) results[name].result = 'success';
  assert.equal(gate(results, 'pull_request'), 0);
  results.changes.outputs.core = 'true';
  assert.notEqual(gate(results, 'pull_request'), 0);
  for (const name of areaJobs.core) {
    assert.deepEqual(jobs[name].needs, ['cores', 'changes']);
    assert.match(jobs[name].if, /needs\.changes\.outputs\.core == 'true'/);
    assert.match(jobs[name].if, /needs\.cores\.result == 'success'/);
    results[name].result = 'success';
  }
  assert.equal(gate(results, 'pull_request'), 0);
  assert.match(jobs.changes.outputs.core, /steps\.selection\.outputs\.core \|\| steps\.diff\.outputs\.core/);
  assert.deepEqual(engineMatrix(false), [
    ...Array.from({ length: PINNED_SHARDS }, (_, i) => ({ suite: 'pinned', shard: i + 1, count: PINNED_SHARDS })),
    ...SURRENDER_FILES.map((_, i) => ({ suite: 'surrender', shard: i + 1, count: SURRENDER_FILES.length })),
  ]);
  assert.deepEqual(jobs['engine-differential'].strategy.matrix.shard, [1, 2]);
  assert.equal(jobs['engine-differential'].strategy['fail-fast'], false);
  assert.match(jobs['engine-differential'].steps.at(-1).run, /run-engine-tests\.mjs differential .*matrix\.shard.*\/2/);
});

test('trusted engine pushes require the core bundle, fixed smoke, normal area tests and images', () => {
  const results = gateJobs();
  results.changes.outputs = {
    engine: 'true', core: 'true', core_status: 'success', trusted_engine: 'true', duel_unit: 'true',
  };
  const required = ['cores', 'engine-smoke', 'unit-duel', 'production-bundle', 'production-voice-assets', 'production-images'];
  for (const name of required) {
    assert.ok(results[name], name);
    results[name].result = 'success';
  }
  assert.equal(gate(results, 'push'), 0);
  for (const name of required) {
    results[name].result = 'skipped';
    assert.notEqual(gate(results, 'push'), 0, name);
    results[name].result = 'success';
  }
  assert.notEqual(gate(results, 'full_suite'), 0);
  results.changes.outputs.trusted_engine = 'false';
  assert.notEqual(gate(results, 'push'), 0);
});

test('engine smoke only runs on trusted pushes and uses existing real-core tests', async () => {
  const { areas } = await import('./test-areas.mjs');
  const { duelTestFiles } = await import('./duel-test-files.mjs');
  const trust = jobs.changes.steps.find(step => step.id === 'trust');
  assert.match(trust.if, /github\.event_name == 'push'.*!inputs\.full_suite/);
  for (const name of ['engine-shards', 'engine-legacy-shards', 'engine-differential', 'native']) {
    assert.match(jobs[name].if, /outputs\.trusted_engine != 'true'/, name);
  }
  assert.match(jobs['engine-smoke'].if, /outputs\.trusted_engine == 'true'/);
  assert.equal(jobs['engine-smoke'].env.DUEL_REQUIRE_CORES, '1');
  assert.equal(jobs['engine-smoke'].env.NSEAT_LIVE, '1');
  assert.ok(jobs['engine-smoke'].steps.some(step => step.uses === './.github/actions/restore-engine-bundle'));
  const files = areas.engine.smokeFiles;
  const { engine } = duelTestFiles();
  assert.equal(files.length, 4);
  assert.ok(files.every(file => engine.includes(file)));
});

test('the three core builders verify every target and preserve target cache and bundle paths', () => {
  const job = jobs['core-build'];
  const groups = job.strategy.matrix.include;
  assert.equal(groups.length, 3);
  assert.deepEqual(groups.flatMap(group => Object.values(group)).sort(), [
    'domain', 'legacy-domain', 'multi', 'multi-domain', 'multi-domain-trap',
    'multi-ref', 'multi-ref-domain', 'multi-trap', 'standard',
  ]);
  const targetAction = './.github/actions/build-ci-core-target';
  assert.deepEqual(job.steps.filter(step => step.uses === targetAction).map(step => step.with.target),
    ['first', 'second', 'third'].map(slot => '${{ matrix.' + slot + ' }}'));
  assert.equal(job.steps.filter(step => step.uses === 'actions/setup-node@v4').length, 1);
  const { runs } = parse(readFileSync(new URL('../../.github/actions/build-ci-core-target/action.yml', import.meta.url), 'utf8'));
  for (const action of ['restore', 'save']) {
    const cache = runs.steps.find(step => step.name.endsWith('compiled core') && step.uses === `actions/cache/${action}@v4`);
    assert.deepEqual(cache.with, { path: 'ci-core/${{ inputs.target }}', key: '${{ steps.key.outputs.key }}' });
  }
  const verify = runs.steps.findIndex(step => step.name === 'Verify compiled core hashes');
  assert.match(runs.steps[verify].run, /build-core\.sh .* --verify-only/);
  assert.equal(runs.steps[verify].if, undefined);
  assert.ok(verify < runs.steps.findIndex(step => step.name === 'Save compiled core'));
  const upload = job.steps.find(step => step.uses === 'actions/upload-artifact@v4');
  const download = jobs.cores.steps.find(step => step.name === 'Download all cores');
  assert.equal(upload.with.path, 'ci-core/');
  assert.equal(download.with.path, 'ci-core');
  assert.equal(download.with.pattern, 'core-*');
  assert.equal(download.with['merge-multiple'], true);
});

test('pure known data changes require consumer integration tests and skip web build', () => {
  const results = gateJobs();
  results.changes.outputs = { web_build: 'false', web: 'true', shared: 'true', duel_unit: 'true' };
  for (const name of ['unit-web', 'unit-shared', 'unit-duel']) results[name].result = 'success';
  assert.equal(gate(results, 'pull_request'), 0);
  results['unit-web'].result = 'skipped';
  assert.notEqual(gate(results, 'pull_request'), 0);
  assert.equal(jobs['unit-web-build'].if, "needs.changes.outputs.web_build == 'true'");
  for (const [name, area] of [['unit-web', 'web'], ['unit-shared', 'shared'], ['unit-duel', 'duel_unit']]) {
    const step = jobs[name].steps.find(step => step.env?.CI_TEST_FILES);
    assert.equal(step.env.CI_TEST_FILES, '${{ needs.changes.outputs.' + area + '_files }}');
  }
});

test('slow jobs are required only for their selected inputs; main uses real production builds', () => {
  const docs = gateJobs();
  docs.changes.outputs.docs_only = 'true';
  assert.equal(gate(docs, 'pull_request'), 0);
  // The dry run also waits for the pinned voice inputs, so a PR proves the voice image stage before main builds it.
  for (const [flag, job, needs] of [['effects', 'effect-protocol', 'changes'], ['prod_build', 'production-dry-run', ['changes', 'test-voice-assets']]]) {
    const results = gateJobs();
    results.changes.outputs[flag] = 'true';
    assert.notEqual(gate(results, 'pull_request'), 0, flag);
    results[job].result = 'success';
    assert.equal(gate(results, 'pull_request'), 0, flag);
    assert.deepEqual(jobs[job].needs, needs);
    assert.match(jobs[job].if, new RegExp(`needs\\.changes\\.outputs\\.${flag} == 'true'`));
  }
  const main = gateJobs();
  main.changes.outputs.prod_build = 'true';
  main['production-bundle'].result = main['production-images'].result = 'success';
  assert.notEqual(gate(main, 'push'), 0, 'a main push without prepared voice assets must not pass');
  main['production-voice-assets'].result = 'success';
  assert.equal(gate(main, 'push'), 0);
  const voice = jobs['production-voice-assets'];
  assert.equal(voice.needs, undefined);
  assert.match(voice.if, /github\.event_name == 'push' && github\.ref == 'refs\/heads\/main' && !inputs\.full_suite/);
  assert.match(jobs['test-voice-assets'].if, /needs\.changes\.outputs\.prod_build == 'true'/);
  assert.match(jobs['test-voice-assets'].if, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.equal(voice.with['save-cache'], true);
  assert.equal(jobs['test-voice-assets'].with['save-cache'], undefined);
  for (const job of ['production-bundle', 'production-images']) {
    main[job].result = 'skipped';
    assert.notEqual(gate(main, 'push'), 0, job);
    main[job].result = 'success';
  }
});

test('app groups run only when their area is selected', () => {
  const foldedChecks = { bot: 'BOT', ws: 'WS', worker: 'WORKER', e2e: 'E2E', vision: 'VISION' };
  const small = jobs['small-checks'];
  assert.equal(small.needs, 'changes');
  const ruleCoverage = "needs.changes.outputs.engine == 'true' && needs.changes.outputs.trusted_engine != 'true'";
  assert.deepEqual(small.if.split(/\s+\|\|\s+/).sort(), [
    ...Object.keys(foldedChecks).map(area => `needs.changes.outputs.${area} == 'true'`),
    `(${ruleCoverage})`, "needs.changes.outputs.typecheck != ''",
  ].sort());
  const step = small.steps.find(step => step.run === 'bash scripts/ci/run-small-checks.sh');
  assert.equal(step.if, '${{ !cancelled() }}');
  assert.equal(step.env.CHECK_RULE_COVERAGE, '${{ ' + ruleCoverage + ' }}');
  for (const [area, check] of Object.entries(foldedChecks)) {
    assert.equal(step.env[`CHECK_${check}`], '${{ needs.changes.outputs.' + area + ' }}');
  }
  for (const [area, names] of Object.entries(areaJobs).filter(([area]) => !['engine', 'engine_app', 'core'].includes(area))) {
    for (const name of names) {
      if (name === 'small-checks') continue;
      assert.equal(jobs[name].needs, 'changes', name);
      assert.match(jobs[name].if, new RegExp(`needs\\.changes\\.outputs\\.${area} == 'true'`));
    }
  }
  const protocol = jobs['effect-protocol'].steps;
  assert.equal(protocol.some(step => step.run?.includes('npm run typecheck -- --force')), false);
});

test('the CI helper step runs all suites and fails if any suite fails', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-helper-step-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const calls = join(dir, 'calls');
  const stub = `#!/bin/sh
case "$*" in
  "--test "*) suite=node ;;
  "-B scripts/ci/parallel_emxx_test.py"*) suite=parallel-emxx ;;
  "-B -m unittest discover "*test_deploy_safety.py*) suite=deploy-safety ;;
  *) exit 2 ;;
esac
printf '%s\\n' "$suite" >> "$CALLS"
[ "$FAIL_SUITE" != "$suite" ] || exit 7
`;
  for (const tool of ['node', 'python3']) writeFileSync(join(bin, tool), stub, { mode: 0o755 });
  const step = jobs['ci-scripts'].steps.find(step => step.name === 'Test CI helpers');
  const suites = ['deploy-safety', 'node', 'parallel-emxx'];
  for (const failedSuite of ['', ...suites]) {
    writeFileSync(calls, '');
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', step.run], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CALLS: calls, FAIL_SUITE: failedSuite },
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.ifError(result.error);
    assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n').sort(), suites, failedSuite);
    assert.equal(result.status, failedSuite ? 1 : 0, result.stderr || failedSuite);
  }
});

test('unselected engine matrices do not gate a PR, and selected files reach the existing runners', () => {
  const results = gateJobs();
  results.changes.outputs = { engine: 'false', core: 'false', typecheck: '["shared","web"]' };
  assert.notEqual(gate(results, 'pull_request'), 0);
  results['small-checks'].result = 'success';
  assert.equal(gate(results, 'pull_request'), 0);
  assert.equal(jobs['engine-app'], undefined);
  const steps = jobs.changes.steps;
  assert.ok(steps.findIndex(step => step.id === 'selection') < steps.findIndex(step => step.id === 'wrapper'));
  assert.match(steps.find(step => step.id === 'wrapper').if, /steps\.selection\.outputs\.engine/);
  for (const [name, run] of [['engine-shards', 'matrix.suite'], ['engine-legacy-shards', 'legacy']]) {
    const job = jobs[name];
    const step = job.steps.find(step => step.run?.includes('run-engine-tests.mjs') && step.run.includes(run));
    assert.equal(step.env.CI_TEST_FILES, '${{ needs.changes.outputs.engine_files }}');
    assert.equal(job.env.DUEL_REQUIRE_CORES, '1');
  }
  const webEngine = jobs['engine-shards'].steps.find(step => step.run?.includes('run-engine-tests.mjs web'));
  assert.equal(webEngine.env.CI_TEST_FILES, '${{ needs.changes.outputs.engine_web_files }}');
  assert.match(webEngine.if, /matrix\.suite != 'surrender' && matrix\.shard == 1/);
});

test('nightly runs every selected suite and requires fuzz; scheduled/manual Test cannot deploy', () => {
  for (const names of Object.values(areaJobs)) for (const name of names) assert.doesNotMatch(jobs[name].if, /!= 'schedule'/);
  for (const id of ['wrapper', 'key', 'emsdk', 'bundle']) {
    assert.doesNotMatch(jobs.changes.steps.find(step => step.id === id).if, /!= 'schedule'/);
  }
  const results = gateJobs();
  assert.notEqual(gate(results, 'schedule'), 0);
  results['nduel-nightly'].result = 'success';
  assert.equal(gate(results, 'schedule'), 0);
  assert.notEqual(gate(gateJobs(), 'workflow_dispatch', true), 0);
  const report = jobs['ci-result'].steps.find(step => step.name === 'Report nightly failure');
  assert.equal(report.if, "failure() && github.event_name == 'schedule'");
  assert.deepEqual(jobs['production-images'].needs, ['changes', 'production-bundle', 'production-voice-assets']);
  assert.equal(jobs['production-images'].strategy['max-parallel'], undefined);
});

test('production builds only run on main pushes and cannot deploy', () => {
  for (const name of ['production-bundle', 'production-images']) {
    const job = jobs[name];
    assert.match(job.if, /github.event_name == 'push'/);
    assert.match(job.if, /github.ref == 'refs\/heads\/main'/);
    assert.doesNotMatch(JSON.stringify(job), /VM_|ssh|deploy-production/);
  }
  assert.equal(jobs['production-bundle'].steps.find(step => step.name === 'Upload production image bundle').with.overwrite, true);
  assert.equal(jobs['production-images'].permissions.packages, 'write');
  assert.equal(jobs['production-images'].strategy.matrix.include.length, 5);
});

test('PR image prebuild is non-blocking, same-repo only and skipped for docs and test-only changes', () => {
  const job = jobs['image-prebuild'];
  assert.equal(job['continue-on-error'], true);
  assert.deepEqual(job.needs, ['changes', 'test-voice-assets']);
  assert.match(job.if, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.match(job.if, /docs_only != 'true'/);
  const build = job.steps.find(step => step.name === 'Build production image');
  assert.equal(build.with.service, 'web');
  assert.equal(build.with['artifact-suffix'], '-${{ github.run_attempt }}');
  // PR builds never write the shared main caches.
  assert.equal(build.with['write-caches'], 'false');
  assert.equal(build.if, "steps.compare.outputs.any == 'true'");
  assert.equal(job.steps.some(step => step.id === 'existing'), false);
  assert.equal(job.steps.find(step => step.id === 'inputs').env.IMAGE_SALT_EXTRA, 'target:web');
  assert.doesNotMatch(JSON.stringify(job), /VM_|ssh|deploy-production/);
  // Main reuses the prebuilt image only through the checked reuse action, and every build step is gated on it.
  const main = jobs['production-images'].steps;
  assert.equal(main.find(step => step.id === 'inputs').env.IMAGE_SALT_EXTRA, 'target:${{ matrix.target }}');
  assert.equal(main.find(step => step.id === 'reuse').uses, './.github/actions/reuse-production-image');
  const reuse = main.find(step => step.id === 'reuse');
  assert.equal(reuse['continue-on-error'], true);
  assert.match(reuse.if, /needs.changes.outputs.deployment != ''/);
  for (const name of ['Build production image', 'Download pinned voice inputs for web', 'Unpack voice image inputs']) {
    assert.match(main.find(step => step.name === name).if, /steps.reuse.outcome != 'success' \|\| steps.reuse.outputs.reused != 'true'/);
  }
  for (const step of [build, main.find(step => step.name === 'Build production image')]) {
    assert.equal(step.with['skip-web-typecheck'], '${{ needs.changes.outputs.web_build }}');
  }
});

test('small PR images share a builder and preserve each main image input hash', () => {
  const job = jobs['service-image-prebuild'];
  assert.equal(job.if, jobs['image-prebuild'].if);
  assert.equal(job['runs-on'], jobs['image-prebuild']['runs-on']);
  assert.equal(job['continue-on-error'], true);
  assert.equal(job.steps.filter(step => step.uses?.startsWith('docker/setup-buildx-action@')).length, 1);
  assert.equal(job.steps.filter(step => step.uses?.startsWith('docker/login-action@')).length, 1);
  const builds = job.steps.filter(step => step.uses === './.github/actions/build-production-image');
  assert.deepEqual(builds.map(step => step.with.service), ['ws', 'worker', 'bot']);
  for (const { with: inputs, env } of builds) {
    const { service } = inputs;
    const mainEntry = jobs['production-images'].strategy.matrix.include.find(entry => entry.service === service);
    assert.equal(inputs.target, mainEntry.target);
    assert.equal(inputs.builder, '${{ steps.builder.outputs.name }}');
    assert.equal(inputs['inputs-hash'], '${{ steps.' + service + '.outputs.hash }}');
    assert.equal(inputs['write-caches'], 'false');
    assert.equal(inputs['artifact-suffix'], '-${{ github.run_attempt }}');
    assert.equal(env.IMAGE, 'ghcr.io/duelingdomain/yugioh-bot-' + service);
    const hash = job.steps.find(step => step.id === service);
    assert.equal(hash.run, 'node scripts/ci/image-inputs.mjs');
    assert.deepEqual(hash.env, { IMAGE_SERVICE: service, IMAGE_SALT_EXTRA: 'target:' + mainEntry.target });
  }
});

test('duel prebuild uses the production bundle and hash path outside CI result', () => {
  const main = jobs['production-images'];
  const [duel] = main.strategy.matrix.include.filter(entry => entry.service === 'duel');
  const inputs = jobs['duel-prebuild-inputs'];
  const prebuild = jobs['duel-image-prebuild'];
  for (const job of [inputs, prebuild]) {
    assert.equal(job['continue-on-error'], true);
    assert.doesNotMatch(JSON.stringify(job), /VM_|ssh|deploy-production/);
  }
  assert.match(inputs.if, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.equal(inputs['runs-on'], jobs['production-bundle']['runs-on']);
  const prepare = inputs.steps.find(step => step.uses === './.github/actions/prepare-production-bundle');
  assert.equal(prepare.with['save-cache'], 'false');
  const hash = inputs.steps.find(step => step.id === 'inputs');
  const mainHash = main.steps.find(step => step.id === 'inputs');
  assert.equal(hash.run, mainHash.run);
  assert.equal(hash.env.IMAGE_SALT_EXTRA, `target:${duel.target}`);
  assert.equal(hash.env.IMAGE_BUNDLE, inputs.steps.find(step => step.id === 'upload').with.path);
  assert.deepEqual(prebuild.needs, ['duel-prebuild-inputs']);
  assert.equal(prebuild.if, "needs.duel-prebuild-inputs.outputs.artifact != ''");
  assert.equal(prebuild['runs-on'], main['runs-on']);
  const build = prebuild.steps.find(step => step.uses === './.github/actions/build-production-image');
  assert.deepEqual(build.with, {
    ...duel,
    'bundle-artifact': '${{ needs.duel-prebuild-inputs.outputs.artifact }}',
    'inputs-hash': '${{ needs.duel-prebuild-inputs.outputs.hash }}',
    'artifact-suffix': '-${{ github.run_attempt }}',
    'write-caches': 'false',
  });
});

test('duel prebuild skips the ARM64 runner only for matching main image inputs', t => {
  const dir = mkdtempSync(join(tmpdir(), 'duel-prebuild-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, 'output');
  const commit = 'a'.repeat(40);
  const hash = 'b'.repeat(64);
  const inputs = jobs['duel-prebuild-inputs'];
  const compare = inputs.steps.find(step => step.id === 'compare');
  assert.equal(inputs.steps.find(step => step.id === 'upload').if, "steps.compare.outputs.any == 'true'");
  writeFileSync(join(dir, 'docker'), '#!/bin/sh\ntest "${6##*:}" = production && test -n "$MAIN_IMAGE" && printf "%s\\n" "$MAIN_IMAGE"\n', { mode: 0o755 });
  const image = (inputsHash, revision = commit, architecture = 'arm64') => JSON.stringify({
    os: 'linux', architecture, config: { Labels: { 'org.opencontainers.image.revision': revision, 'dev.duelingdomain.inputs': inputsHash } },
  });
  for (const [mainImage, build] of [
    [image(hash), false], [image('c'.repeat(64)), true], [image(hash, 'invalid'), true],
    [image(hash, commit, 'amd64'), true], ['', true],
  ]) {
    const expected = build ? 'duel=true\nany=true\n' : 'any=false\n';
    writeFileSync(output, '');
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', compare.run], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_OUTPUT: output, HASHES: 'duel=' + hash, MAIN_IMAGE: mainImage },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(output, 'utf8'), expected, mainImage);
  }
});

test('automatic releases consume bundle and digests from the exact triggering Test run', () => {
  const deploy = parse(readFileSync(new URL('../../.github/workflows/deploy.yml', import.meta.url), 'utf8'));
  const artifacts = deploy.jobs.deploy.steps.find(step => step.name === 'Download tested production artifacts');
  assert.match(artifacts.if, /github.event_name == 'workflow_run'/);
  assert.equal(artifacts.with['run-id'], '${{ github.event.workflow_run.id }}');
  assert.equal(artifacts.with['github-token'], '${{ github.token }}');
  assert.equal(artifacts.with['artifact-ids'], '${{ needs.prepare.outputs.bundle_artifact_id }},${{ needs.prepare.outputs.image_artifact_ids }}');
  assert.equal(deploy.jobs.prepare.outputs.bundle_artifact_id, '${{ steps.tested-artifacts.outputs.bundle_id }}');
  assert.ok(!deploy.jobs.prepare.steps.some(step => step.with?.['run-id']));
  const resolve = deploy.jobs.prepare.steps.find(step => step.id === 'tested-artifacts');
  assert.equal(resolve.env.TEST_RUN_ATTEMPT, '${{ github.event.workflow_run.run_attempt }}');
  assert.match(deploy.jobs.build.if, /github.event_name == 'workflow_dispatch'/);
  assert.match(deploy.jobs.deploy.if, /needs.build.result == 'skipped'/);
  assert.match(deploy.jobs.deploy.if, /github.event.workflow_run.conclusion == 'success'/);
});


test('manual releases load build actions from the workflow revision for older refs', () => {
  const deploy = parse(readFileSync(new URL('../../.github/workflows/deploy.yml', import.meta.url), 'utf8'));
  for (const name of ['prepare', 'build']) {
    const steps = deploy.jobs[name].steps;
    const controls = steps.findIndex(step => step.name === 'Checkout release build controls');
    const action = steps.findIndex(step => step.uses?.startsWith('./.release-controls/.github/actions/'));
    assert.ok(controls >= 0 && controls < action);
    assert.equal(steps[controls].with.ref, '${{ github.workflow_sha }}');
    assert.equal(steps[controls].with['persist-credentials'], false);
  }
});

test('engine bundle cache ignores unrelated dependencies but retains the actual npm wrapper pin', t => {
  const steps = jobs.changes.steps;
  const key = steps.find(step => step.name === 'Compute bundle cache key').run;
  for (const file of ['package-lock.json', 'packages/shared/package.json', 'packages/shared/tsconfig*.json', 'tsconfig.json']) assert.ok(!key.includes(`'${file}'`), file);
  for (const file of ['packages/duel-server/domain-core/pins.json', 'packages/duel-server/domain-core/expected-sha256.txt', 'patches/ocgcore-wasm+0.1.2.patch', 'packages/duel-server/src/card-script-source.ts']) assert.ok(key.includes(`'${file}'`), file);
  assert.match(key, /steps.wrapper.outputs.hash/);
  const dir = mkdtempSync(join(tmpdir(), 'engine-wrapper-key-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (integrity, other = 'unrelated-v1') => {
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ packages: {
      'node_modules/ocgcore-wasm': { integrity }, 'node_modules/next': { integrity: other },
    } }));
    writeFileSync(join(dir, 'output'), '');
    const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', steps.find(step => step.id === 'wrapper').run], {
      cwd: dir, env: { ...process.env, GITHUB_OUTPUT: join(dir, 'output') }, stdio: 'ignore',
    });
    assert.ifError(result.error);
    return { status: result.status, key: readFileSync(join(dir, 'output'), 'utf8') };
  };
  assert.deepEqual(run('sha512-wrapper-v1'), run('sha512-wrapper-v1', 'unrelated-v2'));
  assert.notEqual(run('sha512-wrapper-v1').key, run('sha512-wrapper-v2').key);
  assert.equal(run(undefined).status, 1);
});

test('selected engine jobs retain the Table row partitions and use the shared file selector', async () => {
  const { pinnedPlan, TABLE_FILE } = await import('./engine-test-plan.mjs');
  const files = ['tests/host.test.ts', TABLE_FILE];
  const shardPlan = pinnedPlan(files);
  assert.equal(shardPlan.length, PINNED_SHARDS);
  assert.ok(shardPlan.every(shard => shard.files.includes(TABLE_FILE)));
  assert.equal(shardPlan.flatMap(shard => shard.files).filter(file => file === 'tests/host.test.ts').length, 1);
  assert.equal(jobs['engine-shards'].strategy.matrix.include, '${{ fromJSON(needs.changes.outputs.engine_matrix) }}');
  assert.equal(jobs.changes.outputs.engine_files, '${{ steps.selection.outputs.engine_files }}');
  const selector = jobs.changes.steps.find(step => step.id === 'selection');
  assert.equal(selector.if, "steps.diff.outputs.scan == 'true' && steps.proof.outputs.reused != 'true'");
  assert.equal(selector.env.BASELINE, '${{ steps.baseline.outputs.base }}');
});

test('identical tree proofs still cover trusted non-engine pushes and require production artifacts', () => {
  const { outputs, steps } = jobs.changes;
  for (const key of [...Object.keys(areaJobs), 'effect_types', 'effects', 'effect_smoke', 'typecheck']) {
    assert.match(outputs[key], /steps\.proof\.outputs\.reused != 'true'/, key);
  }
  const proof = steps.find(step => step.id === 'proof');
  assert.match(proof.if, /steps\.trust\.outputs\.trusted == 'true'/);
  assert.match(proof.if, /steps\.diff\.outputs\.engine == 'false'/);
  assert.match(steps.find(step => step.id === 'wrapper').if, /steps\.proof\.outputs\.reused != 'true'/);
  const upload = jobs['ci-result'].steps.find(step => step.name === 'Upload tested tree proof');
  assert.match(upload.with.name, /^pr-tested-tree-/);
  const results = gateJobs();
  assert.notEqual(gate(results, 'push'), 0);
  for (const name of ['production-bundle', 'production-voice-assets', 'production-images']) results[name].result = 'success';
  assert.equal(gate(results, 'push'), 0);
});

test('main Test keeps pending pushes across older reruns and only ordinary PRs cancel', () => {
  const concurrency = testWorkflow.concurrency;
  assert.match(concurrency.group, /github.run_attempt == '1' && 'main-release' \|\| format\('main-rerun-/);
  assert.equal(concurrency.queue, undefined);
  assert.match(concurrency['cancel-in-progress'], /github.event_name == 'pull_request'/);
  assert.doesNotMatch(concurrency['cancel-in-progress'], /push/);
  assert.match(concurrency.group, /inputs.full_suite && format\('call-\{0\}', github.run_id\)/);
  assert.equal(workflow('deploy').concurrency.queue, 'max');
});

test('card merges serialize across branches and wait without exposing the merge token', () => {
  const card = workflow('card-data-automerge');
  const job = card.jobs.merge;
  assert.equal(card.permissions.actions, 'read');
  assert.deepEqual(job.concurrency, { group: 'card-data-automerge', 'cancel-in-progress': false, queue: 'max' });
  assert.match(job.steps.at(-2).run, /release-idle.mjs wait/);
  assert.equal(job.steps.at(-2).env.GH_TOKEN, '${{ github.token }}');
  assert.equal(job.steps.at(-1).env.GH_TOKEN, '${{ secrets.ENGINE_DATA_PR_TOKEN }}');
});

test('Full Suite checks out only the confirmed Deploy attempt target and cannot publish or trigger Deploy', () => {
  const full = workflow("full-suite");
  assert.deepEqual(full.on, { workflow_run: { workflows: ['Deploy'], types: ['completed'], branches: ['main'] } });
  assert.equal(full.concurrency, undefined);
  assert.equal(workflow('deploy').jobs.deploy.steps[0].name, 'Validate prepare commit output ${{ needs.prepare.outputs.commit }}');
  const release = full.jobs.release;
  assert.doesNotMatch(JSON.stringify(release), /conclusion == 'success'|head_sha/);
  assert.match(release.steps.find(step => step.id === 'target').run, /release-idle.mjs target/);
  assert.equal(release.steps.at(-1)['continue-on-error'], true);
  assert.equal(full.jobs.suites.with.ref, '${{ needs.release.outputs.commit }}');
  assert.match(full.jobs.suites.if, /commit != ''/);
  assert.equal(testWorkflow.on.workflow_call.inputs.ref.type, 'string');
  const ref = '${{ inputs.ref || github.sha }}';
  for (const [name, job] of Object.entries(jobs)) {
    if (['production-bundle', 'nduel-nightly'].includes(name)) continue;
    for (const checkout of job.steps?.filter(step => step.name === 'Checkout') ?? []) {
      assert.equal(checkout.with.ref, '${{ inputs.ref }}', name);
    }
  }
  assert.equal(jobs['test-voice-assets'].with.ref, ref);
  assert.equal(jobs['production-dry-run'].env.DEPLOY_COMMIT, ref);
  assert.match(testWorkflow.env.CI_FULL_SUITE, /inputs.full_suite/);
  assert.deepEqual(testWorkflow.on.schedule, [{ cron: '17 3 * * *' }]);
  assert.equal(full.jobs.suites.uses, './.github/workflows/test.yml');
  assert.equal(full.jobs.suites.with.full_suite, true);
  assert.equal(testWorkflow.on.workflow_call.inputs.full_suite.type, 'boolean');
  const diff = jobs.changes.steps.find(step => step.id === 'diff');
  assert.match(diff.env.EVENT, /inputs\.full_suite && 'full_suite'/);
  const result = jobs['ci-result'].steps[0];
  assert.equal(result.env.EVENT, diff.env.EVENT);
  for (const name of ['production-bundle', 'production-images']) assert.match(jobs[name].if, /!inputs\.full_suite/);
  assert.match(jobs.native.steps.find(step => step.name.startsWith('nduel golden')).if, /outputs\.golden == 'true'/);
  assert.deepEqual(workflow("deploy").on.workflow_run.workflows, ['Test']);
  const results = gateJobs();
  results.changes.outputs.prod_build = 'true';
  assert.notEqual(gate(results, 'full_suite'), 0);
  results['production-dry-run'].result = 'success';
  assert.equal(gate(results, 'full_suite'), 0);
});

test('Full Suite creates one labeled red issue, updates it, and closes it only for the current deployment', async () => {
  const report = workflow("full-suite").jobs.report;
  assert.equal(report.permissions.issues, 'write');
  assert.match(report.if, /!cancelled\(\)/);
  assert.equal(report.concurrency.queue, 'max');
  assert.match(report.steps.at(-2).run, /release-idle.mjs current/);
  assert.equal(report.steps.at(-1).env.TESTED_SHA, '${{ needs.release.outputs.commit }}');
  const { script } = report.steps.at(-1).with;
  const execute = new (Object.getPrototypeOf(async function () {}).constructor)('github', 'context', 'process', script);
  const sha = 'a'.repeat(40);
  const label = 'ci-full-suite-red';
  const runUrl = 'https://github.com/owner/repo/actions/runs/123';
  const context = { sha: 'c'.repeat(40), runId: 123, serverUrl: 'https://github.com', repo: { owner: 'owner', repo: 'repo' } };
  const run = async (result, open = [], production = sha) => {
    const changes = [];
    const github = {
      paginate: (method, options) => method(options),
      rest: {
        actions: { listJobsForWorkflowRun: async ({ run_id }) => {
          assert.equal(run_id, context.runId);
          return [{ name: 'Engine tests (1/8)', conclusion: 'failure', html_url: `${runUrl}/job/5` },
            { name: 'Web unit tests', conclusion: 'success' }];
        } },
        issues: {
          listForRepo: async options => {
            assert.equal(options.labels, label);
            assert.equal(options.state, 'open');
            return open;
          },
          getLabel: async () => { throw Object.assign(new Error('Missing label'), { status: 404 }); },
          createLabel: async data => changes.push(['label', data]),
          create: async data => changes.push(['create', data]),
          update: async data => changes.push(['update', data]),
        },
      },
    };
    await execute(github, context, { env: { FULL_SUITE_RESULT: result, TESTED_SHA: sha, PRODUCTION_SHA: production } });
    return changes;
  };
  const created = await run('failure', [{ pull_request: {} }]);
  assert.deepEqual(created.map(([action]) => action), ['label', 'create']);
  const data = created[1][1];
  assert.deepEqual(data.labels, [label]);
  assert.match(data.title, new RegExp(sha.slice(0, 9)));
  assert.ok(data.body.includes(runUrl));
  assert.ok(data.body.includes('Engine tests (1/8)'));
  assert.ok(!data.body.includes('Web unit tests'));
  assert.match(data.body, /rollback=true.*force=false/);

  const issue = { number: 14, body: data.body };
  const updated = await run('failure', [issue]);
  assert.deepEqual(updated.map(([action]) => action), ['update']);
  assert.equal(updated[0][1].issue_number, issue.number);
  const green = await run('success', [issue]);
  assert.deepEqual(green.map(([action]) => action), ['update']);
  assert.equal(green[0][1].state, 'closed');
  assert.match(green[0][1].body, /passed on main/);
  assert.deepEqual(await run('success'), []);
  for (const result of ['success', 'failure']) assert.deepEqual(await run(result, [issue], 'b'.repeat(40)), []);
});

test("every docker run/exec in the stdin deploy script reads /dev/null", () => {
  // The VM script arrives on stdin (sh -s). A docker run or exec that keeps stdin eats the rest of the script.
  const text = readFileSync(new URL('../../.github/workflows/deploy.yml', import.meta.url), 'utf8');
  const script = text.slice(text.indexOf("sh -s\" <<'REMOTE'"), text.indexOf("\n          REMOTE\n"));
  assert.ok(script.length > 1000);
  const lines = script.split('\n');
  lines.forEach((line, i) => {
    if (!/docker (compose\b[^#]*\b(run|exec)\b|run |exec )/.test(line) || /^\s*#/.test(line)) return;
    let end = i;
    if (/ -e '\s*$/.test(line)) { end = i + 1; while (!/^\s*'/.test(lines[end])) end++; }
    assert.match(lines[end], /<\s*\/dev\/null/, `stdin not closed for: ${line.trim()}`);
  });
});

test('PR runs keep the merge ref parent for type-only edits, and a reused web image finds its maps', () => {
  // A depth-1 PR checkout has no HEAD^1 for comparing runtime statements.
  const checkout = jobs.changes.steps.find(step => step.name === 'Checkout');
  assert.match(checkout.with['fetch-depth'], /'pull_request' && '2'/);
  const action = parse(readFileSync(new URL('../../.github/actions/reuse-production-image/action.yml', import.meta.url), 'utf8'));
  const downloads = action.runs.steps.filter(step => step.uses?.startsWith('actions/download-artifact@'));
  assert.equal(downloads.length, 2);
  for (const step of downloads) {
    assert.equal(step.with['merge-multiple'], true);
    assert.ok(step.with['artifact-ids'] && step.with['run-id']);
  }
  assert.match(action.outputs.reused.value, /steps.upload.outcome == 'success'/);
  assert.doesNotMatch(JSON.stringify(action), /buildx build|--label|inputs-\$|docker\/setup-buildx/);
});

test('main keeps the required typecheck while the production image covers Next build', () => {
  const web = jobs['unit-web-build'];
  assert.equal(web.steps.find(s => s.name === 'Typecheck web').if, undefined);
  assert.equal(web.steps.find(s => s.name.startsWith('Build web with')).if, "github.event_name != 'push' || inputs.full_suite");
  const action = parse(readFileSync('.github/actions/build-production-image/action.yml', 'utf8'));
  assert.equal(action.inputs['skip-web-typecheck'].default, 'false');
  const builds = action.runs.steps.filter(step => ['web-sourcemaps', '${{ inputs.target }}'].includes(step.with?.target));
  assert.equal(builds.length, 2);
  assert.equal(builds[0].with['build-args'], builds[1].with['build-args']);
  assert.match(builds[0].with['build-args'], /SKIP_NEXT_TYPECHECK=.*inputs.skip-web-typecheck/);
  assert.match(builds[0].with.labels, /dev.duelingdomain.sentry-release=.*env.DEPLOY_COMMIT/);
  assert.doesNotMatch(JSON.stringify(action), /nextcache|:inputs-/);
  const deploy = workflow('deploy').jobs;
  const maps = deploy.deploy.steps.find(s => s.id === 'maps');
  const record = deploy.deploy.steps.find(s => s.id === 'record');
  assert.doesNotMatch(record.with.path, /web-sourcemaps/);
  assert.match(record.with.path, /web-maps.sha256/);
  assert.match(maps.with.path, /web-sourcemaps/);
  assert.equal(maps.with['retention-days'], record.with['retention-days']);
  assert.match(deploy['report-release'].steps.find(s => s.name.startsWith('Download healthy')).with.name, /^production-maps-/);
});
