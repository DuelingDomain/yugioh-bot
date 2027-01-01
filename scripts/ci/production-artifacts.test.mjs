import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { selectProductionArtifacts } from './production-artifacts.mjs';
const commit = 'a'.repeat(40);
const names = ['production-bundle-v2', ...['duel', 'web', 'bot', 'worker', 'ws'].map(service => `production-image-${service}`)];
const artifacts = (attempt, offset = 0) => names.map((name, i) => ({ id: offset + i + 1, name: `${name}-${commit}-${attempt}`, expired: false }));

test('a queued successful attempt cannot consume images or bundle from a newer attempt', () => {
  const result = selectProductionArtifacts([...artifacts(1), ...artifacts(2, 10)], commit, 1);
  assert.equal(result.bundle, 1);
  assert.deepEqual(result.images, [2, 3, 4, 5, 6]);
});
test('a missing, expired or duplicated web artifact cannot borrow from the first complete attempt', () => {
  const current = artifacts(2, 10);
  const web = current[2];
  for (const replacement of [[], [{ ...web, expired: true }], [web, web]]) {
    const values = [...artifacts(1), ...current.filter(a => a !== web), ...replacement];
    assert.throws(() => selectProductionArtifacts(values, commit, 2), /production-image-web/);
  }
  assert.throws(() => selectProductionArtifacts(artifacts(1), commit, 2), /production-bundle/);
  assert.deepEqual(selectProductionArtifacts([...artifacts(1), ...current], commit, 2),
    { bundle: 11, images: [12, 13, 14, 15, 16] });
});
test('missing, expired, other-commit and newer-only artifacts fail closed', () => {
  for (const values of [[], artifacts(1).slice(1), artifacts(2), artifacts(1).map(a => ({ ...a, expired: true })), artifacts(1).map(a => ({ ...a, name: a.name.replace(commit, 'b'.repeat(40)) }))]) {
    assert.throws(() => selectProductionArtifacts(values, commit, 1), /Missing/);
  }
  const legacy = artifacts(1);
  legacy[0].name = legacy[0].name.replace('-v2', '');
  assert.throws(() => selectProductionArtifacts(legacy, commit, 1), /production-bundle-v2/);
  for (const attempt of [0, -1, NaN, 'bad']) assert.throws(() => selectProductionArtifacts(artifacts(1), commit, attempt), /Invalid/);
  assert.throws(() => selectProductionArtifacts(artifacts(1), 'bad', 1), /Invalid/);
});

test('failed selection sends every image and the bundle through the build path', () => {
  const { prepare, build, deploy, 'voice-assets': voice } = parse(readFileSync('.github/workflows/deploy.yml', 'utf8')).jobs;
  assert.equal(prepare.steps.find(s => s.id === 'tested-artifacts')['continue-on-error'], true);
  for (const job of [voice, build]) assert.match(job.if, /bundle_artifact_id == ''/);
  assert.match(prepare.steps.find(s => s.uses?.endsWith('prepare-production-bundle')).if,
    /tested-artifacts.outcome != 'success'/);
  assert.match(deploy.steps.find(s => s.name === 'Download tested production artifacts').if,
    /bundle_artifact_id != ''/);
  assert.match(deploy.steps.find(s => s.name === 'Download runtime image digests').with.pattern, /github.run_attempt/);
});
