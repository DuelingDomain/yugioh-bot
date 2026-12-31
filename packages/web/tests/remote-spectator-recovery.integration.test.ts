// A person who watches over the WebSocket relay (Discord Activity): real database, spectate and connection routes, relay and client.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import Database from "better-sqlite3";
import { migrate } from "@yugidraft/shared/db";
import { createRemoteDuelService, canReadRemote } from "@yugidraft/shared/services";
import { ConnectionState } from "livekit-client";
import { afterEach, expect, it, vi } from "vitest";
import { attachRemoteVideoRelay } from "../../ws/src/remote-video-relay";

const { auth, getDb } = vi.hoisted(() => ({ auth: vi.fn(), getDb: vi.fn() }));
vi.mock("@/lib/session-identity", async () => { const { sessionFixture } = await import("./fixtures/session"); return sessionFixture(auth); });
vi.mock("@/lib/db", () => ({ getDb }));

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it("a spectator whose slot lapsed gets the video back without a click, and one who may not watch stays out", async () => {
  vi.stubEnv("REMOTE_DUELS", "1"); vi.stubEnv("DISCORD_GUILD_ID", "g"); vi.stubEnv("WS_INTERNAL_SECRET", "watch-test");
  const db = new Database(":memory:"); migrate(db); getDb.mockReturnValue(db); cleanup.push(() => db.close());
  db.exec("insert into users(id,username,display_name) values (101,'a','Alice'),(102,'b','Bob'),(103,'c','Carol')");
  auth.mockResolvedValue({ user: { id: "103", name: "Carol" } });
  const service = createRemoteDuelService(db);
  const { slug } = service.create({ guildId: "g", userId: 101, displayName: "Alice", gameId: "ygo", seatCount: 2, visibility: "public" });

  const http = createServer();
  const relay = attachRemoteVideoRelay(http, { secret: "watch-test", canRead: claims => canReadRemote(db, claims), checkPhoneActive: () => false, heartbeatMs: 100 });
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
}, 40_000);
