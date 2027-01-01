import { visionPaceFactor } from "@/lib/remote/send-health-store";
import { zoneInstantOption } from "@/lib/remote/zone-instant-gate";
import { visionWorkerPaths } from "@/lib/activity/runtime";
import type { RecognizeRawFeed } from "@/lib/remote/video";
import { pickZoneTier, relatedPriors, toRemoteRecognitionResult, type RelatedCards, type RecognitionPriors, type RecognitionResult } from '@yugidraft/vision';
import { voiceHintFor, type Priors } from '@/lib/remote/recognition-priors';
import { useSyncExternalStore } from "react";
import { TAP_READ_LIMIT_MS } from "./tap-timing";
import { cardReader, reportReaderNote, reportReaderRead, engineBackend, finishGpuRestart, holdGpuRetry, onRecognitionReset, reportBackend, reportGpuDeviceLost, reportGpuFailure, reportReadTime, recognitionBackendNow, stopGpuRecovery, subscribeRecognitionBackend, type EngineBackend } from "./recognition-backend";

/** One guess shown in the tray. `score` is null for guesses that are not image matches. */
export type Guess = { cardId: number; name: string; score: number | null; source?: "ai" };
export type { Priors } from '@/lib/remote/recognition-priors';
export type ReaderStatus = "vision" | "priors" | "none";
export type ReadResult = {
  guesses: Guess[]; reader: ReaderStatus; frames: number; note: string; tier?: "sure" | "not sure" | "low match";
  /** The reader saw a card back (no guesses) or a card that is partly hidden. Both travel with a remote read. */
  faceDown?: boolean; covered?: boolean;
  /** The decklist check found no listed card for this read, so nothing is named. The tray shows the "Not in decklist" chip. */
  notInDecklist?: boolean;
  outline?: ReadCard; noCard?: boolean;
  /** Set when this browser read the card itself. Names the kept crop: the tray can ask AI about it, and a confirmed choice can be saved as a training sample. */
  aiToken?: number;
  visionTimingsMs?: Record<string,number>;
  /** Milliseconds spent waiting in the host read queue before local inference began. */
  queueMs?: number;
  readerDiagnostics?:import("@yugidraft/vision").ReaderDiagnostics;
  backend?: string;
  /** Laplacian variance near the click on the frame that was read. Absent for reads made elsewhere (a phone, a peer). */
  sharpness?: number;
  /** A second frame of this browser's own read named the same card, on a clean outline. Absent for reads made elsewhere. */
  agreed?: boolean;
};
/** The card box the detector found, as fractions of the frame. Passing it makes the reader crop that exact card. */
export type ReadCard = { quad: { x: number; y: number }[]; kind: "face-up" | "face-down"; confidence: number; partial: boolean; covered?: boolean };

type Meta = { entries: { cardId: string; passcode: number; imageId?: number; name: string }[]; indexSha256?: string; related?: RelatedCards };
type DetectedQuad = ReadCard & { refined: boolean };
type RawResult = RecognitionResult;
type AIReading = { name: string | null; passcode?: number; match: { passcode: number; name: string } | null };
type RawPeek = { cardId?: string; name: string | null; tier: "sure" | "not sure" | "low match"; faceDown: boolean; covered: boolean };
type RawBoardCard = RawPeek & { outline: DetectedQuad; index: number; side: "near" | "far"; error?: string };
type RawBoard = { near: RawBoardCard[]; far: RawBoardCard[]; timingsMs: { detect: number; total: number } };
type VisionRecognizer = {
  readonly detectorBackend?: EngineBackend;
  readonly detectorTimingsMs?:Record<string,number>;
  readonly separateDetector?: boolean;
  warmup(): Promise<void>;
  prepare(opts?:import("@yugidraft/vision").PrepareOptions):Promise<{ backend: EngineBackend }>;
  recognize(frames: ImageBitmap[], opts?: object): Promise<RawResult>;
  peek(frame: ImageBitmap, opts: { card: ReadCard; cards?: ReadCard[]; priors?: object; signal?: AbortSignal; background?: boolean }): Promise<RawPeek>;
  readAll(frame: ImageBitmap, opts: { cards?: ReadCard[]; priors?: object; signal?: AbortSignal }): Promise<RawBoard>;
  detectCards(frame: ImageBitmap, opts?: import("@yugidraft/vision").DetectOptions & { background?: boolean }, signal?: AbortSignal): Promise<ReadCard[]>;
  askAI(result: RawResult, options?: { explicitRequest?: boolean; signal?: AbortSignal }): Promise<AIReading>;
  recordFeedback(result: RawResult, chosenCardId: string, source: FeedbackSource): Promise<unknown>;
  dispose(): void;
};

export type FeedbackSource = "pick" | "search" | "voice" | "ai";
/** A frame is sharp enough when the Laplacian variance near the click is at least this. Measured on 1280-wide frames: a 2 px blur scores about 12 to 22, a clean frame 40 and up. */
export const SHARP_FLOOR = 30;
/** Top guess must lead the second by this much to be shown alone. */
export const BEST_MARGIN = 0.06;
/**
 * A read that is "not sure" but clear enough to show its top guess as the answer (popup = that card, "Wrong card?" for the rest).
 * "Sure" reads are handled apart (placed at once); "low match" and blurry frames show the guess strip first.
 */
export function isBestMatch(read: ReadResult): boolean {
  if (read.reader !== "vision" || read.tier !== "not sure" || read.faceDown || read.covered || !read.guesses.length) return false;
  const [first, second] = read.guesses;
  if (first.score === null || (read.sharpness !== undefined && read.sharpness < SHARP_FLOOR)) return false;
  return second?.score == null || first.score - second.score >= BEST_MARGIN;
}
/**
 * A "not sure" click read that is accepted at once, as Auto-detect accepts it: above the low-match floor, on a clean outline, read twice with the same winner.
 * It is stricter than Auto-detect's own Best match, because it also needs a sharp frame and a clear lead. The card shows as "Best match" with "Wrong card?".
 */
