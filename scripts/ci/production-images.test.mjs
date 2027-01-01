import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const script = new URL('../deployment/production-images.sh', import.meta.url).pathname;
const sha = 'a'.repeat(40);
const digest = `sha256:${'b'.repeat(64)}`;
const registry = 'ghcr.io/duelingdomain/yugioh-bot';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'production-images-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const refs = join(dir, 'image-digests');
  writeFileSync(refs, ['duel', 'web', 'worker', 'ws', 'bot'].map(service => `${service} ${digest}\n`).join(''));
  const log = join(dir, 'commands');
  writeFileSync(log, '');
  const df = join(dir, 'df');
  writeFileSync(df, '#!/bin/sh\nprintf "Filesystem 1024-blocks Used Available Capacity Mounted on\\nroot 10000000 1 %s 1%% /fake\\n" "${TEST_FREE_KIB:-7000000}"\n');
  chmodSync(df, 0o755);
  const docker = join(dir, 'docker');
  writeFileSync(docker, `#!/bin/sh
printf '%s\\n' "$*" >> "$TEST_LOG"
case "$1 $2" in
  'pull '*) [ "$3" != "\${TEST_FAIL_IMAGE:-}" ] ;;
  'info '*) printf '%s\\n' /fake/docker ;;
  'image inspect')
    case "$*" in
      *'.Id'*)
        case "$5" in
          yugioh-bot-*:latest) printf '%s\\n' "\${TEST_LATEST_ID:-latest-id}" ;;
          yugioh-bot-*:prev) printf '%s\\n' "\${TEST_PREVIOUS_ID:-previous-id}" ;;
          *ghcr.io*) printf '%s\\n' "\${TEST_SHA_ID:-old-id}" ;;
          *) printf '%s\\n' "$5" ;;
        esac ;;
      *'.Os'*) printf '%s\\n' "linux/\${TEST_ARCH:-arm64} \${TEST_REVISION:-${sha}}" ;;
      *'dev.duelingdomain.sentry-release'*) echo "\${TEST_SENTRY:-$TEST_REVISION}" ;;
      *'dev.duelingdomain.inputs'*) echo "\${TEST_INPUTS:-}" ;;
      *'org.opencontainers.image.revision'*) printf '%s\\n' "\${TEST_CURRENT_REVISION:-}" ;;
      *) [ "\${TEST_PREV_EXISTS:-true}" = true ] ;;
    esac ;;

  'image ls')
    [ "\${TEST_INVENTORY_ERROR:-}" != 1 ] || exit 2
    case "$*" in
      *--digests*) printf '%s\\n' "\${TEST_DIGEST_IMAGES:-}" ;;
      *ghcr.io*) printf '%s\\n' '${registry}-web:${sha}' '${registry}-web:latest' '${registry}-web:prev' '${registry}-web:pre-ghcr' '${registry}-web:buildcache' '${registry}-web:nextcache' ;;
      *) printf '%s\\n' 'yugioh-bot-web:latest' 'yugioh-bot-web:prev' 'yugioh-bot-web:obsolete' ;;
    esac ;;
esac
`);
  chmodSync(docker, 0o755);
  return {
    dir,
    run: (mode, commit = sha, extra = {}, args = []) => spawnSync('sh', [script, mode, commit, ...(['pull', 'warm', 'promote'].includes(mode) ? [refs] : args)], {
      encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TEST_LOG: log, DEPLOY_WARM_LOCK: join(dir, 'warm.lock'), ...extra },
    }),
    commands: () => readFileSync(log, 'utf8'),
    references: content => writeFileSync(refs, content),
  };
}

test('pull validates all five ARM64 images and accepts an older four-image release', t => {
  const f = fixture(t);
  const result = f.run('pull', sha, { TEST_PREV_EXISTS: 'false' });
  assert.equal(result.status, 0, result.stderr);
  for (const service of ['duel', 'web', 'worker', 'ws', 'bot']) {
    assert.match(f.commands(), new RegExp(`pull --platform=linux/arm64 ${registry}-${service}@${digest}`));
  }
  assert.doesNotMatch(f.commands(), /tag .*yugioh-bot-.*:(latest|prev)|build|compose|prune/);
  assert.match(f.commands(), new RegExp(`tag ${registry}-web@${digest} ${registry}-web:${sha}`));
  const old = fixture(t);
  old.references(['duel', 'web', 'worker', 'ws'].map(service => `${service} ${digest}\n`).join(''));
  assert.equal(old.run('pull').status, 0);
  assert.doesNotMatch(old.commands(), /yugioh-bot-bot/);
});

