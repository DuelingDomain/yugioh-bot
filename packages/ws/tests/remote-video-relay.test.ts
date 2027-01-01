import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server as HttpServer } from "node:http";
import { WebSocket, type RawData } from "ws";
import { Server as SocketIOServer } from "socket.io";
import { io as ClientIO } from "socket.io-client";
import {
  createRemoteConnectionToken, createRemotePhoneToken, decodeRemoteVideoFrame, decodeRemoteVideoJson, encodeRemoteVideoFrame,
  encodeRemoteVideoJson, REMOTE_VIDEO_CONTROL_TOPIC, REMOTE_VIDEO_HEADER_BYTES, REMOTE_VIDEO_MAX_DATA_BYTES, REMOTE_VIDEO_MAX_FRAME_BYTES,
  REMOTE_VIDEO_PHONE_TOPIC, REMOTE_VIDEO_ROOM_SEAT, RemoteVideoCodec, RemoteVideoFlags, RemoteVideoType,
  type RemoteConnectionTokenClaims, type RemotePhoneClaims, type RemoteVideoFrame,
} from "@yugidraft/shared/ws";
import { signedRequestHeaders } from "@yugidraft/shared/internal-auth";
import { createInternalHttpHandler } from "../src/internal-http.js";
import { attachRemoteVideoRelay, REMOTE_VIDEO_CLOSE, type RemoteVideoRelayOptions } from "../src/remote-video-relay.js";

const SECRET = "remote-video-secret";
const SLUG = "table1", GUILD = "g1";
const PAIR = "a".repeat(32);

type Received = { kind: "text"; value: Record<string, unknown> } | { kind: "frame"; value: RemoteVideoFrame };
type Envelope = { topic: string; fromSeat: number | null; fromUserId?: number; fromPairId?: string; fromRole: string; toSeat?: number; payload: unknown };

/** A ws client that queues what it receives, so tests can read messages in order. */
class Client {
  readonly received: Received[] = [];
  private waiters: (() => void)[] = [];
  closed: Promise<{ code: number; reason: string }>;
  constructor(readonly ws: WebSocket) {
    ws.on("message", (data: RawData, isBinary: boolean) => {
      const buf = data as Buffer;
      if (isBinary) {
        const frame = decodeRemoteVideoFrame(new Uint8Array(buf));
        if (frame) this.received.push({ kind: "frame", value: frame });
      } else this.received.push({ kind: "text", value: JSON.parse(buf.toString("utf8")) });
      for (const wake of this.waiters.splice(0)) wake();
    });
    this.closed = new Promise(resolve => ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() })));
  }
  /** The next message that matches, removing it and every message before it. */
  async next(match: (m: Received) => boolean = () => true, timeoutMs = 2000): Promise<Received> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const index = this.received.findIndex(match);
      if (index >= 0) return this.received.splice(0, index + 1)[index];
      const left = deadline - Date.now();
      if (left <= 0) throw new Error("Timed out waiting for a message");
      await new Promise<void>(resolve => { const t = setTimeout(resolve, left); this.waiters.push(() => { clearTimeout(t); resolve(); }); });
    }
  }
  async nextFrame(type?: number, timeoutMs?: number) {
    const m = await this.next(r => r.kind === "frame" && (type === undefined || r.value.type === type), timeoutMs);
    return (m as Extract<Received, { kind: "frame" }>).value;
  }
  async nextData(topic?: string, type?: string) {
    for (;;) {
      const frame = await this.nextFrame(RemoteVideoType.DATA);
      const envelope = decodeRemoteVideoJson<Envelope>(frame.payload)!;
      if ((!topic || envelope.topic === topic) && (!type || (envelope.payload as { type?: string })?.type === type)) return { frame, envelope };
    }
  }
  /** Waits a short time and returns the frames that arrived (and clears them). */
  async drain(ms = 120) {
    await new Promise(resolve => setTimeout(resolve, ms));
    return this.received.splice(0).filter(r => r.kind === "frame").map(r => (r as Extract<Received, { kind: "frame" }>).value);
  }
  send(bytes: Uint8Array) { this.ws.send(bytes); }
  sendData(body: Record<string, unknown>) { this.send(encodeRemoteVideoJson(RemoteVideoType.DATA, 0, body)); }
  close() { this.ws.terminate(); }
}

