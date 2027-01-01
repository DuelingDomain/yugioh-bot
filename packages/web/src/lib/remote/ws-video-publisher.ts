import {
  REMOTE_VIDEO_CONTROL_TOPIC, REMOTE_VIDEO_MAX_FRAME_BYTES, REMOTE_VIDEO_PATH, REMOTE_VIDEO_PHONE_TOPIC, REMOTE_VIDEO_ROOM_SEAT,
  RemoteVideoCodec, RemoteVideoFlags, RemoteVideoType,
  decodeRemoteVideoFrame, decodeRemoteVideoJson, encodeRemoteVideoFrame, encodeRemoteVideoJson,
} from "@yugidraft/shared/ws/remote-video-protocol";

/**
 * Publishes the companion camera to the `/remote-video` WebSocket relay (packages/ws/src/remote-video-relay.ts).
 * Verified Discord Activities have no WebRTC, so they watch this stream instead of LiveKit.
 *
 * Video: WebCodecs VP8 (or H.264 Baseline Annex B), a keyframe every 30 frames and on every relay `keyframe-request`.
 * Normally 1280×720 at 20 fps and 850 kbit/s; a slow PC or uplink steps down (see `TIERS`). Without a working
 * `VideoEncoder`: JPEG stills at up to 640×360, 10 fps.
 * Data: `remote.phone.v1` messages go both ways, so ready/capture/answer work the same as over LiveKit.
 *
 * With `table`, the same publisher is a website player's table link (see `table-link.ts`): it connects with a fresh short-lived token each
 * time, hears the relay's `demand` and carries table data.
 */

export type WsVideoMode = "video" | "scan";
export type WsVideoPublisherState = "idle" | "connecting" | "live" | "reconnecting" | "stopped";
/** The relay's envelope around a DATA payload. */
export type WsVideoEnvelope = { topic: string; fromSeat?: number | null; fromUserId?: number; fromRole?: string; toSeat?: number; payload?: unknown };

export type WsVideoPublisherOptions = {
  /** Default: `ws(s)://<page host>/remote-video`. */
  url?: string;
  /** A `remote.phone.v1` payload from the owner's DuelCam view (or `ready` from the relay). */
  onPhoneMessage?: (payload: unknown, envelope: WsVideoEnvelope) => void;
  /** Connection changes, for example to show "connected" when LiveKit is down. `closeCode` comes with a final `stopped`. */
  onState?: (state: WsVideoPublisherState, closeCode?: number) => void;
  /** Tests inject a fake socket. */
  WebSocketImpl?: { new (url: string): WebSocket };
  reconnectMs?: number;
  table?: {
    /** A new token for each connect. A `TerminalTokenError` stops for good; another error tries again. */
    token: () => Promise<string>;
    /** Relay control messages other than a keyframe request (`demand`). */
    onControl: (payload: unknown) => void;
    /** Table data of another player. */
    onData: (envelope: WsVideoEnvelope) => void;
    /** The least quality tier: the lobby and the lighter video rate start lower. */
    floorTier?: () => number;
  };
};
/** A token answer that a retry cannot change: signed out, not seated, no table. */
export class TerminalTokenError extends Error {}

/** Closes that a reconnect cannot fix: bad/expired token, revoked pair, or a newer camera took the seat. */
const FINAL_CLOSES = new Set([4401, 4403, 4409]);
const REPLACED = 4409;
/** Encode profiles, best first. Tier 0 is the normal picture. Sustained pressure steps down, a long clean run steps back up. */
const TIERS = [
  { width: 1280, height: 720, fps: 20, bitrate: 850_000 },
  { width: 960, height: 540, fps: 15, bitrate: 500_000 },
  { width: 640, height: 360, fps: 12, bitrate: 300_000 },
] as const;
/** JPEG stills encode on the main thread and take far more bytes than video: always small. */
const JPEG = { width: 640, height: 360, fps: 10, quality: 0.65 } as const;
const KEYFRAME_EVERY = 30;
const BACKPRESSURE_BYTES = 96_000;
const MAX_ENCODE_QUEUE = 2;
/** At least this many frames dropped for pressure, over at least this long, step one tier down. */
const PRESSURE_DROPS = 6;
const PRESSURE_MS = 3000;
/** This long without a drop ends a pressure run. This long without a frame also restarts the clean time. */
const PRESSURE_GAP_MS = 2000;
/** Clean time before the first try of a higher tier. */
const RECOVERY_MS = 20_000;
/**
 * A step down this soon after a step up is a failed try: the next wait doubles, up to the maximum. A higher tier that stays
 * clean this long sets the wait back.
 */