test('a partial deploy pulls and promotes only the named services and refuses unknown names', t => {
  const f = fixture(t);
  const env = { DEPLOY_SERVICES: 'web ws', TEST_PREV_EXISTS: 'false' };
  assert.equal(f.run('pull', sha, env).status, 0);
  assert.equal(f.run('promote', sha, env).status, 0);
  assert.match(f.commands(), new RegExp(`pull --platform=linux/arm64 ${registry}-web@${digest}`));
  assert.match(f.commands(), new RegExp(`tag ${registry}-ws@${digest} yugioh-bot-ws:latest`));
  assert.doesNotMatch(f.commands(), /-(duel|worker|bot)[@:]/);
  const bad = fixture(t);
  assert.notEqual(bad.run('pull', sha, { DEPLOY_SERVICES: 'web caddy' }).status, 0);
  assert.doesNotMatch(bad.commands(), /pull|tag/);
});

test('a failed pull, wrong architecture or wrong revision cannot promote any image', t => {
  for (const extra of [{ TEST_PREV_EXISTS: 'false', TEST_FAIL_IMAGE: `${registry}-web@${digest}` }, { TEST_ARCH: 'amd64' }, { TEST_REVISION: 'b'.repeat(40) }]) {
    const f = fixture(t);
    assert.notEqual(f.run('pull', sha, extra).status, 0);
    assert.doesNotMatch(f.commands(), /tag|build|compose/);
  }
});

test('promotion uses the exact build digest and does not overwrite the saved previous images', t => {
  const f = fixture(t);
  const result = f.run('promote');
  assert.equal(result.status, 0, result.stderr);
  for (const service of ['duel', 'web', 'worker', 'ws', 'bot']) {
    assert.match(f.commands(), new RegExp(`tag ${registry}-${service}@${digest} yugioh-bot-${service}:latest`));
  }
  assert.doesNotMatch(f.commands(), /:prev|pull|build/);
});

test('retention removes only GHCR SHA tags and keeps all local and cache tags', t => {
  const f = fixture(t);
  const result = f.run('prune');
  assert.equal(result.status, 0, result.stderr);
  assert.match(f.commands(), new RegExp(`image rm ${registry}-web:${sha}`));
  assert.doesNotMatch(f.commands(), /image rm yugioh-bot-|image rm .*:(pre-ghcr|buildcache|nextcache)/);
  assert.doesNotMatch(f.commands(), /image rm .*:(latest|prev)|image rm .*caddy|^(build|container)\b/m);
});

test('successful retention prunes only dangling images with this project source label', t => {
  const f = fixture(t);
  assert.equal(f.run('prune').status, 0);
  const commands = f.commands().trim().split('\n');
  assert.equal(commands.at(-1), 'image prune -f --filter label=org.opencontainers.image.source=https://github.com/DuelingDomain/yugioh-bot');
  assert.equal(commands.filter(line => line.startsWith('image prune')).length, 1);
});

