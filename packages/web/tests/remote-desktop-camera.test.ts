import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { migrate } from "@yugidraft/shared/db";
import { createRemoteDuelService } from "@yugidraft/shared/services";
import { seedIdentity } from "../../shared/tests/helpers/identity";

const state = vi.hoisted(() => ({ db: null as Database.Database | null, auth: vi.fn(), participants: [] as string[], failRoom: "", duringList: null as null | (() => void), removals: 0, slowRemoval: 0, source: "clerk" as "clerk" | "discord_activity" }));
vi.mock("@/lib/session-identity", async () => {
  const { sessionFixture } = await import("./fixtures/session"); const base = sessionFixture(state.auth);
  return { resolveSessionIdentity: async () => {
    const result = await base.resolveSessionIdentity();
    return result.ok ? { ...result, identity: { ...result.identity, source: state.source } } : result;
  } };
});
vi.mock("@/lib/db", () => ({ getDb: () => state.db!, resolveDbPath: () => "/unused/bot.sqlite" }));
// No SFU here: room making and participant removal are no-ops.
vi.mock("@/lib/remote/spectator-server", () => ({ makeRoomForPlayer: async () => undefined }));
vi.mock("livekit-server-sdk", async original => ({ ...await original<typeof import("livekit-server-sdk")>(),
  RoomServiceClient: class {
    // "*first": the room that asks first is the one whose video server calls fail.
    async updateParticipant(room: string) { if (state.failRoom === "*first") state.failRoom = room; if (room === state.failRoom) throw new Error("video server down"); }
    async removeParticipant() { state.removals++; await new Promise(resolve => setTimeout(resolve, state.slowRemoval)); }
    async listParticipants() { state.duringList?.(); return state.participants.map(identity => ({ identity })); }
  } }));

