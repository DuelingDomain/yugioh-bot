import { ConnectionQuality, Track, type RemoteVideoTrack } from "livekit-client";
import {
  REMOTE_VIDEO_CONTROL_TOPIC, REMOTE_VIDEO_PATH, REMOTE_VIDEO_ROOM_SEAT, RemoteVideoCodec, RemoteVideoFlags, RemoteVideoType,
  decodeRemoteVideoFrame, decodeRemoteVideoJson, encodeRemoteVideoJson, hasRemoteVideoFlag, type RemoteVideoFrame,
} from "@yugidraft/shared/ws/remote-video-protocol";
import type { VideoFeed } from "./video";

/**
 * Table video over the `/remote-video` WebSocket relay (see `remote-video-protocol.ts` and `packages/ws/src/remote-video-relay.ts`).
 * Verified Discord Activities inject `RTCPeerConnection = null`, so LiveKit cannot run there. This viewer receives the encoded
 * frames of every seat's camera companion, decodes them with WebCodecs (VP8, H.264) or `createImageBitmap` (JPEG), and draws them
 * on one offscreen canvas per seat. The canvas goes to a `<video>` through `captureStream`, so the UI attaches it like a LiveKit track.
 *
 * Frame contract with the publisher:
 * - CONFIG without KEYFRAME: the payload is the decoder description (H.264 `avcC`); an empty payload clears it. The decoder resets.
 * - CONFIG with KEYFRAME: a new stream whose config is in-band (VP8, or H.264 Annex B). The decoder resets, without a description.
 * - KEYFRAME: decodable alone. Delta frames are only fed after a keyframe, and never after a reset until the next keyframe.
 * - JPEG: every frame is a keyframe (independently decodable).
 */

/**
 * The same answer as livekit-client, so the relay and LiveKit are never both chosen or both skipped: its import above restores
 * `RTCPeerConnection` from the webkit name when only that name is left. Keep that import a value import.
 */
export const isWebRtcAvailable = () => typeof window !== "undefined" && typeof window.RTCPeerConnection === "function";

/** Largest canvas side. The relay limits a frame to 256 KB, so a real stream never comes near it. */
const MAX_SIDE = 4096;
/** Frames waiting in a decoder before the viewer gives up on the chain and waits for the next keyframe. */
const MAX_DECODE_QUEUE = 6;
/** JPEG frames decoding at the same time. A newer frame never waits for an older one: older results are dropped. */
const MAX_JPEG_IN_FLIGHT = 2;
const AUTH_TIMEOUT_MS = 10_000;
const RETRY_MAX_MS = 30_000;
const H264_CODEC = "avc1.42001f";
const VP8_CODEC = "vp8";
/** `/connection` answers that a new token cannot change: signed out, no access, no table, or a seat conflict. */
const TERMINAL_HTTP = new Set([401, 403, 404, 409]);
/** The relay revoked access (pair revoked, seat or spectator slot lost). */
const CLOSE_REVOKED = 4403;

/** A failure that a retry cannot fix. The viewer stops and reports `disconnected`. */
class TerminalVideoError extends Error {}

type Drawable = VideoFrame | ImageBitmap;
const sizeOf = (frame: Drawable) => "displayWidth" in frame ? { width: frame.displayWidth, height: frame.displayHeight } : { width: frame.width, height: frame.height };
const clampSide = (value: number) => Math.max(1, Math.min(MAX_SIDE, Math.round(value) || 1));

/**
 * The part of LiveKit's `RemoteVideoTrack` that the table UI uses (`isLocal`, `kind`, `attach`, `detach`). Frames are drawn on an
 * offscreen canvas; `<video>` elements play the canvas through one `captureStream(30)` stream. Where `captureStream` is missing
 * (jsdom, very old browsers) frames are still drawn on the canvas, and `attach` only prepares the element.
 */
