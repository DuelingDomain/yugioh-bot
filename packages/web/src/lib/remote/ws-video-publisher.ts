import {
  REMOTE_VIDEO_CONTROL_TOPIC, REMOTE_VIDEO_MAX_FRAME_BYTES, REMOTE_VIDEO_PATH, REMOTE_VIDEO_PHONE_TOPIC, REMOTE_VIDEO_ROOM_SEAT,
  RemoteVideoCodec, RemoteVideoFlags, RemoteVideoType,
  decodeRemoteVideoFrame, decodeRemoteVideoJson, encodeRemoteVideoFrame, encodeRemoteVideoJson,
} from "@yugidraft/shared/ws/remote-video-protocol";

/**
 * Publishes the companion camera to the `/remote-video` WebSocket relay (packages/ws/src/remote-video-relay.ts).
 * Verified Discord Activities have no WebRTC, so they watch this stream instead of LiveKit.
 *
 * Video: WebCodecs VP8 (or H.264 Baseline Annex B) at up to 1280×720, 24 fps, a keyframe every 48 frames and on
 * every relay `keyframe-request`. Without a working `VideoEncoder`: JPEG stills at 15 fps.
 * Data: `remote.phone.v1` messages go both ways, so ready/capture/answer work the same as over LiveKit.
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
};

/** Closes that a reconnect cannot fix: bad/expired token, revoked pair, or a newer camera took the seat. */
const FINAL_CLOSES = new Set([4401, 4403, 4409]);
const REPLACED = 4409;
const VIDEO_FPS = 20;
const JPEG_FPS = 15;
const KEYFRAME_EVERY = 30;
const BITRATE = 850_000;
const MAX_WIDTH = 1280, MAX_HEIGHT = 720;
const BACKPRESSURE_BYTES = 96_000;
const MAX_ENCODE_QUEUE = 2;
const JPEG_QUALITY = 0.72;

// Minimal WebCodecs / Insertable Streams shapes: lib.dom versions differ, and MediaStreamTrackProcessor is not in it.
type Frame = { readonly displayWidth: number; readonly displayHeight: number; readonly timestamp: number; close(): void };
type FrameCtor = new (source: CanvasImageSource | OffscreenCanvas, init: { timestamp: number }) => Frame;
type Chunk = { readonly type: "key" | "delta"; readonly timestamp: number; readonly byteLength: number; copyTo(dest: Uint8Array): void };
type ChunkMetadata = { decoderConfig?: { description?: ArrayBuffer | ArrayBufferView } };
type EncoderConfig = { codec: string; width: number; height: number; bitrate: number; framerate: number; latencyMode: "realtime"; hardwareAcceleration?: "prefer-hardware" | "no-preference"; avc?: { format: "annexb" | "avc" } };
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
type Codec = { config: Omit<EncoderConfig, "width" | "height">; wire: RemoteVideoCodec };

const webCodecs = () => {
  const g = globalThis as unknown as { VideoEncoder?: EncoderCtor; VideoFrame?: FrameCtor };
  return g.VideoEncoder && g.VideoFrame ? { Encoder: g.VideoEncoder, Frame: g.VideoFrame } : null;
};
const CODECS: Codec[] = [
  // Prefer GPU hardware encoding first (with software fallback) so the Companion tab doesn't starve CPU/OBS.
  { config: { codec: "vp8", bitrate: BITRATE, framerate: VIDEO_FPS, latencyMode: "realtime", hardwareAcceleration: "prefer-hardware" }, wire: RemoteVideoCodec.VP8 },
  { config: { codec: "avc1.42001f", avc: { format: "annexb" }, bitrate: BITRATE, framerate: VIDEO_FPS, latencyMode: "realtime", hardwareAcceleration: "prefer-hardware" }, wire: RemoteVideoCodec.H264 },
  { config: { codec: "vp8", bitrate: BITRATE, framerate: VIDEO_FPS, latencyMode: "realtime" }, wire: RemoteVideoCodec.VP8 },
  { config: { codec: "avc1.42001f", avc: { format: "annexb" }, bitrate: BITRATE, framerate: VIDEO_FPS, latencyMode: "realtime" }, wire: RemoteVideoCodec.H264 },
];
/** `encodeRemoteVideoFrame` always allocates a plain ArrayBuffer, which `WebSocket.send` takes. */
const wire = (frame: Uint8Array) => frame as Uint8Array<ArrayBuffer>;
function toBytes(source: ArrayBuffer | ArrayBufferView) {
  return source instanceof ArrayBuffer ? new Uint8Array(source).slice() : new Uint8Array(source.buffer, source.byteOffset, source.byteLength).slice();
}
/** Fits the source in 1280×720 (either orientation), even sides for the encoders. */
function fit(width: number, height: number) {
  const landscape = width >= height;
  const scale = Math.min(1, (landscape ? MAX_WIDTH : MAX_HEIGHT) / width, (landscape ? MAX_HEIGHT : MAX_WIDTH) / height);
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
  if ("convertToBlob" in canvas) return canvas.convertToBlob({ type: "image/jpeg", quality: JPEG_QUALITY });
  return new Promise(resolve => canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY));
}