export function isClearRead(read: ReadResult): boolean { return read.agreed === true && isBestMatch(read); }
const READ_TIMEOUT_MS = 10_000;
// Give a read that missed the UI deadline time to finish without dropping
// the warm session. Restart a stuck worker before it can block later taps.
const TAP_WORKER_STALL_MS = 3_000;
/** A tap read keeps its pre-cleaned second look only if it still ends inside the tap limit: at most this long, and never past the caller's deadline less the margin. */
const TAP_READ_BUDGET_MS = 1_300;
const TAP_DEADLINE_MARGIN_MS = 200;
const tapBudget = (deadline?: number) => deadline === undefined ? TAP_READ_BUDGET_MS : Math.max(1, Math.min(TAP_READ_BUDGET_MS, deadline - performance.now() - TAP_DEADLINE_MARGIN_MS));

let meta: Promise<Meta | null> | null = null;
let recognizer: Promise<VisionRecognizer | null> | null = null;
let warming: Promise<void> | null = null;
let recognizerEpoch=0;
let hybridCatalogFailed=false;
let activeReaderPolicy: "current" | "hybrid" | undefined;
const HYBRID_CATALOG_NOTE='Hybrid reader could not load. Using the current reader. Reload the page to try again.';
/** Start on table open, without needing a local camera or waiting for a phone read. */
export function prewarmRecognizer(): Promise<void> {
  const epoch=recognizerEpoch;
  warming ??= holdGpuRetry((async () => {
    const started = performance.now();
    let ready = false;let reason:string|undefined;
    try {
      const vision = await loadRecognizer();
      if (vision) { await enqueue(() => vision.warmup()); ready = true; }
      else if (epoch === recognizerEpoch) {
        // Let table start retry if the lobby opened before the assets were available.
        reason = "Card reader assets unavailable";
        recognizer = null;
        meta = null;
      }
    }
    catch(error) { reason=error instanceof Error?error.message:"Initialization failed"; }
    if (epoch === recognizerEpoch) {
      if (ready) markReaderReady(epoch);
      const detail = { ms: Math.round(performance.now() - started), ready, reader: cardReader(), backend: recognitionBackendNow().backend, ...(reason ? { reason } : {}) };
      console.debug("[tap] reader warmup", detail);
      window.dispatchEvent(new CustomEvent("remote-recognizer-warmup", { detail }));
      if (!ready) warming = null;
      finishGpuRestart(ready, reason);
    }
  })());
  return warming;
}
/** Loaded once per page. A missing local index (404) is a normal state, not an error. */
function loadMeta() {
  const selected=cardReader(),epoch=recognizerEpoch;
  meta ??= import("@yugidraft/vision").then(async ({ yugioh }) => {
    // Revalidate the metadata so a fresh volume cache entry cannot hide the first pin.
    const response = await fetch(yugioh.metaUrl, { cache: "no-cache" });
    if (!response.ok) return null;
    const found = await response.json() as Meta;
    if(selected==="hybrid" && epoch===recognizerEpoch) {
      try {
        const {loadHybridCatalog}=await import('@yugidraft/vision');
        if (epoch !== recognizerEpoch) return null;
        const extra=await loadHybridCatalog();found.entries=[...new Map([...extra.entries,...found.entries].map(e=>[e.cardId,e])).values()];
      }catch { if(epoch===recognizerEpoch){hybridCatalogFailed=true;reportReaderNote(HYBRID_CATALOG_NOTE);} }
    }
    // Optional priors load alongside model warmup.
    void (async () => { try {
      const relatedUrl = '/dev/vision-assets/related-cards.json';
      // Keep the force-cached volume prior separate so it can still be used after a rollback.
      const response = await fetch(found.indexSha256 ? `${relatedUrl}?source=image` : relatedUrl, {
        cache: found.indexSha256 ? 'no-cache' : 'force-cache', signal: AbortSignal.timeout(3000),
      });
      if (response.ok) {
        const data = await response.json() as RelatedCards;
        if (data.version === 1 && data.names && data.links && data.groups && data.cardGroups && data.aliases) {
          found.related = data;
          relatedCache.delete(found);
        }
      }
    } catch { /* Recognition also works before engine knowledge is prepared. */ } })();
    entriesById.set(found, new Map(found.entries.map(entry => [entry.cardId, entry])));
    idsFor(found, []);
    return found;
  }).catch(() => null);
  return meta;
}
function loadRecognizer() {
  const epoch=recognizerEpoch,selected=cardReader();
  recognizer ??= loadMeta().then(async found => {
    if (!found) return null;
    const { createRecognizer, yugioh } = await import("@yugidraft/vision");
    if (epoch !== recognizerEpoch) return null;
    return createRecognizer({
      profile: yugioh, reader: hybridCatalogFailed ? 'current' : selected, backend: engineBackend(), ...visionWorkerPaths(),
      // Full-scene detection can still be running when someone clicks a card.
      workers: "interactive",
      onBackendChange: status => {
        if (epoch !== recognizerEpoch) return;
        if (status.activeReader) activeReaderPolicy = status.activeReader;
        if (status.models.length) {
          const retryable = status.models.some(model => model.fallbackReason && model.gpu?.adapter && !model.gpu.adapter.isFallbackAdapter);
          reportBackend(status, retryable);
        }
        reportReaderNote(status.readerNote ?? (hybridCatalogFailed ? HYBRID_CATALOG_NOTE : ""));
      },
      onWorkerFailure: error => { if (epoch === recognizerEpoch) reportGpuFailure(error); },
      onGpuDeviceLost: error => { if (epoch === recognizerEpoch) reportGpuDeviceLost(error); },
    }) as unknown as VisionRecognizer;
  }).catch(() => null);
  return recognizer;
}