export class WsRemoteVideoTrack {
  readonly isLocal = false;
  readonly kind = Track.Kind.Video;
  readonly attachedElements: HTMLMediaElement[] = [];
  /** Frames drawn so far. Zero until the first picture. */
  frames = 0;
  private canvas: HTMLCanvasElement | null;
  private context: CanvasRenderingContext2D | null = null;
  private stream: MediaStream | undefined;
  private disposed = false;
  constructor(readonly seat: number) {
    this.canvas = typeof document !== "undefined" ? document.createElement("canvas") : null;
    if (this.canvas) { this.canvas.width = 2; this.canvas.height = 2; }
  }
  /** The canvas stream, created on first use. Undefined where `captureStream` is unavailable or after dispose. */
  get mediaStream(): MediaStream | undefined { return this.ensureStream(); }
  get mediaStreamTrack(): MediaStreamTrack | undefined { return this.ensureStream()?.getVideoTracks()[0]; }
  get width() { return this.canvas?.width ?? 0; }
  get height() { return this.canvas?.height ?? 0; }
  private ensureStream() {
    if (this.stream || this.disposed || !this.canvas) return this.stream;
    const capture = (this.canvas as HTMLCanvasElement & { captureStream?: (fps?: number) => MediaStream }).captureStream;
    if (typeof capture !== "function") return undefined;
    // Prefer manual frame push (`captureStream(0)` + `requestFrame()`) so the browser never runs a redundant
    // 30fps canvas readback timer when no new frame arrived (major CPU/GPU win on Discord Phoenix & low-end PCs).
    try {
      const manual = capture.call(this.canvas, 0);
      const track = manual.getVideoTracks()[0] as (MediaStreamTrack & { requestFrame?: () => void }) | undefined;
      if (track && typeof track.requestFrame === "function") {
        this.stream = manual;
      } else {
        for (const t of manual.getTracks()) t.stop();
        this.stream = capture.call(this.canvas, 20);
      }
    } catch { this.stream = undefined; }
    return this.stream;
  }
  attach(el?: HTMLMediaElement): HTMLMediaElement {
    const target = el ?? document.createElement("video");
    const stream = this.ensureStream();
    if (stream && target.srcObject !== stream) target.srcObject = stream;
    target.muted = true;
    target.autoplay = true;
    if ("playsInline" in target) (target as HTMLVideoElement).playsInline = true;
    if (!this.attachedElements.includes(target)) this.attachedElements.push(target);
    // If a frame was already drawn onto the canvas before `<video>` mounted, push it into `captureStream(0)` immediately.
    if (this.frames > 0) {
      const track = stream?.getVideoTracks()[0] as (MediaStreamTrack & { requestFrame?: () => void }) | undefined;
      track?.requestFrame?.();
    }
    try { const playing = target.play() as Promise<void> | undefined; if (playing && typeof playing.catch === "function") playing.catch(() => undefined); } catch { /* jsdom has no media playback. */ }
    return target;
  }
  detach(el?: HTMLMediaElement): HTMLMediaElement[] {
    const targets = el ? [el] : [...this.attachedElements];
    for (const target of targets) {
      if (this.stream && target.srcObject === this.stream) target.srcObject = null;
      const index = this.attachedElements.indexOf(target);
      if (index >= 0) this.attachedElements.splice(index, 1);
    }
    return targets;
  }
  /** Draws one decoded frame and closes it at once, also when it cannot be drawn: no GPU frame or bitmap is ever kept. */
  drawFrame(frame: Drawable, width: number, height: number) {
    try {
      if (this.disposed || !this.canvas) return;
      // A hidden page shows nothing: skip the GPU work. The first picture is always drawn, so the track can appear.
      if (typeof document !== "undefined" && document.hidden && this.frames > 0) return;
      const size = sizeOf(frame);
      const w = clampSide(width || size.width), h = clampSide(height || size.height);
      if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
      this.context ??= this.canvas.getContext("2d", { alpha: false, desynchronized: true });
      if (!this.context) return;
      this.context.drawImage(frame as CanvasImageSource, 0, 0, w, h);
      const track = this.stream?.getVideoTracks()[0] as (MediaStreamTrack & { requestFrame?: () => void }) | undefined;
      track?.requestFrame?.();
      this.frames++;
    } catch { /* A frame that cannot be drawn is skipped. */ }
    finally { try { frame.close(); } catch { /* Already closed. */ } }
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.detach();
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.stream = undefined; this.context = null;
    if (this.canvas) { this.canvas.width = 0; this.canvas.height = 0; }
    this.canvas = null;
  }
}