const GUILD = "cam-guild";
beforeEach(() => {
  vi.resetModules(); state.auth.mockReset(); state.participants = []; state.failRoom = ""; state.duringList = null; state.removals = 0; state.slowRemoval = 0; state.source = "clerk";
  state.db = new Database(":memory:"); migrate(state.db);
  seedIdentity(state.db, { guildId: GUILD, userId: 101, playerId: 1, name: "Yugi" });
  for (const [key, value] of Object.entries({ DISCORD_GUILD_ID: GUILD, OWNER_USER_IDS: "101", REMOTE_DUELS: "1", REMOTE_DUELS_USERS: "*", DISCORD_ACTIVITY_ENABLED: "1",
    WS_INTERNAL_SECRET: "desktop-camera-secret", LIVEKIT_URL: "ws://127.0.0.1:7880", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: "secret" })) vi.stubEnv(key, value);
  state.auth.mockResolvedValue({ user: { id: "101", name: "Yugi" } });
});
afterEach(() => { state.db?.close(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

/** A DuelCam (voice-channel) table where user 101 sits and just checked in from the Activity. */
function activityTable(instance: string) {
  const slug = createRemoteDuelService(state.db!).create({ guildId: GUILD, userId: 101, displayName: "Yugi", gameId: "ygo", seatCount: 2 }).slug;
  state.db!.prepare("update remote_tables set discord_instance_id=? where slug=?").run(instance, slug);
  state.db!.prepare("insert into remote_instance_members(table_id,user_id,last_seen_at) select id,101,? from remote_tables where slug=?").run(Date.now(), slug);
  return slug;
}
const json = (path: string, method: string, body?: unknown, headers?: Record<string, string>) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
const ctx = (slug: string) => ({ params: Promise.resolve({ slug }) });

it("a 2-minute desktop link connects with no code, works once, and a remembered PC joins the next table until it is forgotten", async () => {
  const { POST: issue } = await import("../app/api/remote/[slug]/phone/route");
  const { POST: connect } = await import("../app/api/remote/[slug]/phone/connect/route");
  const { POST: device } = await import("../app/api/remote/camera-device/route");
  const { GET: listPcs, DELETE: forgetPcs } = await import("../app/api/remote/camera-devices/route");
  const first = activityTable("instance-1");

  // Token -> automatic connect: the Activity asks for a desktop link (no short code), the companion redeems it one time.
  const before = Date.now();
  const link = await (await issue(json(`/api/remote/${first}/phone`, "POST", { kind: "desktop" }), ctx(first))).json();
  expect(link.code).toBeUndefined();
  expect(link.expiresAt - before).toBeGreaterThan(110_000); expect(link.expiresAt - before).toBeLessThanOrEqual(120_000 + 1000);
  const redeem = (slug: string, body: Record<string, string>) => connect(json(`/api/remote/${slug}/phone/connect`, "POST", body), ctx(slug));
  // The page first shows whose seat and which table; the preview does not use up the link.
  expect(await (await redeem(first, { preview: link.token })).json()).toEqual({ table: first, seat: 0, name: "Yugi", kind: "desktop", trusted: false, recorded: false, duelcamThemes: true });
  // The phone page does not take a webcam link; the link stays unused for the webcam page.
  for (const body of [{ preview: link.token }, { pair: link.token }]) {
    const refused = await connect(json(`/api/remote/${first}/phone/connect`, "POST", body, { "x-camera-page": "phone" }), ctx(first));
    expect(refused.status).toBe(409);
    expect((await refused.json()).code).toBe("CAMERA_LINK_DESKTOP");
  }
  const joined = await redeem(first, { pair: link.token });
  expect(joined.status).toBe(200);
  const camera = await joined.json();
  expect(camera).toMatchObject({ kind: "desktop", seat: 0, userId: 101 });
  expect((await redeem(first, { pair: link.token })).status).toBe(401); // single use

  // Remember this PC: the live desktop pair's device token buys a credential for this user.
  const remembered = await device(json("/api/remote/camera-device", "POST", { action: "remember", device: camera.device, label: "Chrome on Windows" }));
  expect(remembered.status).toBe(201);
  const { credential } = await remembered.json();
  expect(credential).toMatch(/^dd_cd_[a-f0-9]{32}\./);
  const claim = async () => { const response = await device(json("/api/remote/camera-device", "POST", { action: "claim", credential })); return { status: response.status, body: await response.json() }; };
  expect((await claim()).body).toEqual({ state: "connected", slug: first });
  // Connected only while its camera is in the room: after the join grace, a camera that left gets a new link.
  state.db!.prepare("update remote_phone_pairs set used_at=used_at-60000").run();
  state.participants = [`remote-phone-${camera.id}`];
  expect((await claim()).body).toEqual({ state: "connected", slug: first });
  state.participants = [];
  const reissued = (await claim()).body;
  expect(reissued).toMatchObject({ state: "pair", slug: first });
  // Two windows with one credential see the same unused link; this browser is trusted for the player's own seat.
  expect((await claim()).body).toEqual(reissued);
  expect((await (await redeem(first, { preview: reissued.token, credential })).json()).trusted).toBe(true);
  expect((await (await listPcs(json("/api/remote/camera-devices", "GET"))).json()).devices).toMatchObject([{ label: "Chrome on Windows" }]);

  // Not checked in from the Activity recently (Discord closed): nothing to join.
  state.db!.prepare("update remote_instance_members set last_seen_at=0").run();
  expect((await claim()).body).toEqual({ state: "idle" });
  state.db!.prepare("update remote_instance_members set last_seen_at=?").run(Date.now());
  // The table ends: nothing to join. The next DuelCam table where the player sits gets a fresh link, with no click.
  state.db!.prepare("update remote_tables set status='ended' where slug=?").run(first);
  expect((await claim()).body).toEqual({ state: "idle" });
  const next = activityTable("instance-2");
  const offer = (await claim()).body;
  expect(offer).toMatchObject({ state: "pair", slug: next });
  const rejoined = await redeem(next, { pair: offer.token });
  expect(rejoined.status).toBe(200);
  const nextDevice = (await rejoined.json()).device;

  // Stop camera on the companion: the pair goes and "off" holds (a reload or the remembered PC does not restart it).
  expect((await device(json("/api/remote/camera-device", "POST", { action: "stop", device: nextDevice }))).status).toBe(200);
  expect((await redeem(next, { device: nextDevice })).status).toBe(401);
  expect((await claim()).body).toEqual({ state: "busy", slug: next });
  // Start camera on the remembered PC clears the Stop; Use webcam in DuelCam does the same.
  const restarted = await (await device(json("/api/remote/camera-device", "POST", { action: "start", credential }))).json();
  expect(restarted).toMatchObject({ state: "pair", slug: next });
  const restartedDevice = (await (await redeem(next, { pair: restarted.token })).json()).device;

  // Forget (from DuelCam): the credential and the camera it started stop at once.
  expect(await (await forgetPcs(json("/api/remote/camera-devices", "DELETE"))).json()).toEqual({ forgotten: 1 });
  expect((await claim()).status).toBe(401);
  expect((await redeem(next, { device: restartedDevice })).status).toBe(401);

  // Off switch: the endpoints and the desktop link kind are gone.
  vi.stubEnv("DISCORD_ACTIVITY_ENABLED", "0");
  expect((await device(json("/api/remote/camera-device", "POST", { action: "claim", credential }))).status).toBe(404);
  expect((await issue(json(`/api/remote/${next}/phone`, "POST", { kind: "desktop" }), ctx(next))).status).toBe(400);
}, 20_000);

/** A remembered PC whose camera runs at a DuelCam table. */
async function rememberedPc() {
  const { POST: issue } = await import("../app/api/remote/[slug]/phone/route");
  const { POST: connect } = await import("../app/api/remote/[slug]/phone/connect/route");
  const { POST: device } = await import("../app/api/remote/camera-device/route");
  const post = async (body: Record<string, unknown>) => (await device(json("/api/remote/camera-device", "POST", body))).json();
  const redeem = async (slug: string, token: string) => (await connect(json(`/api/remote/${slug}/phone/connect`, "POST", { pair: token }), ctx(slug))).json();
  const slug = activityTable("instance-1");
  const link = await (await issue(json(`/api/remote/${slug}/phone`, "POST", { kind: "desktop" }), ctx(slug))).json();
  const { credential } = await post({ action: "remember", device: (await redeem(slug, link.token)).device });
  const replace = () => issue(json(`/api/remote/${slug}/phone`, "POST", { kind: "desktop" }), ctx(slug));
  return { slug, claim: () => post({ action: "claim", credential }), redeem, replace };
}

it("forgetting a PC reaches the ws relay for every table, also when the video server fails for one", async () => {
  const { DELETE: forgetPcs } = await import("../app/api/remote/camera-devices/route");
  const pc = await rememberedPc();
  const second = activityTable("instance-2");
  await pc.redeem(second, (await pc.claim()).token);
  const rechecked: string[] = [];
  vi.stubEnv("WS_INTERNAL_URL", "http://ws.test");
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    if (new URL(url).pathname === "/internal/remote/video-revoked") rechecked.push(JSON.parse(init.body).slug);
    return new Response(null, { status: 204 });
  });
  state.failRoom = "*first";
  await forgetPcs(json("/api/remote/camera-devices", "DELETE"));
  expect(rechecked.sort()).toEqual([pc.slug, second].sort());
}, 20_000);

it("forgetting a PC waits for the relay recheck of a camera link that was replaced a moment ago", async () => {
  const { DELETE: forgetPcs } = await import("../app/api/remote/camera-devices/route");
  const pc = await rememberedPc();
  const asked: string[] = [], answered: string[] = [];
  vi.stubEnv("WS_INTERNAL_URL", "http://ws.test");
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    if (new URL(url).pathname !== "/internal/remote/video-revoked") return new Response(null, { status: 204 });
    const { slug } = JSON.parse(init.body);
    asked.push(slug);
    await new Promise(resolve => setTimeout(resolve, 500)); // A slow relay.
    answered.push(slug);
    return new Response(null, { status: 204 });
  });
  state.slowRemoval = 500;
  const replaced = pc.replace(); // The old camera is revoked; its cleanup is on its way.
  await vi.waitFor(() => expect(asked).toEqual([pc.slug]), { interval: 5 });
  expect(answered).toEqual([]);
  await forgetPcs(json("/api/remote/camera-devices", "DELETE"));
  expect(answered).toEqual([pc.slug]);
  // One cleanup for the one pair: Forget joined the work that was running.
  expect(asked).toEqual([pc.slug]);
  expect(state.removals).toBe(1);
  await replaced;
}, 20_000);

