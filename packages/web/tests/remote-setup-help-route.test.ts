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
  for (const [userId, name] of [[101, "Yugi"], [102, "Kaiba"], [103, "Joey"]] as const) seedIdentity(state.db, { guildId: GUILD, userId, playerId: userId - 100, name });
  for (const [key, value] of Object.entries({ DISCORD_GUILD_ID: GUILD, REMOTE_DUELS: "1", REMOTE_DUELS_USERS: "*", DISCORD_ACTIVITY_ENABLED: "1",
    WS_INTERNAL_SECRET: "setup-help-secret", LIVEKIT_URL: "ws://127.0.0.1:7880", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: "secret" })) vi.stubEnv(key, value);
});
afterEach(() => { state.db?.close(); vi.unstubAllEnvs(); });

const as = (userId: number) => state.auth.mockResolvedValue({ user: { id: String(userId), name: "Player" } });
const json = (path: string, method: string, body?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

it("the setup of a seat is written only by that player and read only at the table; tips are closed, limited and end with Ready", async () => {
  const { POST: write } = await import("../app/api/remote/[slug]/setup/route");
  const { GET: roster, POST: issue } = await import("../app/api/remote/[slug]/phone/route");
  const { POST: connect } = await import("../app/api/remote/[slug]/phone/connect/route");
  const { GET: cameras } = await import("../app/api/remote/[slug]/cameras/route");
  const tables = createRemoteDuelService(state.db!);
  const slug = tables.create({ guildId: GUILD, userId: 101, displayName: "Yugi", gameId: "ygo", seatCount: 2 }).slug;
  tables.join(slug, GUILD, 102, "Kaiba");
  const context = { params: Promise.resolve({ slug }) };
  const post = async (userId: number, body: unknown) => { as(userId); const r = await write(json(`/api/remote/${slug}/setup`, "POST", body), context); return { status: r.status, ...await r.json() }; };
  const help = async (userId: number) => { as(userId); return (await (await roster(json(`/api/remote/${slug}/phone`, "GET"), context)).json()).help; };

  // Only a seated player writes, only closed values, and never another seat.
  expect(await post(103, { at: "open" })).toMatchObject({ status: 403, code: "SETUP_NOT_SEATED" });
  expect((await post(101, { at: "open", seat: 1 })).status).toBe(400);
  expect((await post(101, { at: "my webcam is broken" })).status).toBe(400);
  expect((await post(101, { at: "open", problem: "NotAllowedError: denied" })).status).toBe(400);
  expect((await post(101, { at: "open" })).status).toBe(200);
  expect(await help(102)).toMatchObject([{ seat: 0, step: "open", problem: null, asked: null, tip: null }]);
  // No tip while nothing is wrong and nobody asked.
  expect(await post(102, { tip: "use-webcam", to: 0 })).toMatchObject({ status: 409, code: "SETUP_TIP_NOT_NEEDED" });

  // The webcam page reports with its own camera token; the token names the seat.
  as(101);
  const link = await (await issue(json(`/api/remote/${slug}/phone`, "POST", { kind: "desktop" }), context)).json();
  const page = async (body: Record<string, unknown>) => { const r = await connect(json(`/api/remote/${slug}/phone/connect`, "POST", body), context); return { status: r.status, ...await r.json() }; };
  const { device } = await page({ pair: link.token });
  expect((await page({ report: "forged", cam: "blocked", browser: "firefox" })).status).toBe(401);
  expect((await page({ report: device, cam: "blocked", browser: "firefox", note: "x" })).status).toBe(400);
  expect((await page({ report: device, cam: "blocked", browser: "Mozilla/5.0" })).status).toBe(400);
  expect(await page({ report: device, cam: "blocked", browser: "firefox" })).toMatchObject({ status: 200, others: true, tip: null });
  expect(await help(102)).toMatchObject([{ seat: 0, step: "allow", problem: "blocked", browser: "firefox" }]);

  // A tip is one of the fixed ids; the player reads it with the helper's table name and answers it.
  expect((await post(102, { tip: "call me on 555", to: 0 })).status).toBe(400);
  expect((await post(102, { tip: "allow-camera", to: 0 })).status).toBe(200);
  expect(await post(102, { tip: "allow-camera", to: 0 })).toMatchObject({ status: 429, code: "SETUP_TIP_RATE_LIMIT" });
  expect(await page({ report: device, cam: "blocked", browser: "firefox" })).toMatchObject({ tip: { id: "allow-camera", from: "Kaiba" } });
  await page({ report: device, cam: "blocked", browser: "firefox", reply: "stuck" });
  expect(await help(102)).toMatchObject([{ tip: { id: "allow-camera", reply: "stuck" }, asked: expect.any(Number) }]);
  expect((await post(101, { mute: 1 })).status).toBe(200);
  expect(await post(102, { tip: "close-apps", to: 0 })).toMatchObject({ status: 403, code: "SETUP_TIP_MUTED" });

  // A watcher reads the step only; a person who is not at the table reads nothing.
  as(103);
  expect((await cameras(json(`/api/remote/${slug}/cameras`, "GET"), context)).status).toBe(404);
  state.db!.prepare("update remote_tables set visibility='public' where slug=?").run(slug);
  tables.spectate(slug, GUILD, 103);
  const watched = await (await cameras(json(`/api/remote/${slug}/cameras`, "GET"), context)).json();
  expect(watched.setup).toEqual([{ seat: 0, step: "allow", problem: "blocked", since: expect.any(Number) }]);

  // Ready ends it, and so does the start of the table.
  state.db!.prepare("update remote_seats set ready=1 where seat=0").run();
  expect(await help(102)).toEqual([]);
  state.db!.prepare("update remote_seats set ready=0 where seat=0").run();
  expect(await help(102)).toEqual([]);
  await post(101, { at: "open" });
  state.db!.prepare("update remote_tables set status='active' where slug=?").run(slug);
  expect(await post(101, { ask: true })).toMatchObject({ status: 409, code: "SETUP_OVER" });
  expect(await help(102)).toEqual([]);
});