/** Decodes one seat's stream into its track. Never feeds a delta frame before a keyframe or after a reset. */
class SeatDecoder {
  readonly track: WsRemoteVideoTrack;
  private decoder: VideoDecoder | undefined;
  private codec: number = RemoteVideoCodec.NONE;
  private width = 0;
  private height = 0;
  private description: Uint8Array<ArrayBuffer> | undefined;
  private needKey = true;
  private preferSoftware = false;
  private decodeErrors = 0;
  private jpegSeq = 0;
  private jpegDrawn = 0;
  private jpegInFlight = 0;
  private closed = false;
  private warned = false;
  constructor(seat: number, private firstFrame: () => void, private failed: (error: Error) => void) {
    this.track = new WsRemoteVideoTrack(seat);
  }
  /** Closes the decoder. The next frame that is fed must be a keyframe. */
  reset() {
    this.needKey = true;
    const decoder = this.decoder; this.decoder = undefined;
    if (decoder && decoder.state !== "closed") { try { decoder.close(); } catch { /* Already closed. */ } }
  }
  push(frame: RemoteVideoFrame) {
    if (this.closed) return;
    const key = hasRemoteVideoFlag(frame.flags, RemoteVideoFlags.KEYFRAME), config = hasRemoteVideoFlag(frame.flags, RemoteVideoFlags.CONFIG);
    if (frame.codec === RemoteVideoCodec.JPEG) {
      if (this.codec !== RemoteVideoCodec.JPEG) { this.reset(); this.codec = RemoteVideoCodec.JPEG; this.description = undefined; }
      this.pushJpeg(frame);
      return;
    }
    if (frame.codec !== RemoteVideoCodec.VP8 && frame.codec !== RemoteVideoCodec.H264) return;
    const sized = frame.width > 0 && frame.height > 0;
    if (frame.codec !== this.codec || (sized && (frame.width !== this.width || frame.height !== this.height))) {
      this.reset();
      if (frame.codec !== this.codec) { this.preferSoftware = false; this.decodeErrors = 0; }
      this.codec = frame.codec;
      if (frame.codec !== RemoteVideoCodec.H264) this.description = undefined;
    }
    if (sized) { this.width = frame.width; this.height = frame.height; }
    if (config) {
      this.reset();
      // Without a keyframe, the payload is the description; with one, the config is in-band.
      this.description = !key && frame.payload.byteLength ? frame.payload.slice() : undefined;
      if (!key) return;
    }
    if (!key && (this.needKey || !this.decoder)) return;
    if (key && !this.decoder && !this.open()) return;
    const decoder = this.decoder!;
    if (!key && decoder.decodeQueueSize > MAX_DECODE_QUEUE) { this.reset(); return; }
    try {
      // `frame.payload` is a view into the message's own ArrayBuffer, which nothing reuses: no copy is needed.
      decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp: frame.timestampMs * 1000, data: frame.payload as Uint8Array<ArrayBuffer> }));
      if (key) this.needKey = false;
    } catch { this.reset(); }
  }
  private open() {
    if (typeof VideoDecoder !== "function" || typeof EncodedVideoChunk !== "function") {
      if (!this.warned) { this.warned = true; this.failed(new Error("This browser cannot decode table video.")); }
      return false;
    }
    const decoder: VideoDecoder = new VideoDecoder({
      output: output => {
        if (this.closed || this.decoder !== decoder) { output.close(); return; }
        this.decodeErrors = 0;
        const first = this.track.frames === 0;
        this.track.drawFrame(output, output.displayWidth, output.displayHeight);
        if (first && this.track.frames > 0) this.firstFrame();
      },
      // The decoder is closed by the error: drop it, switch to software decode if HW failed, and wait for the next keyframe.
      error: () => {
        if (this.decoder === decoder) {
          this.decoder = undefined;
          this.needKey = true;
          this.decodeErrors++;
          if (this.track.frames === 0 || this.decodeErrors >= 2) this.preferSoftware = true;
        }
      },
    });
    try {
      decoder.configure({
        codec: this.codec === RemoteVideoCodec.VP8 ? VP8_CODEC : H264_CODEC,
        ...(this.codec === RemoteVideoCodec.H264 && this.description ? { description: this.description } : {}),
        ...(this.width && this.height ? { codedWidth: this.width, codedHeight: this.height } : {}),
        hardwareAcceleration: this.preferSoftware ? "prefer-software" : "prefer-hardware",
        optimizeForLatency: true,
      });
    } catch {
      try { decoder.close(); } catch { /* Already closed. */ }
      this.decodeErrors++;
      if (!this.preferSoftware) this.preferSoftware = true;
      return false;
    }
    this.decoder = decoder; this.needKey = true;
    return true;
  }
  private pushJpeg(frame: RemoteVideoFrame) {
    if (this.jpegInFlight >= MAX_JPEG_IN_FLIGHT || typeof createImageBitmap !== "function") return;
    const seq = ++this.jpegSeq;
    this.jpegInFlight++;
    const blob = new Blob([frame.payload as Uint8Array<ArrayBuffer>], { type: "image/jpeg" });
    createImageBitmap(blob).then(bitmap => {
      // A newer frame already drew, or the seat left: close at once.
      if (this.closed || seq < this.jpegDrawn) { bitmap.close(); return; }
      this.jpegDrawn = seq;
      const first = this.track.frames === 0;
      this.track.drawFrame(bitmap, frame.width || bitmap.width, frame.height || bitmap.height);
      if (first && this.track.frames > 0) this.firstFrame();
    }, () => undefined).finally(() => { this.jpegInFlight--; });
  }
  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.reset();
    this.track.dispose();
  }
}

