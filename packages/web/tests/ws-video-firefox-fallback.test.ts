// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  RemoteVideoCodec,
  RemoteVideoFlags,
  RemoteVideoType,
  decodeRemoteVideoFrame,
  encodeRemoteVideoFrame,
  encodeRemoteVideoJson,
  hasRemoteVideoFlag,
} from "@yugidraft/shared/ws/remote-video-protocol";
import { WsVideoPublisher } from "../src/lib/remote/ws-video-publisher";
import { WsVideoViewer } from "../src/lib/remote/ws-video-viewer";

class FakeSocket {
  static instances: FakeSocket[] = [];
  readyState = 1;
  binaryType = "arraybuffer";
  bufferedAmount = 0;
  sent: (string | Uint8Array)[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;

  constructor(public url: string) {
    FakeSocket.instances.push(this);
    queueMicrotask(() => {
      this.onopen?.();
      this.onmessage?.({ data: JSON.stringify({ type: "auth", ok: true, role: "publisher", seat: 1, userId: 214 }) });
    });
  }

  send(data: string | Uint8Array) {
    this.sent.push(data instanceof Uint8Array ? new Uint8Array(data) : data);
  }

  close() {
    this.readyState = 3;
  }
}

function makeFakeVideo(width = 1280, height = 720) {
  const video = document.createElement("video");
  Object.defineProperty(video, "videoWidth", { value: width, configurable: true });
  Object.defineProperty(video, "videoHeight", { value: height, configurable: true });
  Object.defineProperty(video, "readyState", { value: 4, configurable: true });
  return video;
}

afterEach(() => {
  FakeSocket.instances = [];
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("WsVideoPublisher Firefox / WebCodecs resilience", () => {
  it("stages HTMLVideoElement through a 2D canvas and falls back from stalled prefer-hardware to prefer-software VP8", async () => {
    vi.useFakeTimers();
    const frameSources: unknown[] = [];
    const configured: Array<{ codec: string; hardwareAcceleration?: string }> = [];

    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);

    class FakeVideoFrame {
      readonly displayWidth = 1280;
      readonly displayHeight = 720;
      readonly timestamp: number;
      constructor(source: unknown, init: { timestamp: number }) {
        frameSources.push(source);
        this.timestamp = init.timestamp;
      }
      close() {}
    }

    class FakeVideoEncoder {
      static async isConfigSupported() {
        return { supported: true };
      }
      state: "unconfigured" | "configured" | "closed" = "unconfigured";
      encodeQueueSize = 0;
      private cfg?: { codec: string; hardwareAcceleration?: string };
      constructor(private init: { output: (chunk: unknown, meta?: unknown) => void; error: (err: unknown) => void }) {}
      configure(cfg: { codec: string; hardwareAcceleration?: string }) {
        this.cfg = cfg;
        this.state = "configured";
        configured.push({ codec: cfg.codec, hardwareAcceleration: cfg.hardwareAcceleration });
      }
      encode(frame: FakeVideoFrame, opts?: { keyFrame?: boolean }) {
        // Simulate Firefox/Windows prefer-hardware encoder hanging silently with 0 output chunks.
        if (this.cfg?.hardwareAcceleration === "prefer-hardware") {
          this.encodeQueueSize++;
          return;
        }
        const payload = new Uint8Array([0xaa, 0xbb, 0xcc, 0xdd]);
        this.init.output({
          type: opts?.keyFrame ? "key" : "delta",
          timestamp: frame.timestamp,
          byteLength: payload.byteLength,
          copyTo(dest: Uint8Array) { dest.set(payload); },
        });
      }
      close() { this.state = "closed"; }
    }

    vi.stubGlobal("MediaStreamTrackProcessor", undefined);
    vi.stubGlobal("Worker", undefined);
    vi.stubGlobal("VideoFrame", FakeVideoFrame);
    vi.stubGlobal("VideoEncoder", FakeVideoEncoder);

    const publisher = new WsVideoPublisher({
      url: "wss://test.invalid/remote-video",
      WebSocketImpl: FakeSocket as unknown as { new (url: string): WebSocket },
    });
    publisher.start("device-token", "video");
    await vi.advanceTimersByTimeAsync(10);

    const video = makeFakeVideo(1280, 720);
    publisher.setStream(video, "video");

    // Advance past two stalled prefer-hardware codecs (vp8 HW + h264 HW, 2.5s each) into prefer-software VP8.
    await vi.advanceTimersByTimeAsync(6500);

    const sock = FakeSocket.instances[0]!;
    const videoFrames = sock.sent
      .filter((m): m is Uint8Array => m instanceof Uint8Array)
      .map(m => decodeRemoteVideoFrame(m))
      .filter(f => f?.type === RemoteVideoType.VIDEO);

    expect(configured.some(c => c.hardwareAcceleration === "prefer-hardware")).toBe(true);
    expect(configured.some(c => c.codec === "vp8" && c.hardwareAcceleration === "prefer-software")).toBe(true);
    expect(videoFrames.length).toBeGreaterThan(0);
    expect(videoFrames[0]?.codec).toBe(RemoteVideoCodec.VP8);
    expect(hasRemoteVideoFlag(videoFrames[0]!.flags, RemoteVideoFlags.KEYFRAME)).toBe(true);
    // Never passed raw HTMLVideoElement directly to VideoFrame (always staged through canvas).
    expect(frameSources.length).toBeGreaterThan(0);
    expect(frameSources.every(src => !(src instanceof HTMLVideoElement))).toBe(true);
    expect(drawImage).toHaveBeenCalled();

    publisher.dispose();
  });

  it("emits an avcC CONFIG frame if an H.264 encoder ignores annexb and returns AVCC bytes with description", async () => {
    vi.useFakeTimers();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);

    class FakeVideoFrame {
      readonly displayWidth = 1280;
      readonly displayHeight = 720;
      readonly timestamp: number;
      constructor(_source: unknown, init: { timestamp: number }) { this.timestamp = init.timestamp; }
      close() {}
    }

    class FakeAvccEncoder {
      static async isConfigSupported(cfg: { codec: string }) {
        return { supported: cfg.codec.startsWith("avc1") };
      }
      state: "unconfigured" | "configured" | "closed" = "unconfigured";
      encodeQueueSize = 0;
      constructor(private init: { output: (chunk: unknown, meta?: unknown) => void; error: (err: unknown) => void }) {}
      configure() { this.state = "configured"; }
      encode(frame: FakeVideoFrame) {
        // AVCC length-prefixed NALU (does NOT start with 00 00 00 01 or 00 00 01) + avcC description.
        const avccData = new Uint8Array([0x00, 0x00, 0x00, 0x05, 0x65, 0x88, 0x84, 0x21, 0xa0]);
        const description = new Uint8Array([0x01, 0x42, 0x00, 0x1f]).buffer;
        this.init.output(
          { type: "key", timestamp: frame.timestamp, byteLength: avccData.byteLength, copyTo(d: Uint8Array) { d.set(avccData); } },
          { decoderConfig: { description } },
        );
      }
      close() { this.state = "closed"; }
    }

    vi.stubGlobal("MediaStreamTrackProcessor", undefined);
    vi.stubGlobal("Worker", undefined);
    vi.stubGlobal("VideoFrame", FakeVideoFrame);
    vi.stubGlobal("VideoEncoder", FakeAvccEncoder);

    const publisher = new WsVideoPublisher({
      url: "wss://test.invalid/remote-video",
      WebSocketImpl: FakeSocket as unknown as { new (url: string): WebSocket },
    });
    publisher.start("device-token", "video");
    await vi.advanceTimersByTimeAsync(10);
    publisher.setStream(makeFakeVideo(1280, 720), "video");
    await vi.advanceTimersByTimeAsync(250);

    const videoFrames = FakeSocket.instances[0]!.sent
      .filter((m): m is Uint8Array => m instanceof Uint8Array)
      .map(m => decodeRemoteVideoFrame(m))
      .filter(f => f?.type === RemoteVideoType.VIDEO);

    expect(videoFrames.some(f => f && hasRemoteVideoFlag(f.flags, RemoteVideoFlags.CONFIG) && !hasRemoteVideoFlag(f.flags, RemoteVideoFlags.KEYFRAME))).toBe(true);
    expect(videoFrames.some(f => f && hasRemoteVideoFlag(f.flags, RemoteVideoFlags.KEYFRAME))).toBe(true);

    publisher.dispose();
  });
});

describe("WsVideoPublisher quality under CPU or uplink pressure", () => {
  const full = "1280x720@20:850000", middle = "960x540@15:500000", low = "640x360@12:300000";

  /** A publisher with a fake encoder that logs each configure. `cpu.queue` is the encoder queue size. */
  async function streaming() {
    vi.useFakeTimers();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    const configured: string[] = [], configuredAt: number[] = [];
    const cpu = { queue: 0 }, keys = { afterConfigure: 0 };

    class FakeVideoFrame {
      readonly timestamp: number;
      constructor(_source: unknown, init: { timestamp: number }) { this.timestamp = init.timestamp; }
      close() {}
    }
    class FakeVideoEncoder {
      static async isConfigSupported() { return { supported: true }; }
      state: "unconfigured" | "configured" | "closed" = "unconfigured";
      private fresh = true;
      get encodeQueueSize() { return cpu.queue; }
      constructor(private init: { output: (chunk: unknown) => void }) {}
      configure(c: { width: number; height: number; framerate: number; bitrate: number }) {
        this.state = "configured";
        configured.push(`${c.width}x${c.height}@${c.framerate}:${c.bitrate}`);
        configuredAt.push(performance.now());
      }
      encode(frame: FakeVideoFrame, opts?: { keyFrame?: boolean }) {
        if (this.fresh && opts?.keyFrame) keys.afterConfigure++;
        this.fresh = false;
        this.init.output({ type: opts?.keyFrame ? "key" : "delta", timestamp: frame.timestamp, byteLength: 1, copyTo() {} });
      }
      close() { this.state = "closed"; }
    }
    vi.stubGlobal("MediaStreamTrackProcessor", undefined);
    vi.stubGlobal("Worker", undefined);
    vi.stubGlobal("VideoFrame", FakeVideoFrame);
    vi.stubGlobal("VideoEncoder", FakeVideoEncoder);

    const publisher = new WsVideoPublisher({ url: "wss://test.invalid/remote-video", WebSocketImpl: FakeSocket as unknown as { new (url: string): WebSocket } });
    publisher.start("device-token", "video");
    await vi.advanceTimersByTimeAsync(10);
    publisher.setStream(makeFakeVideo(), "video");
    const run = (ms: number) => vi.advanceTimersByTimeAsync(ms);
    return { publisher, run, sock: FakeSocket.instances[0]!, configured, configuredAt, cpu, keys };
  }

  it("keeps 720p20 when healthy, steps down under sustained pressure and comes back after a clean run", async () => {
    const { publisher, run, sock, configured, cpu, keys } = await streaming();

    await run(10_000);
    // A short hiccup is not sustained pressure.
    sock.bufferedAmount = 200_000; await run(1000); sock.bufferedAmount = 0;
    await run(5000);
    expect(configured).toEqual([full]);

    // A slow uplink: deltas are dropped. One step per ~3 s, and nothing below the lowest tier.
    sock.bufferedAmount = 200_000;
    await run(2500);
    expect(configured).toEqual([full]);
    await run(1500);
    expect(configured).toEqual([full, middle]);
    await run(10_000);
    expect(configured).toEqual([full, middle, low]);

    // A clean run: one step up after ~20 s, another after ~20 s more.
    sock.bufferedAmount = 0;
    await run(19_000);
    expect(configured).toEqual([full, middle, low]);
    await run(2000);
    expect(configured).toEqual([full, middle, low, middle]);
    await run(21_000);
    expect(configured).toEqual([full, middle, low, middle, full]);

    // A slow CPU: the encoder queue is full for every other frame, while chunks still come out.
    for (let i = 0; i < 100; i++) { cpu.queue = i % 2 ? 3 : 0; await run(50); }
    expect(configured.slice(5)).toEqual([middle]);
    expect(keys.afterConfigure).toBe(configured.length); // Each new encoder starts with a keyframe.
    publisher.dispose();
  });

  it("waits longer after each failed step up, and goes back to 20 s once a higher tier holds", async () => {
    const { publisher, run, sock, configured, configuredAt } = await streaming();
    let fullFits = false;
    /** A link that carries 540p, and 720p only while `fullFits`. */
    const link = async (ms: number) => {
      for (let t = 0; t < ms; t += 500) {
        sock.bufferedAmount = !fullFits && configured.at(-1) === full ? 200_000 : 0;
        await run(500);
      }
    };
    /** Seconds (to the nearest 5) on the middle tier before each step up. */
    const waits = () => configured.flatMap((c, i) => i > 0 && c === full ? [Math.round((configuredAt[i]! - configuredAt[i - 1]!) / 5000) * 5] : []);

    await link(810_000);
    expect(waits()).toEqual([20, 40, 80, 160, 240, 240]);

    // The link gets better: the next try holds.
    fullFits = true;
    await link(300_000);
    expect(configured.at(-1)).toBe(full);
    const before = waits().length;

    // A later slowdown starts again with the short wait.
    fullFits = false;
    await link(5000);
    expect(configured.at(-1)).toBe(middle);
    fullFits = true;
    await link(25_000);
    expect(waits().slice(before)).toEqual([20]);
    publisher.dispose();
  });
});

describe("WsVideoViewer hardware-to-software decode fallback", () => {
  it("switches to prefer-software after prefer-hardware fails and paints the first frame", async () => {
    const configs: Array<{ hardwareAcceleration?: string }> = [];
    const requestFrame = vi.fn();
    const fakeTrack = { requestFrame, stop: vi.fn() };
    const fakeStream = { getVideoTracks: () => [fakeTrack], getTracks: () => [fakeTrack] };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
    Object.defineProperty(HTMLCanvasElement.prototype, "captureStream", { value: vi.fn(() => fakeStream), configurable: true });

    class FakeEncodedVideoChunk {
      constructor(public init: { type: string; timestamp: number; data: Uint8Array }) {}
    }

    class FakeVideoDecoder {
      state: "unconfigured" | "configured" | "closed" = "unconfigured";
      decodeQueueSize = 0;
      private hw?: string;
      constructor(private init: { output: (frame: unknown) => void; error: (err: unknown) => void }) {}
      configure(cfg: { hardwareAcceleration?: string }) {
        this.hw = cfg.hardwareAcceleration;
        configs.push({ hardwareAcceleration: cfg.hardwareAcceleration });
        this.state = "configured";
      }
      decode() {
        if (this.hw === "prefer-hardware") {
          this.state = "closed";
          this.init.error(new Error("HW decode unsupported"));
          return;
        }
        this.init.output({ displayWidth: 1280, displayHeight: 720, close: vi.fn() });
      }
      close() { this.state = "closed"; }
    }

    class ViewerSocket {
      static latest?: ViewerSocket;
      readyState = 1;
      binaryType = "arraybuffer";
      onopen: (() => void) | null = null;
      onmessage: ((event: { data: unknown }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((event: { code: number; reason: string }) => void) | null = null;
      constructor() {
        ViewerSocket.latest = this;
        queueMicrotask(() => {
          this.onopen?.();
          this.onmessage?.({ data: JSON.stringify({ type: "auth", ok: true, role: "viewer", seat: 0, userId: 1 }) });
        });
      }
      send() {}
      close() { this.readyState = 3; }
    }

    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ token: "viewer-token" })));
    vi.stubGlobal("WebSocket", ViewerSocket);
    vi.stubGlobal("VideoDecoder", FakeVideoDecoder);
    vi.stubGlobal("EncodedVideoChunk", FakeEncodedVideoChunk);

    const onChanged = vi.fn();
    const viewer = new WsVideoViewer({ slug: "test-slug", onChanged });
    await viewer.connect();

    const sock = ViewerSocket.latest!;
    const roster = encodeRemoteVideoJson(RemoteVideoType.ROSTER, 255, { publishers: [{ seat: 1, userId: 214, mode: "video" }] });
    sock.onmessage?.({ data: roster.buffer.slice(roster.byteOffset, roster.byteOffset + roster.byteLength) });

    const key1 = encodeRemoteVideoFrame({ type: RemoteVideoType.VIDEO, seat: 1, flags: RemoteVideoFlags.KEYFRAME, codec: RemoteVideoCodec.VP8, timestampMs: 100, width: 1280, height: 720 }, new Uint8Array([1, 2, 3, 4]));
    sock.onmessage?.({ data: key1.buffer.slice(key1.byteOffset, key1.byteOffset + key1.byteLength) });
    // First keyframe failed HW decode; viewer has no track yet.
    expect(viewer.track(1)).toBeUndefined();

    // Second keyframe retries with prefer-software and succeeds.
    const key2 = encodeRemoteVideoFrame({ type: RemoteVideoType.VIDEO, seat: 1, flags: RemoteVideoFlags.KEYFRAME, codec: RemoteVideoCodec.VP8, timestampMs: 200, width: 1280, height: 720 }, new Uint8Array([1, 2, 3, 4]));
    sock.onmessage?.({ data: key2.buffer.slice(key2.byteOffset, key2.byteOffset + key2.byteLength) });

    const track = viewer.track(1);
    expect(track).toBeDefined();
    expect(track!.frames).toBe(1);
    expect(configs.map(c => c.hardwareAcceleration)).toEqual(["prefer-hardware", "prefer-software"]);

    // Attaching after first frame immediately pushes a frame into captureStream(0).
    const el = document.createElement("video");
    track!.attach(el);
    expect(requestFrame).toHaveBeenCalledTimes(1);

    viewer.dispose();
  });
});