test('drop-prev leaves only the latest image: :prev, old SHA tags and old digest refs are gone', t => {
  const f = fixture(t);
  // Stateful docker mock: one "reference id" line per tag or digest reference.
  const state = join(f.dir, 'state');
  const web = `${registry}-web`;
  const [oldSha, ancientSha] = ['c'.repeat(40), 'd'.repeat(40)];
  const rows = [
    ['yugioh-bot-web:latest', 'L'], ['yugioh-bot-web:prev', 'P'], ['caddy:latest', 'P'],
    ['yugioh-bot-web:recovery-123.4', 'P'], ['yugioh-bot-web:recovery-owner', 'P'],
    [`${web}:${sha}`, 'L'], [`${web}:${oldSha}`, 'P'], [`${web}:${ancientSha}`, 'O'],
    [`${web}@${digest}`, 'L'], [`${web}@sha256:${'e'.repeat(64)}`, 'P'],
  ];
  writeFileSync(state, rows.map(([ref, id]) => `${ref} ${id}\n`).join(''));
  writeFileSync(join(f.dir, 'docker'), `#!/bin/sh
printf '%s\\n' "$*" >> "$TEST_LOG"
case "$1 $2" in
  'image inspect') for last; do :; done; awk -v r="$last" '$1 == r { print $2; found=1 } END { exit !found }' "${state}" ;;
  'image rm') grep -v "^$3 " "${state}" > "${state}.new"; mv "${state}.new" "${state}" ;;
  'image ls')
    repo=$(eval "printf '%s' \\"\\$$#\\"")
    case "$*" in
      *--digests*) awk -v p="$repo@" 'index($1, p) == 1 { print $1, $2 }' "${state}" ;;
      *) awk -v p="$repo:" 'index($1, p) == 1 { print $1 }' "${state}" ;;
    esac ;;
esac
`);
  assert.equal(f.run('drop-prev').status, 0);
  const left = readFileSync(state, 'utf8').trim().split('\n').map(line => line.split(' ')[0]);
  assert.deepEqual(left.sort(), ['caddy:latest', 'yugioh-bot-web:latest', 'yugioh-bot-web:recovery-owner', `${web}:${sha}`, `${web}@${digest}`].sort());
  assert.match(f.commands().trim().split('\n').at(-1), /^image prune -f --filter/);
});

test('retention removes old GHCR digest references while keeping latest, prev and other repositories', t => {
  const f = fixture(t);
  const latestId = `sha256:${'1'.repeat(64)}`;
  const previousId = `sha256:${'2'.repeat(64)}`;
  const oldId = `sha256:${'3'.repeat(64)}`;
  const previousDigest = `sha256:${'c'.repeat(64)}`;
  const oldDigest = `sha256:${'d'.repeat(64)}`;
  const services = ['duel', 'web', 'worker', 'ws', 'bot'];
  const images = services.flatMap(service => [
    `${registry}-${service}@${digest} ${latestId}`,
    `${registry}-${service}@${previousDigest} ${previousId}`,
    `${registry}-${service}@${oldDigest} ${oldId}`,
    `${registry}-${service}@<none> ${oldId}`,
  ]);
  images.push(`caddy@${oldDigest} ${oldId}`, `yugioh-bot-web@${oldDigest} ${oldId}`,
    `ghcr.io/another-project/web@${oldDigest} ${oldId}`);
  const result = f.run('prune', sha, {
    TEST_LATEST_ID: latestId, TEST_PREVIOUS_ID: previousId, TEST_DIGEST_IMAGES: images.join('\n'),
  });
  assert.equal(result.status, 0, result.stderr);
  const commands = f.commands().trim().split('\n');
  for (const service of services) {
    assert.ok(commands.includes(`image ls --digests --no-trunc --format {{.Repository}}@{{.Digest}} {{.ID}} ${registry}-${service}`));
    assert.ok(commands.includes(`image rm ${registry}-${service}@${oldDigest}`));
  }
  const removedDigests = commands.filter(line => line.startsWith('image rm') && line.includes('@'));
  assert.deepEqual(removedDigests, services.map(service => `image rm ${registry}-${service}@${oldDigest}`));
  assert.doesNotMatch(f.commands(), /image rm .*--force|image rm .* -f/);
});

test('invalid SHA and command fail before Docker is called', t => {
  const f = fixture(t);
  assert.notEqual(f.run('pull', 'main').status, 0);
  assert.notEqual(f.run('build').status, 0);
  assert.equal(f.commands(), '');
});


