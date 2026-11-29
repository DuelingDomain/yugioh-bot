import { useSyncExternalStore } from "react";
import type { TwinCard } from "@yugidraft/shared/remote";
import { createFieldAnalyzer, createTapPreread, fieldCenter, hitTestQuad, tapFieldPresence, type DetectedQuad, type FieldCalibration, type FieldFormat } from "@yugidraft/vision";
import { visionPaceFactor } from "@/lib/remote/send-health-store";
import { loadCards, warmCardArt } from "./catalog";
import { detectCards, readerBusy, runUntilAbort, type PeekAnswer, type ReadCard } from "./recognizer";
import type { Pt } from "./quads";

const PRESENCE_SAMPLE_MS = 225;
const ACTIVE_SAMPLE_MS = 300;
const IDLE_SAMPLE_MS = 450;
const JOB_GAP_MS = 850;
const RETRY_MS = 2000;
const TIMEOUT_RETRY_MS = 10_000;
const FRAME_WIDTH = 320;

export type ClearMatSince = (since: number, options?: { refresh?: boolean }) => boolean;
type Observation = { scope: string; seat: number; ref: string; at: number } &
  ({ present: true } | { present: false; clearMatSince?: ClearMatSince });
const listeners = new Set<(event: Observation) => void>();
export function onTapFieldDeparture(listener: (event: Observation) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

type CardOrigin = Pick<TwinCard, "ref" | "zone" | "slot" | "faceUp">;
type Identity = { cardId: number; name: string };
type Capture = (quad: Pt[]) => ((card: CardOrigin) => void) | undefined;
const captures = new Map<string, Capture>();
/** One tap-verified card of this camera: its shared ref, where it sits in the video (0..1) and the spot it was confirmed in. */
export type TapFieldCard = { ref: string; zone: string; slot?: number; quad: Pt[] };
/** A card counts as still there when a presence sample matched its look within this time (the tap itself counts as a sample). */
const VERIFIED_MS = 2500;
const verifiedCards = new Map<number, () => TapFieldCard[]>();
/** The paper cards this camera's owner tapped and that are still seen in the same spot, face up. Local to this page: the caller decides what is public. */
export const tapFieldCards = (seat: number): TapFieldCard[] => verifiedCards.get(seat)?.() ?? [];
const scopeKey = (scope: string, seat: number) => `${scope}:${seat}`;
/** Capture at the tap. The saved ref can arrive later, after the paper card moved. */
export const captureTapFieldCard = (scope: string, seat: number, quad: Pt[]) => captures.get(scopeKey(scope, seat))?.(quad);

/** Rescan in Tap mode: forget this camera's local read cache and run one pre-scan pass. Local only; it never writes the board. */
let rescanState: "idle" | "scanning" | "ready" = "idle";
const rescanListeners = new Set<() => void>();
const rescanners = new Map<number, () => void>();
let rescanTimer: ReturnType<typeof setTimeout> | undefined;
const notifyRescan = () => { for (const listener of rescanListeners) listener(); };
const subscribeRescan = (listener: () => void) => { rescanListeners.add(listener); return () => { rescanListeners.delete(listener); }; };
const setRescan = (state: typeof rescanState) => { if (rescanState === state) return; rescanState = state; notifyRescan(); };
/** The Tap rescan state: idle, scanning ("Rescanning…") or ready (shown for a moment after the pass ends). */
export const useTapRescanState = () => useSyncExternalStore(subscribeRescan, () => rescanState, () => "idle" as const);
/** True while the seat has a running pre-read feed (duel live, camera on and not muted): the only time a Tap rescan can run. */
export const useTapRescanAvailable = (seat: number) => useSyncExternalStore(subscribeRescan, () => rescanners.has(seat), () => false);
/** The first pre-scan pass ended (or 3 s passed): show Ready for a moment. */
function endRescan() {
  if (rescanState !== "scanning") return;
  clearTimeout(rescanTimer); setRescan("ready");
  rescanTimer = setTimeout(() => setRescan("idle"), 1500);
}
/** Starts a Tap-mode rescan for my seat's pre-read feed. False when no such feed is running or one is already scanning. */
export function rescanTapField(seat: number): boolean {
  const rescan = rescanners.get(seat);
  if (!rescan || rescanState === "scanning") return false;
  clearTimeout(rescanTimer); setRescan("scanning"); rescan();
  rescanTimer = setTimeout(endRescan, 3000);
  return true;
}

type FieldPresence = {
  origin: CardOrigin;
  card: DetectedQuad;
  look: number[];
  halo?: number[];
  /** The last time the card was seen in its spot (the tap, then each matching sample). */
  verifiedAt?: number;
  missingSince?: number;
  missing?: 'clear' | 'changed';
  reported?: 'clear' | 'changed';
};

// All feeds share one sampler and inference budget. Pixel samples continue while a reader job runs.
type Feed = { nextAt: number; tick(at: number): void };
const feeds = new Set<Feed>();
let timer: ReturnType<typeof setTimeout> | undefined;
let jobRunning = false;
let nextJobAt = -Infinity;
let retryAfterTimeout = -Infinity;

function schedule() {
  clearTimeout(timer);
  timer = feeds.size ? setTimeout(run, Math.max(0, Math.min(...[...feeds].map(feed => feed.nextAt)) - performance.now())) : undefined;
}

function run() {
  timer = undefined;
  const at = performance.now();
  for (const feed of feeds) {
    if (feed.nextAt > at) continue;
    try { feed.tick(at); } catch { /* A failed frame can retry on the next sample. */ }
    feeds.delete(feed);
    feeds.add(feed);
    break;
  }
  schedule();
}

export function watchTapFeed(options: {
  video: HTMLVideoElement;
  capture(): HTMLCanvasElement | null;
  format: FieldFormat;
  calibration?: FieldCalibration;
  field?: { scope: string; seat: number; current(ref: string): CardOrigin | undefined; recover(point: Pt, identity: Identity): CardOrigin | undefined };
  tracked(point: Pt): boolean;
  peek(frame: HTMLCanvasElement, card: ReadCard, signal: AbortSignal): Promise<PeekAnswer>;
}) {
  const { video, field } = options;
  const key = field && scopeKey(field.scope, field.seat);
  const stop = new AbortController();
  const analyze = createFieldAnalyzer();
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const observed = new Map<string, FieldPresence>();
  let tracker: ReturnType<typeof createTapPreread> | undefined;
  let scope = "", lastVideoTime = -1, lastSample = -Infinity, retryAt = -Infinity;
  let lastFrame: ReturnType<typeof sample>;
  let rescanWaiting = false;
  const feed: Feed = { nextAt: 0, tick };

  function deferRetry(timedOut?: boolean) {
    if (timedOut) retryAfterTimeout = performance.now() + TIMEOUT_RETRY_MS;
    else retryAt = performance.now() + RETRY_MS;
  }

  function syncFrameSize() {
    const size = video.videoWidth && video.videoHeight ? `${video.videoWidth}x${video.videoHeight}` : "";
    if (size !== scope) {
      scope = size;
      tracker = size ? createTapPreread(options.calibration, options.format) : undefined;
      analyze.reset(); observed.clear();
      lastVideoTime = -1;
      lastSample = -Infinity;
      lastFrame = undefined;
      retryAt = -Infinity;
    }
  }

  function sample(at: number) {
    if (!context || video.readyState < 2 || document.hidden || !video.videoWidth || !video.videoHeight) return;
    const width = Math.min(FRAME_WIDTH, video.videoWidth), height = Math.max(3, Math.round(video.videoHeight * width / video.videoWidth));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    try {
      context.drawImage(video, 0, 0, width, height);
      return analyze(context.getImageData(0, 0, width, height), at);
    } catch { /* A replaced or inaccessible frame supplies no observation. */ }
  }

  function sampleNewFrame(at: number) {
    const videoTime = video.currentTime;
    if (videoTime === lastVideoTime) return;
    const pixels = sample(at);
    if (!pixels) return;
    lastVideoTime = videoTime;
    lastSample = at;
    lastFrame = pixels;
    return pixels;
  }

  function clearMatSince(entry: FieldPresence, since: number, { refresh = true } = {}) {
    if (stop.signal.aborted || document.hidden || video.readyState < 2) return false;
    if (refresh) syncFrameSize();
    else if (scope !== `${video.videoWidth}x${video.videoHeight}`) return false;
    const { origin } = entry;
    const card = field?.current(origin.ref);
    if (observed.get(origin.ref) !== entry || card?.zone !== origin.zone || card.slot !== origin.slot || card.faceUp !== origin.faceUp) return false;
    const at = performance.now();
    const pixels = refresh && video.currentTime !== lastVideoTime ? sampleNewFrame(at) : lastFrame;
    return !!pixels && lastSample > since && at - lastSample <= 2 * PRESENCE_SAMPLE_MS &&
      tapFieldPresence(pixels, entry.card, entry.look, entry.halo) === 'clear';
  }

  function anchor(frame: NonNullable<ReturnType<typeof sample>>, card: DetectedQuad) {
    const selected = tracker;
    const look = frame.appearance?.(card), halo = frame.halo?.(card);
    if (!selected || !look?.length || (frame.touched?.(card) ?? 0) > .035 || frame.edgeGrip?.(card) === "grip") return;
    return (origin: CardOrigin) => {
      if (tracker !== selected || stop.signal.aborted) return;
      observed.set(origin.ref, { origin, card, look, halo, verifiedAt: performance.now() });
      feed.nextAt = Math.min(feed.nextAt, performance.now() + PRESENCE_SAMPLE_MS);
      schedule();
    };
  }

  function capture(quad: Pt[]) {
    syncFrameSize();
    if (quad.length !== 4) return;
    const frame = sample(performance.now());
    if (frame) return anchor(frame, { quad, kind: "face-up", partial: false, confidence: 1 });
  }

  function observe(frame: NonNullable<ReturnType<typeof sample>>, at: number) {
    if (!field) return;
    for (const [ref, entry] of observed) {
      const current = field.current(ref);
      if (!current || current.zone !== "departing" && (current.zone !== entry.origin.zone || current.slot !== entry.origin.slot)) {
        observed.delete(ref);
        continue;
      }
      const presence = tapFieldPresence(frame, entry.card, entry.look, entry.halo);
      if (current.zone !== "departing" && current.faceUp !== entry.origin.faceUp) {
        // A one-tap Set kept this copy in its slot. Its new face is its baseline.
        if (presence === undefined) continue;
        const look = frame.appearance?.(entry.card);
        if (look?.length) observed.set(ref, { origin: current, card: entry.card, look, halo: frame.halo?.(entry.card), verifiedAt: at });
        continue;
      }
      if (presence === 'present') entry.verifiedAt = at;
      if (presence === undefined || presence === 'present') {
        entry.missingSince = undefined;
        entry.missing = undefined;
        if (presence === undefined || !entry.reported) continue;
        entry.reported = undefined;
      } else {
        if (entry.missing !== presence) entry.missingSince = at;
        entry.missing = presence;
        entry.missingSince ??= at;
        if (entry.reported === presence || entry.reported === 'clear' || at - entry.missingSince < 110) continue;
        entry.reported = presence;
      }
      const location = { scope: field.scope, seat: field.seat, ref, at };
      const event: Observation = presence === 'present' ? { ...location, present: true } : {
        ...location, present: false, clearMatSince: presence === 'clear' ? (since, options) => clearMatSince(entry, since, options) : undefined,
      };
      for (const listener of listeners) listener(event);
    }
  }

  function tick(at: number) {
    const pace = visionPaceFactor();
    feed.nextAt = at + (observed.size ? PRESENCE_SAMPLE_MS : IDLE_SAMPLE_MS * pace);
    if (document.hidden) return;
    syncFrameSize();
    const current = tracker;
    if (!current) return;
    const pixels = sampleNewFrame(at);
    if (!pixels) return;
    observe(pixels, at);
    const scan = current.sample(pixels, at);
    const next = current.next(card => options.tracked(fieldCenter(card)));
    if (!observed.size && (next || scan || (pixels.scene?.sinceMark ?? 0) > 2)) feed.nextAt = at + ACTIVE_SAMPLE_MS * pace;
    if ((!next && !scan) || jobRunning || readerBusy() || at < Math.max(nextJobAt, retryAt, retryAfterTimeout)) return;
    jobRunning = true;
    nextJobAt = at + JOB_GAP_MS * pace;
    const signal = stop.signal, scanPass = !next && rescanWaiting;
    void runUntilAbort(signal, async () => {
      if (next) {
        const frame = options.capture();
        if (!frame) return;
        const answer = await options.peek(frame, next.card, signal);
        signal.throwIfAborted();
        syncFrameSize();
        if (document.hidden || current !== tracker) return;
        if (answer.status !== "ready") { deferRetry(answer.timedOut); return; }
        const latest = sample(performance.now());
        if (!latest || !current.currentFront(next, latest)) return;
        const { peek } = answer;
        const identity = peek.tier === "sure" && !peek.faceDown && !peek.covered && peek.cardId
          ? { cardId: peek.cardId, name: peek.name ?? `Card ${peek.cardId}` } : undefined;
        current.finish(next, identity);
        if (identity) {
          void loadCards([identity.cardId], { preload: true });
          warmCardArt([identity.cardId], ["full"]);
        }
        // A saved tap can be reconnected after a feed restart only when the
        // same named paper card is visible in the remembered spot again.
        const recovered = identity && field?.recover(fieldCenter(next.card), identity);
        if (recovered && !observed.has(recovered.ref)) anchor(latest, next.card)?.(recovered);
      } else {
        const bitmap = await createImageBitmap(canvas);
        if (signal.aborted || document.hidden || readerBusy()) { bitmap.close(); return; }
        const found = await detectCards(bitmap, { shadowPass: false }, signal);
        signal.throwIfAborted();
        syncFrameSize();
        if (document.hidden || current !== tracker) return;
        if (found.status !== "ready") { deferRetry(found.timedOut); return; }
        pixels.scene?.mark();
        current.sample(pixels, at, found.cards);
      }
    }).catch(() => { retryAt = performance.now() + RETRY_MS; }).finally(() => { jobRunning = false; if (scanPass) { rescanWaiting = false; endRescan(); } });
  }

  /** Tap Rescan: a fresh tracker, no cached frame, and no wait before the next detection job. */
  function rescan() {
    rescanWaiting = true;
    syncFrameSize();
    tracker = scope ? createTapPreread(options.calibration, options.format) : undefined;
    analyze.reset();
    lastVideoTime = -1; lastSample = -Infinity; lastFrame = undefined;
    retryAt = -Infinity; retryAfterTimeout = -Infinity; nextJobAt = -Infinity;
    feed.nextAt = 0; schedule();
  }
  const visibility = () => {
    if (!document.hidden) return;
    tracker = scope ? createTapPreread(options.calibration, options.format) : undefined;
    analyze.reset();
    lastSample = -Infinity;
    lastFrame = undefined;
    for (const entry of observed.values()) entry.missingSince = undefined;
  };
  document.addEventListener("visibilitychange", visibility);
  if (key) captures.set(key, capture);
  const verified = () => {
    const now = performance.now();
    return [...observed.values()].flatMap(({ origin, card, verifiedAt, missing, reported }) => {
      const saved = field?.current(origin.ref);
      return saved?.faceUp && origin.faceUp && saved.zone === origin.zone && saved.slot === origin.slot && !missing && !reported && verifiedAt !== undefined && now - verifiedAt <= VERIFIED_MS && !stop.signal.aborted
        ? [{ ref: origin.ref, zone: origin.zone, ...(origin.slot !== undefined ? { slot: origin.slot } : {}), quad: card.quad }] : [];
    });
  };
  if (field) verifiedCards.set(field.seat, verified);
  if (field) { rescanners.set(field.seat, rescan); notifyRescan(); }
  feeds.add(feed);
  schedule();

  return {
    hit(point: Pt) {
      const at = performance.now();
      syncFrameSize();
      if (!tracker || at - lastSample > 500 && video.currentTime === lastVideoTime) return;
      const pixels = sample(at);
      if (!pixels) return;
      const track = tracker.hit(point, pixels);
      if (track?.identity) {
        const current = tracker;
        return { card: track.card, identity: track.identity, invalidate: () => current.finish(track) };
      }
      const bindings = [...observed.values()];
      const bound = bindings[hitTestQuad(bindings.map(entry => entry.card), point)];
      if (!bound) return;
      const { origin, card, look, halo, reported } = bound;
      const saved = field?.current(origin.ref);
      if (!saved || saved.zone !== origin.zone || saved.slot !== origin.slot || saved.faceUp !== origin.faceUp) return;
      const presence = tapFieldPresence(pixels, card, look, halo) ?? reported;
      if (presence === 'changed') return { changedRef: origin.ref };
    },
    stop() {
      stop.abort();
      if (key && captures.get(key) === capture) captures.delete(key);
      if (field && verifiedCards.get(field.seat) === verified) verifiedCards.delete(field.seat);
      if (field && rescanners.get(field.seat) === rescan) { rescanners.delete(field.seat); notifyRescan(); }
      feeds.delete(feed);
      if (!feeds.size) nextJobAt = -Infinity;
      schedule();
      document.removeEventListener("visibilitychange", visibility);
    },
  };
}