type Setup = { http: HttpServer; url: string; relay: ReturnType<typeof attachRemoteVideoRelay>; active: Set<string>; readers: Set<number> };
let current: Setup | null = null;
const clients: Client[] = [];

async function setup(overrides: Partial<RemoteVideoRelayOptions> = {}): Promise<Setup> {
  const http = createServer();
  const active = new Set([PAIR]);
  const readers = new Set([10, 11, 12, 20]);
  const relay = attachRemoteVideoRelay(http, {
    secret: SECRET,
    canRead: claims => readers.has(claims.userId),
    checkPhoneActive: claims => active.has(claims.id),
    canPublish: claims => readers.has(claims.userId),
    ...overrides,
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  const port = typeof address === "object" && address ? address.port : 0;
  current = { http, url: `ws://127.0.0.1:${port}/remote-video`, relay, active, readers };
  return current;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of clients.splice(0)) c.close();
  if (current) {
    await current.relay.close();
    await new Promise(resolve => current!.http.close(resolve));
    current = null;
  }
});

function viewerToken(overrides: Partial<RemoteConnectionTokenClaims> = {}) {
  return createRemoteConnectionToken({ slug: SLUG, guildId: GUILD, userId: 11, seat: 1, expiresAt: Date.now() + 60_000, ...overrides }, SECRET);
}
function phoneToken(overrides: Partial<RemotePhoneClaims> = {}) {
  return createRemotePhoneToken("device", { id: PAIR, slug: SLUG, guildId: GUILD, userId: 11, seat: 1, expiresAt: Date.now() + 60_000, ...overrides }, SECRET);
}

async function open(url: string, auth?: Record<string, unknown>): Promise<Client> {
  const ws = new WebSocket(url);
  const client = new Client(ws);
  clients.push(client);
  await new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });
  if (auth) ws.send(JSON.stringify(auth));
  return client;
}
async function authed(url: string, auth: Record<string, unknown>) {
  const client = await open(url, auth);
  const reply = await client.next(m => m.kind === "text");
  expect(reply.value).toMatchObject({ type: "auth", ok: true });
  return { client, reply: reply.value as Record<string, unknown> };
}
const publisher = (url: string, token = phoneToken(), mode?: "video" | "scan") => authed(url, { role: "publisher", token, mode });
const viewer = (url: string, token = viewerToken()) => authed(url, { role: "viewer", token });

const bytes = (...values: number[]) => Uint8Array.from(values);
function video(flags: number, payload: Uint8Array, seat = 1, timestampMs = 1000) {
  return encodeRemoteVideoFrame({ type: RemoteVideoType.VIDEO, seat, flags, codec: RemoteVideoCodec.H264, timestampMs, width: 640, height: 480 }, payload);
}
const KEY = RemoteVideoFlags.KEYFRAME, CONFIG = RemoteVideoFlags.CONFIG;