const PROBE_MS = 30_000;
const RECOVERY_MAX_MS = 240_000;
/** If a configured encoder produces no output for this long (e.g., broken HW encoder on Windows/Firefox), advance to the next codec. */
const ENCODE_STALL_MS = 2500;

// Minimal WebCodecs / Insertable Streams shapes: lib.dom versions differ, and MediaStreamTrackProcessor is not in it.
type Frame = { readonly displayWidth: number; readonly displayHeight: number; readonly timestamp: number; close(): void };
type FrameCtor = new (source: CanvasImageSource | OffscreenCanvas, init: { timestamp: number }) => Frame;
type Chunk = { readonly type: "key" | "delta"; readonly timestamp: number; readonly byteLength: number; copyTo(dest: Uint8Array): void };
type ChunkMetadata = { decoderConfig?: { description?: ArrayBuffer | ArrayBufferView } };
type EncoderConfig = { codec: string; width: number; height: number; bitrate: number; framerate: number; latencyMode: "realtime"; hardwareAcceleration?: "prefer-hardware" | "prefer-software" | "no-preference"; avc?: { format: "annexb" | "avc" } };
type Encoder = {
  readonly state: "unconfigured" | "configured" | "closed"; readonly encodeQueueSize: number;
  configure(config: EncoderConfig): void; encode(frame: Frame, options?: { keyFrame?: boolean }): void; close(): void;
};
type EncoderCtor = {
  new (init: { output: (chunk: Chunk, metadata?: ChunkMetadata) => void; error: (error: unknown) => void }): Encoder;
  isConfigSupported(config: EncoderConfig): Promise<{ supported?: boolean }>;
};
type TrackProcessorCtor = new (init: { track: MediaStreamTrack; maxBufferSize?: number }) => { readable: ReadableStream<Frame> };
type FrameCallbackVideo = HTMLVideoElement & { requestVideoFrameCallback?: (cb: () => void) => number; cancelVideoFrameCallback?: (id: number) => void };
type Canvas = HTMLCanvasElement | OffscreenCanvas;
type Codec = { config: Omit<EncoderConfig, "width" | "height" | "bitrate" | "framerate">; wire: RemoteVideoCodec };

const webCodecs = () => {
  const g = globalThis as unknown as { VideoEncoder?: EncoderCtor; VideoFrame?: FrameCtor };
  return g.VideoEncoder && g.VideoFrame ? { Encoder: g.VideoEncoder, Frame: g.VideoFrame } : null;
};
const CODECS: Codec[] = [
  // Prefer GPU hardware encoding first, then explicit software VP8 (Firefox/Windows `prefer-hardware` can report
  // supported yet fail or stall in MediaFoundation), then unpinned fallbacks before JPEG stills.
  { config: { codec: "vp8", latencyMode: "realtime", hardwareAcceleration: "prefer-hardware" }, wire: RemoteVideoCodec.VP8 },
  { config: { codec: "avc1.42001f", avc: { format: "annexb" }, latencyMode: "realtime", hardwareAcceleration: "prefer-hardware" }, wire: RemoteVideoCodec.H264 },
  { config: { codec: "vp8", latencyMode: "realtime", hardwareAcceleration: "prefer-software" }, wire: RemoteVideoCodec.VP8 },
  { config: { codec: "vp8", latencyMode: "realtime" }, wire: RemoteVideoCodec.VP8 },
  { config: { codec: "avc1.42001f", avc: { format: "annexb" }, latencyMode: "realtime" }, wire: RemoteVideoCodec.H264 },
];
const encoderConfig = (codec: Codec, size: { width: number; height: number }, tier: number): EncoderConfig =>
  ({ ...codec.config, ...size, bitrate: TIERS[tier].bitrate, framerate: TIERS[tier].fps });
const isAnnexB = (bytes: Uint8Array) =>
  (bytes.byteLength >= 4 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0 && bytes[3] === 1) ||
  (bytes.byteLength >= 3 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1);
