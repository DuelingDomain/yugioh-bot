// A person who watches, in the Discord Activity and then on the website: real database, spectate and connection routes, relay and client.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import Database from "better-sqlite3";
import { migrate } from "@yugidraft/shared/db";
import { createRemoteDuelService, canReadRemote } from "@yugidraft/shared/services";
import { createRemotePhoneToken, encodeRemoteVideoFrame, RemoteVideoCodec, RemoteVideoFlags, RemoteVideoType } from "@yugidraft/shared/ws";
import { ConnectionState, RoomEvent } from "livekit-client";
import { afterEach, expect, it, vi } from "vitest";
import { attachRemoteVideoRelay } from "../../ws/src/remote-video-relay";

const { auth, getDb, rooms } = vi.hoisted(() => ({ auth: vi.fn(), getDb: vi.fn(), rooms: [] as FakeRoom[] }));
type FakeRoom = { state: string; remoteParticipants: Map<string, unknown>; emit(event: string, ...args: unknown[]): void };
// There is no LiveKit server here: a room that connects and holds what the test puts in it. The relay path never calls it.
vi.mock("livekit-client", async original => {
  const real = await original<typeof import("livekit-client")>();
  class Room {
    state = "disconnected"; remoteParticipants = new Map<string, unknown>(); private listeners = new Map<string, ((...args: unknown[]) => void)[]>();
    constructor() { rooms.push(this); }
    on(event: string, listener: (...args: unknown[]) => void) { this.listeners.set(event, [...this.listeners.get(event) ?? [], listener]); return this; }
    emit(event: string, ...args: unknown[]) { for (const listener of this.listeners.get(event) ?? []) listener(...args); }
    async connect() { this.state = "connected"; this.emit(real.RoomEvent.ConnectionStateChanged); }
    async disconnect() { this.state = "disconnected"; }
  }
  return { ...real, Room };
});
vi.mock("@/lib/session-identity", async () => { const { sessionFixture } = await import("./fixtures/session"); return sessionFixture(auth); });
vi.mock("@/lib/db", () => ({ getDb }));

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it("a spectator gets the video, gets it back after a lapsed slot, and stays out when not allowed", async () => {
  vi.stubEnv("REMOTE_DUELS", "1"); vi.stubEnv("DISCORD_GUILD_ID", "g"); vi.stubEnv("WS_INTERNAL_SECRET", "watch-test");
  const db = new Database(":memory:"); migrate(db); getDb.mockReturnValue(db); cleanup.push(() => db.close());
  db.exec("insert into users(id,username,display_name) values (101,'a','Alice'),(102,'b','Bob'),(103,'c','Carol')");
  auth.mockResolvedValue({ user: { id: "103", name: "Carol" } });
  const service = createRemoteDuelService(db);
  const { slug } = service.create({ guildId: "g", userId: 101, displayName: "Alice", gameId: "ygo", seatCount: 2, visibility: "public" });

  const http = createServer();
  const relay = attachRemoteVideoRelay(http, { secret: "watch-test", canRead: claims => canReadRemote(db, claims), checkPhoneActive: () => true, canPublish: () => false, heartbeatMs: 100 });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => { await relay.close(); http.close(); });

  // The browser: no WebRTC (as in the Activity), so the video uses the relay.
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const view = new EventTarget();
  vi.stubGlobal("window", view); vi.stubGlobal("document", page);
  vi.stubGlobal("location", { protocol: "http:", host: `127.0.0.1:${(http.address() as AddressInfo).port}` });
  const spectateRoute = await import("../app/api/remote/[slug]/spectate/route");
  const connectionRoute = await import("../app/api/remote/[slug]/connection/route");
  let spectates = 0, offline = false, held: Promise<void> | undefined;
  vi.stubGlobal("fetch", async (path: string, init: RequestInit = {}) => {
    const request = new Request(`http://app${path}`, { method: init.method, headers: init.headers, body: init.body });
    const context = { params: Promise.resolve({ slug }) };
    if (request.url.includes("/livekit")) return Response.json({ url: "ws://livekit", token: "t" });
    if (request.url.includes("/connection")) return connectionRoute.GET(request, context);
    if (request.method === "DELETE") return spectateRoute.DELETE(request, context);
    spectates++;
    if (offline) throw new TypeError("fetch failed");
    await held;
    return spectateRoute.POST(request, context);
  });
  const { SpectatorVideo } = await import("@/lib/remote/spectator-video");
  const { spectate, stopWatching } = await import("@/lib/remote/spectator-slot");

  await spectate(slug);
  const video = new SpectatorVideo({ slug, guildId: "g", members: [{ seat: 0, userId: 101 }] });
  cleanup.push(() => video.dispose());
  await video.connect();
  const watching = () => video.getSnapshot().connection === ConnectionState.Connected && relay.stats().viewers === 1;
  const lapse = () => db.prepare("update remote_spectators set last_seen_at=?").run(Date.now() - 100_000);
  const gone = () => vi.waitFor(() => expect(relay.stats().viewers).toBe(0));
  await vi.waitFor(() => expect(watching()).toBe(true));

  // The slot lapses (a throttled page missed its poll): the relay revokes, the client renews the slot and connects again.
  lapse(); await gone();
  await vi.waitFor(() => expect(watching()).toBe(true), { timeout: 8000 });
  expect(service.isSpectating(slug, "g", 103)).toBe(true);
  expect(video.getSnapshot().error).toBe("");

  // With no network the tries back off; a page that comes back tries at once.
  offline = true; lapse(); await gone();
  await vi.waitFor(() => expect(video.getSnapshot().error).not.toBe(""), { timeout: 8000 });
  offline = false;
  page.dispatchEvent(new Event("visibilitychange"));
  await vi.waitFor(() => expect(watching()).toBe(true), { timeout: 1500 });

  // The page is left while a renewal is on the way: the slot that the request takes is freed again. A page that comes back watches again.
  let answer = () => {}; held = new Promise<void>(resolve => { answer = resolve; });
  const before = spectates; lapse(); await gone();
  await vi.waitFor(() => expect(spectates).toBeGreaterThan(before), { timeout: 8000 });
  view.dispatchEvent(new Event("pagehide"));
  answer(); held = undefined;
  await new Promise(resolve => setTimeout(resolve, 500));
  expect([relay.stats().viewers, service.isSpectating(slug, "g", 103)]).toEqual([0, false]);
  view.dispatchEvent(new Event("pageshow"));
  await vi.waitFor(() => expect(watching()).toBe(true), { timeout: 3000 });
  expect(service.isSpectating(slug, "g", 103)).toBe(true);

  // The table is private now: the server refuses, and the client does not ask again and again.
  db.prepare("update remote_tables set visibility='private'").run(); await gone();
  await vi.waitFor(() => expect(video.getSnapshot().error).toBe("This table is private. No spectators."), { timeout: 8000 });
  const asked = spectates;
  await new Promise(resolve => setTimeout(resolve, 3000));
  expect([spectates, relay.stats().viewers]).toEqual([asked, 0]);

  // Stop watching: no automatic way back, also when the page comes back.
  db.prepare("update remote_tables set visibility='public'").run();
  await stopWatching(slug);
  page.dispatchEvent(new Event("visibilitychange"));
  await new Promise(resolve => setTimeout(resolve, 500));
  expect([spectates, relay.stats().viewers, service.isSpectating(slug, "g", 103)]).toEqual([asked, 0, false]);

  // On the website (WebRTC exists) a spectator is hidden from the camera app, so the app feeds the relay only. JPEG decodes without WebCodecs.
  video.dispose();
  Object.assign(view, { RTCPeerConnection: class {} });
  Object.assign(page, { createElement: () => ({ width: 0, height: 0, getContext: () => ({ drawImage() {} }) }) });
  vi.stubGlobal("createImageBitmap", async () => ({ width: 640, height: 480, close() {} }));
  const camera = new WebSocket(`ws://${location.host}/remote-video`);
  cleanup.push(() => camera.close());
  await new Promise(resolve => { camera.onopen = resolve; });
  const token = createRemotePhoneToken("device", { id: "0123456789abcdef0123456789abcdef", slug, guildId: "g", userId: 101, seat: 0, expiresAt: Date.now() + 60_000 }, "watch-test");
  await new Promise(resolve => { camera.onmessage = resolve; camera.send(JSON.stringify({ role: "publisher", token })); });
  camera.send(encodeRemoteVideoFrame({ type: RemoteVideoType.VIDEO, seat: 0, codec: RemoteVideoCodec.JPEG, flags: RemoteVideoFlags.KEYFRAME, width: 640, height: 480 }, new Uint8Array([1, 2, 3])) as Uint8Array<ArrayBuffer>);

  await spectate(slug);
  const website = new SpectatorVideo({ slug, guildId: "g", members: [{ seat: 0, userId: 101 }] });
  cleanup.push(() => website.dispose());
  await website.connect();
  const room = rooms.at(-1)!;
  const seen = () => website.getSnapshot().feeds.map(feed => [feed.seat, (feed.video as { sid?: string }).sid ?? "relay"]);
  expect(relay.stats().viewers).toBe(0); // Not at once: LiveKit gets the first chance.
  await vi.waitFor(() => expect(seen()).toEqual([[0, "relay"]]), { timeout: 6000 });
  expect(await website.requestRead(0, 0.5, 0.5)).toBeUndefined(); // The page reads this picture itself.

  // LiveKit drops: the relay picture stays.
  room.state = "disconnected"; room.emit(RoomEvent.Disconnected);
  expect([website.getSnapshot().connection, website.getSnapshot().error, seen()]).toEqual([ConnectionState.Connected, "", [[0, "relay"]]]);

  // The app sends to LiveKit too (someone who can watch joined). Its picture counts from the first decoded frame, and only while frames come.
  let decoded = 0, flowing = false;
  const flow = setInterval(() => { if (flowing) decoded += 5; }, 100);
  cleanup.push(() => clearInterval(flow));
  const videoTrack = { sid: "livekit", attachedElements: [], getRTCStatsReport: async () => new Map([["in", { type: "inbound-rtp", kind: "video", framesDecoded: decoded }]]) };
  const publication = { source: "camera", isDesired: false, isMuted: false, videoTrack, setSubscribed() {}, setVideoQuality() {} };
  room.state = "connected";
  room.remoteParticipants.set("remote-phone-p", { identity: "remote-phone-p", metadata: JSON.stringify({ role: "field-phone", tableId: slug, guildId: "g", pairId: "p", seat: 0, userId: 101 }), trackPublications: new Map([["t", publication]]) });
  room.emit(RoomEvent.TrackSubscribed, { kind: "video" });
  await new Promise(resolve => setTimeout(resolve, 1200));
  expect(seen()).toEqual([[0, "relay"]]); // Subscribed, no frame yet.
  flowing = true;
  await vi.waitFor(() => expect(seen()).toEqual([[0, "livekit"]]), { timeout: 2000 });
  expect(await website.requestRead(0, 0.5, 0.5)).toBeUndefined(); // The player is in Discord, not in the room: no one to ask.
  // The frames stall: the relay shows the seat again. In a hidden tab a stall is not judged.
  flowing = false;
  await vi.waitFor(() => expect(seen()).toEqual([[0, "relay"]]), { timeout: 8000 });
  flowing = true;
  await vi.waitFor(() => expect(seen()).toEqual([[0, "livekit"]]), { timeout: 2000 });
  page.visibilityState = "hidden"; flowing = false;
  await new Promise(resolve => setTimeout(resolve, 4500));
  expect(seen()).toEqual([[0, "livekit"]]);
  page.visibilityState = "visible"; flowing = true; page.dispatchEvent(new Event("visibilitychange"));

  // The relay link is lost, and LiveKit brings the picture while the slot is renewed: the relay does not open again.
  flowing = false;
  await vi.waitFor(() => expect(seen()).toEqual([[0, "relay"]]), { timeout: 8000 });
  let release = () => {}; held = new Promise<void>(resolve => { release = resolve; });
  const renewals = spectates; lapse(); await gone();
  await vi.waitFor(() => expect(spectates).toBeGreaterThan(renewals), { timeout: 8000 });
  flowing = true;
  await vi.waitFor(() => expect(seen()).toEqual([[0, "livekit"]]), { timeout: 2000 });
  release(); held = undefined;
  await new Promise(resolve => setTimeout(resolve, 700));
  expect([relay.stats().viewers, service.isSpectating(slug, "g", 103), seen()]).toEqual([0, true, [[0, "livekit"]]]);

  // A new track that never decodes a frame: a hidden tab trusts it, but a visible one does not, and the relay shows the seat.
  page.visibilityState = "hidden";
  publication.videoTrack = { ...videoTrack, sid: "blank", getRTCStatsReport: async () => new Map([["in", { type: "inbound-rtp", kind: "video", framesDecoded: 0 }]]) };
  room.emit(RoomEvent.TrackSubscribed, { kind: "video" });
  expect(seen()).toEqual([[0, "blank"]]);
  page.visibilityState = "visible"; page.dispatchEvent(new Event("visibilitychange"));
  await vi.waitFor(() => expect(seen()).toEqual([[0, "relay"]]), { timeout: 8000 });
}, 100_000);