describe("remote video protocol", () => {
  it("round-trips a video frame header and payload", () => {
    const payload = bytes(1, 2, 3, 4, 5);
    const encoded = encodeRemoteVideoFrame({ type: RemoteVideoType.VIDEO, seat: 2, flags: KEY | CONFIG, codec: RemoteVideoCodec.VP8, timestampMs: 2 ** 32 - 1, width: 1920, height: 1080 }, payload);
    expect(encoded.byteLength).toBe(REMOTE_VIDEO_HEADER_BYTES + payload.byteLength);
    expect([...encoded.subarray(0, 4)]).toEqual([1, 2, 3, 2]);
    expect(decodeRemoteVideoFrame(encoded)).toEqual({
      type: RemoteVideoType.VIDEO, seat: 2, flags: KEY | CONFIG, codec: RemoteVideoCodec.VP8,
      timestampMs: 2 ** 32 - 1, width: 1920, height: 1080, payload,
    });
  });

  it("round-trips JSON data frames", () => {
    const frame = decodeRemoteVideoFrame(encodeRemoteVideoJson(RemoteVideoType.DATA, REMOTE_VIDEO_ROOM_SEAT, { topic: "t", payload: { a: 1 } }))!;
    expect(frame).toMatchObject({ type: RemoteVideoType.DATA, seat: REMOTE_VIDEO_ROOM_SEAT, codec: RemoteVideoCodec.NONE });
    expect(decodeRemoteVideoJson(frame.payload)).toEqual({ topic: "t", payload: { a: 1 } });
  });

  it("rejects invalid and oversized frames", () => {
    expect(decodeRemoteVideoFrame(new Uint8Array(REMOTE_VIDEO_HEADER_BYTES - 1))).toBeNull();
    const good = video(KEY, bytes(1));
    const badType = good.slice(); badType[0] = 9;
    const badSeat = good.slice(); badSeat[1] = 7;
    const badCodec = good.slice(); badCodec[3] = 42;
    const noCodec = good.slice(); noCodec[3] = 0;
    for (const bad of [badType, badSeat, badCodec, noCodec]) expect(decodeRemoteVideoFrame(bad)).toBeNull();

    expect(() => video(KEY, new Uint8Array(REMOTE_VIDEO_MAX_FRAME_BYTES + 1))).toThrow(RangeError);
    expect(() => encodeRemoteVideoFrame({ type: RemoteVideoType.DATA, seat: 0 }, new Uint8Array(REMOTE_VIDEO_MAX_DATA_BYTES + 1))).toThrow(RangeError);
    expect(() => encodeRemoteVideoFrame({ type: RemoteVideoType.VIDEO, seat: 4, codec: RemoteVideoCodec.H264 }, bytes(1))).toThrow(RangeError);
    expect(() => encodeRemoteVideoFrame({ type: RemoteVideoType.VIDEO, seat: 0, codec: RemoteVideoCodec.H264, width: 70_000 }, bytes(1))).toThrow(RangeError);

    // A hand-built DATA frame over the limit is rejected by the decoder too.
    const oversizedData = new Uint8Array(REMOTE_VIDEO_HEADER_BYTES + REMOTE_VIDEO_MAX_DATA_BYTES + 1);
    oversizedData[0] = RemoteVideoType.DATA;
    expect(decodeRemoteVideoFrame(oversizedData)).toBeNull();
    expect(decodeRemoteVideoJson(new TextEncoder().encode("{nope"))).toBeNull();
    expect(decodeRemoteVideoJson(bytes(0xff, 0xfe))).toBeNull();
  });
});

