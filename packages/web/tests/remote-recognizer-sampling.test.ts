import { expect, it, vi } from "vitest";
import { attachOwnFeed, detachOwnFeed, detectCards, disposeRecognizer, ownFieldResources, readTapCard, remoteCandidates } from "../src/components/remote/ui/recognizer";
import { resetSendHealth, setSendHealth, VISION_SLOW_FACTOR } from "../src/lib/remote/send-health-store";

const worker = vi.hoisted(() => ({
  separateDetector: true,
  prepare: async () => ({ backend: "wasm" }),
  detectCards: vi.fn(),
  recognize: vi.fn(),
  dispose: vi.fn(),
}));

// Keep the real camera buffer and scheduling, with controlled worker responses.
vi.mock("@yugidraft/vision", async importOriginal => ({
  ...await importOriginal<typeof import("@yugidraft/vision")>(),
  createRecognizer: () => worker,
}));

it("waits out a slowed sampling gap and gives the watcher a fresh bitmap", async () => {
  vi.useFakeTimers({ now: 1000 });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("related-cards.json")
    ? new Response(null, { status: 404 }) : Response.json({ entries: [] })));
  vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ close: vi.fn() })));
  const video = { readyState: 2, videoWidth: 640, videoHeight: 480 } as HTMLVideoElement;
  try {
    setSendHealth({ visionSlowed: true });
    attachOwnFeed(video);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    const resources = await ownFieldResources(() => ({ decklist: [], seen: [] }));
    expect(resources).not.toBeNull();
    const first = await resources!.buffer.sample({ maxAgeMs: 30 });
    const gap = VISION_SLOW_FACTOR * 100;
    await vi.advanceTimersByTimeAsync(100);
    let returned = false;
    const pending = resources!.buffer.sample({ maxAgeMs: 30 }).then(sample => { returned = true; return sample; });
    await vi.advanceTimersByTimeAsync(gap - 101);
    const returnedBeforeGap = returned;
    await vi.advanceTimersByTimeAsync(1);
    const second = await pending;
    expect(second.frame).not.toBe(first.frame);
    expect(returnedBeforeGap).toBe(false);
    expect(second.at).toBeGreaterThan(first.at);
    second.frame.close();
    // Closing this tick must leave a frame kept for a later card read alive.
    expect(first.frame.close).not.toHaveBeenCalled();
    first.frame.close();
  } finally {
    detachOwnFeed(video);
    resetSendHealth();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("runs a click ahead of queued zone reads while a preread scene scan is still running", async () => {
  // A remote requester sees only the best match and public cards from a closed read, never the other listed cards.
  expect(remoteCandidates([{ cardId: 1 }, { cardId: 2 }, { cardId: 3 }], { decklist: [1, 2, 3], seen: [3] }).map(c => c.cardId)).toEqual([1, 3]);
  expect(remoteCandidates([{ cardId: 1 }, { cardId: 2 }], { decklist: [], seen: [] })).toHaveLength(2);
  const scene = Promise.withResolvers<[]>();
  const scanStarted = Promise.withResolvers<void>();
  const firstRead = Promise.withResolvers<unknown>();
  const priors = { decklist: [], seen: [] };
  const bitmap = { close: vi.fn() } as unknown as ImageBitmap;
  const replies = { candidates: [], quality: { detected: false } };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ entries: [] })));
  vi.stubGlobal("createImageBitmap", vi.fn(async () => bitmap));
  worker.detectCards.mockImplementationOnce(() => { scanStarted.resolve(); return scene.promise; });
  worker.recognize.mockReturnValueOnce(firstRead.promise).mockResolvedValue(replies);
  try {
    const resources = (await ownFieldResources(() => priors))!;
    const scan = detectCards(bitmap, {}, new AbortController().signal);
    await scanStarted.promise;
    const running = resources.recognizer.recognize([bitmap], { k: 1 });
    const queued = resources.recognizer.recognize([bitmap], { k: 2, priority: "high" });
    const click = readTapCard({} as HTMLCanvasElement, { x: .5, y: .5 }, priors, new AbortController().signal, true);
    firstRead.resolve(replies);
    expect(await click).toMatchObject({ reader: "vision" });
    // The click's empty answer is read once more in the same slot, before the queued read runs.
    expect(worker.recognize.mock.calls.map(([, opts]) => opts.k)).toEqual([1, 5, 5, 2]);
    await Promise.all([running, queued]);
    scene.resolve([]);
    expect(await scan).toMatchObject({ status: "ready" });
  } finally {
    scene.resolve([]);
    firstRead.resolve(replies);
    disposeRecognizer();
    vi.unstubAllGlobals();
  }
});