const entriesById = new WeakMap<Meta, Map<string, Meta["entries"][number]>>();
const metaIds = new WeakMap<Meta, Map<number, string[]>>();
const idsFor = (found: Meta, passcodes: number[]) => {
  let byPasscode = metaIds.get(found);
  if (!byPasscode) {
    byPasscode = new Map();
    for (const entry of found.entries) for (const code of [entry.passcode, entry.imageId].filter((id): id is number => !!id)) {
      const ids = byPasscode.get(code) ?? []; if (!ids.includes(entry.cardId)) ids.push(entry.cardId); byPasscode.set(code, ids);
    }
    metaIds.set(found, byPasscode);
  }
  return [...new Set(passcodes.flatMap(code => byPasscode!.get(code) ?? byPasscode!.get(found.related?.aliases[code] ?? code) ?? []))];
};
const relatedCache = new WeakMap<Meta, Map<string, RecognitionPriors["related"]>>();
const priorsFor = (found: Meta, priors: Priors, voice = true): RecognitionPriors => {
  const hint = voice ? voiceHintFor(priors.scope) : { cards: [], expiresAt: undefined };
  let cache = relatedCache.get(found); if (!cache) { cache = new Map(); relatedCache.set(found, cache); }
  const key = (priors.context ?? []).join(",");
  if (!cache.has(key)) {
    cache.set(key, found.related ? relatedPriors(found.related, priors.context ?? []).flatMap(c => idsFor(found, [Number(c.cardId)]).map(cardId => ({ ...c, cardId }))) : []);
    if (cache.size > 16) cache.delete(cache.keys().next().value!);
  }
  return {
  decklist: idsFor(found, priors.decklist), seen: idsFor(found, priors.seen),
  // A registered decklist closes the read: nothing outside it (and the cards already seen at the table) is proposed.
  closed: priors.decklist.length > 0,
  voiceMentioned: idsFor(found, hint.cards), voiceExpiresAt: hint.expiresAt,
  related: cache.get(key),
  forbidden: idsFor(found, priors.forbidden ?? []),
  };
};
const toQuad = (card: ReadCard): ReadCard => ({ quad: card.quad, kind: card.kind, confidence: card.confidence, partial: card.partial, ...(card.covered ? { covered: true } : {}) });

export type Peek = { cardId?: number; name: string | null; tier: "sure" | "not sure" | "low match"; faceDown: boolean; covered: boolean };
export type PeekAnswer = { status: "ready"; peek: Peek } | { status: "unavailable" | "error"; note: string; timedOut?: boolean };
/** Names one outlined card of a frozen frame, locally. No crop leaves this browser and no AI is asked. */
export function peekCard(frame: HTMLCanvasElement, card: ReadCard, cards: ReadCard[], priors: Priors, signal: AbortSignal, background = false): Promise<PeekAnswer> {
  const job = async (signal: AbortSignal): Promise<PeekAnswer> => {
    const vision = await loadRecognizer(); const found = await loadMeta();
    if (!vision || !found) return { status: "unavailable" as const, note: "The card reader is not installed here." };
    try {
      signal.throwIfAborted();
      const bitmap = await createImageBitmap(frame);
      try {
        signal.throwIfAborted();
        const answer = await vision.peek(bitmap, { card: toQuad(card), cards: cards.map(toQuad), priors: priorsFor(found, priors, !background), signal, background });
        signal.throwIfAborted();
        const entry = answer.cardId ? entriesById.get(found)?.get(answer.cardId) : undefined;
        return { status: "ready" as const, peek: { cardId: entry?.passcode, name: answer.name ?? entry?.name ?? null, tier: answer.tier, faceDown: answer.faceDown, covered: answer.covered } };
      } finally { bitmap.close(); }
    } catch (error) {
      const timedOut = background && error instanceof DOMException && error.name === "TimeoutError";
      return { status: "error", timedOut, note: error instanceof Error ? error.message : "Peek failed" };
    }
  };
  return background ? enqueueBackground(job, signal).catch(() => ({ status: "error", note: "Cancelled." })) : enqueue(() => job(signal));
}

export type BoardRead = Peek & { index: number; side: "near" | "far"; quad: { x: number; y: number }[]; error?: string };
export type BoardAnswer = { status: "ready"; near: BoardRead[]; far: BoardRead[]; ms: number } | { status: "unavailable" | "error"; note: string };
/** Reads every outlined card of a frozen frame (up to 60), split into the near and far side of the mat. */
export function readBoard(frame: HTMLCanvasElement, cards: ReadCard[], priors: Priors, signal: AbortSignal): Promise<BoardAnswer> {
  return enqueue(async () => {
    const vision = await loadRecognizer(); const found = await loadMeta();
    if (!vision || !found) return { status: "unavailable" as const, note: "The card reader is not installed here." };
    try {
      signal.throwIfAborted();
      const bitmap = await createImageBitmap(frame);
      const result = await vision.readAll(bitmap, { cards: cards.map(toQuad), priors: priorsFor(found, priors), signal });
      const convert = (entry: RawBoardCard): BoardRead => {
        const match = entry.cardId ? found.entries.find(e => e.cardId === entry.cardId) : undefined;
        return { cardId: match?.passcode, name: entry.name ?? match?.name ?? null, tier: entry.tier, faceDown: entry.faceDown, covered: entry.covered, index: entry.index, side: entry.side, quad: entry.outline.quad, error: entry.error };
      };
      reportReadTime(result.timingsMs.total);
      return { status: "ready" as const, near: result.near.map(convert), far: result.far.map(convert), ms: Math.round(result.timingsMs.total) };
    } catch (error) {
      if (signal.aborted) return { status: "error" as const, note: "Cancelled." };
      return { status: "error" as const, note: error instanceof Error ? error.message : "Board read failed" };
    }
  });
}

