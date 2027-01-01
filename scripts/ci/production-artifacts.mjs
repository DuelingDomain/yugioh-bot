import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const productionServices = ['duel', 'web', 'bot', 'worker', 'ws'];

// Artifact IDs are immutable. Names include the producer attempt so a queued
// Deploy cannot accidentally use a newer, still-unverified rerun's images.
export function selectProductionArtifacts(artifacts, commit, verifiedAttempt) {
  const attempt = Number(verifiedAttempt);
  if (!/^[0-9a-f]{40}$/.test(commit) || !Number.isSafeInteger(attempt) || attempt < 1) {
    throw new Error('Invalid verified production commit or Test attempt.');
  }
  const find = prefix => {
    const matches = artifacts.filter(a => a.name === `${prefix}-${commit}-${attempt}`);
    const [artifact] = matches;
    if (matches.length !== 1 || artifact.expired !== false || !Number.isSafeInteger(artifact.id) || artifact.id < 1) {
      throw new Error(`Missing or ambiguous ${prefix} for verified Test attempt ${attempt}.`);
    }
    return artifact.id;
  };
  return { bundle: find('production-bundle-v2'), images: productionServices.map(service => find(`production-image-${service}`)) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const run = process.env.TEST_RUN_ID;
  if (!/^[1-9][0-9]*$/.test(run ?? '')) throw new Error('Invalid Test run ID.');
  const pages = JSON.parse(execFileSync('gh', ['api', '--paginate', '--slurp',
    `repos/${process.env.GITHUB_REPOSITORY}/actions/runs/${run}/artifacts?per_page=100`], { encoding: 'utf8' }));
  const selected = selectProductionArtifacts(pages.flatMap(page => page.artifacts), process.env.DEPLOY_COMMIT, process.env.TEST_RUN_ATTEMPT);
  appendFileSync(process.env.GITHUB_OUTPUT, `bundle_id=${selected.bundle}\nimage_ids=${selected.images.join(',')}\n`);
  console.log(`Verified Test ${run}, attempt ${process.env.TEST_RUN_ATTEMPT}: bundle ${selected.bundle}, images ${selected.images.join(',')}`);
}