/** The ws relay as the web app sees it: `down` answers 503, and every other answer is recorded. */
function relay() {
  const ws = { down: 0, older: false, answered: [] as string[] };
  vi.stubEnv("WS_INTERNAL_URL", "http://ws.test");
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    if (new URL(url).pathname !== "/internal/remote/video-revoked") return new Response(null, { status: 204 });
    if (ws.older) return new Response("Not found", { status: 404 }); // A ws server from before this endpoint.
    if (ws.down > 0) { ws.down--; return new Response("down", { status: 503 }); }
    ws.answered.push(JSON.parse(init.body).slug);
    return new Response(null, { status: 204 });
  });
  return ws;
}

it("Revoke answers success only after the relay confirmed it, also when an earlier recheck failed", async () => {
  const phone = await import("../app/api/remote/[slug]/phone/route");
  const pc = await rememberedPc();
  const revoke = () => phone.DELETE(json(`/api/remote/${pc.slug}/phone`, "DELETE"), ctx(pc.slug));
  const ws = relay();
  state.slowRemoval = 150; ws.down = 1; // The replaced camera: its recheck fails while LiveKit still works on it.
  await pc.replace();
  expect((await revoke()).status).toBe(200);
  expect(ws.answered).toContain(pc.slug);

  // A relay that stays down gives an honest error, and the next Revoke confirms it.
  await pc.redeem(pc.slug, (await (await pc.replace()).json()).token);
  ws.down = 99; ws.answered.length = 0;
  const failed = await revoke();
  expect(failed.status).toBe(503);
  expect((await failed.json()).code).toBe("PHONE_REVOKE_UNCONFIRMED");
  ws.down = 0;
  expect((await revoke()).status).toBe(200);
  expect(ws.answered).toContain(pc.slug);

  // A new link over a live camera asks the same way and warns; the retry has its own route and keeps the new link.
  const { POST: retry } = await import("../app/api/remote/[slug]/phone/confirm-removal/route");
  const again = () => retry(json(`/api/remote/${pc.slug}/phone/confirm-removal`, "POST", {}), ctx(pc.slug));
  const roster = async () => (await phone.GET(json(`/api/remote/${pc.slug}/phone`, "GET"), ctx(pc.slug))).json();
  await pc.redeem(pc.slug, (await (await pc.replace()).json()).token);
  ws.down = 99;
  const link = await (await pc.replace()).json();
  expect(link).toMatchObject({ token: expect.any(String), earlierCamera: "unconfirmed" });
  expect((await roster()).unremoved).toMatchObject([{ slug: pc.slug }]);
  // The companion has no roster: its camera answers carry the same warning, and drop it after the confirmation.
  const { POST: companion } = await import("../app/api/remote/camera-device/route");
  const live = (await pc.redeem(pc.slug, link.token)).device;
  const follow = async () => (await companion(json("/api/remote/camera-device", "POST", { action: "follow", live }))).json();
  expect(await follow()).toEqual({ state: "connected", slug: pc.slug, earlierCamera: "unconfirmed" });
  expect((await again()).status).toBe(503);
  ws.down = 0;
  expect((await again()).status).toBe(200);
  expect(await roster()).toMatchObject({ phones: [{ paired: true }] });
  expect((await roster()).unremoved).toBeUndefined();
  expect(await follow()).toEqual({ state: "connected", slug: pc.slug });

  // An older ws server has no recheck: the same answer as before that endpoint.
  await pc.redeem(pc.slug, (await (await pc.replace()).json()).token);
  ws.older = true;
  expect((await revoke()).status).toBe(200);
  ws.older = false;

  // A video server that stalls holds the answer for 5 seconds at most; the removal goes on and clears its row.
  await pc.redeem(pc.slug, (await (await pc.replace()).json()).token);
  state.slowRemoval = 6_500;
  const started = Date.now();
  expect((await revoke()).status).toBe(503);
  expect(Date.now() - started).toBeLessThan(6_000);
  await vi.waitFor(() => expect(state.db!.prepare("select count(*) from remote_phone_pairs where cleanup_pending=1").pluck().get()).toBe(0), { timeout: 5_000 });
}, 30_000);