/** Background-safe frame timer for browsers without MediaStreamTrackProcessor (Firefox): uses a Web Worker so Discord covering the window does not throttle it to 1 fps. */
function startPumpTimer(tick: () => void, ms: number): () => void {
  const interval = Math.max(16, Math.round(ms));
  if (typeof Worker === "function" && typeof URL?.createObjectURL === "function") {
    let worker: Worker | undefined;
    let url = "";
    try {
      url = URL.createObjectURL(new Blob([`setInterval(()=>postMessage(0),${interval});`], { type: "text/javascript" }));
      worker = new Worker(url);
      worker.onmessage = () => tick();
      return () => { worker?.terminate(); URL.revokeObjectURL(url); };
    } catch {
      if (url) URL.revokeObjectURL(url);
    }
  }
  const timer = setInterval(tick, interval);
  return () => clearInterval(timer);
}
function makeScaleCanvas(width: number, height: number): Canvas {
  // Prefer an HTMLCanvasElement for HTMLVideoElement -> VideoFrame staging: avoids OffscreenCanvas/MediaFoundation quirks in Firefox.
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas"); canvas.width = width; canvas.height = height; return canvas;
  }
  return makeCanvas(width, height);
}
/** `encodeRemoteVideoFrame` always allocates a plain ArrayBuffer, which `WebSocket.send` takes. */
const wire = (frame: Uint8Array) => frame as Uint8Array<ArrayBuffer>;
function toBytes(source: ArrayBuffer | ArrayBufferView) {
  return source instanceof ArrayBuffer ? new Uint8Array(source).slice() : new Uint8Array(source.buffer, source.byteOffset, source.byteLength).slice();
}
/** Fits the source in the box (either orientation), even sides for the encoders. */
function fit(width: number, height: number, box: { width: number; height: number }) {
  const landscape = width >= height;
  const scale = Math.min(1, (landscape ? box.width : box.height) / width, (landscape ? box.height : box.width) / height);
  const even = (v: number) => Math.max(2, Math.floor(v * scale / 2) * 2);
  return { width: even(width), height: even(height) };
}
function makeCanvas(width: number, height: number): Canvas {
  if (typeof OffscreenCanvas === "function") return new OffscreenCanvas(width, height);
  const canvas = document.createElement("canvas"); canvas.width = width; canvas.height = height; return canvas;
}
function context2d(canvas: Canvas) {
  return canvas instanceof HTMLCanvasElement ? canvas.getContext("2d") : (canvas as OffscreenCanvas).getContext("2d");
}
function jpegBlob(canvas: Canvas): Promise<Blob | null> {
  // OffscreenCanvas encodes at once; HTMLCanvasElement.toBlob can wait for an idle task.
  if ("convertToBlob" in canvas) return canvas.convertToBlob({ type: "image/jpeg", quality: JPEG.quality });
  return new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", JPEG.quality));
}

export class WsVideoPublisher {
  private ws?: WebSocket;
  private authed = false;
  private disposed = false;
  /** A close that a reconnect cannot fix. A new token (updateAuth / switchSession) clears it, except after REPLACED. */
  private halted?: number;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private attempts = 0;
  /** A token request belongs to one open; a close makes a later answer stale. */
  private openGen = 0;
  private waiters = new Set<(ok: boolean) => void>();
  private token = "";
  private mode: WsVideoMode = "video";
  private video: HTMLVideoElement | null = null;
  // Older relays send no demand to companions. Keep sending until this socket says otherwise.
  private wanted = true;

  // Frame source: one pump at a time; `pumpGen` stops the old one.
  private pumpGen = 0;
  private stopPumpSource?: () => void;
  private nextDue = 0;

  // Encoder.
  private encoder?: Encoder;
  private codec?: Codec;
  private codecIndex = -1;
  private failedCodecs = new Set<number>();
  private encodedSize?: { width: number; height: number };
  private encodedTier = 0;
  private configuring = false;
  private useJpeg = false;
  private forceKeyframe = true;
  private framesSinceKey = 0;
  private firstInputAt = 0;
  private lastChunkAt = 0;
  private chunksOut = 0;
  private scaleCanvas?: Canvas;
  private jpegBusy = false;
  private jpegCanvas?: Canvas;

  // Quality tier under CPU or uplink pressure. It stays over a reconnect and a table switch: the PC and the link are the same.
  private tier = 0;
  private drops = 0;
  private pressureSince = 0;
  private droppedAt = 0;
  private cleanSince = 0;
  private sampledAt = -Infinity;
  private recoveryMs = RECOVERY_MS;
  /** When the last step up happened, while its higher tier is still on trial. */
  private steppedUpAt?: number;

  constructor(private options: WsVideoPublisherOptions = {}) {}

  /** True after the relay accepted the device token. */
  get connected() { return this.authed && this.ws?.readyState === 1; /* WebSocket.OPEN */ }

  /** At the lowest quality step: the PC or the uplink cannot keep up. */
  get strained() { return this.tier === TIERS.length - 1; }

  /** Opens (or keeps) the session for this device token. */
  start(deviceToken: string, mode: WsVideoMode) {
    this.mode = mode;
    if (deviceToken !== this.token || !this.ws) this.switchSession(deviceToken, mode);
  }

