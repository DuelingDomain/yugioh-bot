import assert from 'node:assert/strict';
import test from 'node:test';
import { createRecognizer } from './client';
import { createWorkerRuntime } from './worker';
import { HybridPipeline } from './hybrid';
import { RecognitionPipeline } from './pipeline';
import { hybridProfiles } from './hybrid-models';
import { yugioh } from './games/yugioh';
import { encodeIndex } from './index-format';
import { layoutKey } from './profile';
import { indexVersion } from './learning';
import { fullArtProfile } from './full-art';
import type { DetectedQuad, GameProfile, IndexMeta, LoadedIndex } from './types';
import type { ModelSession } from './runtime';

const frame = { width: 8, height: 8, data: new Uint8ClampedArray(8 * 8 * 4) } as ImageData;
const card: DetectedQuad = {
  quad: [{ x: .1, y: .1 }, { x: .4, y: .1 }, { x: .4, y: .5 }, { x: .1, y: .5 }],
  kind: 'face-up', confidence: .95, partial: false,
};
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function testProfile(withFullArt = false): GameProfile {
  return {
    ...yugioh,
    id: 'fixture',
    metaUrl: '/test/meta.json',
    indexUrl: '/test/index.bin',
    thresholdsUrl: undefined,
    fullArtIndex: withFullArt ? { metaUrl: '/test/full-meta.json', indexUrl: '/test/full-index.bin' } : undefined,
    embedding: { ...yugioh.embedding, dim: 2, inputSize: 2, url: '/test/embed.onnx', sha256: 'embed-sha' },
    detector: { ...yugioh.detector, longSide: 32, url: '/test/detect.onnx', sha256: 'detect-sha' },
  };
}

function makeIndexFiles(profile: GameProfile) {
  const entries = [
    { cardId: 'A', passcode: 1, name: 'Card A' },
    { cardId: 'B', passcode: 2, name: 'Card B' },
  ];
  const meta: IndexMeta = {
    version: 1, gameId: profile.id, layoutKey: layoutKey(profile),
    modelId: profile.embedding.id, modelSha256: profile.embedding.sha256,
    dim: 2, count: 2, dtype: 'float32', entries,
  };
  const binary = encodeIndex(new Float32Array([1, 0, 0, 1]), meta);
  return { meta, binary };
}

