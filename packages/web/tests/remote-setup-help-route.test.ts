import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { migrate } from "@yugidraft/shared/db";
import { createRemoteDuelService } from "@yugidraft/shared/services";
import { seedIdentity } from "../../shared/tests/helpers/identity";

const state = vi.hoisted(() => ({ db: null as Database.Database | null, auth: vi.fn() }));
vi.mock("@/lib/session-identity", async () => {
  const { sessionFixture } = await import("./fixtures/session"); const base = sessionFixture(state.auth);
  return { resolveSessionIdentity: async () => {
    const result = await base.resolveSessionIdentity();
    return result.ok ? { ...result, identity: { ...result.identity, source: "discord_activity" } } : result;
  } };
});
vi.mock("@/lib/db", () => ({ getDb: () => state.db!, resolveDbPath: () => "/unused/bot.sqlite" }));
vi.mock("@/lib/remote/spectator-server", () => ({ makeRoomForPlayer: async () => undefined }));

const GUILD = "setup-guild";
beforeEach(() => {
  vi.resetModules(); state.auth.mockReset();
  state.db = new Database(":memory:"); migrate(state.db);
  for (const [userId, name] of [[101, "Yugi"], [102, "Kaiba"], [103, "Joey"], [104, "Mai"]] as const) seedIdentity(state.db, { guildId: GUILD, userId, playerId: userId - 100, name });
  for (const [key, value] of Object.entries({ DISCORD_GUILD_ID: GUILD, REMOTE_DUELS: "1", REMOTE_DUELS_USERS: "*", DISCORD_ACTIVITY_ENABLED: "1",
    WS_INTERNAL_SECRET: "setup-help-secret", LIVEKIT_URL: "ws://127.0.0.1:7880", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: "secret" })) vi.stubEnv(key, value);
});
afterEach(() => { state.db?.close(); vi.unstubAllEnvs(); vi.useRealTimers(); });