export class WsVideoPublisher {
  private ws?: WebSocket;
  private authed = false;
  private disposed = false;
  /** A close that a reconnect cannot fix. A new token (updateAuth / switchSession) clears it, except after REPLACED. */
  private halted?: number;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private waiters = new Set<(ok: boolean) => void>();
  private token = "";
  private mode: WsVideoMode = "video";
  private video: HTMLVideoElement | null = null;

  // Frame source: one pump at a time; `pumpGen` stops the old one.
  private pumpGen = 0;
  private stopPumpSource?: () => void;
  private nextDue = 0;

  // Encoder.
  private encoder?: Encoder;
  private codec?: Codec;
  private encodedSize?: { width: number; height: number };
  private configuring = false;
  private useJpeg = false;
  private forceKeyframe = true;
  private framesSinceKey = 0;
  private scaleCanvas?: Canvas;
  private jpegBusy = false;
  private jpegCanvas?: Canvas;

  constructor(private options: WsVideoPublisherOptions = {}) {}

  /** True after the relay accepted the device token. */
  get connected() { return this.authed && this.ws?.readyState === 1; /* WebSocket.OPEN */ }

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
    if (!video || mode !== "video") { this.stopPump(); return; }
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
      try { ws.send(JSON.stringify({ role: "publisher", token, mode: this.mode })); } catch { /* The close event follows. */ }
    };
    ws.onmessage = event => { if (ws === this.ws) this.onMessage(event.data); };
    ws.onerror = () => { /* The close event follows. */ };
    ws.onclose = event => {
      if (ws !== this.ws) return;
      this.ws = undefined; this.authed = false;
      this.settle(false);
      if (this.disposed) return;
      if (FINAL_CLOSES.has(event.code)) { this.halted = event.code; this.options.onState?.("stopped", event.code); return; }
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect() {
    if (this.disposed || this.reconnectTimer || !this.token) return;
    this.options.onState?.("reconnecting");
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = undefined; this.open(); }, this.options.reconnectMs ?? 2000);
  }

  private closeSocket(code: number, reason: string) {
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
        this.authed = true; this.halted = undefined;
        // A new stream on the relay: viewers need a keyframe (and the decoder config) first.
        this.forceKeyframe = true;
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
      if ((envelope.payload as { type?: unknown } | undefined)?.type === "keyframe-request") this.forceKeyframe = true;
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

  /** 2) requestVideoFrameCallback, else 3) a timer at the target frame rate. */
  private elementPump(video: FrameCallbackVideo, gen: number) {
    const live = () => gen === this.pumpGen && !this.disposed;
    if (typeof video.requestVideoFrameCallback === "function") {
      let id = 0, last = performance.now();
      const tick = () => { if (!live()) return; last = performance.now(); this.onSourceFrame(video); id = video.requestVideoFrameCallback!(tick); };
      id = video.requestVideoFrameCallback(tick);
      // rVFC stops in a hidden tab (and may not run for a video outside the page): the timer covers those gaps.
      const timer = setInterval(() => { if (live() && performance.now() - last > 500) this.onSourceFrame(video); }, Math.round(1000 / VIDEO_FPS));
      this.stopPumpSource = () => { video.cancelVideoFrameCallback?.(id); clearInterval(timer); };
      return;
    }
    const timer = setInterval(() => { if (live()) this.onSourceFrame(video); }, Math.round(1000 / VIDEO_FPS));
    this.stopPumpSource = () => clearInterval(timer);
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
      const now = performance.now(), interval = 1000 / (this.useJpeg ? JPEG_FPS : VIDEO_FPS);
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

  // ---- WebCodecs ----

  private encodeFrame(source: Frame | HTMLVideoElement, sourceWidth: number, sourceHeight: number) {
    const size = fit(sourceWidth, sourceHeight);
    const encoder = this.encoder;
    if (!encoder || encoder.state !== "configured" || this.encodedSize?.width !== size.width || this.encodedSize?.height !== size.height) {
      if (!this.configuring) void this.configure(size);
      return;
    }
    if (encoder.encodeQueueSize > MAX_ENCODE_QUEUE) return;
    const keyFrame = this.forceKeyframe || this.framesSinceKey >= KEYFRAME_EVERY;
    // A skipped input frame never reaches the encoder, so the delta chain stays whole.
    if (!keyFrame && (this.ws?.bufferedAmount ?? 0) > BACKPRESSURE_BYTES) return;
    const api = webCodecs()!;
    const timestamp = Math.round(performance.now() * 1000);
    let input: Frame | undefined;
    try {
      if (size.width !== sourceWidth || size.height !== sourceHeight) {
        // Not every encoder scales its input: draw it at the encoded size.
        const canvas = this.scaleCanvas && this.scaleCanvas.width === size.width && this.scaleCanvas.height === size.height ? this.scaleCanvas : (this.scaleCanvas = makeCanvas(size.width, size.height));
        const ctx = context2d(canvas);
        if (!ctx) throw new Error("No 2D context");
        ctx.drawImage(source as CanvasImageSource, 0, 0, size.width, size.height);
        input = new api.Frame(canvas, { timestamp });
      } else {
        input = new api.Frame(source as CanvasImageSource, { timestamp });
      }
      encoder.encode(input, { keyFrame });
      if (keyFrame) { this.forceKeyframe = false; this.framesSinceKey = 0; }
      this.framesSinceKey++;
    } catch {
      this.toJpeg();
    } finally {
      input?.close();
    }
  }

  private async configure(size: { width: number; height: number }) {
    const api = webCodecs();
    if (!api) { this.toJpeg(); return; }
    this.configuring = true;
    try {
      let codec = this.codec;
      if (!codec || !(await this.supported(api.Encoder, { ...codec.config, ...size }))) {
        codec = undefined;
        for (const option of CODECS) if (await this.supported(api.Encoder, { ...option.config, ...size })) { codec = option; break; }
      }
      if (this.disposed) return;
      if (!codec) { this.toJpeg(); return; }
      this.closeEncoder();
      const chosen = codec;
      const encoder: Encoder = new api.Encoder({
        output: (chunk, metadata) => this.onChunk(encoder, chosen, size, chunk, metadata),
        error: () => { if (encoder === this.encoder) this.toJpeg(); },
      });
      encoder.configure({ ...chosen.config, ...size });
      this.encoder = encoder; this.codec = chosen; this.encodedSize = size;
      this.forceKeyframe = true;
    } catch {
      this.toJpeg();
    } finally {
      this.configuring = false;
    }
  }

  private async supported(Encoder: EncoderCtor, config: EncoderConfig) {
    try { return (await Encoder.isConfigSupported(config)).supported === true; } catch { return false; }
  }

  private onChunk(encoder: Encoder, codec: Codec, size: { width: number; height: number }, chunk: Chunk, metadata?: ChunkMetadata) {
    if (encoder !== this.encoder) return;
    const timestampMs = chunk.timestamp / 1000;
    const description = metadata?.decoderConfig?.description;
    // Only H.264 in avcC format needs a description. VP8 and H.264 Annex B carry their config in-band: a CONFIG frame
    // without KEYFRAME would make the viewer configure an avcC decoder for an Annex B stream.
    if (description && codec.wire === RemoteVideoCodec.H264 && codec.config.avc?.format !== "annexb") {
      const sent = this.sendVideo(RemoteVideoFlags.CONFIG, codec.wire, timestampMs, size.width, size.height, toBytes(description));
      if (!sent) this.forceKeyframe = true;
    }
    if (chunk.byteLength > REMOTE_VIDEO_MAX_FRAME_BYTES) { this.forceKeyframe = true; return; }
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    const key = chunk.type === "key";
    // A delta that did not go out breaks the chain for every viewer: the next frame is a keyframe.
    if (!this.sendVideo(key ? RemoteVideoFlags.KEYFRAME : 0, codec.wire, timestampMs, size.width, size.height, data)) this.forceKeyframe = true;
  }

  private closeEncoder() {
    const encoder = this.encoder;
    this.encoder = undefined; this.encodedSize = undefined;
    if (encoder && encoder.state !== "closed") { try { encoder.close(); } catch { /* Already closed. */ } }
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
    const size = fit(sourceWidth, sourceHeight);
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