describe("remote video relay auth", () => {
  it("accepts a publisher with a device token and a viewer with a room token", async () => {
    const { url } = await setup();
    const pub = await publisher(url);
    expect(pub.reply).toEqual({ type: "auth", ok: true, role: "publisher", seat: 1, slug: SLUG, userId: 11, pairId: PAIR, mode: "video" });
    const view = await viewer(url, viewerToken({ userId: 20, seat: null }));
    expect(view.reply).toEqual({ type: "auth", ok: true, role: "viewer", seat: null, slug: SLUG, userId: 20 });
  });

  it("rejects bad tokens, revoked pairs, unreadable seats, binary-first and silent sockets with 4401", async () => {
    const { url, active } = await setup({ authTimeoutMs: 100 });
    const cases: Record<string, unknown>[] = [
      { role: "viewer", token: "garbage" },
      { role: "publisher", token: viewerToken() }, // A room token is not a device token.
      { role: "viewer", token: phoneToken() }, // And the other way round.
      { role: "viewer", token: createRemoteConnectionToken({ slug: SLUG, guildId: GUILD, userId: 11, seat: 1, expiresAt: Date.now() + 60_000 }, "other-secret") },
      { role: "viewer", token: viewerToken({ userId: 99 }) }, // canRead says no.
      { role: "spy", token: viewerToken() },
    ];
    for (const auth of cases) {
      const client = await open(url, auth);
      expect((await client.next(m => m.kind === "text")).value).toMatchObject({ type: "auth", ok: false });
      expect((await client.closed).code).toBe(REMOTE_VIDEO_CLOSE.AUTH_FAILED);
    }

    active.delete(PAIR); // Revoked pair: a valid signature is not enough.
    const revoked = await open(url, { role: "publisher", token: phoneToken() });
    expect((await revoked.next(m => m.kind === "text")).value).toMatchObject({ ok: false });
    expect((await revoked.closed).code).toBe(REMOTE_VIDEO_CLOSE.AUTH_FAILED);

    const binary = await open(url);
    binary.send(video(KEY, bytes(1)));
    expect((await binary.closed).code).toBe(REMOTE_VIDEO_CLOSE.AUTH_FAILED);

    const silent = await open(url);
    expect((await silent.closed).code).toBe(REMOTE_VIDEO_CLOSE.AUTH_FAILED);
    expect(current!.relay.stats()).toEqual({ rooms: 0, publishers: 0, viewers: 0 });
  });

  it("closes a publisher with 4403 once its pair is revoked", async () => {
    const { url, active } = await setup({ heartbeatMs: 40 });
    const { client } = await publisher(url);
    active.delete(PAIR);
    expect((await client.closed).code).toBe(REMOTE_VIDEO_CLOSE.REVOKED);
  });

  it("a recheck or a new viewer closes a revoked camera at once and gives out none of its cached pictures", async () => {
    const { url, active, relay } = await setup({ keyframeRequestIntervalMs: 0 }); // No heartbeat within this test.
    const pub = await publisher(url);
    const first = await viewer(url, viewerToken({ userId: 10, seat: 0 }));
    pub.client.send(video(KEY, bytes(0x01)));
    expect([...(await first.client.nextFrame(RemoteVideoType.VIDEO)).payload]).toEqual([0x01]);
    active.delete(PAIR);
    pub.client.send(video(KEY, bytes(0x02))); // In flight before anybody asked: the signed call is what stops the camera.
    expect([...(await first.client.nextFrame(RemoteVideoType.VIDEO)).payload]).toEqual([0x02]);
    // The web app's signed call, through the internal endpoint.
    const internal = createInternalHttpHandler({ io: {} as never, secret: SECRET, recheckRemoteVideo: (slug, guildId) => relay.recheck(guildId, slug) });
    const body = JSON.stringify({ slug: SLUG, guildId: GUILD }), target = new URL("http://ws.test/internal/remote/video-revoked");
    const headers = signedRequestHeaders({ secret: SECRET, purpose: "ws-broadcast", url: target, method: "POST", body });
    expect((await internal(new Request(target, { method: "POST", headers, body }))).status).toBe(204);
    expect((await pub.client.closed).code).toBe(REMOTE_VIDEO_CLOSE.REVOKED);
    expect(relay.stats()).toMatchObject({ publishers: 0 });

    // Without that call, the next viewer that joins is checked first.
    active.add(PAIR);
    const again = await publisher(url);
    again.client.send(video(KEY, bytes(0x03)));
    expect([...(await first.client.nextFrame(RemoteVideoType.VIDEO)).payload]).toEqual([0x03]);
    active.delete(PAIR);
    const late = await viewer(url, viewerToken({ userId: 20, seat: null }));
    expect((await again.client.closed).code).toBe(REMOTE_VIDEO_CLOSE.REVOKED);
    expect((await late.client.drain()).filter(frame => frame.type === RemoteVideoType.VIDEO)).toEqual([]);
  });

  it("leaves Socket.IO on the same HTTP server untouched", async () => {
    const { http, url } = await setup();
    const io = new SocketIOServer(http);
    io.on("connection", socket => socket.emit("hello", "ok"));
    const port = new URL(url).port;
    const socket = ClientIO(`http://127.0.0.1:${port}`, { transports: ["websocket"] });
    try {
      expect(await new Promise(resolve => socket.once("hello", resolve))).toBe("ok");
    } finally { socket.close(); io.close(); }
  });
});