const as = (userId: number) => state.auth.mockResolvedValue({ user: { id: String(userId), name: "Player" } });
const json = (path: string, method: string, body?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

it("the setup of a seat is written only by that player, read only at the table, flags a long wait and ends with Ready", async () => {
  const { POST: write } = await import("../app/api/remote/[slug]/setup/route");
  const { GET: roster, POST: issue } = await import("../app/api/remote/[slug]/phone/route");
  const { POST: connect } = await import("../app/api/remote/[slug]/phone/connect/route");
  const { GET: cameras, POST: beat } = await import("../app/api/remote/[slug]/cameras/route");
  // Only the clock is faked: reports grow old and waits get long without waiting.
  vi.useFakeTimers({ toFake: ["Date"] });
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const tables = createRemoteDuelService(state.db!);
  const slug = tables.create({ guildId: GUILD, userId: 101, displayName: "Yugi", gameId: "ygo", seatCount: 3 }).slug;
  tables.join(slug, GUILD, 102, "Kaiba");
  tables.join(slug, GUILD, 104, "Mai");
  const context = { params: Promise.resolve({ slug }) };
  const post = async (userId: number, body: unknown) => { as(userId); const r = await write(json(`/api/remote/${slug}/setup`, "POST", body), context); return { status: r.status, ...await r.json() }; };
  const help = async (userId: number) => { as(userId); return (await (await roster(json(`/api/remote/${slug}/phone`, "GET"), context)).json()).help; };

  // Only a seated player writes, only closed values, and never another seat.
  expect(await post(103, { at: "open" })).toMatchObject({ status: 403, code: "SETUP_NOT_SEATED" });
  expect((await post(101, { at: "open", seat: 1 })).status).toBe(400);
  expect((await post(101, { at: "my webcam is broken" })).status).toBe(400);
  expect((await post(101, { at: "open", problem: "NotAllowedError: denied" })).status).toBe(400);
  expect((await post(101, { at: "open" })).status).toBe(200);
  expect(await help(102)).toMatchObject([{ seat: 0, step: "open", problem: null, long: false, minutes: 0 }]);
  // Nobody presses anything: the same step for too long is a long wait.
  later(50_000);
  expect(await help(102)).toMatchObject([{ step: "open", long: true, minutes: 0 }]);
  later(75_000);
  expect(await help(102)).toMatchObject([{ step: "open", long: true, minutes: 2 }]);
  // A website player has no webcam page: the lobby's own report names the problem.
  await post(101, { at: "allow", problem: "blocked" });
  expect(await help(102)).toMatchObject([{ step: "allow", problem: "blocked", long: false, minutes: 0 }]);
  await post(101, { at: "open" });

  // The webcam page reports with its own camera token; the token names the seat.
  as(101);
  const link = await (await issue(json(`/api/remote/${slug}/phone`, "POST", { kind: "desktop" }), context)).json();
  const page = async (body: Record<string, unknown>) => { const r = await connect(json(`/api/remote/${slug}/phone/connect`, "POST", body), context); return { status: r.status, ...await r.json() }; };
  const { device } = await page({ pair: link.token });
  expect((await page({ report: "forged", tab: 1, cam: "blocked", browser: "firefox" })).status).toBe(401);
  expect((await page({ report: device, tab: 1, cam: "blocked", browser: "firefox", note: "x" })).status).toBe(400);
  expect((await page({ report: device, tab: 1, cam: "blocked", browser: "Mozilla/5.0" })).status).toBe(400);
  expect(await page({ report: device, tab: 1, cam: "blocked", browser: "firefox" })).toEqual({ status: 200, ok: true });
  expect(await help(102)).toMatchObject([{ seat: 0, step: "allow", problem: "blocked", browser: "firefox" }]);
  // The camera gate agrees: the webcam page's fault overrules a lobby that still says it has the picture.
  const heartbeat = async (userId: number, live: boolean) => { as(userId); return (await beat(json(`/api/remote/${slug}/cameras`, "POST", { live, tab: "tab-of-yugi" }), context)).json(); };
  expect((await heartbeat(101, true)).live).toEqual([]);
  // A camera failure beats a lobby that still reads Ready, and each report grows old on its own.
  await post(101, { at: "ready" });
  expect(await help(102)).toMatchObject([{ step: "allow", problem: "blocked" }]);
  for (let beat = 0; beat < 15; beat++) { later(20_000); await page({ report: device, tab: 1, cam: "blocked", browser: "firefox" }); }
  await page({ report: device, tab: 1, cam: "connecting", browser: "firefox" });
  expect(await help(102)).toMatchObject([{ step: "allow", problem: null }]);
  // "closed" is said once: a lobby that reaches a picture after it wins.
  await page({ report: device, tab: 1, cam: "closed", browser: "firefox" });
  later(1000);
  await post(101, { at: "aim" });
  expect(await help(102)).toMatchObject([{ step: "aim", problem: null }]);
  // A page from before the two-step release says "deck": it counts as done, and its fault is not lost.
  expect((await post(101, { at: "deck", problem: "frozen" })).status).toBe(200);
  expect(await help(102)).toMatchObject([{ step: "ready", problem: "frozen" }]);
  await post(101, { at: "aim" });
  await post(101, { at: "picture", problem: "no-picture" });
  // A reload: the new page sends video, then the old page's "closed" arrives late. It must not count.
  await page({ report: device, tab: 2, cam: "sending", browser: "firefox" });
  await page({ report: device, tab: 1, cam: "closed", browser: "firefox" });
  expect(await help(102)).toMatchObject([{ step: "picture", problem: "no-picture" }]);
  // Nor does an old page's fault while the new one sends video. The new page's own "closed" counts.
  await page({ report: device, tab: 1, cam: "blocked", browser: "firefox" });
  expect(await help(102)).toMatchObject([{ problem: "no-picture" }]);
  await page({ report: device, tab: 2, cam: "closed", browser: "firefox" });
  expect(await help(102)).toMatchObject([{ step: "open", problem: "page-closed" }]);
  // Video again takes over from that fault, and the old page stays without effect.
  await page({ report: device, tab: 3, cam: "sending", browser: "firefox" });
  expect(await help(102)).toMatchObject([{ problem: "no-picture" }]);
  later(40_000);
  await page({ report: device, tab: 3, cam: "blocked", browser: "firefox" });

  // A watcher reads the step and problem only; a person who is not at the table reads nothing.
  as(103);
  expect((await cameras(json(`/api/remote/${slug}/cameras`, "GET"), context)).status).toBe(404);
  state.db!.prepare("update remote_tables set visibility='public' where slug=?").run(slug);
  tables.spectate(slug, GUILD, 103);
  const watched = await (await cameras(json(`/api/remote/${slug}/cameras`, "GET"), context)).json();
  expect(watched.setup).toEqual([{ seat: 0, step: "allow", problem: "blocked", long: false, minutes: 0 }]);

  // A camera that the gate reads as stopped never reads as fine.
  await page({ report: device, tab: 3, cam: "sending", browser: "firefox" });
  expect((await heartbeat(101, true)).live).toEqual([0]);
  await heartbeat(101, false);
  later(11_000);
  expect((await heartbeat(101, false)).setup).toMatchObject([{ seat: 0, step: "open", problem: "stopped" }]);
  await page({ report: device, tab: 3, cam: "blocked", browser: "firefox" });

  // Ready ends it, and so does the start of the table.
  state.db!.prepare("update remote_seats set ready=1 where seat=0").run();
  expect(await help(102)).toEqual([]);
  state.db!.prepare("update remote_seats set ready=0 where seat=0").run();
  expect(await help(102)).toEqual([]);
  await post(101, { at: "open" });
  state.db!.prepare("update remote_tables set status='active' where slug=?").run(slug);
  expect(await post(101, { at: "open" })).toMatchObject({ status: 409, code: "SETUP_OVER" });
  expect(await help(102)).toEqual([]);
});