function releaseRecognizer() {
  const current = recognizer; recognizer = null; meta = null; warming = null;recognizerEpoch++;hybridCatalogFailed=false;activeReaderPolicy=undefined;for (const listener of readyListeners) listener();
  void current?.then(value => value?.dispose());
}
export function disposeRecognizer() {
  stopGpuRecovery();
  releaseRecognizer();
}
// A new mode (or a GPU failure) restarts the reader; the open camera warms the new one so the badge shows where it runs.
onRecognitionReset(eager => {
  const wasRunning = recognizer !== null;
  releaseRecognizer();
  if (ownVideo) void prepareOwnReader().catch(() => undefined);
  else if (eager || wasRunning) void prewarmRecognizer();
}, patient => patient ? foreignJobs() > 0 : readerBusy() || pendingDetectJobs > 0);

/** Plays a track in a hidden element so frames can be sampled without touching the visible video. */
async function sampleFrames(track: MediaStreamTrack, signal: AbortSignal): Promise<ImageBitmap[]> {
  const element = document.createElement("video");
  element.muted = true; element.playsInline = true; element.srcObject = new MediaStream([track]);
  await element.play().catch(() => undefined);
  const frames: ImageBitmap[] = [];
  try {
    for (let tries = 0; tries < 40 && !element.videoWidth; tries++) await new Promise(resolve => setTimeout(resolve, 50));
    if (element.videoWidth) {
      signal.throwIfAborted();
      frames.push(await createImageBitmap(element));
    }
    return frames;
  } catch (error) { for (const frame of frames) frame.close(); throw error; }
  finally { element.pause(); element.srcObject = null; }
}

/** A click takes the next available slot, ahead of instant zone reads and ordinary jobs. */
type ReadPriority = 0 | 1 | 2;
const waiting: { priority: ReadPriority; run: () => Promise<unknown> }[] = [];
let working = false;
function pump() {
  if (working) return;
  const next = waiting.shift();
  if (!next) return;
  working = true;
  void next.run().finally(() => { working = false; pump(); });
}
let pendingJobs = 0;
let pendingBackgroundJobs = 0;
let backgroundRead: AbortController | undefined;
/** Outline (detector) jobs among `pendingJobs`: a new resting card waits only for these, never for a queued read. */
let pendingDetectJobs = 0;
/** Outline passes other than the speculative jobs already counted in pendingBackgroundJobs. */
let pendingSceneJobs = 0;
/** The read worker handles one job at a time. */
function enqueue<T>(job: () => Promise<T>, spectator = false, priority: ReadPriority = 0, background = false): Promise<T> {
  if (!background) {
    backgroundRead?.abort();
    if (!spectator) abortSpectatorReads();
  }
  pendingJobs++;
  if (background) pendingBackgroundJobs++;
  return new Promise<T>((resolve, reject) => {
    const item = { priority, run: () => Promise.resolve().then(job).then(resolve, reject) };
    const at = waiting.findIndex(w => w.priority < priority);
    waiting.splice(at < 0 ? waiting.length : at, 0, item);
    pump();
  }).finally(() => { pendingJobs--; if (background) pendingBackgroundJobs--; });
}
/** True while the reader has a job running or queued (the owner's reads and the field watcher). */
export const readerBusy = (includeBackground = true) => pendingJobs > (includeBackground ? 0 : pendingBackgroundJobs);
/** Jobs that are not outline passes or background reads: a tap read, a board read, a warm-up. */
const foreignJobs = () => pendingJobs - pendingBackgroundJobs - pendingSceneJobs;

/** Also releases the caller when setup or frame capture is still pending at cancellation. */
export async function runUntilAbort<T>(signal: AbortSignal, job: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort: () => void = () => undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      Promise.resolve().then(() => { signal.throwIfAborted(); return job(); }).then(resolve, reject);
    });
  } finally { signal.removeEventListener("abort", abort); }
}

function enqueueBackground<T>(job: (signal: AbortSignal) => Promise<T>, outer: AbortSignal): Promise<T> {
  if (readerBusy() || outer.aborted) return Promise.reject(new DOMException("Cancelled.", "AbortError"));
  const controller = backgroundRead = new AbortController();
  const signal = AbortSignal.any([outer, controller.signal]);
  // Foreground work aborts this result and takes the next slot once the worker reaches a job boundary.
  return enqueue(() => { signal.throwIfAborted(); return job(signal); }, false, 0, true)
    .finally(() => { if (backgroundRead === controller) backgroundRead = undefined; });
}

const spectatorJobs = new Set<AbortController>();
/** Stops every running or queued spectator read at once, so the owner's next job starts without waiting. */
export function abortSpectatorReads() { for (const job of spectatorJobs) job.abort(); spectatorJobs.clear(); }
let sceneChain: Promise<unknown> = Promise.resolve();
/** Outline passes of a split reader (its own detector worker) queue apart from reads; otherwise they share the reader queue. */
function enqueueScene<T>(vision: VisionRecognizer, job: (signal?: AbortSignal) => Promise<T>, backgroundSignal?: AbortSignal): Promise<T> {
  if (backgroundSignal && (readerBusy() || backgroundSignal.aborted)) return Promise.reject(new DOMException("Cancelled.", "AbortError"));
  if (!vision.separateDetector) {
    if (backgroundSignal) return enqueueBackground(job, backgroundSignal);
    pendingSceneJobs++;
    return enqueue(job).finally(() => { pendingSceneJobs--; });
  }
  if (backgroundSignal) pendingBackgroundJobs++;
  else { pendingSceneJobs++; backgroundRead?.abort(); }
  pendingJobs++;
  const run = sceneChain.then(() => job(backgroundSignal)).finally(() => {
    pendingJobs--;
    if (backgroundSignal) pendingBackgroundJobs--;
    else pendingSceneJobs--;
  });
  sceneChain = run.catch(() => undefined);
  return run;
}
/** Whether recognition may keep a card crop for the training set. Set from the signed-in person's opt-in. */
let feedbackCapture = false;
export function setFeedbackCapture(on: boolean) { feedbackCapture = on; }

/**
 * Reads one card. The time limit starts when the job leaves the reader queue, so a board read ahead of it does not use it up.
 * A read that runs too long answers with the decklist instead of failing.
 */