it("Stop does not depend on another table's cleanup, and a repeat succeeds", async () => {
  const phone = await import("../app/api/remote/[slug]/phone/route");
  const { POST: device } = await import("../app/api/remote/camera-device/route");
  const pc = await rememberedPc();
  relay();
  state.failRoom = `remote-${pc.slug}`; // The video server fails for the old table: its cleanup stays pending.
  expect((await phone.DELETE(json(`/api/remote/${pc.slug}/phone`, "DELETE"), ctx(pc.slug))).status).toBe(503);
  const second = activityTable("instance-2");
  const link = await (await phone.POST(json(`/api/remote/${second}/phone`, "POST", { kind: "desktop" }), ctx(second))).json();
  const camera = await pc.redeem(second, link.token);
  const stop = () => device(json("/api/remote/camera-device", "POST", { action: "stop", device: camera.device }));
  expect((await stop()).status).toBe(200);
  expect((await stop()).status).toBe(200);
  // The removal that still waits belongs to the first table: at the second one it is a warning that names the first.
  const unremoved = async (slug: string) => (await (await phone.GET(json(`/api/remote/${slug}/phone`, "GET"), ctx(slug))).json()).unremoved;
  expect(await unremoved(second)).toMatchObject([{ slug: pc.slug }]);
  expect(await unremoved(pc.slug)).toMatchObject([{ slug: pc.slug }]);
  expect(state.db!.prepare("select cleanup_pending from remote_phone_pairs where slug=? and used_at is not null").pluck().all(pc.slug)).toEqual([1]);
}, 20_000);