  /**
   * A renewed device token or a new mode for the same table. A live socket stays open (the relay learns a mode change
   * from the `status` DATA message); the token is used for the next reconnect. A socket that a bad token closed retries.
   */
  updateAuth(deviceToken: string, mode: WsVideoMode) {
    if (this.disposed) return;
    this.mode = mode;
    const changed = deviceToken !== this.token;
    this.token = deviceToken;
    if (this.ws || this.reconnectTimer) return;
    if (this.halted === REPLACED) return; // A newer camera owns the seat: do not take it back every renewal.
    if (this.halted !== undefined && !changed) return;
    this.halted = undefined;
    this.open();
  }

  /** Moves to another table (a new device token). The camera and the encoder keep running. */
  switchSession(deviceToken: string, mode: WsVideoMode) {
    if (this.disposed) return;
    this.token = deviceToken; this.mode = mode; this.halted = undefined;
    this.closeSocket(1000, "Switching table");
    this.open();
  }

  /** Resolves true once the relay accepted the token, false on a close, dispose or timeout. */
  whenConnected(timeoutMs = 8000): Promise<boolean> {
    if (this.connected) return Promise.resolve(true);
    if (this.disposed) return Promise.resolve(false);
    return new Promise(resolve => {
      const done = (ok: boolean) => { clearTimeout(timer); this.waiters.delete(done); resolve(ok); };
      const timer = setTimeout(() => done(false), timeoutMs);
      this.waiters.add(done);
    });
  }

  /** The camera element (null when the camera is off) and the mode. Only `video` mode sends pictures. */
  setStream(video: HTMLVideoElement | null, mode: WsVideoMode) {
    if (this.disposed) return;
    const changed = video !== this.video;
    this.video = video; this.mode = mode;
    if (!this.wanted || !video || mode !== "video") { this.stopPump(); return; }
    if (changed || !this.stopPumpSource) { this.forceKeyframe = true; this.startPump(); }
  }

  /** One DATA message (`toSeat` default: the camera's own seat, that is its owner). False when it was not sent. */
  sendData(topic: string, payload: unknown, toSeat?: number) {
    const ws = this.ws;
    if (!ws || !this.connected) return false;
    // Throws for a value JSON cannot hold or a message over REMOTE_VIDEO_MAX_DATA_BYTES.
    try {
      ws.send(wire(encodeRemoteVideoJson(RemoteVideoType.DATA, REMOTE_VIDEO_ROOM_SEAT, toSeat === undefined ? { topic, payload } : { topic, payload, toSeat })));
      return true;
    } catch { return false; }
  }

  /** Table link: connects. */
  connect() { if (!this.ws && !this.reconnectTimer) this.open(); }

  /** Table link: no viewer needs the video. The encoder goes too, so the next start sends a keyframe with its decoder config. */
  pause() {
    this.video = null;
    this.stopPump();
    this.closeEncoder();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.stopPump();
    this.closeEncoder();
    this.closeSocket(1000, "Camera stopped");
    this.video = null;
    this.options.onState?.("stopped");
  }

  // ---- WebSocket ----

  private url() {
    if (this.options.url) return this.options.url;
    return `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}${REMOTE_VIDEO_PATH}`;
  }

  private open() {
    if (this.disposed) return;
    const table = this.options.table;
    if (!table) { this.openSocket(); return; }
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
    const gen = ++this.openGen;
    table.token().then(token => {
      if (gen !== this.openGen || this.disposed) return;
      this.token = token; this.openSocket();
    }, error => {
      if (gen !== this.openGen || this.disposed) return;
      if (error instanceof TerminalTokenError) this.options.onState?.("stopped"); else this.scheduleReconnect();
    });
  }

  private openSocket() {
    if (this.disposed || !this.token) return;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
    const Impl = this.options.WebSocketImpl ?? WebSocket;
    let ws: WebSocket;
    try { ws = new Impl(this.url()); } catch { this.settle(false); this.scheduleReconnect(); return; }
    ws.binaryType = "arraybuffer";
    this.ws = ws; this.authed = false;
    this.options.onState?.("connecting");
    const token = this.token;
    ws.onopen = () => {
      if (ws !== this.ws) return;
      try { ws.send(JSON.stringify(this.options.table ? { role: "table", token } : { role: "publisher", token, mode: this.mode })); } catch { /* The close event follows. */ }
    };
    ws.onmessage = event => { if (ws === this.ws) this.onMessage(event.data); };
    ws.onerror = () => { /* The close event follows. */ };
    ws.onclose = event => {
      if (ws !== this.ws) return;
      this.ws = undefined; this.authed = false;
      this.settle(false);
      if (this.disposed) return;
      // A table link takes a new token for each try, so only "replaced" is final for it: the token request says when the rest is.
      if (this.options.table ? event.code === REPLACED : FINAL_CLOSES.has(event.code)) { this.halted = event.code; this.options.onState?.("stopped", event.code); return; }
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect() {
    if (this.disposed || this.reconnectTimer || (!this.token && !this.options.table)) return;
    this.options.onState?.("reconnecting");
    const base = this.options.reconnectMs ?? 2000;
    // Every website player holds a table link: a server that stays away is asked less and less often.
    const delay = this.options.table ? Math.min(30_000, base * 2 ** this.attempts++) : base;
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = undefined; this.open(); }, delay);
  }