export function readCard(track: MediaStreamTrack | null, point: { x: number; y: number }, priors: Priors, outer: AbortSignal, card?: ReadCard, frames?: HTMLCanvasElement[], own = false, spectator = false): Promise<ReadResult> {
  const yielded = new AbortController();
  if (spectator) spectatorJobs.add(yielded);
  const outerSignal = spectator ? AbortSignal.any([outer, yielded.signal]) : outer;
  return enqueue(async () => {
    const timeout = AbortSignal.timeout(READ_TIMEOUT_MS);
    const signal = AbortSignal.any([outerSignal, timeout]);
    try { return await readCardNow(track, point, priors, signal, card, frames, own); }
    catch (error) {
      if (timeout.aborted && !outerSignal.aborted) return fallbackRead(priors, "The read took too long. Showing cards from the decklist.");
      throw error;
    } finally { spectatorJobs.delete(yielded); }
  }, spectator, spectator ? 0 : 2);
}

/** A miss: no card found, an empty answer, or a reader error. Slow or aborted reads are not retried; the worker cannot stop a read it has begun. */
const tapMissed = (read: ReadResult) => read.noCard || (read.reader === "vision" ? !read.guesses.length && !read.faceDown : /reader failed/.test(read.note));
/** Another try must be able to end this long before the tap budget does. */
const RETRY_MARGIN_MS = 100;
/** The reader has answered a read or finished its setup in this epoch. Until then a Hybrid tap waits for the models instead of failing. */
let readerReadyEpoch = -1;
export const readerReady = () => readerReadyEpoch === recognizerEpoch;
const readyListeners = new Set<() => void>();
function markReaderReady(epoch: number) { if (readerReadyEpoch === epoch) return; readerReadyEpoch = epoch; for (const listener of readyListeners) listener(); }
/** True while a Hybrid reader is still loading its models: a tap waits for it, and the tray and reticle say so. */
export const readerLoading = () => cardReader() === "hybrid" && !readerReady();
/** Re-renders when the reader changes between loading and ready. */
export const useReaderLoading = () => useSyncExternalStore(listener => { readyListeners.add(listener); const unsubscribe = subscribeRecognitionBackend(listener); return () => { readyListeners.delete(listener); unsubscribe(); }; }, () => `${readerLoading()}:${cardReader()}`, () => "false:current").startsWith("true");
/** The tap reads a frame at least this old from a fresh grab: the press frame is stale after a wait. */
const STALE_FRAME_MS = 1500;
/** How long a tap may wait for a Hybrid reader that is still loading. The Current reader keeps TAP_READ_LIMIT_MS. */
export const tapReadLimitMs = () => cardReader() === "hybrid" && !readerReady() ? COLD_TAP_WAIT_MS : TAP_READ_LIMIT_MS;
const COLD_TAP_WAIT_MS = 20_000;
/** Signals of tap reads that were tried again. The table words a late end of such a read as "No card here". */
const retriedTaps = new WeakSet<AbortSignal>();
export const tapWasRetried = (signal: AbortSignal) => retriedTaps.has(signal);
/**
 * One foreground read of the visible video crop, in this browser.
 * A miss is read again inside the same queue slot (so the "Reading…" state stays and no scan can slip between): first the same frame
 * with every turn tried (a Tap read on the Current reader only), then the newest frame. A retry starts only if it can end inside the tap budget.
 * The caller's `tapDeadline` (a `performance.now()` time) can only shorten the default end of the tap budget, and every read in this slot takes its time budget from it.
 * `onStart` gets the `performance.now()` time the read began to run, after the queue wait. A cold reader loads its models inside that read and the load is not budgeted, so it gets the time the read ended instead.
 */
export function readTapCard(frame: HTMLCanvasElement, point: { x: number; y: number }, priors: Priors, signal: AbortSignal, own: boolean, nextCrop?: () => HTMLCanvasElement | undefined, fresh?: () => HTMLCanvasElement | undefined, tapDeadline?: number, onStart?: (at: number) => void) {
  const queuedAt = performance.now(), cold = tapReadLimitMs() !== TAP_READ_LIMIT_MS;
  return enqueue(async () => {
    const started = performance.now();
    // A cold reader's load is not part of the budget: it counts from the moment the read can run.
    onStart?.(started);
    // A cold reader's 20 s caller deadline must not loosen the retry cutoff: the default end (counted from the start for a cold reader) still applies.
    const ownEnd = (cold ? started : queuedAt) + TAP_READ_LIMIT_MS;
    const limitAt = Math.min(tapDeadline ?? ownEnd, ownEnd);
    const deadline = limitAt - RETRY_MARGIN_MS;
    let attempts = 1;
    try {
      // A tap that waited for the reader reads a new frame, not the one from the press.
      const first = started - queuedAt > STALE_FRAME_MS ? fresh?.() ?? frame : frame;
      let read = await readCardNow(null, point, priors, signal, undefined, [first], own, true, true, nextCrop, false, limitAt);
      if (!signal.aborted) markReaderReady(recognizerEpoch);
      // Hybrid already tries every turn on its first look unless compatibility/fallback is routing through Current,
      // and a click with a next frame (not a tap) already tries every turn: a repeat would give the same read.
      const effectiveReader = activeReaderPolicy ?? (read.readerDiagnostics?.model === "current" ? "current" : cardReader());
      const everyTurn = effectiveReader !== "hybrid" && !nextCrop;
      for (const retry of everyTurn ? ["every turn", "newest frame"] as const : ["newest frame"] as const) {
        const tried = performance.now() - started;
        if (!tapMissed(read) || signal.aborted || performance.now() + tried > deadline) break;
        const next = retry === "every turn" ? first : fresh?.();
        if (!next) break;
        attempts++; retriedTaps.add(signal);
        read = await readCardNow(null, point, priors, signal, undefined, [next], own, true, true, nextCrop, retry === "every turn", limitAt);
      }
      read.queueMs = Math.max(0, Math.round(started - queuedAt));
      if (cold) onStart?.(performance.now());
      return read;
    }
    finally { console.debug("[tap] local read", { queueMs: Math.round(started - queuedAt), readMs: Math.round(performance.now() - started), attempts, backend: recognitionBackendNow().backend, reader: cardReader() }); }
  }, false, 2);
}