describe("remote video relay frames", () => {
  it("relays video to viewers and stamps the authenticated seat", async () => {
    const { url } = await setup();
    const pub = await publisher(url);
    const view = await viewer(url, viewerToken({ userId: 20, seat: null }));
    const roster = await view.client.nextFrame(RemoteVideoType.ROSTER);
    expect(decodeRemoteVideoJson(roster.payload)).toEqual({ publishers: [{ seat: 1, userId: 11, pairId: PAIR, mode: "video" }] });

    pub.client.send(video(KEY, bytes(9, 9), 3)); // The client claims seat 3; its token says seat 1.
    const frame = await view.client.nextFrame(RemoteVideoType.VIDEO);
    expect(frame).toMatchObject({ seat: 1, flags: KEY, codec: RemoteVideoCodec.H264, width: 640, height: 480 });
    expect([...frame.payload]).toEqual([9, 9]);
  });

  it("sends a late viewer the cached config and latest keyframe, but no old delta", async () => {
    const { url } = await setup({ keyframeRequestIntervalMs: 0 });
    const pub = await publisher(url);
    const first = await viewer(url, viewerToken({ userId: 10, seat: 0 }));
    await pub.client.nextData(REMOTE_VIDEO_CONTROL_TOPIC, "keyframe-request"); // The first viewer's request.
    pub.client.send(video(CONFIG, bytes(0xc0)));
    pub.client.send(video(KEY, bytes(0x01)));
    pub.client.send(video(KEY, bytes(0x02)));
    pub.client.send(video(0, bytes(0xd1)));
    expect([...(await first.client.nextFrame(RemoteVideoType.VIDEO)).payload]).toEqual([0xc0]);
    // The first viewer got everything, so the relay has handled all four frames.
    for (const expected of [[0x01], [0x02], [0xd1]]) expect([...(await first.client.nextFrame(RemoteVideoType.VIDEO)).payload]).toEqual(expected);

    const late = await viewer(url, viewerToken({ userId: 20, seat: null }));
    await late.client.nextFrame(RemoteVideoType.ROSTER);
    const config = await late.client.nextFrame(RemoteVideoType.VIDEO);
    const key = await late.client.nextFrame(RemoteVideoType.VIDEO);
    expect(config).toMatchObject({ flags: CONFIG, seat: 1 });
    expect([...config.payload]).toEqual([0xc0]);
    expect(key).toMatchObject({ flags: KEY });
    expect([...key.payload]).toEqual([0x02]);
    // The relay asks the camera for a fresh keyframe so the late viewer goes live soon.
    expect((await pub.client.nextData(REMOTE_VIDEO_CONTROL_TOPIC, "keyframe-request")).envelope.payload).toEqual({ type: "keyframe-request" });
    // Deltas wait for that live keyframe.
    pub.client.send(video(0, bytes(0xd2)));
    pub.client.send(video(KEY, bytes(0x03)));
    pub.client.send(video(0, bytes(0xd3)));
    const got = (await late.client.drain()).filter(f => f.type === RemoteVideoType.VIDEO).map(f => [...f.payload]);
    expect(got).toEqual([[0x03], [0xd3]]);
  });

  it("drops deltas for a backed-up viewer, also keyframes when it is far behind, and resumes once it drains", async () => {
    const realNow = Date.now.bind(Date);
    let skew = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    const { url, relay } = await setup({ keyframeRequestIntervalMs: 0 });
    const pub = await publisher(url);
    const before = new Set(relay.wss.clients);
    const view = await viewer(url, viewerToken({ userId: 20, seat: null }));
    const serverSide = [...relay.wss.clients].find(ws => !before.has(ws))!;
    let buffered = 0;
    Object.defineProperty(serverSide, "bufferedAmount", { configurable: true, get: () => buffered });
    await pub.client.nextData(REMOTE_VIDEO_CONTROL_TOPIC, "keyframe-request"); // The join request.
    const videoPayloads = async () => (await view.client.drain()).filter(f => f.type === RemoteVideoType.VIDEO).map(f => [...f.payload]);
    const keyframeRequests = async () => (await pub.client.drain()).filter(f => {
      const message = f.type === RemoteVideoType.DATA && decodeRemoteVideoJson<Envelope>(f.payload);
      return message && message.topic === REMOTE_VIDEO_CONTROL_TOPIC && (message.payload as { type: string }).type === "keyframe-request";
    }).length;

    pub.client.send(video(KEY, bytes(0x01)));
    pub.client.send(video(0, bytes(0xd1)));
    expect(await videoPayloads()).toEqual([[0x01], [0xd1]]);

    // Backed up: the delta is skipped, the keyframe still goes. A slow viewer asks for a keyframe at most every 2 s.
    buffered = 300_000;
    pub.client.send(video(0, bytes(0xd2)));
    pub.client.send(video(KEY, bytes(0x02)));
    expect(await videoPayloads()).toEqual([[0x02]]);
    expect(await keyframeRequests()).toBe(0);
    skew = 3000;
    pub.client.send(video(0, bytes(0xd3)));
    expect(await keyframeRequests()).toBe(1);

    // A skipped delta breaks the chain: later deltas wait for the next keyframe even with an empty buffer.
    buffered = 0;
    pub.client.send(video(0, bytes(0xd4)));
    pub.client.send(video(KEY, bytes(0x03)));
    pub.client.send(video(0, bytes(0xd5)));
    expect(await videoPayloads()).toEqual([[0x03], [0xd5]]);

    // Far behind: no keyframe either, and the deltas after it wait.
    buffered = 600_000;
    pub.client.send(video(KEY, bytes(0x04)));
    expect(await videoPayloads()).toEqual([]);
    buffered = 0;
    pub.client.send(video(0, bytes(0xd6)));
    pub.client.send(video(KEY, bytes(0x05)));
    pub.client.send(video(0, bytes(0xd7)));
    expect(await videoPayloads()).toEqual([[0x05], [0xd7]]);
  });

  it("sends a combined config keyframe also to a badly backed-up viewer", async () => {
    const { url, relay } = await setup();
    const pub = await publisher(url);
    const before = new Set(relay.wss.clients);
    const view = await viewer(url, viewerToken({ userId: 20, seat: null }));
    const serverSide = [...relay.wss.clients].find(ws => !before.has(ws))!;
    let buffered = 0;
    Object.defineProperty(serverSide, "bufferedAmount", { configurable: true, get: () => buffered });
    const received = async () => (await view.client.drain()).filter(f => f.type === RemoteVideoType.VIDEO).map(f => [f.flags, ...f.payload]);

    // An H.264 description, then a change to a stream with the config in-band.
    pub.client.send(video(CONFIG, bytes(0xc0)));
    pub.client.send(video(KEY, bytes(0x01)));
    expect(await received()).toEqual([[CONFIG, 0xc0], [KEY, 0x01]]);
    buffered = 600_000;
    pub.client.send(video(CONFIG | KEY, bytes(0x02)));
    pub.client.send(video(0, bytes(0xd1)));
    pub.client.send(video(KEY, bytes(0x03)));
    expect(await received()).toEqual([[CONFIG | KEY, 0x02]]);
    buffered = 0;
    pub.client.send(video(0, bytes(0xd2)));
    pub.client.send(video(KEY, bytes(0x04)));
    expect(await received()).toEqual([[KEY, 0x04]]);
  });

  it("replaces an older publisher on the same seat", async () => {
    const { url } = await setup();
    const old = await publisher(url);
    const view = await viewer(url, viewerToken({ userId: 20, seat: null }));
    await view.client.nextFrame(RemoteVideoType.ROSTER);
    await publisher(url);
    expect((await old.client.closed).code).toBe(REMOTE_VIDEO_CLOSE.REPLACED);
    expect(decodeRemoteVideoJson((await view.client.nextFrame(RemoteVideoType.ROSTER)).payload)).toEqual({ publishers: [{ seat: 1, userId: 11, pairId: PAIR, mode: "video" }] });
    expect(current!.relay.stats()).toEqual({ rooms: 1, publishers: 1, viewers: 1 });
  });

  it("shows scan-mode video only to the camera's owner", async () => {
    const { url } = await setup();
    const pub = await publisher(url, phoneToken(), "scan");
    const owner = await viewer(url);
    const spectator = await viewer(url, viewerToken({ userId: 20, seat: null }));
    pub.client.send(video(KEY, bytes(0x05)));
    expect([...(await owner.client.nextFrame(RemoteVideoType.VIDEO)).payload]).toEqual([0x05]);
    expect((await spectator.client.drain()).filter(f => f.type === RemoteVideoType.VIDEO)).toEqual([]);
  });
});