const textDecoder = new TextDecoder("utf-8", { fatal: true });
const textEncoder = new TextEncoder();
/**
 * LiveKit data messages are bytes; the relay carries JSON. JSON text goes as `{ j: value }` (readable, no size growth) and any other
 * bytes as `{ b: base64 }`. Only for messages between table viewers: camera (phone topic) messages are sent as plain JSON.
 */
export function wrapDataBytes(bytes: Uint8Array): { j: unknown } | { b: string } {
  try { return { j: JSON.parse(textDecoder.decode(bytes)) }; } catch { /* Not JSON text: base64 below. */ }
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { b: btoa(binary) };
}
/** The bytes of a `wrapDataBytes` payload. Null for any other shape. */
export function unwrapDataBytes(payload: unknown): Uint8Array<ArrayBuffer> | null {
  if (!payload || typeof payload !== "object") return null;
  const value = payload as { j?: unknown; b?: unknown };
  // `JSON.stringify(undefined)` is undefined, which would encode as the text "undefined".
  if ("j" in value && value.j !== undefined) return textEncoder.encode(JSON.stringify(value.j));
  if (typeof value.b !== "string") return null;
  try { return Uint8Array.from(atob(value.b), c => c.charCodeAt(0)); } catch { return null; }
}

/** `kind: "table"`: a website player's own webcam through their table link, else a companion or phone camera. `off`: that webcam is off. */
export type WsVideoPublisher = { seat: number; userId?: number; pairId?: string; mode: "video" | "scan" | "off"; kind?: "table" };
/** One DATA message from the relay. `fromSeat` and `fromUserId` are set by the server from the sender's token, never by the sender. */
export type WsVideoData = { topic: string; fromSeat: number | null; fromUserId?: number; fromPairId?: string; fromRole?: string; toSeat?: number; payload: unknown };
export type WsVideoViewerState = "disconnected" | "connecting" | "connected";
export type WsVideoViewerOptions = {
  slug: string;
  /** Publishers, modes or first pictures changed: read `feeds()` again. */
  onChanged?: () => void;
  onData?: (message: WsVideoData) => void;
  /** Connection state. `error` is set when the link dropped or could not open. */
  onState?: (state: WsVideoViewerState, error?: string) => void;
  /** Decoder problems that the player should know about (for example no WebCodecs). */
  onError?: (error: Error) => void;
  /** False: the caller shows this seat from elsewhere, so its frames are not decoded. Absent: every seat is wanted. */
  wants?: (seat: number) => boolean;
};