/** Saves a confirmed card as a training sample. One sample per read; never throws. */
export async function recordFeedback(token: number, passcode: number, source: FeedbackSource): Promise<{ ok: boolean; note: string }> {
  const raw = raws.get(token); if (!raw?.feedback) return { ok: false, note: "" };
  const [vision, found] = await Promise.all([loadRecognizer(), loadMeta()]);
  const entry = found?.entries.find(item => item.passcode === passcode);
  if (!vision || !entry) return { ok: false, note: "" };
  raw.feedback = undefined;
  try { await vision.recordFeedback(raw, entry.cardId, source); return { ok: true, note: "Saved to the training set" }; }
  catch (error) { return { ok: false, note: error instanceof Error ? error.message : "The sample could not be saved" }; }
}

/** Last raw reads, kept so Ask AI can reuse the crop. The crop stays in this browser until the person asks. */
const raws = new Map<number, RawResult>(); let rawCount = 0;
function keep(raw: RawResult) { const id = ++rawCount; raws.set(id, raw); for (const old of raws.keys()) if (old <= id - 6) raws.delete(old); return id; }
export type AiAnswer = { status: "ok"; guess: Guess } | { status: "none" | "off" | "error"; note: string };
/** Sends the kept crop for an optional AI second opinion. Only the owner can use it. */
export async function askAi(token: number, signal?: AbortSignal): Promise<AiAnswer> {
  const raw = raws.get(token); const vision = await loadRecognizer();
  if (!raw?.cropJpeg || !vision) return { status: "error", note: "No card image is kept for this read. Click the card again." };
  try {
    const answer = await vision.askAI(raw, { explicitRequest: true, signal });
    if (answer.match) return { status: "ok", guess: { cardId: answer.match.passcode, name: answer.match.name, score: null, source: "ai" } };
    return { status: "none", note: "The AI could not read this card either." };
  } catch (error) {
    const message = error instanceof Error ? error.message : "AI reading failed";
    return { status: /disabled|owner/i.test(message) ? "off" : "error", note: message };
  }
}

/** Reads one card at a click point. Frames stay in this browser; only public passcodes leave it. */
function fallbackRead(priors: Priors, note: string): ReadResult {
  const ids = [...new Set([...priors.seen, ...priors.decklist])].slice(0, 5);
  return { guesses: ids.map(cardId => ({ cardId, name: "", score: null })), reader: ids.length ? "priors" : "none", frames: 0, note };
}
async function readCardNow(track: MediaStreamTrack | null, point: { x: number; y: number }, priors: Priors, signal: AbortSignal, card?: ReadCard, kept?: HTMLCanvasElement[], own = false, retry = true, tap = false, nextCrop?: () => HTMLCanvasElement | undefined, everyTurn = false, deadline?: number): Promise<ReadResult> {
  const fallback = (note: string) => fallbackRead(priors, note);
  if (!track && !kept?.length && !(own && ownBuffer)) return fallback("No camera frame available. Showing cards from the decklist.");
  const epoch = recognizerEpoch;
  let frames: ImageBitmap[] = [];
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    signal.throwIfAborted();
    const [vision, found] = await Promise.all([loadRecognizer(), loadMeta()]);
    signal.throwIfAborted();
    if (epoch !== recognizerEpoch) throw new Error("The card reader restarted");
    if (!vision || !found) return fallback("Card reader data is not installed here. Showing cards from the decklist.");
    // Keep the selected outline with the first held frame. The own feed's ring
    // supplies native frames without another camera sampling window.
    frames = kept?.length ? await Promise.all((card?kept.slice(0,1):kept).map(frame => createImageBitmap(frame)))
      : own && ownBuffer ? await ownFeedFrames().catch(() => track ? sampleFrames(track, signal) : [])
      : await sampleFrames(track!, signal);
    if (!frames.length) return fallback("The camera gave no frames. Showing cards from the decklist.");
    signal.throwIfAborted();
    const byId = entriesById.get(found)!;
    const recognitionPriors = priorsFor(found, priors);
    const keepCrop = !tap || own;
    if (tap) watchdog = setTimeout(() => {
      if (!signal.aborted || epoch !== recognizerEpoch) return;
      releaseRecognizer();
      void prewarmRecognizer();
    }, TAP_WORKER_STALL_MS);
    const result = await vision.recognize(frames, {
      clickPoint: point, k: 5, regionFallback: false, maxFrames: 1, budgetMs: tapBudget(deadline),
      ...(card ? { card: toQuad(card) } : {}),
      ...(tap ? { region: { x: 0, y: 0, w: 1, h: 1 }, preferUpright: !nextCrop && !everyTurn } : {}),
      ...(keepCrop ? { includeCrop: true, deferAICrop: true, includeFeedback: feedbackCapture } : {}),
      priors: recognitionPriors,
    });
    signal.throwIfAborted();
    if (result.timingsMs) reportReadTime(result.timingsMs.total);
    reportReaderRead(result.reader);
    const wire = toRemoteRecognitionResult(result, byId, "local");
    const guesses = wire.faceDown ? [] : result.candidates.flatMap(candidate => {
      const entry = byId.get(candidate.cardId);
      return entry ? [{ cardId: entry.passcode, name: entry.name, score: candidate.score }] : [];
    }).slice(0, 5);
    const read: ReadResult = { guesses, reader: "vision", frames: frames.length, note: (kept?.length ? `Sharpest of ${frames.length} buffered ${frames.length === 1 ? "frame" : "frames"}` : `Sharpest of ${frames.length} frames`) + (result.quality?.decklistVeto ? ". Card may not be in the decklist" : ""), sharpness: result.quality?.sharpness, tier: wire.tier, faceDown: wire.faceDown, covered: wire.covered, aiToken: result.cropJpeg ? keep(result) : undefined, visionTimingsMs: result.timingsMs, readerDiagnostics:result.reader, backend: result.backend };
    if (tap) {
      read.outline = result.detectedCard;
      read.noCard = !result.quality.detected && !read.guesses.length && !read.faceDown;
    }
    // Auto-detect reads an unsure card once more before it accepts it. A click does the same, and only when this read could pass.
    if ((!tap || nextCrop) && isBestMatch(read) && !result.quality?.fallback && !result.quality?.partial) {
      // The first read stands even when time runs out here: the person is asked, and no decklist fallback replaces it.
      read.agreed = await secondFrameAgrees(vision, result, point, recognitionPriors, signal, card, kept, own, nextCrop);
    }
    return read;
  } catch (error) {
    if (signal.aborted) throw error;
    if (retry && epoch !== recognizerEpoch) return readCardNow(track, point, priors, signal, card, kept, own, false, tap, nextCrop, everyTurn, deadline);
    console.warn("[remote read] failed", error);
    return fallback("The card reader failed. Showing cards from the decklist.");
  } finally {
    clearTimeout(watchdog);
    for (const frame of frames) frame.close();
  }
}