test('Fix #6a: read-role worker prepare keeps detector lazy while both-role warms it', async () => {
  const originalFetch = globalThis.fetch;
  const profile = testProfile(false);
  const { meta, binary } = makeIndexFiles(profile);
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === profile.metaUrl) return Response.json(meta);
    if (url === profile.indexUrl) return new Response(binary, { status: 200 });
    return new Response(null, { status: 404 });
  }) as typeof fetch;

  try {
    for (const role of ['read', 'both'] as const) {
      const openedUrls: string[] = [];
      let detectCalls = 0;
      const replies: Record<string, unknown>[] = [];
      const scope = {
        onmessage: null as ((event: MessageEvent<any>) => void) | null,
        postMessage(msg: unknown) { replies.push(msg as Record<string, unknown>); },
      };
      const runtime = createWorkerRuntime(scope, {
        createModelSession: async url => {
          openedUrls.push(url);
          return { backend: 'wasm', run: async () => ({}), release: async () => {} };
        },
        detect: async () => { detectCalls++; return []; },
        embedImages: async () => [new Float32Array([1, 0])],
      });
      try {
        const send = async (msg: Record<string, unknown>) => {
          const before = replies.length;
          scope.onmessage?.({ data: msg } as MessageEvent);
          while (replies.length === before) await flush();
          return replies.at(-1)!;
        };
        const initReply = await send({ id: 1, type: 'init', profile, backend: 'wasm', runtimeBase: '/ort/', role });
        assert.equal(initReply.error, undefined);
        const prepReply = await send({ id: 2, type: 'prepare' });
        assert.equal(prepReply.error, undefined);

        if (role === 'read') {
          assert.equal(openedUrls.includes(profile.detector.url), false, 'read role must not initialize detector on prepare');
          assert.equal(detectCalls, 0, 'read role must not warm up detector on prepare');
          assert.equal(openedUrls.includes(profile.embedding.url), true, 'read role initializes embedder');
        } else {
          assert.equal(openedUrls.includes(profile.detector.url), true, 'both role initializes detector');
          assert.equal(detectCalls, 1, 'both role warms detector');
        }
      } finally {
        runtime.dispose();
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Fix #6b: interactive layout degrades to single-worker on failure and restores prepare options', async () => {
  const originalWorker = globalThis.Worker;
  const workers: FakeWorker[] = [];
  class FakeWorker {
    onmessage?: (event: { data: unknown }) => void;
    onerror?: (event: { message: string }) => void;
    onmessageerror?: () => void;
    messages: { id: number; type: string; role?: string; opts?: unknown }[] = [];
    terminated = false;
    constructor() { workers.push(this); }
    postMessage(message: { id: number; type: string; role?: string; opts?: unknown }) {
      this.messages.push(message);
    }
    reply(type: string, result: unknown) {
      const msg = this.messages.at(-1);
      assert.equal(msg?.type, type);
      this.onmessage?.({ data: { id: msg!.id, result } });
    }
    terminate() { this.terminated = true; }
  }
  globalThis.Worker = FakeWorker as unknown as typeof Worker;
  const failures: Error[] = [];
  const reader = createRecognizer({ workers: 'interactive', backend: 'wasm', onWorkerFailure: e => failures.push(e) });

  try {
    assert.equal(reader.separateDetector, true, 'interactive starts split');
    const savedOpts = { priors: { decklist: ['A'] } };
    const prep = reader.prepare(savedOpts);
    await flush();
    const readWorker = workers.find(w => w.messages[0]?.role === 'read')!;
    assert.ok(readWorker);
    readWorker.reply('init', null);
    await flush();
    const sceneWorker = workers.find(w => w.messages[0]?.role === 'scene');
    sceneWorker?.reply('init', null);
    readWorker.reply('prepare', { backend: 'wasm' });
    await prep;

    // Crash the read worker -> interactive should degrade to single-worker instead of looping on split.
    const failedRead = reader.recognize([frame], { card });
    const rejected = assert.rejects(failedRead, /boom/);
    await flush();
    readWorker.onerror?.({ message: 'boom' });
    await rejected;

    assert.equal(failures.length, 1);
    assert.equal(reader.separateDetector, false, 'interactive degrades to single-worker after failure');
    assert.equal(readWorker.terminated, true);
    if (sceneWorker) assert.equal(sceneWorker.terminated, true);

    // Next recognize starts a single 'both' worker and restores saved prepare options before running.
    const next = reader.recognize([frame], { card });
    await flush();
    const singleWorker = workers.at(-1)!;
    assert.equal(singleWorker.messages[0]?.role, 'both');
    singleWorker.reply('init', null);
    await flush();
    assert.equal(singleWorker.messages[1]?.type, 'prepare');
    assert.deepEqual(singleWorker.messages[1]?.opts, savedOpts);
    singleWorker.reply('prepare', { backend: 'wasm' });
    await flush();
    assert.equal(singleWorker.messages[2]?.type, 'recognize');
    singleWorker.reply('recognize', { candidates: [{ cardId: 'A', score: .95 }], tier: 'sure', quality: { sharpness: 50, detected: true, cornersFound: true, framesUsed: 1, selectedFrameIndices: [0], fallback: false }, timingsMs: { sharpness: 1, detect: 1, warp: 1, embed: 1, search: 1, total: 5 }, backend: 'wasm' });
    const answer = await next;
    assert.equal(answer.candidates[0]?.cardId, 'A');
  } finally {
    reader.dispose();
    globalThis.Worker = originalWorker;
  }
});

test('Fix #2: 8s background peek preempted by foreground tap at t=1s succeeds cleanly and ignores late replies', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const originalWorker = globalThis.Worker;
  const workers: FakeWorker[] = [];
  class FakeWorker {
    onmessage?: (event: { data: unknown }) => void;
    messages: { id: number; type: string; opts?: unknown }[] = [];
    terminated = false;
    constructor() { workers.push(this); }
    postMessage(message: { id: number; type: string; opts?: unknown }) { this.messages.push(message); }
    reply(type: string, result: unknown) {
      const msg = [...this.messages].reverse().find(m => m.type === type);
      assert.ok(msg, `expected ${type}`);
      this.onmessage?.({ data: { id: msg.id, result } });
    }
    terminate() { this.terminated = true; }
  }
  globalThis.Worker = FakeWorker as unknown as typeof Worker;
  const reader = createRecognizer({ workers: 'single', backend: 'wasm' });

  try {
    const savedOpts = { priors: { decklist: ['A'] } };
    const prep = reader.prepare(savedOpts);
    await flush();
    workers[0].reply('init', null);
    await flush();
    workers[0].reply('prepare', { backend: 'wasm' });
    await prep;

    // Start a slow 8s background peek.
    const bgAbort = new AbortController();
    const peek = reader.peek(frame, { card, background: true, signal: bgAbort.signal });
    const peekAborted = assert.rejects(peek, { name: 'AbortError' });
    await flush();
    assert.equal(workers[0].messages.at(-1)?.type, 'peek');

    // At t=1s, a foreground tap preempts the background peek.
    t.mock.timers.tick(1_000);
    bgAbort.abort(new DOMException('Preempted by tap', 'AbortError'));
    await peekAborted;
    assert.equal(workers[0].terminated, true, 'blocked worker is terminated immediately on preemption');

    // Foreground tap immediately acquires a clean replacement worker, restores prepare opts, and completes.
    const tap = reader.recognize([frame], { card });
    await flush();
    assert.equal(workers.length, 2);
    const replacement = workers[1];
    replacement.reply('init', null);
    await flush();
    assert.equal(replacement.messages[1]?.type, 'prepare');
    assert.deepEqual(replacement.messages[1]?.opts, savedOpts);
    replacement.reply('prepare', { backend: 'wasm' });
    await flush();
    assert.equal(replacement.messages[2]?.type, 'recognize');

    // Simulate a stale late reply arriving from the terminated worker (earlier generation).
    workers[0].reply('peek', { name: 'Stale Late Card', tier: 'sure', faceDown: false, covered: false });

    replacement.reply('recognize', {
      candidates: [{ cardId: 'A', score: .94 }],
      tier: 'sure',
      quality: { sharpness: 50, detected: true, cornersFound: true, framesUsed: 1, selectedFrameIndices: [0], fallback: false },
      timingsMs: { sharpness: 1, detect: 1, warp: 1, embed: 1, search: 1, total: 12 },
      backend: 'wasm',
    });
    const result = await tap;
    assert.equal(result.candidates[0]?.cardId, 'A');
    assert.equal(result.tier, 'sure');
  } finally {
    reader.dispose();
    globalThis.Worker = originalWorker;
    t.mock.timers.reset();
  }
});