test('low or unreadable disk space refuses before the first pull', t => {
  for (const free of ['6291455', 'invalid', '']) {
    const f = fixture(t);
    const result = f.run('pull', sha, { TEST_PREV_EXISTS: 'false', TEST_FREE_KIB: free || 'invalid' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /disk|space/i);
    assert.doesNotMatch(f.commands(), /pull|tag|prune/);
  }
  const f = fixture(t);
  assert.equal(f.run('pull', sha, { TEST_PREV_EXISTS: 'false', TEST_FREE_KIB: '6291456' }).status, 0);
  // Every image is already here (for example after a warm-up): no download, so no disk check.
  const here = fixture(t);
  assert.equal(here.run('pull', sha, { TEST_FREE_KIB: '1' }).status, 0);
  assert.doesNotMatch(here.commands(), /^(pull|info) /m);
  assert.match(here.commands(), /^image inspect .*org.opencontainers.image.revision.*@sha256:/m);
});

test('a retry after failed health checks keeps the old VM-built previous image', t => {
  const f = fixture(t);
  const previous = 'yugioh-bot-web:prev';
  assert.equal(f.run('preserve', sha, {}, ['vm-built-id', previous]).status, 0);
  assert.equal(f.run('preserve', sha, { TEST_CURRENT_REVISION: sha }, ['failed-ghcr-id', previous]).status, 0);
  assert.match(f.commands(), /tag vm-built-id yugioh-bot-web:prev/);
  assert.doesNotMatch(f.commands(), /tag failed-ghcr-id/);
});

test('a failed tag inventory cannot authorize overwriting an existing rollback image', t => {
  const f = fixture(t);
  const result = f.run('preserve', sha, { TEST_CURRENT_REVISION: sha, TEST_INVENTORY_ERROR: '1' },
    ['failed-ghcr-id', 'yugioh-bot-web:prev']);
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(f.commands(), /tag failed-ghcr-id/);
});

test('an unconfirmed GHCR release keeps the first-cutover rollback until health succeeds', t => {
  const f = fixture(t);
  const previous = 'yugioh-bot-web:prev';
  const revision = 'b'.repeat(40);
  assert.equal(f.run('preserve', sha, { TEST_CURRENT_REVISION: revision }, ['unconfirmed-id', previous]).status, 0);
  assert.doesNotMatch(f.commands(), /tag unconfirmed-id/);
  assert.equal(f.run('preserve', sha, { TEST_CURRENT_REVISION: revision, DEPLOY_CONFIRMED_IMAGE: 'confirmed-id' }, ['confirmed-id', previous]).status, 0);
  assert.match(f.commands(), /tag confirmed-id yugioh-bot-web:prev/);
});


test('all digests must be valid before any Docker call', t => {
  for (const broken of [
    `duel ${digest}\nweb ${digest}\nworker ${digest}\n`,
    `duel ${digest}\nweb ${digest}\nworker ${digest}\nws latest\n`,
    `duel ${digest}\nweb ${digest}\nworker ${digest}\nws ${digest}\nws ${digest}\n`,
  ]) {
    const f = fixture(t);
    f.references(broken);
    assert.notEqual(f.run('pull').status, 0);
    assert.equal(f.commands(), '');
  }
});


test('prune retains SHA bookkeeping tags while their image is latest or prev', t => {
  for (const imageId of ['latest-id', 'previous-id']) {
    const f = fixture(t);
    assert.equal(f.run('prune', sha, { TEST_SHA_ID: imageId }).status, 0);
    assert.doesNotMatch(f.commands(), /image rm/);
  }
});

test('a failed rebuild of a confirmed SHA cannot replace the good rollback image', t => {
  const f = fixture(t);
  const result = f.run('preserve', sha, {
    TEST_CURRENT_REVISION: 'b'.repeat(40), DEPLOY_CONFIRMED_IMAGE: 'good-build-id',
  }, ['failed-rebuild-id', 'yugioh-bot-web:prev']);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(f.commands(), /tag failed-rebuild-id/);
});

test('warm pulls one changed service at a time, stops on low disk, never tags, and ignores failures', t => {
  const lock = join(tmpdir(), `warm-${process.pid}-${Date.now()}.lock`);
  const inputs = join(tmpdir(), `inputs-${process.pid}-${Date.now()}`);
  writeFileSync(inputs, 'duel d1\nweb w1\nworker k1\nws s1\nbot b1\n');
  t.after(() => { rmSync(lock, { force: true }); rmSync(inputs, { force: true }); });
  const base = { DEPLOY_WARM_LOCK: lock, DEPLOY_INPUTS_FILE: inputs, DEPLOY_IMAGE_INPUTS: 'duel=d1 web=w2 worker=k1 ws=s2 bot=b1', TEST_PREV_EXISTS: 'false' };
  const f = fixture(t);
  const changed = f.run('warm', sha, { ...base, TEST_FAIL_IMAGE: `${registry}-web@${digest}` });
  assert.equal(changed.status, 0, changed.stderr);
  const pulls = f.commands().split('\n').filter(line => line.startsWith('pull '));
  assert.equal(pulls.length, 2, 'only web and ws changed');
  assert.ok(!f.commands().includes('tag '), 'warm must not change tags');
  const low = fixture(t);
  assert.equal(low.run('warm', sha, { ...base, TEST_FREE_KIB: '1' }).status, 0);
  assert.ok(!low.commands().includes('pull '), 'low disk stops the warm-up');
  const named = fixture(t);
  named.run('warm', sha, { ...base, DEPLOY_SERVICES: 'web' });
  assert.equal(named.commands().split('\n').filter(line => line.startsWith('pull ')).length, 1);
  const rollback = fixture(t);
  rollback.run('warm', sha, { ...base, DEPLOY_ROLLBACK: 'true' });
  assert.ok(!rollback.commands().includes('pull '), 'a rollback warms nothing');
  const none = fixture(t);
  none.run('warm', sha, { DEPLOY_WARM_LOCK: lock, DEPLOY_INPUTS_FILE: '/nonexistent', TEST_PREV_EXISTS: 'false' });
  assert.ok(!none.commands().includes('pull '), 'unknown inputs warm nothing');
  const present = fixture(t);
  present.run('warm', sha, { ...base, TEST_PREV_EXISTS: 'true' });
  assert.ok(!present.commands().includes('pull '), 'an image that is already local is not pulled');
});

test('reused digests require main input labels or the exact healthy rollback receipt', t => {
  const f = fixture(t);
  const inputs = 'f'.repeat(64);
  const env = { TEST_REVISION: 'b'.repeat(40), TEST_INPUTS: inputs, DEPLOY_SERVICES: 'web',
    DEPLOY_IMAGE_INPUTS: 'web=' + inputs, DEPLOY_IMAGE_REVISIONS: 'web=' + 'b'.repeat(40) };
  for (const mode of ['pull', 'promote']) {
    assert.equal(f.run(mode, sha, env).status, 0);
    for (const bad of [{ TEST_INPUTS: 'd'.repeat(64) }, { TEST_ARCH: 'amd64' },
      { DEPLOY_IMAGE_INPUTS: 'ws=' + inputs }, { DEPLOY_IMAGE_REVISIONS: '' }, { TEST_SENTRY: sha },
      { TEST_REVISION: sha }, { DEPLOY_IMAGE_REVISIONS: 'web=' + sha, TEST_REVISION: sha, TEST_INPUTS: '' }, { DEPLOY_ROLLBACK: 'true' }]) {
      assert.notEqual(f.run(mode, sha, { ...env, ...bad }).status, 0);
    }
    const receipt = join(f.dir, 'receipt');
    const rollback = { ...env, DEPLOY_ROLLBACK: 'true', DEPLOY_IMAGE_INPUTS: '', DEPLOY_IMAGE_REVISIONS: '', DEPLOY_CONFIRMED_REFS: receipt };
    writeFileSync(receipt, 'web ' + digest);
    assert.notEqual(f.run(mode, sha, rollback).status, 0);
    writeFileSync(receipt, readFileSync(join(f.dir, 'image-digests')));
    assert.equal(f.run(mode, sha, rollback).status, 0);
  }
});

test('a same-revision replacement must match the whole receipt before pull or promotion', t => {
  const f = fixture(t);
  const receipt = join(f.dir, 'receipt');
  const original = readFileSync(join(f.dir, 'image-digests'), 'utf8');
  writeFileSync(receipt, original);
  f.references(original.replace('web ' + digest, 'web sha256:' + 'c'.repeat(64)));
  for (const mode of ['pull', 'promote']) {
    assert.notEqual(f.run(mode, sha, { DEPLOY_ROLLBACK: 'true', DEPLOY_CONFIRMED_REFS: receipt }).status, 0);
  }
  assert.equal(f.commands(), '');
});

test('a same-SHA rebuild preserves the confirmed image even after :prev was pruned', t => {
  const f = fixture(t);
  const env = { TEST_CURRENT_REVISION: sha, TEST_PREV_EXISTS: 'false', DEPLOY_CONFIRMED_IMAGE: 'healthy' };
  assert.equal(f.run('preserve', sha, env, ['healthy', 'yugioh-bot-web:prev']).status, 0);
  assert.match(f.commands(), /tag healthy yugioh-bot-web:prev/);
});