it("a PC that is forgotten while its claim runs gets no link", async () => {
  const pc = await rememberedPc();
  state.db!.prepare("update remote_phone_pairs set used_at=used_at-60000").run(); // Past the join grace: the room is asked.
  state.duringList = () => { state.db!.prepare("update remote_camera_devices set revoked_at=?").run(Date.now()); }; // Another process.
  expect(await pc.claim()).toEqual({ state: "idle" });
  expect(state.db!.prepare("select count(*) from remote_phone_pairs where used_at is null").pluck().get()).toBe(0);
}, 20_000);

it("a solo table gets a desktop link only for a Discord Activity request, and no remembered PC claims it without an Activity check-in", async () => {
  const { POST: issue } = await import("../app/api/remote/[slug]/phone/route");
  const { POST: connect } = await import("../app/api/remote/[slug]/phone/connect/route");
  const { POST: device } = await import("../app/api/remote/camera-device/route");
  const { GET: listPcs } = await import("../app/api/remote/camera-devices/route");
  const slug = createRemoteDuelService(state.db!).create({ guildId: GUILD, userId: 101, displayName: "Yugi", gameId: "ygo", seatCount: 2, solo: true }).slug;
  const desktop = () => issue(json(`/api/remote/${slug}/phone`, "POST", { kind: "desktop" }), ctx(slug));

  // Website session: no browser camera link without a Discord instance.
  const refused = await desktop();
  expect(refused.status).toBe(400);
  expect((await refused.json()).code).toBe("DESKTOP_CAMERA_DISCORD_ONLY");

  // The same table from inside the Activity: the link is made and connects.
  state.source = "discord_activity";
  const issued = await desktop();
  expect(issued.status).toBe(201);
  const joined = await connect(json(`/api/remote/${slug}/phone/connect`, "POST", { pair: (await issued.json()).token }), ctx(slug));
  expect(joined.status).toBe(200);
  const camera = await joined.json();
  expect(camera).toMatchObject({ kind: "desktop", seat: 0, userId: 101 });

  // A remembered PC does not claim this table, so DuelCam does not promise an automatic start.
  const { credential } = await (await device(json("/api/remote/camera-device", "POST", { action: "remember", device: camera.device, label: "PC" }))).json();
  expect(await (await device(json("/api/remote/camera-device", "POST", { action: "claim", credential }))).json()).toEqual({ state: "idle" });
  expect(await (await listPcs(json(`/api/remote/camera-devices?slug=${slug}`, "GET"))).json()).toMatchObject({ devices: [{ open: true }], autoStart: false });
});