describe("remote video relay data", () => {
  it("tells the camera when its owner's view is open, in either join order", async () => {
    const { url } = await setup();
    const owner = await viewer(url);
    const pub = await publisher(url);
    const ready = await pub.client.nextData(REMOTE_VIDEO_PHONE_TOPIC);
    expect(ready.envelope).toMatchObject({ fromSeat: 1, fromUserId: 11, fromRole: "server", payload: { type: "ready" } });
    owner.client.close();

    const again = await viewer(url);
    expect(again.reply).toMatchObject({ seat: 1 });
    expect((await pub.client.nextData(REMOTE_VIDEO_PHONE_TOPIC)).envelope.payload).toEqual({ type: "ready" });
  });

  it("routes owner commands to the camera and camera replies only to the owner", async () => {
    const { url } = await setup();
    const pub = await publisher(url);
    const owner = await viewer(url);
    const other = await viewer(url, viewerToken({ userId: 10, seat: 0 }));
    const spectator = await viewer(url, viewerToken({ userId: 20, seat: null }));
    await pub.client.nextData(REMOTE_VIDEO_PHONE_TOPIC); // ready

    const capture = { type: "capture", id: "1b4e28ba-2fa1-11d2-883f-0016d3cca427", x: 0.5, y: 0.25 };
    owner.client.sendData({ topic: REMOTE_VIDEO_PHONE_TOPIC, payload: capture, fromSeat: 3, fromUserId: 999 });
    const command = await pub.client.nextData(REMOTE_VIDEO_PHONE_TOPIC);
    expect(command.frame.seat).toBe(1);
    expect(command.envelope).toEqual({ topic: REMOTE_VIDEO_PHONE_TOPIC, fromSeat: 1, fromUserId: 11, fromRole: "viewer", toSeat: 1, payload: capture });

    // Another player cannot drive this camera by naming its seat: the message goes to that seat's players, not the camera.
    other.client.sendData({ topic: REMOTE_VIDEO_PHONE_TOPIC, toSeat: 1, payload: { type: "capture", id: capture.id, x: 0, y: 0 } });
    const forwarded = await owner.client.nextData(REMOTE_VIDEO_PHONE_TOPIC);
    expect(forwarded.envelope).toMatchObject({ fromSeat: 0, fromUserId: 10, fromRole: "viewer" });

    const answer = { type: "answer", id: capture.id, note: "ok", guesses: [] };
    pub.client.sendData({ topic: REMOTE_VIDEO_PHONE_TOPIC, payload: answer });
    const reply = await owner.client.nextData(REMOTE_VIDEO_PHONE_TOPIC);
    expect(reply.envelope).toEqual({ topic: REMOTE_VIDEO_PHONE_TOPIC, fromSeat: 1, fromUserId: 11, fromPairId: PAIR, fromRole: "publisher", toSeat: 1, payload: answer });

    pub.client.sendData({ topic: REMOTE_VIDEO_PHONE_TOPIC, toSeat: REMOTE_VIDEO_ROOM_SEAT, payload: { type: "status", mode: "video" } });
    expect((await other.client.nextData(REMOTE_VIDEO_PHONE_TOPIC)).envelope).toMatchObject({ fromRole: "publisher", payload: { type: "status", mode: "video" } });
    await owner.client.nextData(REMOTE_VIDEO_PHONE_TOPIC);

    // Spectators neither send nor receive table data.
    spectator.client.sendData({ topic: REMOTE_VIDEO_PHONE_TOPIC, toSeat: REMOTE_VIDEO_ROOM_SEAT, payload: { type: "ready" } });
    expect((await spectator.client.drain()).filter(f => f.type === RemoteVideoType.DATA)).toEqual([]);
    const phoneData = (frames: RemoteVideoFrame[]) => frames.filter(f => f.type === RemoteVideoType.DATA && decodeRemoteVideoJson<Envelope>(f.payload)?.topic === REMOTE_VIDEO_PHONE_TOPIC);
    expect(phoneData(await pub.client.drain())).toEqual([]);
    expect((await other.client.drain()).filter(f => f.type === RemoteVideoType.DATA)).toEqual([]);
  });

  it("updates the roster when the camera switches to scan mode", async () => {
    const { url } = await setup();
    const pub = await publisher(url);
    const spectator = await viewer(url, viewerToken({ userId: 20, seat: null }));
    await spectator.client.nextFrame(RemoteVideoType.ROSTER);
    pub.client.sendData({ topic: REMOTE_VIDEO_PHONE_TOPIC, payload: { type: "status", mode: "scan" } });
    expect(decodeRemoteVideoJson((await spectator.client.nextFrame(RemoteVideoType.ROSTER)).payload)).toEqual({ publishers: [{ seat: 1, userId: 11, pairId: PAIR, mode: "scan" }] });
  });
});