/** A table video viewer over the WebSocket relay: the stand-in for a receive-only LiveKit room where WebRTC is unavailable. */
export class WsVideoViewer {
  state: WsVideoViewerState = "disconnected";
  /** The authenticated seat: null for a spectator. Set when the relay accepts the token. */
  seat: number | null = null;
  userId: number | undefined;
  private socket: WebSocket | undefined;
  private roster = new Map<number, WsVideoPublisher>();
  private decoders = new Map<number, SeatDecoder>();
  private disposed = false;
  private attempts = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private authTimer: ReturnType<typeof setTimeout> | undefined;
  /** Each `open` gets a generation; events of an older socket are ignored. */
  private generation = 0;
  /** The seats last named to the relay as wanted. */
  private needSent = "";
  constructor(private options: WsVideoViewerOptions) {}

  get connected() { return this.state === "connected"; }

  /** Opens the relay. Resolves once the relay accepted the token; rejects on the first failure. Later drops reconnect by themselves. */
  connect(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("Table video is closed"));
    clearTimeout(this.retryTimer); this.retryTimer = undefined;
    // Only a failed first connect is final ("disconnected"). A failed reconnect try stays "connecting" and tries again (`later`).
    return this.open().catch(error => {
      if (!this.disposed) this.setState("disconnected", error instanceof Error ? error.message : "Video is unavailable");
      throw error;
    });
  }

  private setState(state: WsVideoViewerState, error?: string) {
    if (this.disposed) return;
    this.state = state;
    this.options.onState?.(state, error);
  }

  private async open(): Promise<void> {
    const generation = ++this.generation;
    this.closeSocket();
    this.setState("connecting");
    const response = await fetch(`/api/remote/${encodeURIComponent(this.options.slug)}/connection`, { cache: "no-store" });
    const credentials = await response.json().catch(() => ({})) as { token?: string; error?: string };
    if (!response.ok || typeof credentials.token !== "string") {
      const message = credentials.error ?? "Video is unavailable";
      throw TERMINAL_HTTP.has(response.status) ? new TerminalVideoError(message) : new Error(message);
    }
    if (this.disposed || generation !== this.generation) return;
    const url = `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}${REMOTE_VIDEO_PATH}`;
    const token = credentials.token;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (error?: Error) => {
        if (settled) return; settled = true; clearTimeout(this.authTimer); this.authTimer = undefined;
        if (error) reject(error); else resolve();
      };
      const socket = new WebSocket(url);
      socket.binaryType = "arraybuffer";
      this.socket = socket;
      const current = () => !this.disposed && generation === this.generation && this.socket === socket;
      this.authTimer = setTimeout(() => { if (current() && this.state !== "connected") { settle(new Error("Table video did not answer")); this.closeSocket(); } }, AUTH_TIMEOUT_MS);
      socket.onopen = () => {
        if (!current()) return;
        const need = this.need();
        this.needSent = JSON.stringify(need);
        socket.send(JSON.stringify({ role: "viewer", token, ...(need ? { need } : {}) }));
      };
      socket.onmessage = event => {
        if (!current()) return;
        if (typeof event.data === "string") {
          let reply: { type?: unknown; ok?: unknown; error?: unknown; seat?: unknown; userId?: unknown } | null = null;
          try { reply = JSON.parse(event.data); } catch { return; }
          if (reply?.type !== "auth") return;
          if (reply.ok !== true) { settle(new Error(typeof reply.error === "string" ? reply.error : "Table video refused the connection")); return; }
          this.seat = typeof reply.seat === "number" ? reply.seat : null;
          this.userId = typeof reply.userId === "number" ? reply.userId : undefined;
          this.attempts = 0;
          this.setState("connected");
          this.refreshNeed();
          settle();
          return;
        }
        if (this.state !== "connected") return;
        if (event.data instanceof ArrayBuffer) this.receive(new Uint8Array(event.data));
      };
      socket.onerror = () => { /* The close event follows. */ };
      socket.onclose = event => {
        if (this.socket !== socket) { settle(new Error("Table video closed")); return; }
        this.socket = undefined;
        if (this.disposed || generation !== this.generation) { settle(new Error("Table video closed")); return; }
        const wasConnected = this.state === "connected";
        this.dropAll();
        const message = event.reason || "Table video disconnected";
        const terminal = event.code === CLOSE_REVOKED;
        if (!settled) { settle(terminal ? new TerminalVideoError(message) : new Error(message)); return; }
        if (!wasConnected) return;
        if (terminal) this.halt(message); else this.later(message);
      };
    });
  }

  private need() { const wants = this.options.wants; return wants ? [0, 1, 2, 3].filter(wants) : undefined; }

  /** `wants` changed: tells the relay, so that no camera is sent that this viewer does not show. */
  refreshNeed() {
    const need = this.need(), socket = this.socket;
    if (!need || !socket || socket.readyState !== WebSocket.OPEN || this.state !== "connected") return;
    const next = JSON.stringify(need);
    if (next === this.needSent) return;
    this.needSent = next;
    socket.send(encodeRemoteVideoJson(RemoteVideoType.DATA, REMOTE_VIDEO_ROOM_SEAT, { topic: REMOTE_VIDEO_CONTROL_TOPIC, payload: { type: "need", seats: need } }) as Uint8Array<ArrayBuffer>);
  }

  /** Reconnects after a drop: 1 s, 2 s, 4 s … at most every 30 s. A fresh token is fetched every time. */
  private later(message: string) {
    if (this.disposed) return;
    this.setState("connecting", message);
    clearTimeout(this.retryTimer);
    const delay = Math.min(RETRY_MAX_MS, 1000 * 2 ** this.attempts++);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.disposed) return;
      this.open().catch(error => {
        if (this.disposed) return;
        const message = error instanceof Error ? error.message : "Table video disconnected";
        if (error instanceof TerminalVideoError) this.halt(message); else this.later(message);
      });
    }, delay);
  }

  /** Stops for good after a failure that a retry cannot fix: no further reconnect. */
  private halt(message: string) {
    if (this.disposed) return;
    ++this.generation;
    clearTimeout(this.retryTimer); this.retryTimer = undefined;
    this.closeSocket();
    this.setState("disconnected", message);
  }

  private receive(bytes: Uint8Array) {
    const frame = decodeRemoteVideoFrame(bytes);
    if (!frame) return;
    if (frame.type === RemoteVideoType.VIDEO) {
      // Frames of a seat without a publisher in the roster are not shown.
      if (frame.seat === REMOTE_VIDEO_ROOM_SEAT || !this.roster.has(frame.seat)) return;
      // Its decoder and old picture go. A seat that is wanted again waits for the next keyframe.
      if (this.options.wants?.(frame.seat) === false) { this.dropSeat(frame.seat); return; }
      this.decoder(frame.seat).push(frame);
      return;
    }
    if (frame.type === RemoteVideoType.ROSTER) { this.receiveRoster(frame.payload); return; }
    const envelope = decodeRemoteVideoJson<Record<string, unknown>>(frame.payload);
    if (!envelope || typeof envelope !== "object" || typeof envelope.topic !== "string") return;
    const seatOf = (value: unknown) => typeof value === "number" && Number.isInteger(value) ? value : null;
    this.options.onData?.({
      topic: envelope.topic,
      fromSeat: seatOf(envelope.fromSeat),
      fromUserId: typeof envelope.fromUserId === "number" ? envelope.fromUserId : undefined,
      fromPairId: typeof envelope.fromPairId === "string" ? envelope.fromPairId : undefined,
      fromRole: typeof envelope.fromRole === "string" ? envelope.fromRole : undefined,
      toSeat: seatOf(envelope.toSeat) ?? undefined,
      payload: envelope.payload,
    });
  }

  private receiveRoster(payload: Uint8Array) {
    const value = decodeRemoteVideoJson<{ publishers?: unknown }>(payload);
    if (!value || !Array.isArray(value.publishers)) return;
    const next = new Map<number, WsVideoPublisher>();
    for (const raw of value.publishers as Record<string, unknown>[]) {
      if (!raw || typeof raw !== "object") continue;
      const seat = raw.seat;
      if (typeof seat !== "number" || !Number.isInteger(seat) || seat < 0 || seat > 3) continue;
      next.set(seat, {
        seat, mode: raw.mode === "scan" || raw.mode === "off" ? raw.mode : "video",
        ...(raw.kind === "table" ? { kind: "table" as const } : {}),
        ...(typeof raw.userId === "number" ? { userId: raw.userId } : {}),
        ...(typeof raw.pairId === "string" ? { pairId: raw.pairId } : {}),
      });
    }
    for (const [seat, old] of this.roster) {
      const now = next.get(seat);
      // A seat that left, a new camera on the seat or a mode change: the old picture and decoder go.
      if (!now || now.userId !== old.userId || now.pairId !== old.pairId || now.mode !== old.mode) this.dropSeat(seat);
    }
    this.roster = next;
    this.options.onChanged?.();
  }

  private decoder(seat: number) {
    let decoder = this.decoders.get(seat);
    if (!decoder) {
      decoder = new SeatDecoder(seat, () => { if (!this.disposed) this.options.onChanged?.(); }, error => this.options.onError?.(error));
      this.decoders.set(seat, decoder);
    }
    return decoder;
  }

  private dropSeat(seat: number) {
    const decoder = this.decoders.get(seat);
    if (decoder) { this.decoders.delete(seat); decoder.dispose(); }
  }

  private dropAll() {
    const had = this.roster.size > 0 || this.decoders.size > 0;
    for (const seat of [...this.decoders.keys()]) this.dropSeat(seat);
    this.roster.clear();
    if (had && !this.disposed) this.options.onChanged?.();
  }

  /** Publishers in the latest roster, by seat. */
  publishers(): WsVideoPublisher[] { return [...this.roster.values()].sort((a, b) => a.seat - b.seat); }
  publisher(seat: number) { return this.roster.get(seat); }
  /** The track of a seat, once its first picture was drawn. */
  track(seat: number): WsRemoteVideoTrack | undefined {
    const track = this.decoders.get(seat)?.track;
    return track && track.frames > 0 ? track : undefined;
  }

  /**
   * One feed per publisher, like LiveKit's phone feeds. A scan-mode camera has no video (its stills are private to its owner), and a
   * camera has video only after its first picture. The same track object stays while the stream is the same, so a `<video>` keeps playing.
   */
  feeds(): VideoFeed[] {
    return this.publishers().map(p => ({
      seat: p.seat, phone: p.kind !== "table", mode: p.mode,
      video: p.mode === "video" ? this.track(p.seat) as unknown as RemoteVideoTrack | undefined : undefined,
      quality: ConnectionQuality.Excellent, muted: false,
    }));
  }

  /**
   * Sends a DATA message. `toSeat` undefined is the own seat (the player's own camera), 255 is every other seated player.
   * Spectators cannot send. Rejects when the link is not open or the message is too large.
   */
  async sendData(topic: string, payload: unknown, toSeat?: number): Promise<void> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN || this.state !== "connected") throw new Error("Table video is not connected");
    if (this.seat === null) throw new Error("Spectators cannot send table data");
    const frame = encodeRemoteVideoJson(RemoteVideoType.DATA, REMOTE_VIDEO_ROOM_SEAT, toSeat === undefined ? { topic, payload } : { topic, toSeat, payload });
    // `encodeRemoteVideoFrame` always allocates a plain ArrayBuffer.
    socket.send(frame as Uint8Array<ArrayBuffer>);
  }

  private closeSocket() {
    clearTimeout(this.authTimer); this.authTimer = undefined;
    const socket = this.socket; this.socket = undefined;
    if (!socket) return;
    socket.onopen = null; socket.onmessage = null; socket.onerror = null;
    // onclose stays: it settles a pending connect. It ignores this socket because it is no longer `this.socket`.
    if (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN) { try { socket.close(1000, "Closed"); } catch { /* Already closed. */ } }
  }

  /** Closes the link and frees every decoder, canvas and stream. Safe to call twice. */
  dispose() {
    if (this.disposed) return;
    // First: no callback runs while the viewer takes itself apart.
    this.disposed = true;
    ++this.generation;
    clearTimeout(this.retryTimer); this.retryTimer = undefined;
    this.closeSocket();
    this.dropAll();
    this.state = "disconnected";
  }
}