test('Fix #7: Hybrid warms Current embedder eagerly when full-art compatibility is known and on later learning refresh', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const originalFetch = globalThis.fetch;

  const makeMockOpenHybrid = () => async (
    args: ConstructorParameters<typeof RecognitionPipeline>,
    current: RecognitionPipeline,
    _runtimeBase: string,
    _threads: number | undefined,
    notify: (note: string) => void,
    onSessions: (sessions: ModelSession[]) => void,
  ) => {
    const [profile, , detector, , Tensor] = args;
    const profiles = hybridProfiles(profile);
    const entries = args[1].meta.entries;
    const makeIdx = (p: GameProfile): LoadedIndex => ({
      meta: { version: 1, gameId: p.id, modelId: p.embedding.id, modelSha256: p.embedding.sha256, dim: 2, count: 2, dtype: 'float32', entries },
      vectors: new Float32Array([1, 0, 0, 1]),
    });
    const s1: ModelSession = { backend: 'wasm', run: async () => ({}), release: async () => {} };
    const s2: ModelSession = { backend: 'wasm', run: async () => ({}), release: async () => {} };
    onSessions([s1, s2]);
    const first = new RecognitionPipeline({ ...profiles.first, embedding: { ...profiles.first.embedding, dim: 2, inputSize: 2 } }, makeIdx(profiles.first), detector, s1, Tensor);
    const second = new RecognitionPipeline({ ...profiles.second, embedding: { ...profiles.second.embedding, dim: 2, inputSize: 2 } }, makeIdx(profiles.second), detector, s2, Tensor);
    return new HybridPipeline(args, current, first, second, entries, notify);
  };

  try {
    // Case 1: fullArtIndex present at init -> Current embedder warmed during prepare and activeReader='current'.
    {
      const profile = testProfile(true);
      const { meta, binary } = makeIndexFiles(profile);
      const fullMeta: IndexMeta = { ...meta, layoutKey: layoutKey(fullArtProfile(profile)) };
      const fullBinary = encodeIndex(new Float32Array([1, 0, 0, 1]), fullMeta);
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === profile.metaUrl) return Response.json(meta);
        if (url === profile.indexUrl) return new Response(binary, { status: 200 });
        if (url === profile.fullArtIndex!.metaUrl) return Response.json(fullMeta);
        if (url === profile.fullArtIndex!.indexUrl) return new Response(fullBinary, { status: 200 });
        return new Response(null, { status: 404 });
      }) as typeof fetch;

      const openedUrls: string[] = [];
      const replies: Record<string, any>[] = [];
      const scope = {
        onmessage: null as ((event: MessageEvent<any>) => void) | null,
        postMessage(msg: unknown) { replies.push(msg as Record<string, any>); },
      };
      const runtime = createWorkerRuntime(scope, {
        createModelSession: async url => {
          openedUrls.push(url);
          return { backend: 'wasm', run: async () => ({}), release: async () => {} };
        },
        detect: async () => [],
        embedImages: async () => [new Float32Array([1, 0])],
        openHybrid: makeMockOpenHybrid(),
      });
      try {
        const send = async (msg: Record<string, unknown>) => {
          const before = replies.length;
          scope.onmessage?.({ data: msg } as MessageEvent);
          while (replies.length === before) await flush();
          return replies.at(-1)!;
        };
        await send({ id: 1, type: 'init', profile, backend: 'wasm', runtimeBase: '/ort/', role: 'read', reader: 'hybrid' });
        const prep = await send({ id: 2, type: 'prepare' });
        assert.equal(prep.error, undefined);
        assert.equal(openedUrls.includes(profile.embedding.url), true, 'full-art compatibility warms Current embedder during init/prepare');
        assert.equal(prep.backendStatus?.activeReader, 'current');
        assert.equal(prep.backendStatus?.compatibilityReason, 'whole-card references');
      } finally {
        runtime.dispose();
      }
    }

    // Case 2: No full-art initially, learning initially empty -> activeReader='hybrid' & Current embedder stays deferred;
    // then learning refresh returns a compatible correction -> warms Current embedder and flips activeReader to 'current'.
    {
      const profile = testProfile(false);
      const { meta, binary } = makeIndexFiles(profile);
      let learningReady = false;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === profile.metaUrl) return Response.json(meta);
        if (url === profile.indexUrl) return new Response(binary, { status: 200 });
        if (url === '/api/remote-vision/learning') {
          if (!learningReady) return Response.json({ version: '1', references: [], confusions: [] });
          return Response.json({
            version: '2',
            references: [],
            confusions: [{
              gameId: profile.id, modelId: profile.embedding.id, modelSha256: profile.embedding.sha256,
              layoutKey: meta.layoutKey, indexVersion: indexVersion(meta), space: 'art-box', a: 'A', b: 'B',
            }],
          });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch;

      const openedUrls: string[] = [];
      const replies: Record<string, any>[] = [];
      const scope = {
        onmessage: null as ((event: MessageEvent<any>) => void) | null,
        postMessage(msg: unknown) { replies.push(msg as Record<string, any>); },
      };
      const runtime = createWorkerRuntime(scope, {
        createModelSession: async url => {
          openedUrls.push(url);
          return { backend: 'wasm', run: async () => ({}), release: async () => {} };
        },
        detect: async () => [],
        embedImages: async () => [new Float32Array([1, 0])],
        openHybrid: makeMockOpenHybrid(),
        learningIntervalMs: 1_000,
      });
      try {
        const send = async (msg: Record<string, unknown>) => {
          const before = replies.length;
          scope.onmessage?.({ data: msg } as MessageEvent);
          while (replies.length === before) await flush();
          return replies.at(-1)!;
        };
        await send({ id: 1, type: 'init', profile, backend: 'wasm', runtimeBase: '/ort/', role: 'read', reader: 'hybrid' });
        const prep1 = await send({ id: 2, type: 'prepare' });
        assert.equal(openedUrls.includes(profile.embedding.url), false, 'Current embedder stays deferred when no compatibility path is active');
        assert.equal(prep1.backendStatus?.activeReader, 'hybrid');
        assert.equal(prep1.backendStatus?.compatibilityReason, undefined);

        // Now server learning publishes a compatible confusion and the refresh tick fires.
        learningReady = true;
        t.mock.timers.tick(1_000);
        for (let i = 0; i < 10; i++) await flush();
        assert.equal(openedUrls.includes(profile.embedding.url), true, 'later learning refresh warms Current embedder');

        const prep2 = await send({ id: 3, type: 'prepare' });
        assert.equal(prep2.backendStatus?.activeReader, 'current');
        assert.equal(prep2.backendStatus?.compatibilityReason, 'saved corrections');
      } finally {
        runtime.dispose();
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
    t.mock.timers.reset();
  }
});