it("pauses companion encoding until a viewer needs its seat, then resumes with a keyframe", async () => {
  // Load the browser implementation at test time. Web typechecks it in its own project.
  const publisherPath = new URL("../../web/src/lib/remote/ws-video-publisher.ts", import.meta.url).href;
  const { WsVideoPublisher } = await import(publisherPath);
  vi.useFakeTimers();
  const relay = attachRemoteVideoRelay(createServer(), { secret: SECRET, canRead: () => true, checkPhoneActive: () => true, canPublish: () => false });
  // Connect the actual publisher and relay in memory, with a separate spectator.
  function socket(send: (data: string | Uint8Array) => void) {
    const events = new EventEmitter();
    const ws = Object.assign(events, { readyState: WebSocket.OPEN, bufferedAmount: 0, send, terminate: () => events.emit("close") });
    relay.wss.emit("connection", ws);
    return ws;
  }
  class CameraSocket {
    readyState = 1;
    onmessage!: (event: { data: unknown }) => void;
    onopen!: () => void;
    server = socket(data => this.onmessage({ data: typeof data === "string" ? data : data.buffer }));
    constructor() { queueMicrotask(() => this.onopen()); }
    send(data: string) { this.server.emit("message", Buffer.from(data), false); }
    close() { this.server.terminate(); }
  }
  const encode = vi.fn();
  vi.stubGlobal("VideoEncoder", class {
    static async isConfigSupported() { return { supported: true }; }
    state = "configured"; encodeQueueSize = 0; encode = encode;
    configure() {} close() {}
  });
  vi.stubGlobal("VideoFrame", class { close() {} });
  vi.stubGlobal("HTMLVideoElement", class {});
  vi.stubGlobal("HTMLCanvasElement", class {});
  vi.stubGlobal("OffscreenCanvas", class { getContext() { return { drawImage() {} }; } });
  const camera = new WsVideoPublisher({ url: "ws://unused", WebSocketImpl: CameraSocket });
  try {
    camera.start(phoneToken(), "video");
    camera.setStream(Object.assign(new HTMLVideoElement(), { videoWidth: 1280, videoHeight: 720, readyState: 4 }), "video");
    await vi.advanceTimersByTimeAsync(200);
    expect(camera.connected).toBe(true);
    expect(encode).not.toHaveBeenCalled();
    const viewer = socket(() => {});
    viewer.emit("message", Buffer.from(JSON.stringify({ role: "viewer", token: viewerToken({ seat: null, userId: 20 }), need: [0] })), false);
    const need = (seats: number[]) => viewer.emit("message", Buffer.from(encodeRemoteVideoJson(RemoteVideoType.DATA, 0,
      { topic: REMOTE_VIDEO_CONTROL_TOPIC, payload: { type: "need", seats } })), true);
    for (let round = 0; round < 2; round++) {
      await vi.advanceTimersByTimeAsync(200);
      expect(encode).not.toHaveBeenCalled();
      need([1]);
      await vi.advanceTimersByTimeAsync(200);
      expect(encode.mock.calls[0]?.[1]).toEqual({ keyFrame: true });
      expect(encode.mock.calls.at(-1)?.[1]).toEqual({ keyFrame: false });
      need([]);
      encode.mockClear();
    }
  } finally { camera.dispose(); await relay.close(); vi.unstubAllGlobals(); vi.useRealTimers(); }
});