/** Reads one other frame. No other frame, an error, the end of the time limit or a different winner means no agreement, so the person is asked. */
async function secondFrameAgrees(vision: VisionRecognizer, first: RawResult, point: { x: number; y: number }, priors: RecognitionPriors, signal: AbortSignal, card?: ReadCard, kept?: HTMLCanvasElement[], own = false, nextCrop?: () => HTMLCanvasElement | undefined): Promise<boolean> {
  if (signal.aborted) return false;
  try {
    const used = card ? 0 : first.quality?.selectedFrameIndices?.[0] ?? 0;
    const canvas = nextCrop ? nextCrop() : kept?.[used === 0 ? 1 : 0];
    if (nextCrop && !canvas) return false;
    // The worker takes bitmaps it reads, so the frames of the first read are gone.
    const buffered = !canvas && own && ownBuffer ? await ownFeedFrames() : [];
    const frame = canvas ? await createImageBitmap(canvas) : buffered[0];
    for (const other of buffered.slice(1)) other.close();
    if (!frame) return false;
    try {
      signal.throwIfAborted();
      const another = () => vision.recognize([frame], { clickPoint: point, k: 5, regionFallback: false, maxFrames: 1, ...(card ? { card: toQuad(card) } : {}), ...(nextCrop ? { region: { x: 0, y: 0, w: 1, h: 1 } } : {}), priors });
      // The crop caller already has a UI deadline. Hold the lane until the
      // worker is free so a canceled second read cannot collide with the next click.
      const again = await (nextCrop ? another() : runUntilAbort(signal, another));
      if (signal.aborted) return false;
      // The same scores mean the same pixels (a low frame rate repeats frames): that is one read, not two.
      const repeated = again.candidates.slice(0, 2).every((candidate, index) => candidate.score === first.candidates[index]?.score);
      return !repeated && again.tier !== "low match" && again.candidates[0]?.cardId === first.candidates[0]?.cardId && !again.quality?.fallback && !again.quality?.partial && !again.quality?.covered;
    } finally { frame.close(); }
  } catch { return false; }
}

/** True when the card reader and its card index are installed here. False means a card check cannot run (the lobby skips it). */
export async function cardReaderInstalled(): Promise<boolean> {
  try { return !!(await loadRecognizer()) && !!(await loadMeta()); } catch { return false; }
}

export type Detection = { status: "ready"; cards: DetectedQuad[]; ms: number } | { status: "unavailable" | "error"; cards: []; note: string; timedOut?: boolean };
/** Finds every card in one frame. The bitmap is consumed. Without the card reader installed this answers "unavailable". */
export async function detectCards(frame: ImageBitmap, opts?:import("@yugidraft/vision").DetectOptions, backgroundSignal?: AbortSignal): Promise<Detection> {
  try {
    const vision = await loadRecognizer(); const found = await loadMeta();
    backgroundSignal?.throwIfAborted();
    if (!vision || !found) return { status: "unavailable", cards: [], note: "The card reader is not installed here." };
    return await enqueueScene(vision, async signal => {
      signal?.throwIfAborted();
      const start = performance.now();
      const cards = await vision.detectCards(frame, signal ? { ...opts, background: true } : opts, signal);
      signal?.throwIfAborted();
      return { status: "ready", cards: cards.map(card => ({ ...card, refined: !card.partial })), ms: Math.round(performance.now() - start) };
    }, backgroundSignal);
  } catch (error) {
    const timedOut = !!backgroundSignal && error instanceof DOMException && error.name === "TimeoutError";
    return { status: "error", timedOut, cards: [], note: error instanceof Error ? error.message : "The card detector failed." };
  } finally { frame.close(); }
}

/** A closed read ranks cards the owner has not shown yet. A remote requester gets the best match, plus cards already public at the table. */
export function remoteCandidates<T extends { cardId: number }>(ranked: T[], priors: Pick<Priors, "decklist" | "seen">): T[] {
  return ranked.filter((g, i) => i === 0 || !priors.decklist.length || priors.seen.includes(g.cardId)).slice(0, 5);
}

/** Adapter for RemoteVideo: the feed owner supplies its own scoped knowledge; only image matches leave it. */
export function makeRecognizeRawFeed(resolveNames: (ids: number[]) => Promise<Map<number, string>>, getPriors: () => Priors = () => ({decklist:[],seen:[]})): RecognizeRawFeed {
  return async ({ track, request, signal, spectator }) => {
    const priors = getPriors();
    const result = await readCard(track, { x: request.x, y: request.y }, priors, signal, undefined, undefined, true, !!spectator);
    if (result.reader !== "vision") return {candidates:[],tier:"low match",faceDown:!!result.faceDown,covered:!!result.covered};
    const names = await resolveNames(result.guesses.filter(g => !g.name).map(g => g.cardId));
    const all = result.guesses.map(g => ({ cardId: g.cardId, name: g.name || names.get(g.cardId) || `Card ${g.cardId}`, score: g.score ?? 0 }));
    const candidates = remoteCandidates(all, priors);
    return { candidates, tier: result.tier ?? "low match", faceDown: !!result.faceDown, covered: !!result.covered };
  };
}

