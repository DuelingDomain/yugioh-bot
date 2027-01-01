import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { productionServices } from './production-artifacts.mjs';

const sha = /^[a-f0-9]{40}$/;
const hash = /^[a-f0-9]{64}$/;
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const read = (dir, name) => readFileSync(join(dir, name), 'utf8').trim();

// Only an actual change can use the verified PR prebuild. A missing, stale or
// unverifiable production record is a build, never a search through older runs.
export function candidate(env) {
  const { RUNNER_TEMP: temp, SERVICE: service, INPUTS_HASH: inputs, IMAGE: image } = env;
  if (!productionServices.includes(service) || image !== 'ghcr.io/duelingdomain/yugioh-bot-' + service ||
      !hash.test(inputs)) throw new Error('Invalid service or image inputs');
  const { sha: commit, run, attempt, maps } = JSON.parse(env.DEPLOYMENT);
  const dir = join(temp, 'deployed');
  const [current] = JSON.parse(read(dir, 'confirmed.json'));
  if (!sha.test(commit) || current.commit !== commit || current.attempt !== run + '.' + attempt ||
      !hash.test(current.inputs?.[service]) || !digestPattern.test(current.ids?.[service]) ||
      !digestPattern.test(current.digests?.[service]) || !sha.test(current.revisions?.[service])) {
    throw new Error('Missing confirmed build metadata for this attempt');
  }
  if (current.inputs[service] === inputs) {
    const revision = current.revisions[service];
    if (service === 'web' && current.sentry !== revision) throw new Error('Wrong confirmed web release');
    const digest = current.digests[service];
    if (service !== 'web') return { revision, digest };
    if (!Number.isSafeInteger(maps) || maps < 1) return;
    return { revision, digest, run, artifact: maps };
  }
  if (!env.PREBUILD) return;
  const pr = JSON.parse(env.PREBUILD);
  const artifact = pr.images[service];
  if (!sha.test(pr.revision) || !Number.isSafeInteger(artifact) || artifact < 1) return;
  return { revision: pr.revision, run: pr.run, artifact };
}

export function reuse(env, inspect) {
  const selected = candidate(env);
  if (!selected) return false;
  const { revision } = selected;
  const dir = join(env.RUNNER_TEMP, 'candidate');
  const { SERVICE: service, IMAGE: image, INPUTS_HASH: inputs } = env;
  let { digest } = selected;
  if (!digest) {
    const line = read(dir, service + '.digest');
    digest = line.split(' ')[1];
    if (!digestPattern.test(digest) || line !== service + ' ' + digest ||
        read(dir, service + '.revision') !== service + ' ' + revision ||
        read(dir, service + '.inputs') !== service + ' ' + inputs) return false;
  }

  const ref = image + '@' + digest;
  const config = inspect(ref);
  const labels = config.config?.Labels;
  if (config.os !== 'linux' || config.architecture !== 'arm64' ||
      labels?.['org.opencontainers.image.revision'] !== revision ||
      labels['dev.duelingdomain.inputs'] !== inputs) return false;
  const out = join(env.RUNNER_TEMP, 'reused');
  mkdirSync(out, { recursive: true });
  if (service === 'web') {
    const binding = selected.digest ? join(env.RUNNER_TEMP, 'deployed') : dir;
    const maps = readFileSync(join(dir, 'web-sourcemaps.tar.gz'));
    const checksum = createHash('sha256').update(maps).digest('hex');
    if (!maps.length || labels['dev.duelingdomain.sentry-release'] !== revision ||
        read(dir, 'sentry-release') !== revision ||
        read(binding, 'web-maps.sha256') !== [digest, revision, checksum].join(' ')) return false;
    copyFileSync(join(binding, 'web-maps.sha256'), join(out, 'web-maps.sha256'));
    copyFileSync(join(dir, 'sentry-release'), join(out, 'sentry-release'));
    copyFileSync(join(dir, 'web-sourcemaps.tar.gz'), join(out, 'web-sourcemaps.tar.gz'));
  }
  for (const [key, value] of Object.entries({ digest, revision, inputs })) {
    writeFileSync(join(out, service + '.' + key), service + ' ' + value + '\n');
  }
  appendFileSync(env.GITHUB_STEP_SUMMARY, `Reused ${ref} built from ${revision}\n`);
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_OUTPUT } = process.env;
  const inspect = ref => JSON.parse(execFileSync('docker',
    ['buildx', 'imagetools', 'inspect', '--format', '{{json .Image}}', ref],
    { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] }));
  if (process.argv[2] === 'hint') {
    // A moved tag can at worst cost a build. Never use this result on main.
    let any = false;
    for (const pair of process.env.HASHES.split(' ')) {
      const [service, inputs] = pair.split('=');
      if (!productionServices.includes(service) || !hash.test(inputs)) throw new Error('Invalid build inputs');
      try {
        const config = inspect('ghcr.io/duelingdomain/yugioh-bot-' + service + ':production');
        const labels = config.config?.Labels;
        if (config.os === 'linux' && config.architecture === 'arm64' &&
            sha.test(labels?.['org.opencontainers.image.revision']) && labels['dev.duelingdomain.inputs'] === inputs) continue;
      } catch { /* Prebuild on a missing hint. */ }
      appendFileSync(GITHUB_OUTPUT, service + '=true\n');
      any = true;
    }
    appendFileSync(GITHUB_OUTPUT, 'any=' + any + '\n');
  } else if (process.argv[2] === 'select') {
    const selected = candidate(process.env);
    if (selected?.artifact) appendFileSync(GITHUB_OUTPUT, `run=${selected.run}\nartifact=${selected.artifact}\n`);
    else if (selected) appendFileSync(GITHUB_OUTPUT, 'confirmed=true\n');
  } else {
    if (reuse(process.env, inspect)) appendFileSync(GITHUB_OUTPUT, 'verified=true\n');
    else console.log('Image metadata or maps did not match. Building normally.');
  }
}