it("a remembered PC follows the Activity from a live voice table to a solo table and back, never to a website table", async () => {
  const { POST: issue } = await import("../app/api/remote/[slug]/phone/route");
  const { POST: connect } = await import("../app/api/remote/[slug]/phone/connect/route");
  const { POST: device } = await import("../app/api/remote/camera-device/route");
  const { GET: read } = await import("../app/api/remote/[slug]/route");
  const { GET: listPcs } = await import("../app/api/remote/camera-devices/route");
  const remote = createRemoteDuelService(state.db!);
  state.source = "discord_activity";
  const voice = activityTable("instance-1");
  const redeem = async (slug: string, pair: string) => (await connect(json(`/api/remote/${slug}/phone/connect`, "POST", { pair }), ctx(slug))).json();
  // The camera starts from a DuelCam link; the PC is remembered afterwards.
  const camera = await redeem(voice, (await (await issue(json(`/api/remote/${voice}/phone`, "POST", { kind: "desktop" }), ctx(voice))).json()).token);
  const { credential } = await (await device(json("/api/remote/camera-device", "POST", { action: "remember", device: camera.device, label: "PC" }))).json();
  const claim = async (live?: string) => (await device(json("/api/remote/camera-device", "POST", { action: "claim", credential, ...(live ? { live } : {}) }))).json();
  const autoStart = async (slug: string) => (await (await listPcs(json(`/api/remote/camera-devices?slug=${slug}`, "GET"))).json()).autoStart;
  // A camera that is live on the player's table gets no new link, also while the SFU does not list it.
  expect(await claim(camera.device)).toEqual({ state: "connected", slug: voice });

  // More -> Solo demo: the Activity reads the solo room, and the live camera is offered that table.
  const solo = remote.create({ guildId: GUILD, userId: 101, displayName: "Yugi", gameId: "ygo", seatCount: 2, solo: true }).slug;
  expect((await read(json(`/api/remote/${solo}`, "GET"), ctx(solo))).status).toBe(200);
  const offer = await claim(camera.device);
  expect(offer).toMatchObject({ state: "pair", slug: solo });
  expect(await autoStart(solo)).toBe(true);
  // The channel heartbeat of the voice table does not pull the camera back.
  remote.instancePresence(voice, GUILD, 101, Date.now() + 1000);
  expect(await claim()).toMatchObject({ state: "pair", slug: solo });
  const soloCamera = await redeem(solo, offer.token);
  // Back to the voice table at once (inside the 30 s join grace of its old pair): that camera left the room, so a new link comes.
  remote.seenFromActivity(voice, GUILD, 101, Date.now() + 2000);
  expect(await claim(soloCamera.device)).toMatchObject({ state: "pair", slug: voice });
  // A camera of another player never moves.
  seedIdentity(state.db!, { guildId: GUILD, userId: 202, playerId: 2, name: "Kaiba" });
  const other = remote.create({ guildId: GUILD, userId: 202, displayName: "Kaiba", gameId: "ygo", seatCount: 2, solo: true }).slug;
  state.auth.mockResolvedValue({ user: { id: "202", name: "Kaiba" } });
  const theirs = await redeem(other, (await (await issue(json(`/api/remote/${other}/phone`, "POST", { kind: "desktop" }), ctx(other))).json()).token);
  expect(await claim(theirs.device)).toEqual({ state: "idle" });

  // The website opens the solo table (the only table left): nothing to claim, and no promise of an automatic start.
  state.db!.prepare("update remote_tables set status='ended' where slug=?").run(voice);
  state.auth.mockResolvedValue({ user: { id: "101", name: "Yugi" } });
  remote.seenFromActivity(solo, GUILD, 101, Date.now() + 3000);
  state.source = "clerk";
  expect((await read(json(`/api/remote/${solo}`, "GET"), ctx(solo))).status).toBe(200);
  expect(state.db!.prepare("select count(*) as n from remote_instance_members m join remote_tables t on t.id=m.table_id where t.slug=?").get(solo)).toEqual({ n: 0 });
  expect(await claim()).toEqual({ state: "idle" });
  expect(await autoStart(solo)).toBe(false);
}, 20_000);