type OwnBuffer = { sample(options?:{maxAgeMs?:number}): Promise<{frame:ImageBitmap;at:number}>; gray?(): import("@yugidraft/vision").GrayFrame | undefined; snapshot(): Promise<ImageBitmap[]>; stop(): void };
let ownBuffer: OwnBuffer | null = null; let ownVideo: HTMLVideoElement | null = null;
/** Starts the always-on native-resolution frame ring on the own feed. One per page; clicks and remote reads take their frames from it. */
export function attachOwnFeed(video: HTMLVideoElement) {
  if (ownVideo === video) return;
  ownBuffer?.stop(); ownBuffer = null; ownVideo = video;
  void prepareOwnReader().catch(()=>undefined);
  void import("@yugidraft/vision").then(({ createOwnFeedBuffer }) => { if (ownVideo === video) ownBuffer = createOwnFeedBuffer(video) as OwnBuffer; }).catch(error => { console.warn("[remote field] own camera buffer failed", error); });
}

/** Shared by the table and its lobby preview; the resident worker warms once. */
export async function prepareOwnReader(priors?:Priors) {
  const epoch = recognizerEpoch;
  await holdGpuRetry((async () => {
    const [reader,found]=await Promise.all([loadRecognizer(),loadMeta()]);
    try {
      if(reader&&found){const began=performance.now();await enqueue(()=>reader.prepare(priors?{priors:priorsFor(found,priors,false)}:undefined));if(epoch===recognizerEpoch){markReaderReady(epoch);console.debug("[tap] reader warmup",{ms:Math.round(performance.now()-began),ready:true,reader:cardReader(),source:"prepare"});}}
      if (epoch === recognizerEpoch) finishGpuRestart(Boolean(reader && found));
    } catch (error) {
      if (epoch === recognizerEpoch) finishGpuRestart(false, error instanceof Error ? error.message : undefined);
      throw error;
    }
  })());
}
export function detachOwnFeed(video: HTMLVideoElement) {
  if (ownVideo !== video) return;
  ownBuffer?.stop(); ownBuffer = null; ownVideo = null; lastOwnSampleAt = undefined;
}
/** Clones of the buffered frames (up to 6, newest second). The caller closes them. */
export function ownFeedFrames(): Promise<ImageBitmap[]> {
  return ownBuffer ? ownBuffer.snapshot() : Promise.reject(new Error("The own feed is not buffered"));
}

let lastOwnSampleAt: number | undefined;
const OWN_SAMPLE_GAP_MS = 100;
/** Minimal shared-reader bridge for the owner-only field watcher. Manual reads take priority. */
export async function ownFieldResources(getPriors: () => Priors) {
  const [reader, found] = await Promise.all([loadRecognizer(), loadMeta()]);
  if (!reader || !found) return null;
  // A new watcher can sample immediately, without inheriting the previous watcher's pacing delay.
  lastOwnSampleAt = undefined;
  return {
    recognizer: {
      get detectorBackend() { return reader.detectorBackend; },
      get detectorTimingsMs() { return reader.detectorTimingsMs; },
      get separateDetector() { return reader.separateDetector; },
      prepare:(opts?:import("@yugidraft/vision").PrepareOptions)=>enqueue(()=>reader.prepare({priors:priorsFor(found,getPriors()),...opts})),
      detectCards: (frame: ImageBitmap | ImageData, opts?:import("@yugidraft/vision").DetectOptions) => { pendingDetectJobs++; return enqueueScene(reader, () => reader.detectCards(frame as ImageBitmap,opts)).finally(() => { pendingDetectJobs--; }); },
      recognize: (frames: ImageBitmap[] | ImageData[], opts?: import("@yugidraft/vision").RecognizeOptions) => enqueue(() => reader.recognize(frames as ImageBitmap[], opts), false, opts?.priority === "high" ? 1 : 0).then(result => { if (result.timingsMs) reportReadTime(result.timingsMs.total); reportReaderRead(result.reader); return result; }) as Promise<import("@yugidraft/vision").RecognitionResult>,
    },
    buffer: { gray: () => ownBuffer?.gray?.(), sample: async (options?:{maxAgeMs?:number;urgent?:boolean}) => {
      // While the sent video is CPU limited, wait between samples so real passes come at most every slow x 100 ms.
      // Each bitmap belongs to the watcher once returned: always sample a fresh one after the wait.
      // An urgent sample (a new card just came to rest, short window set by the watcher) skips that wait.
      const slow = options?.urgent ? 1 : visionPaceFactor();
      if (slow > 1 && lastOwnSampleAt !== undefined) {
        const remaining = slow * OWN_SAMPLE_GAP_MS - (Date.now() - lastOwnSampleAt);
        if (remaining > 0) await new Promise(resolve => setTimeout(resolve, remaining));
      }
      if (!ownBuffer) return Promise.reject(new Error("Waiting for the own camera buffer"));
      const sample = await ownBuffer.sample(options);
      lastOwnSampleAt = Date.now();
      return sample;
    } },
    // Own-seat zone watch. The device gate selects the ordinary or light budget.
    zoneInstant: zoneInstantOption(pickZoneTier, recognitionBackendNow().backend, recognitionBackendNow().ms),
    getPriors: () => priorsFor(found, getPriors()),
    zoomSets: true, // The own-feed ring supplies native ImageBitmaps.
    cpuBusy: (urgent?: boolean) => (urgent ? pendingDetectJobs : pendingJobs) > 0,
    entries: found.entries,
  };
}