  private closeSocket(code: number, reason: string) {
    ++this.openGen;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined; }
    const ws = this.ws;
    this.ws = undefined; this.authed = false;
    this.settle(false);
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
    try { ws.close(code, reason); } catch { /* Already closed. */ }
  }

  private settle(ok: boolean) {
    for (const waiter of [...this.waiters]) waiter(ok);
  }

  private onMessage(data: unknown) {
    if (typeof data === "string") {
      let message: { type?: unknown; ok?: unknown } | null = null;
      try { message = JSON.parse(data); } catch { return; }
      if (message?.type !== "auth") return;
      if (message.ok === true) {
        this.authed = true; this.halted = undefined; this.attempts = 0;
        // A new stream on the relay: viewers need a keyframe (and the decoder config) first.
        this.forceKeyframe = true;
        if (!this.wanted) { this.wanted = true; this.setStream(this.video, this.mode); }
        this.options.onState?.("live");
        this.settle(true);
      }
      // `ok: false` is followed by a 4401 close.
      return;
    }
    if (!(data instanceof ArrayBuffer)) return;
    const frame = decodeRemoteVideoFrame(new Uint8Array(data));
    if (!frame || frame.type !== RemoteVideoType.DATA) return;
    const envelope = decodeRemoteVideoJson<WsVideoEnvelope>(frame.payload);
    if (!envelope || typeof envelope !== "object" || typeof envelope.topic !== "string") return;
    if (envelope.topic === REMOTE_VIDEO_CONTROL_TOPIC) {
      const control = envelope.payload as { type?: unknown; video?: unknown } | undefined;
      if (control?.type === "keyframe-request") this.forceKeyframe = true;
      else if (!this.options.table && envelope.fromRole === "server" && control?.type === "demand" && typeof control.video === "boolean") {
        this.wanted = control.video;
        // Keep the camera and data channel live. Restarting the pump forces a fresh keyframe.
        this.setStream(this.video, this.mode);
        if (!this.wanted) this.closeEncoder();
      } else try { this.options.table?.onControl(envelope.payload); } catch { /* A listener error never breaks the socket. */ }
      return;
    }
    if (this.options.table) {
      try { this.options.table.onData(envelope); } catch { /* A listener error never breaks the socket. */ }
      return;
    }
    if (envelope.topic === REMOTE_VIDEO_PHONE_TOPIC) {
      try { this.options.onPhoneMessage?.(envelope.payload, envelope); } catch { /* A listener error never breaks the socket. */ }
    }
  }

  private sendVideo(flags: number, codec: RemoteVideoCodec, timestampMs: number, width: number, height: number, payload: Uint8Array) {
    const ws = this.ws;
    if (!ws || !this.connected || payload.byteLength > REMOTE_VIDEO_MAX_FRAME_BYTES) return false;
    // The relay stamps the authenticated seat over the seat byte.
    try {
      ws.send(wire(encodeRemoteVideoFrame({ type: RemoteVideoType.VIDEO, seat: REMOTE_VIDEO_ROOM_SEAT, flags, codec, timestampMs, width, height }, payload)));
      return true;
    } catch { return false; }
  }

  // ---- Frame source ----

  private startPump() {
    this.stopPump();
    const video = this.video as FrameCallbackVideo | null;
    if (!video) return;
    const gen = ++this.pumpGen;
    this.nextDue = 0;
    const live = () => gen === this.pumpGen && !this.disposed;

    // 1) MediaStreamTrackProcessor: keeps running in a hidden or occluded tab, where rVFC stops and timers slow to 1/s.
    //    It reads a clone, so cancelling it never stops the camera that LiveKit publishes.
    const Processor = (globalThis as unknown as { MediaStreamTrackProcessor?: TrackProcessorCtor }).MediaStreamTrackProcessor;
    const track = typeof MediaStream !== "undefined" && video.srcObject instanceof MediaStream ? video.srcObject.getVideoTracks()[0] : undefined;
    if (Processor && track && track.readyState === "live") {
      let clone: MediaStreamTrack | undefined;
      try {
        clone = track.clone();
        const cloned = clone;
        const reader = new Processor({ track: cloned, maxBufferSize: 2 }).readable.getReader();
        this.stopPumpSource = () => { void reader.cancel().catch(() => undefined); cloned.stop(); };
        void (async () => {
          try {
            for (;;) {
              const { value, done } = await reader.read();
              if (done || !value) break;
              if (!live()) { value.close(); break; }
              this.onSourceFrame(value);
            }
          } finally {
            // The loop ended (track ended, cancel or error): the clone is never left running.
            cloned.stop();
          }
        })().catch(() => {
          // The processor failed: drive the same pump from the element instead.
          if (live()) this.elementPump(video, gen);
        });
        return;
      } catch {
        // No processor here: element pump below. A clone made before the failure is stopped.
        clone?.stop();
      }
    }
    this.elementPump(video, gen);
  }

  /** 2) requestVideoFrameCallback, else 3) a background-safe timer at the target frame rate. */
  private elementPump(video: FrameCallbackVideo, gen: number) {
    const live = () => gen === this.pumpGen && !this.disposed;
    if (typeof video.requestVideoFrameCallback === "function") {
      let id = 0, last = performance.now();
      const tick = () => { if (!live()) return; last = performance.now(); this.onSourceFrame(video); id = video.requestVideoFrameCallback!(tick); };
      id = video.requestVideoFrameCallback(tick);
      // rVFC stops in a hidden/covered tab (e.g. Firefox behind Discord): a worker timer keeps feeding frames.
      const stopTimer = startPumpTimer(() => { if (live() && performance.now() - last > 500) this.onSourceFrame(video); }, Math.round(1000 / TIERS[0].fps));
      this.stopPumpSource = () => { video.cancelVideoFrameCallback?.(id); stopTimer(); };
      return;
    }
    const stopTimer = startPumpTimer(() => { if (live()) this.onSourceFrame(video); }, Math.round(1000 / TIERS[0].fps));
    this.stopPumpSource = stopTimer;
  }

  private stopPump() {
    ++this.pumpGen;
    this.stopPumpSource?.();
    this.stopPumpSource = undefined;
  }

  /** Paces the source to the target rate and hands the frame on. Always closes a VideoFrame source. */
  private onSourceFrame(source: Frame | HTMLVideoElement) {
    const frame = source instanceof HTMLVideoElement ? undefined : source;
    try {
      if (this.mode !== "video" || !this.connected) return;
      const now = performance.now(), interval = 1000 / (this.useJpeg ? JPEG.fps : TIERS[this.currentTier()].fps);
      // A few ms early is fine (30 fps cameras); a long gap restarts the schedule.
      if (now < this.nextDue - 8) return;
      this.nextDue = now - this.nextDue > interval ? now + interval : this.nextDue + interval;
      const width = frame ? frame.displayWidth : (source as HTMLVideoElement).videoWidth;
      const height = frame ? frame.displayHeight : (source as HTMLVideoElement).videoHeight;
      if (!width || !height) return;
      if (!frame && (source as HTMLVideoElement).readyState < 2) return;
      if (this.useJpeg || !webCodecs()) { this.useJpeg = true; this.sendJpeg(source, width, height); return; }
      this.encodeFrame(source, width, height);
    } finally {
      frame?.close();
    }
  }

  // ---- Quality tier ----

  /** One paced frame: dropped for pressure, or handed to the encoder while the uplink was clear. */
  private trackPressure(pressured: boolean, now: number) {
    // The stream paused (camera off, reconnect, stalled page): that time is neither pressure nor clean.
    if (now - this.sampledAt > PRESSURE_GAP_MS) { this.drops = 0; this.cleanSince = now; }
    this.sampledAt = now;
    if (!pressured) {
      if (this.steppedUpAt !== undefined && now - this.cleanSince >= PROBE_MS) { this.steppedUpAt = undefined; this.recoveryMs = RECOVERY_MS; }
      if (this.tier > 0 && now - this.cleanSince >= this.recoveryMs) this.setTier(this.tier - 1, now);
      return;
    }
    if (!this.drops || now - this.droppedAt > PRESSURE_GAP_MS) { this.drops = 0; this.pressureSince = now; }
    this.drops++; this.droppedAt = now; this.cleanSince = now;
    if (this.tier < TIERS.length - 1 && this.drops >= PRESSURE_DROPS && now - this.pressureSince >= PRESSURE_MS) this.setTier(this.tier + 1, now);
  }

  /** The next frame configures a new encoder for the tier, which starts with a keyframe. */
  private setTier(tier: number, now: number) {
    if (tier < this.tier) this.steppedUpAt = now;
    else {
      if (this.steppedUpAt !== undefined && now - this.steppedUpAt < PROBE_MS) this.recoveryMs = Math.min(this.recoveryMs * 2, RECOVERY_MAX_MS);
      this.steppedUpAt = undefined;
    }
    this.tier = tier;
    this.drops = 0; this.cleanSince = now;
  }

  // ---- WebCodecs ----

  private currentTier() { return Math.min(TIERS.length - 1, Math.max(this.tier, this.options.table?.floorTier?.() ?? 0)); }

  private encodeFrame(source: Frame | HTMLVideoElement, sourceWidth: number, sourceHeight: number) {
    const tier = this.currentTier();
    const size = fit(sourceWidth, sourceHeight, TIERS[tier]);
    const encoder = this.encoder;
    // A small source keeps its size over tiers, so the tier counts too.
    if (!encoder || encoder.state !== "configured" || this.encodedTier !== tier || this.encodedSize?.width !== size.width || this.encodedSize?.height !== size.height) {
      if (!this.configuring) void this.configure(size, tier);
      return;
    }
    const nowMs = performance.now();
    if (this.firstInputAt > 0) {
      const stalledBeforeFirst = this.chunksOut === 0 && nowMs - this.firstInputAt > ENCODE_STALL_MS;
      const stalledMidStream = encoder.encodeQueueSize > MAX_ENCODE_QUEUE && this.lastChunkAt > 0 && nowMs - this.lastChunkAt > ENCODE_STALL_MS;
      if (stalledBeforeFirst || stalledMidStream) {
        this.failCurrentCodec();
        return;
      }
    }
    if (encoder.encodeQueueSize > MAX_ENCODE_QUEUE) { this.trackPressure(true, nowMs); return; }
    const keyFrame = this.forceKeyframe || this.framesSinceKey >= KEYFRAME_EVERY;
    const backedUp = (this.ws?.bufferedAmount ?? 0) > BACKPRESSURE_BYTES;
    // A skipped input frame never reaches the encoder, so the delta chain stays whole.
    if (!keyFrame && backedUp) { this.trackPressure(true, nowMs); return; }
    // A keyframe goes also into a backed-up socket: that is neither a drop nor clean streaming.
    if (!backedUp) this.trackPressure(false, nowMs);
    const api = webCodecs()!;
    const timestamp = Math.round(nowMs * 1000);
    let input: Frame | undefined;
    try {
      // Stage HTMLVideoElement (Firefox / non-MediaStreamTrackProcessor path) or resized VideoFrames through a 2D canvas.
      // Direct `new VideoFrame(HTMLVideoElement)` is unreliable in Firefox/Windows WebCodecs.
      const needsCanvas = source instanceof HTMLVideoElement || size.width !== sourceWidth || size.height !== sourceHeight;
      if (needsCanvas) {
        const canvas = this.scaleCanvas && this.scaleCanvas.width === size.width && this.scaleCanvas.height === size.height ? this.scaleCanvas : (this.scaleCanvas = makeScaleCanvas(size.width, size.height));
        const ctx = context2d(canvas);
        if (!ctx) throw new Error("No 2D context");
        ctx.drawImage(source as CanvasImageSource, 0, 0, size.width, size.height);
        input = new api.Frame(canvas, { timestamp });
      } else {
        input = new api.Frame(source as CanvasImageSource, { timestamp });
      }
      encoder.encode(input, { keyFrame });
      if (this.firstInputAt === 0) this.firstInputAt = nowMs;
      if (keyFrame) { this.forceKeyframe = false; this.framesSinceKey = 0; }
      this.framesSinceKey++;
    } catch {
      this.failCurrentCodec();
    } finally {
      input?.close();
    }
  }

  private async configure(size: { width: number; height: number }, tier: number) {
    const api = webCodecs();
    if (!api) { this.toJpeg(); return; }
    this.configuring = true;
    try {
      let codec = this.codecIndex >= 0 && !this.failedCodecs.has(this.codecIndex) ? this.codec : undefined;
      let chosenIndex = codec ? this.codecIndex : -1;
      if (!codec || !(await this.supported(api.Encoder, encoderConfig(codec, size, tier)))) {
        codec = undefined;
        chosenIndex = -1;
        for (let i = 0; i < CODECS.length; i++) {
          if (this.failedCodecs.has(i)) continue;
          if (await this.supported(api.Encoder, encoderConfig(CODECS[i], size, tier))) { codec = CODECS[i]; chosenIndex = i; break; }
        }
      }
      if (this.disposed || !this.wanted) return;
      if (!codec || chosenIndex < 0) { this.toJpeg(); return; }
      this.closeEncoder();
      const chosen = codec;
      const encoder: Encoder = new api.Encoder({
        output: (chunk, metadata) => this.onChunk(encoder, chosen, size, chunk, metadata),
        error: () => { if (encoder === this.encoder) this.failCurrentCodec(); },
      });
      this.codecIndex = chosenIndex;
      encoder.configure(encoderConfig(chosen, size, tier));
      this.encoder = encoder; this.codec = chosen; this.encodedSize = size; this.encodedTier = tier;
      this.firstInputAt = 0; this.lastChunkAt = 0; this.chunksOut = 0;
      this.forceKeyframe = true;
    } catch {
      this.failCurrentCodec();
    } finally {
      this.configuring = false;
    }
  }

  private async supported(Encoder: EncoderCtor, config: EncoderConfig) {
    try { return (await Encoder.isConfigSupported(config)).supported === true; } catch { return false; }
  }

  private onChunk(encoder: Encoder, codec: Codec, size: { width: number; height: number }, chunk: Chunk, metadata?: ChunkMetadata) {
    if (encoder !== this.encoder) return;
    this.chunksOut++;
    this.lastChunkAt = performance.now();
    const timestampMs = chunk.timestamp / 1000;
    if (chunk.byteLength > REMOTE_VIDEO_MAX_FRAME_BYTES) { this.forceKeyframe = true; return; }
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    const key = chunk.type === "key";
    const description = metadata?.decoderConfig?.description;
    // Send H.264 avcC CONFIG when configured as avcC, or when a browser ignored `annexb` and emitted AVCC with a description.
    if (description && codec.wire === RemoteVideoCodec.H264 && (codec.config.avc?.format !== "annexb" || (key && !isAnnexB(data)))) {
      const sent = this.sendVideo(RemoteVideoFlags.CONFIG, codec.wire, timestampMs, size.width, size.height, toBytes(description));
      if (!sent) this.forceKeyframe = true;
    }
    // A delta that did not go out breaks the chain for every viewer: the next frame is a keyframe.
    if (!this.sendVideo(key ? RemoteVideoFlags.KEYFRAME : 0, codec.wire, timestampMs, size.width, size.height, data)) this.forceKeyframe = true;
  }

  private closeEncoder() {
    const encoder = this.encoder;
    this.encoder = undefined; this.encodedSize = undefined;
    this.firstInputAt = 0; this.lastChunkAt = 0; this.chunksOut = 0;
    if (encoder && encoder.state !== "closed") { try { encoder.close(); } catch { /* Already closed. */ } }
  }

  /** Marks the active codec broken so the next frame tries the next codec (e.g. HW -> SW VP8), falling back to JPEG once all fail. */
  private failCurrentCodec() {
    if (this.codecIndex >= 0) this.failedCodecs.add(this.codecIndex);
    this.closeEncoder();
    this.codec = undefined;
    this.codecIndex = -1;
    if (this.failedCodecs.size >= CODECS.length) this.toJpeg();
  }

  /** WebCodecs is missing or failed: JPEG stills from now on (until dispose). */
  private toJpeg() {
    if (this.useJpeg) return;
    this.useJpeg = true;
    this.closeEncoder();
    this.scaleCanvas = undefined;
  }

  // ---- JPEG fallback ----

  private sendJpeg(source: Frame | HTMLVideoElement, sourceWidth: number, sourceHeight: number) {
    if (this.jpegBusy || (this.ws?.bufferedAmount ?? 0) > BACKPRESSURE_BYTES) return;
    const size = fit(sourceWidth, sourceHeight, JPEG);
    const canvas = this.jpegCanvas && this.jpegCanvas.width === size.width && this.jpegCanvas.height === size.height ? this.jpegCanvas : (this.jpegCanvas = makeCanvas(size.width, size.height));
    const ctx = context2d(canvas);
    if (!ctx) return;
    // Drawn now, so the caller may close a VideoFrame source as soon as this returns.
    ctx.drawImage(source as CanvasImageSource, 0, 0, size.width, size.height);
    const timestampMs = performance.now();
    this.jpegBusy = true;
    void jpegBlob(canvas)
      .then(async blob => {
        if (!blob || this.disposed) return;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        // An oversized still is skipped; the next one is a full picture again.
        if (bytes.byteLength <= REMOTE_VIDEO_MAX_FRAME_BYTES) this.sendVideo(RemoteVideoFlags.KEYFRAME, RemoteVideoCodec.JPEG, timestampMs, size.width, size.height, bytes);
      })
      .catch(() => undefined)
      .finally(() => { this.jpegBusy = false; });
  }
}