it("a live camera follows its player between a voice table and a solo table without a remembered PC, and never hijacks another camera", async () => {
  const { POST: issue } = await import("../app/api/remote/[slug]/phone/route");
  const { POST: connect } = await import("../app/api/remote/[slug]/phone/connect/route");
  const { POST: device } = await import("../app/api/remote/camera-device/route");
  const { POST: create } = await import("../app/api/remote/route");
  const { followCameraPair, setCameraMode, stopCameraPair } = await import("../src/lib/remote/phone-server");
  const remote = createRemoteDuelService(state.db!);
  state.source = "discord_activity";
  const voice = activityTable("instance-1");
  // A second player keeps the voice lobby: the host's own empty lobby ends when they make another table.
  seedIdentity(state.db!, { guildId: GUILD, userId: 202, playerId: 2, name: "Kaiba" });
  remote.join(voice, GUILD, 202, "Kaiba");
  const redeem = async (slug: string, pair: string) => (await connect(json(`/api/remote/${slug}/phone/connect`, "POST", { pair }), ctx(slug))).json();
  const link = async (slug: string, kind: "desktop" | "phone" = "desktop") => (await (await issue(json(`/api/remote/${slug}/phone`, "POST", { kind }), ctx(slug))).json()).token as string;
  const follow = async (live: unknown) => { const response = await device(json("/api/remote/camera-device", "POST", { action: "follow", live })); return { status: response.status, body: await response.json() }; };
  const camera = await redeem(voice, await link(voice));
  expect((await follow(camera.device)).body).toEqual({ state: "connected", slug: voice });

  // Solo from the Activity: the create call itself shows the new table to the open companion (no page read yet).
  const made = await create(json("/api/remote", "POST", { gameId: "ygo", seatCount: 2, solo: true }));
  expect(made.status).toBe(201);
  const solo = (await made.json()).slug as string;
  const offer = (await follow(camera.device)).body;
  expect(offer).toMatchObject({ state: "pair", slug: solo });
  expect((await follow(camera.device)).body).toEqual(offer); // The same unused link on the next poll.
  const soloCamera = await redeem(solo, offer.token);
  expect(soloCamera).toMatchObject({ kind: "desktop", seat: 0, userId: 101 });

  // Back to the voice table at once: the old pair there has no camera in its room, so a new link comes (no join grace).
  remote.seenFromActivity(voice, GUILD, 101, Date.now() + 2000);
  const back = (await follow(soloCamera.device)).body;
  expect(back).toMatchObject({ state: "pair", slug: voice });
  const voiceCamera = await redeem(voice, back.token);
  // A camera that is in the room there is not replaced.
  state.participants = [`remote-phone-${voiceCamera.id}`];
  expect((await follow(soloCamera.device)).body).toEqual({ state: "connected", slug: voice });
  state.participants = [];
  // No persistent credential comes from following.
  expect(state.db!.prepare("select count(*) as n from remote_camera_devices").get()).toEqual({ n: 0 });

  // The player is on the solo table again: phone, No camera, Stop and another remembered PC are all left alone.
  remote.seenFromActivity(solo, GUILD, 101, Date.now() + 20_000);
  const room = () => remote.get(solo, GUILD, 101);
  await setCameraMode(room(), 101, "manual");
  expect((await follow(voiceCamera.device)).body).toEqual({ state: "busy", slug: solo });
  await setCameraMode(room(), 101, "off");
  expect((await follow(voiceCamera.device)).body).toEqual({ state: "busy", slug: solo });
  await setCameraMode(room(), 101, "webcam");
  const phone = await link(solo, "phone");
  expect((await follow(voiceCamera.device)).body).toEqual({ state: "busy", slug: solo });
  const phoneDevice = (await redeem(solo, phone)).device;
  expect((await follow(voiceCamera.device)).body).toEqual({ state: "busy", slug: solo });
  // A phone camera cannot follow.
  expect((await follow(phoneDevice)).status).toBe(401);
  await link(solo);
  state.db!.prepare("update remote_phone_pairs set device_id='another-pc' where slug=? and revoked=0").run(solo);
  expect((await follow(voiceCamera.device)).body).toEqual({ state: "busy", slug: solo });

  // Junk, no token and a revoked pair are refused.
  expect((await follow("junk")).status).toBe(401);
  expect((await follow(undefined)).status).toBe(401);
  await stopCameraPair(voiceCamera.device);
  await expect(followCameraPair(voiceCamera.device)).rejects.toMatchObject({ status: 401 });
}, 20_000);

it("a live camera is never moved to a website table", async () => {
  const { POST: issue } = await import("../app/api/remote/[slug]/phone/route");
  const { POST: connect } = await import("../app/api/remote/[slug]/phone/connect/route");
  const { POST: create } = await import("../app/api/remote/route");
  const { followCameraPair } = await import("../src/lib/remote/phone-server");
  state.source = "discord_activity";
  const voice = activityTable("instance-1");
  const token = (await (await issue(json(`/api/remote/${voice}/phone`, "POST", { kind: "desktop" }), ctx(voice))).json()).token;
  const camera = await (await connect(json(`/api/remote/${voice}/phone/connect`, "POST", { pair: token }), ctx(voice))).json();
  state.db!.prepare("update remote_tables set status='active' where slug=?").run(voice);
  // A website create leaves no Activity check-in.
  state.source = "clerk";
  const website = (await (await create(json("/api/remote", "POST", { gameId: "ygo", seatCount: 2, solo: true }))).json()).slug;
  expect(state.db!.prepare("select count(*) as n from remote_instance_members m join remote_tables t on t.id=m.table_id where t.slug=?").get(website)).toEqual({ n: 0 });
  expect(await followCameraPair(camera.device)).toEqual({ state: "connected", slug: voice });
  state.db!.prepare("update remote_instance_members set last_seen_at=0").run();
  expect(await followCameraPair(camera.device)).toEqual({ state: "idle" });
});

