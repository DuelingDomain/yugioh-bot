import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { migrate } from "@yugidraft/shared/db";
import { createRemoteDuelService, phonePairMayPublish } from "@yugidraft/shared/services";
import { seedIdentity } from "../../shared/tests/helpers/identity";

const state = vi.hoisted(() => ({ db: null as Database.Database | null, auth: vi.fn(), whileRoom: null as null | (() => Promise<unknown>), failRoom: "" }));
vi.mock("@/lib/session-identity", async () => (await import("./fixtures/session")).sessionFixture(state.auth));
vi.mock("@/lib/db", () => ({ getDb: () => state.db!, resolveDbPath: () => "/unused/bot.sqlite" }));
vi.mock("@/lib/remote/spectator-server", () => ({ makeRoomForPlayer: async () => { const during = state.whileRoom; state.whileRoom = null; await during?.(); } }));
vi.mock("livekit-server-sdk", async original => ({ ...await original<typeof import("livekit-server-sdk")>(),
  RoomServiceClient: class { async updateParticipant(room: string) { if (room === state.failRoom) throw new Error("video server down"); } async removeParticipant() {} async listParticipants() { return []; } } }));

const GUILD = "phone-guild";
beforeEach(() => {
  vi.resetModules(); state.auth.mockReset(); state.failRoom = "";
  state.db = new Database(":memory:"); migrate(state.db);
  seedIdentity(state.db, { guildId: GUILD, userId: 101, playerId: 1, name: "Yugi" });
  seedIdentity(state.db, { guildId: GUILD, userId: 202, playerId: 2, name: "Kaiba" });
  seedIdentity(state.db, { guildId: GUILD, userId: 303, playerId: 3, name: "Joey" });
  // The pair table as a database of the previous release has it: the new columns are added at first use.
  state.db.exec(`CREATE TABLE remote_phone_pairs (
    id TEXT PRIMARY KEY, slug TEXT NOT NULL, guild_id TEXT NOT NULL, user_id INTEGER NOT NULL, seat INTEGER NOT NULL,
    code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, revoked INTEGER NOT NULL DEFAULT 0,
    device_expires_at INTEGER NOT NULL, mode TEXT NOT NULL DEFAULT 'video', cleanup_pending INTEGER NOT NULL DEFAULT 0);
    CREATE TRIGGER remote_phone_table_ended AFTER UPDATE OF status ON remote_tables WHEN NEW.status='ended' BEGIN
    UPDATE remote_phone_pairs SET revoked=1,cleanup_pending=CASE WHEN used_at IS NULL THEN 0 ELSE 1 END WHERE slug=NEW.slug AND revoked=0;
    END;`);
  for (const [key, value] of Object.entries({ DISCORD_GUILD_ID: GUILD, REMOTE_DUELS: "1", REMOTE_DUELS_USERS: "*", OWNER_USER_IDS: "101", REMOTE_RECORD_ALL: "1",
    WS_INTERNAL_SECRET: "phone-follow-secret", LIVEKIT_URL: "ws://127.0.0.1:7880", LIVEKIT_API_KEY: "devkey", LIVEKIT_API_SECRET: "secret" })) vi.stubEnv(key, value);
});
afterEach(() => { state.db?.close(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const signIn = (id: number) => state.auth.mockResolvedValue({ user: { id: String(id), name: `user ${id}` } });
const json = (path: string, method: string, body?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const ctx = (slug: string) => ({ params: Promise.resolve({ slug }) });

/** The routes and helpers that every test here uses. */
async function harness() {
  const phone = await import("../app/api/remote/[slug]/phone/route");
  const { POST: connect } = await import("../app/api/remote/[slug]/phone/connect/route");
  const { POST: toLobby } = await import("../app/api/remote/[slug]/lobby/route");
  const remote = createRemoteDuelService(state.db!);
  const post = async (slug: string, body: Record<string, unknown>) => {
    const response = await connect(json(`/api/remote/${slug}/phone/connect`, "POST", body), ctx(slug));
    return { status: response.status, body: await response.json() };
  };
  const issue = (slug: string) => phone.POST(json(`/api/remote/${slug}/phone`, "POST", {}), ctx(slug));
  const table = () => {
    const slug = remote.create({ guildId: GUILD, userId: 101, displayName: "Yugi", gameId: "ygo", seatCount: 2 }).slug;
    remote.join(slug, GUILD, 202, "Kaiba");
    return slug;
  };
  const end = (slug: string, reason = "game", at = Date.now()) =>
    state.db!.prepare("update remote_tables set status='ended',ended_at=?,end_reason=? where slug=?").run(at, reason, slug);
  const nextTable = async (slug: string) => {
    expect((await toLobby(json(`/api/remote/${slug}/lobby`, "POST", {}), ctx(slug))).status).toBe(200);
    return remote.get(slug, GUILD, 101).rematch!.slug!;
  };
  const pairAt = async (slug: string) => {
    const link = await (await issue(slug)).json();
    const camera = await post(slug, { pair: link.token });
    expect(camera.status).toBe(200);
    return { slug, device: camera.body.device as string, link: link.token as string };
  };
  const paired = () => pairAt(table());
  return { phone, remote, post, issue, table, end, nextTable, pairAt, paired };
}

it("the owner's phone follows its player to the next table after a match, until revoke, leave or 10 minutes; others cannot pair", async () => {
  const { phone, remote, post, issue, table, end, nextTable, pairAt, paired } = await harness();
  const { GET: readRoom } = await import("../app/api/remote/[slug]/route");

  // The ws server can start before web: its check works on the older table, and the shared migration adds the columns.
  const older = table();
  state.db!.exec(`ALTER TABLE remote_phone_pairs ADD COLUMN kind TEXT NOT NULL DEFAULT 'phone';
    CREATE TABLE remote_phone_modes (slug TEXT NOT NULL,user_id INTEGER NOT NULL,seat INTEGER NOT NULL,mode TEXT NOT NULL,PRIMARY KEY(slug,user_id));`);
  state.db!.prepare("insert into remote_phone_pairs(id,slug,guild_id,user_id,seat,code_hash,expires_at,used_at,device_expires_at) values('older',?,?,101,0,'x',0,1,?)")
    .run(older, GUILD, Date.now() + 60_000);
  expect(phonePairMayPublish(state.db!, "older")).toBe(true);
  migrate(state.db!);
  expect(state.db!.prepare("select name from pragma_table_info('remote_phone_pairs') where name in ('follow_of','consent_slug','unconfirmed')").all()).toHaveLength(3);
  expect(phonePairMayPublish(state.db!, "older")).toBe(true);
  state.db!.exec("delete from remote_phone_pairs");

  // Only the owner list: another seated player gets no button and no link.
  signIn(202);
  const open = table();
  expect((await (await readRoom(json(`/api/remote/${open}`, "GET"), ctx(open))).json()).phoneCameraAllowed).toBeUndefined();
  const refused = await issue(open);
  expect(refused.status).toBe(403);
  expect((await refused.json()).code).toBe("PHONE_CAMERA_NOT_ALLOWED");
  signIn(101);
  expect((await (await readRoom(json(`/api/remote/${open}`, "GET"), ctx(open))).json()).phoneCameraAllowed).toBe(true);

  // Preview says whether the picture is recorded; a Discord player never is. The phone page reports like the webcam page.
  const first = table();
  const link = await (await issue(first)).json();
  expect((await post(first, { preview: link.token })).body).toMatchObject({ kind: "phone", recorded: true });
  state.db!.prepare("insert into remote_instance_members(table_id,user_id,last_seen_at) select id,101,? from remote_tables where slug=?").run(Date.now(), first);
  expect((await post(first, { preview: link.token })).body.recorded).toBe(true); // a Discord check-in proves nothing
  vi.stubEnv("REMOTE_RECORD_ALL", "");
  expect((await post(first, { preview: link.token })).body.recorded).toBe(false);
  vi.stubEnv("REMOTE_RECORD_USERS", "999"); // a listed player could still join
  expect((await post(first, { preview: link.token })).body.recorded).toBe(true);
  expect((await post(first, { report: link.token, cam: "permission", browser: "safari", tab: 1 })).status).toBe(200);
  expect((await (await phone.GET(json(`/api/remote/${first}/phone`, "GET"), ctx(first))).json()).help).toMatchObject([{ seat: 0, cam: "permission" }]);
  const device = (await post(first, { pair: link.token })).body.device as string;
  expect((await post(first, { follow: device })).body).toEqual({ state: "idle" });

  // The match ends: the old pair is dead, and the follow waits for the rematch or lobby table.
  end(first);
  expect((await post(first, { device })).status).toBe(401);
  expect((await post(first, { follow: device })).body).toEqual({ state: "idle" });
  const second = await nextTable(first);
  expect((await post(open, { follow: device })).status).toBe(401); // bound to its own table
  const offer = (await post(first, { follow: device })).body;
  expect(offer).toMatchObject({ state: "pair", slug: second });
  expect((await post(first, { follow: device })).body).toEqual(offer);
  const moved = await post(second, { pair: offer.token });
  expect(moved.status).toBe(200);
  expect(moved.body).toMatchObject({ kind: "phone", seat: 0, userId: 101 });
  expect((await post(first, { follow: device })).body).toEqual({ state: "idle" }); // one link per phone

  // The next match end follows on from the new table.
  end(second, "forfeit");
  const third = await nextTable(second);
  const again = (await post(second, { follow: moved.body.device })).body;
  expect(again).toMatchObject({ state: "pair", slug: third });

  // Revoke phone on the end screen: never again, and the link that was already given out stops too.
  expect((await phone.DELETE(json(`/api/remote/${second}/phone`, "DELETE"), ctx(second))).status).toBe(200);
  expect((await post(second, { follow: moved.body.device })).status).toBe(401);
  expect((await post(third, { pair: again.token })).status).toBe(401);

  // Another camera choice on the new table wins.
  const webcam = await paired();
  end(webcam.slug);
  const webcamNext = await nextTable(webcam.slug);
  expect((await phone.PATCH(json(`/api/remote/${webcamNext}/phone`, "PATCH", { mode: "webcam" }), ctx(webcamNext))).status).toBe(200);
  expect((await post(webcam.slug, { follow: webcam.device })).status).toBe(401);

  // Leave the new table: the phone does not follow.
  const leaver = table();
  signIn(101);
  const leaverLink = await (await issue(leaver)).json();
  const leaverDevice = (await post(leaver, { pair: leaverLink.token })).body.device as string;
  end(leaver);
  const leaverNext = await nextTable(leaver);
  remote.leave(leaverNext, GUILD, 101);
  expect((await post(leaver, { follow: leaverDevice })).status).toBe(401);

  // 10 minutes after the end, and an end with no rematch.
  const late = await paired();
  end(late.slug, "game", Date.now() - 10 * 60_000 - 1);
  expect((await post(late.slug, { follow: late.device })).status).toBe(401);
  const idle = await paired();
  end(idle.slug, "idle");
  expect((await post(idle.slug, { follow: idle.device })).status).toBe(401);

  // Not back yet: the opponent pressed Return to lobby. A host who resizes that lobby moves the player's seat, which makes
  // server-made seat events for that player. Only their own Join lobby press is a yes.
  const wide = remote.create({ guildId: GUILD, userId: 202, displayName: "Kaiba", gameId: "ygo", seatCount: 3 }).slug;
  remote.join(wide, GUILD, 303, "Joey", 1); remote.join(wide, GUILD, 101, "Yugi", 2);
  const away = await pairAt(wide);
  end(wide);
  remote.returnToLobby(wide, GUILD, 202);
  expect((await post(wide, { follow: away.device })).body).toEqual({ state: "idle" });
  const awayNext = remote.get(wide, GUILD, 101).rematch!.slug!;
  remote.leave(awayNext, GUILD, 303);
  expect(remote.resizeLobby(awayNext, GUILD, 202, 2).mySeat).toBe(0);
  expect(remote.get(awayNext, GUILD, 101).mySeat).toBe(1);
  expect((await post(wide, { follow: away.device })).body).toEqual({ state: "idle" });
  const { POST: seat } = await import("../app/api/remote/[slug]/seat/route");
  expect((await seat(json(`/api/remote/${awayNext}/seat`, "POST", {}), ctx(awayNext))).status).toBe(200);
  expect((await post(wide, { follow: away.device })).body).toMatchObject({ state: "pair", slug: awayNext });

  // A follow link is its own kind. A webcam choice after the offer stops it; Revoke on the first table stops the camera that moved.
  const { verifyRemotePhoneToken } = await import("@yugidraft/shared/ws");
  const { isPhonePairActive } = await import("@yugidraft/shared/services");
  const chosen = await paired();
  end(chosen.slug);
  const chosenNext = await nextTable(chosen.slug);
  const offered = (await post(chosen.slug, { follow: chosen.device })).body;
  expect(verifyRemotePhoneToken("pair", offered.token, "phone-follow-secret")).toBeNull();
  expect(verifyRemotePhoneToken("follow", offered.token, "phone-follow-secret")).not.toBeNull();
  await phone.PATCH(json(`/api/remote/${chosenNext}/phone`, "PATCH", { mode: "webcam" }), ctx(chosenNext));
  expect((await post(chosenNext, { pair: offered.token })).status).toBe(401);
  const root = await paired();
  end(root.slug);
  const rootNext = await nextTable(root.slug);
  const taken = (await post(rootNext, { pair: (await post(root.slug, { follow: root.device })).body.token })).body;
  const claims = verifyRemotePhoneToken("device", taken.device, "phone-follow-secret")!;
  expect(isPhonePairActive(state.db!, claims)).toBe(true);
  // Leaving another lobby does not touch the camera of this table.
  const other = remote.create({ guildId: GUILD, userId: 202, displayName: "Kaiba", gameId: "ygo", seatCount: 2 }).slug;
  remote.join(other, GUILD, 101, "Yugi");
  await phone.PATCH(json(`/api/remote/${other}/phone`, "PATCH", { mode: "webcam" }), ctx(other)); // nor a camera choice there
  remote.leave(other, GUILD, 101);
  expect(isPhonePairActive(state.db!, claims)).toBe(true);
  vi.stubEnv("OWNER_USER_IDS", ""); // the relay asks the owner rule too
  expect(isPhonePairActive(state.db!, claims)).toBe(false);
  vi.stubEnv("OWNER_USER_IDS", "101");
  await phone.DELETE(json(`/api/remote/${root.slug}/phone`, "DELETE"), ctx(root.slug));
  expect(isPhonePairActive(state.db!, claims)).toBe(false);
  expect((await post(rootNext, { device: taken.device })).status).toBe(401);

  // A Revoke while the server still prepares the video room: no video token leaves.
  const race = await paired();
  state.whileRoom = () => phone.DELETE(json(`/api/remote/${race.slug}/phone`, "DELETE"), ctx(race.slug));
  expect((await post(race.slug, { device: race.device })).status).toBe(401);

  // Webcam closes an open QR code.
  const stale = table();
  const staleLink = await (await issue(stale)).json();
  await phone.PATCH(json(`/api/remote/${stale}/phone`, "PATCH", { mode: "webcam" }), ctx(stale));
  expect((await post(stale, { pair: staleLink.token })).status).toBe(401);

  // The owner list is checked again at every use, and the phone choice goes with it.
  const removed = await paired();
  end(removed.slug);
  await nextTable(removed.slug);
  vi.stubEnv("OWNER_USER_IDS", "");
  expect((await post(removed.slug, { follow: removed.device })).status).toBe(404);
  expect(state.db!.prepare("select count(*) as n from remote_phone_modes where user_id=101 and mode='phone'").get()).toEqual({ n: 0 });
}, 30_000);

it("a follow needs a yes for that one next table: a declined rematch or a closed lobby grants nothing", async () => {
  signIn(101);
  const { remote, post, end, nextTable, pairAt, paired } = await harness();

  // A database that holds an older trigger of the same name gets the current one.
  const declined = await paired();
  state.db!.exec(`DROP TRIGGER remote_phone_follow_closed;
    CREATE TRIGGER remote_phone_follow_closed AFTER UPDATE OF status ON remote_tables WHEN NEW.status='ended' BEGIN UPDATE remote_phone_pairs SET table_ended_at=NULL; END;`);
  expect((await post(declined.slug, { follow: declined.device })).body).toEqual({ state: "idle" }); // the first use replaces it
  expect(state.db!.prepare("select sql from sqlite_master where name='remote_phone_follow_closed'").pluck().get()).toContain("creator-left");
  end(declined.slug);
  expect((await post(declined.slug, { follow: declined.device })).body).toEqual({ state: "idle" });

  // The player asks for a rematch, the opponent says no and opens a lobby: that yes was not for the lobby.
  remote.rematch(declined.slug, GUILD, 101, "request");
  remote.rematch(declined.slug, GUILD, 202, "decline");
  remote.returnToLobby(declined.slug, GUILD, 202);
  expect((await post(declined.slug, { follow: declined.device })).body).toEqual({ state: "idle" });

  // An accepted rematch is a yes of both.
  const voted = await paired();
  end(voted.slug);
  remote.rematch(voted.slug, GUILD, 101, "request");
  const next = remote.rematch(voted.slug, GUILD, 202, "accept").rematch!.slug!;
  expect((await post(voted.slug, { follow: voted.device })).body).toMatchObject({ state: "pair", slug: next });

  // A lobby that the player asked for closes, and another takes its place: the player is asked again.
  const hosted = remote.create({ guildId: GUILD, userId: 202, displayName: "Kaiba", gameId: "ygo", seatCount: 2 }).slug;
  remote.join(hosted, GUILD, 101, "Yugi");
  const camera = await pairAt(hosted);
  end(hosted);
  const closed = await nextTable(hosted);
  remote.leave(closed, GUILD, 202);
  remote.returnToLobby(hosted, GUILD, 202);
  expect((await post(hosted, { follow: camera.device })).body).toEqual({ state: "idle" });
  const replaced = await nextTable(hosted);
  expect(replaced).not.toBe(closed);
  expect((await post(hosted, { follow: camera.device })).body).toMatchObject({ state: "pair", slug: replaced });
}, 30_000);

it("Quit match stops the phone at once, also while the others play on", async () => {
  signIn(101);
  const { remote, post, pairAt } = await harness();
  const { POST: actions } = await import("../app/api/remote/[slug]/actions/route");
  const slug = remote.create({ guildId: GUILD, userId: 101, displayName: "Yugi", gameId: "ygo", seatCount: 3 }).slug;
  remote.join(slug, GUILD, 202, "Kaiba", 1); remote.join(slug, GUILD, 303, "Joey", 2);
  for (const id of [101, 202, 303]) remote.ready(slug, GUILD, id, true);
  const started = remote.start(slug, GUILD, 101);
  const camera = await pairAt(slug);
  const calls: [string, unknown][] = [];
  vi.stubEnv("WS_INTERNAL_URL", "http://ws.test");
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    calls.push([new URL(url).pathname, JSON.parse(init.body)]);
    return new Response(null, { status: 204 });
  });
  const quit = await actions(json(`/api/remote/${slug}/actions`, "POST", { baseSeq: started.lastSeq,
    action: { type: "player.leave", quitMatch: true, actorSeat: 0, idempotencyKey: "phone-quit" } }), ctx(slug));
  expect(quit.status).toBe(200);
  expect(remote.get(slug, GUILD, 101).status).toBe("active");
  expect(state.db!.prepare("select revoked from remote_phone_pairs where slug=? and used_at is not null").pluck().all(slug)).toEqual([1]);
  expect((await post(slug, { device: camera.device })).status).toBe(401);
  expect(calls).toContainEqual(["/internal/remote/video-revoked", { slug, guildId: GUILD }]);
}, 30_000);

it("a video server failure at one table holds back no relay call for another", async () => {
  signIn(101);
  const { phone, paired, post, end, nextTable } = await harness();
  const first = await paired();
  const second = await paired();
  const rechecked: string[] = [];
  vi.stubEnv("WS_INTERNAL_URL", "http://ws.test");
  vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    if (new URL(url).pathname === "/internal/remote/video-revoked") rechecked.push(JSON.parse(init.body).slug);
    return new Response(null, { status: 204 });
  });
  const noCamera = (slug: string) => phone.PATCH(json(`/api/remote/${slug}/phone`, "PATCH", { mode: "manual" }), ctx(slug));
  state.failRoom = `remote-${first.slug}`;
  await noCamera(first.slug); // Its cleanup stays pending and is tried again with the next one.
  rechecked.length = 0;
  await noCamera(second.slug);
  expect(rechecked).toContain(second.slug);
  expect(state.db!.prepare("select cleanup_pending from remote_phone_pairs where slug=?").pluck().all(second.slug)).toEqual([0]);

  // One camera is one follow chain: No camera at the new table also waits for its removal at the earlier one.
  state.failRoom = "";
  const old = await paired();
  state.failRoom = `remote-${old.slug}`;
  end(old.slug);
  const next = await nextTable(old.slug);
  expect((await post(next, { pair: (await post(old.slug, { follow: old.device })).body.token })).status).toBe(200);
  expect((await noCamera(next)).status).toBe(503);
  state.failRoom = "";
  expect((await noCamera(next)).status).toBe(200);
  expect(state.db!.prepare("select cleanup_pending from remote_phone_pairs where slug=?").pluck().all(old.slug)).toEqual([0]);

  // A ws server without the recheck answers 404: a phone camera is then not confirmed off.
  const third = await paired();
  vi.stubGlobal("fetch", async () => new Response("Not found", { status: 404 }));
  expect((await noCamera(third.slug)).status).toBe(503);
  expect(state.db!.prepare("select cleanup_pending from remote_phone_pairs where slug=?").pluck().all(third.slug)).toEqual([1]);
}, 30_000);

it("a followed camera without a recorded consent, as another process could grant it, gets no video", async () => {
  signIn(101);
  const { remote, post, end, nextTable, paired } = await harness();
  const { phoneRoster } = await import("../src/lib/remote/phone-server");
  const old = await paired();
  end(old.slug);
  const next = await nextTable(old.slug);
  const camera = (await post(next, { pair: (await post(old.slug, { follow: old.device })).body.token })).body;
  expect((await post(next, { device: camera.device })).status).toBe(200);
  // The older code writes the grant without the consent column.
  state.db!.prepare("update remote_phone_pairs set consent_slug=null where slug=?").run(next);
  expect((await post(next, { device: camera.device })).status).toBe(401);
  expect(phoneRoster(remote.get(next, GUILD, 101))).toEqual([]);
  expect((await post(old.slug, { follow: old.device })).body).toMatchObject({ state: "pair", slug: next }); // a checked one replaces it
}, 30_000);