it("confirms earlier pairs of the moving companion only, including moves before Remember", async () => {
  const server = await import("../src/lib/remote/phone-server");
  const remote = createRemoteDuelService(state.db!);
  const room = (slug: string) => remote.get(slug, GUILD, 101);
  const open = async (slug: string) => server.connectPhone(slug, { pair: (await server.issuePhone(room(slug), 101, { kind: "desktop" })).token });
  const move = async (slug: string, live: string, credential?: string) => {
    remote.seenFromActivity(slug, GUILD, 101, Date.now());
    const offer = credential ? await server.claimCameraDevice(credential, live) : await server.followCameraPair(live);
    if (offer.state !== "pair") throw new Error("Expected a move");
    return (await server.connectPhone(slug, { pair: offer.token }))!;
  };
  const other = activityTable("other");
  const separate = (await open(other))!;
  const ws = relay();
  const { forgetDevice } = await import("../src/lib/remote/camera-device-client");
  const { POST } = await import("../app/api/remote/camera-device/route");
  const recheck = fetch;
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => url === "/api/remote/camera-device"
    ? POST(new Request("http://localhost" + url, init)) : recheck(url, init));
  // The answer of a move is lost: the next poll replaces the used link, and the camera stays live at its first table.
  const before = activityTable("lost-first"), after = activityTable("lost-second");
  const live = (await open(before))!;
  const lost = await move(after, live.device);
  state.db!.prepare("update remote_phone_pairs set used_at=used_at-600000 where slug=?").run(after);
  const again = await move(after, live.device);
  await expect(server.connectPhone(after, { device: lost.device })).rejects.toMatchObject({ status: 401 });
  await expect(server.connectPhone(before, { device: live.device })).resolves.toMatchObject({ id: live.id });
  await server.stopCameraPair(again.device);
  await expect(server.connectPhone(before, { device: live.device })).rejects.toMatchObject({ status: 401 });
  for (const action of ["stop", "revoke", "manual", "forget", "local-forget", "ended"]) {
    const first = activityTable(action + "-first"), second = activityTable(action + "-second");
    const original = (await open(first))!;
    const pc = action === "manual" ? await server.rememberCameraDevice(original.device, "PC") : undefined;
    const middle = action === "revoke" ? activityTable("middle") : undefined;
    const previous = middle ? await move(middle, original.device) : original;
    const moved = await move(second, previous.device, pc?.credential);
    const remembered = action.endsWith("forget") ? await server.rememberCameraDevice(moved.device, "PC") : undefined;
    // The table-end trigger can revoke the destination just before the player's own Revoke.
    if (action === "ended") state.db!.prepare("update remote_tables set status='ended' where slug=?").run(second);
    const remove = () => action === "stop" ? server.stopCameraPair(moved.device)
      : action === "revoke" || action === "ended" ? server.removePhones(second, 101)
      : action === "manual" ? server.setCameraMode(room(second), 101, "manual")
      : action === "local-forget" ? forgetDevice(remembered!)
      : server.revokeCameraDevices(101, remembered!.id);
    state.failRoom = `remote-${first}`;
    ws.answered.length = 0;
    await expect(remove(), action).rejects.toMatchObject({ status: 503 });
    const expected = action === "local-forget" ? [first] : middle ? [first, middle, second] : [first, second];
    expect(ws.answered.sort()).toEqual(expected.sort());
    await expect(server.connectPhone(first, { device: original.device })).rejects.toMatchObject({ status: 401 });
    expect(server.unremovedPhones(101, second, 0)).toMatchObject([{ slug: second, id: original.id }]);
    // A new camera on the first table is independent of the pending removal.
    const replacement = (await open(first))!;
    state.failRoom = "";
    if (action === "local-forget") {
      await server.confirmRemoval(101, second);
      await expect(server.connectPhone(second, { device: moved.device })).resolves.toMatchObject({ id: moved.id });
    } else await remove();
    expect(server.unremovedPhones(101, second, 0)).toEqual([]);
    await expect(server.connectPhone(first, { device: replacement.device })).resolves.toMatchObject({ id: replacement.id });
    await expect(server.connectPhone(other, { device: separate.device })).resolves.toMatchObject({ id: separate.id });
  }
}, 20_000);
