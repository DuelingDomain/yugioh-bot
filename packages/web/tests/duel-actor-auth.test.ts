import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "@yugidraft/shared/db";
import { createUserService, createSavedDeckService } from "@yugidraft/shared/services";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const state = vi.hoisted(() => ({ db: null as Database.Database | null, auth: vi.fn() }));
vi.mock("@/lib/session-identity", async () => {
  const { sessionFixture } = await import("./fixtures/session");
  return sessionFixture(state.auth);
});
vi.mock("@/lib/db", () => ({ getDb: () => state.db! }));

const discordUserId = "900000000000000007";
let userId: number;
const remoteDirectories: string[] = [];
function remoteSavedDeck(owner: number) {
  const directory = mkdtempSync(join(tmpdir(), "remote-route-decks-")); remoteDirectories.push(directory);
  vi.stubEnv("DUEL_DATA_DIR", directory);
  writeFileSync(join(directory, "strings.conf"), "");
  const catalog = new Database(join(directory, "cards.cdb"));
  catalog.exec("create table datas(id integer primary key,ot integer,alias integer,setcode integer,type integer,race integer,attribute integer); create table texts(id integer primary key,name text,desc text)");
  for (let i=1;i<=40;i++) {
    catalog.prepare("insert into datas values(?,3,0,0,17,1,1)").run(i);
    catalog.prepare("insert into texts values(?,?, '')").run(i, "Card "+i);
  }
  catalog.close();
  return createSavedDeckService(state.db!, new Map()).create("guild-1",owner,{name:"My saved deck",mode:"normal",deck:{main:Array.from({length:40},(_,i)=>i+1),extra:[],side:[]}});
}

beforeEach(() => {
  vi.resetModules();
  state.auth.mockReset();
  state.db = new Database(":memory:");
  migrate(state.db);
  userId = createUserService(state.db).ensureDiscord({ discordUserId, displayName: "Yugi" }).id;
  state.auth.mockResolvedValue({ user: { id: String(userId), discordUserId, name: "Yugi" } });
  vi.stubEnv("DISCORD_GUILD_ID", "guild-1");
  // These tests are about who may act as which seat. The opening die roll (its choice blocks play) is tested in the shared integration test.
  vi.stubEnv("REMOTE_OPENING_ROLL", "0");
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected Discord I/O"); }));
});
afterEach(() => {
  state.db?.close();
  remoteDirectories.splice(0).forEach(directory => rmSync(directory, {recursive:true,force:true}));
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const playerCount = () => state.db!.prepare("select count(*) as c from players").get();

describe("requireDuelActor signed-in access", () => {
  it("creates the signed-in player, preserving independent player and user IDs", async () => {
    state.db!.prepare("insert into players(id,guild_id,user_id,discord_user_id,display_name) values(61,?,?,?,?)")
      .run("historical-guild", userId, discordUserId, "Old Yugi");
    const { requireDuelActor } = await import("../src/lib/duel-host");
    const actor = await requireDuelActor();
    expect(actor.ok).toBe(true);
    if (!actor.ok) throw new Error("expected signed-in actor");
    expect(actor.guildId).toBe("guild-1");
    expect(actor.userId).toBe(userId);
    expect(actor.playerId).toBe(62);
    expect(actor.playerId).not.toBe(userId);
    expect(state.db!.prepare("select user_id,discord_user_id from players where id=?").get(actor.playerId))
      .toEqual({ user_id: userId, discord_user_id: discordUserId });
    expect(state.db!.prepare("select id,display_name from players where guild_id='historical-guild'").get())
      .toEqual({ id: 61, display_name: "Old Yugi" });
    expect((await requireDuelActor()).ok).toBe(true);
    expect(playerCount()).toEqual({ c: 2 });
    expect(fetch).not.toHaveBeenCalledWith(`https://discord.com/api/v10/guilds/guild-1/members/${userId}`, expect.any(Object));
  });

  it("does not create a player when signed out", async () => {
    state.auth.mockResolvedValue(null);
    const { requireDuelActor } = await import("../src/lib/duel-host");
    const actor = await requireDuelActor();
    expect(actor.ok).toBe(false);
    if (actor.ok) throw new Error("expected signed-out actor to fail");
    expect(actor.response.status).toBe(401);
    expect(playerCount()).toEqual({ c: 0 });
  });

  it("does not create a player when account resolution is unavailable", async () => {
    state.auth.mockRejectedValue(new Error("Session unavailable"));
    const { requireDuelActor } = await import("../src/lib/duel-host");
    const actor = await requireDuelActor();
    expect(actor.ok).toBe(false);
    if (actor.ok) throw new Error("expected unavailable session to fail");
    expect(actor.response.status).toBe(503);
    expect(fetch).not.toHaveBeenCalled();
    expect(playerCount()).toEqual({ c: 0 });
  });
});

describe("common web actor boundary", () => {
  it.each([101, null, undefined, "", "0", "01", " 1", "+1", "1.0", "1e3", "-1", "9007199254740992", discordUserId])("rejects malformed session ID %s before player creation", async (id) => {
    state.auth.mockResolvedValue({ user: { id, discordUserId, name: "Yugi" } });
    const { requireDuelActor } = await import("../src/lib/duel-host");
    const actor = await requireDuelActor();
    expect(actor.ok).toBe(false);
    if (actor.ok) throw new Error("expected invalid identity to fail");
    expect(actor.response.status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
    expect(playerCount()).toEqual({ c: 0 });
  });

  it.each([null, undefined, ""])("allows an email-only identity %s", async discordId => {
    state.auth.mockResolvedValue({ user: { id: String(userId), discordUserId: discordId, name: "Yugi" } });
    const { requireWebAccess } = await import("../src/lib/web-access");
    expect(await requireWebAccess()).toEqual({ ok: true, userId, discordUserId: null, userName: "Yugi", source: "clerk" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns the integer application identity without Discord calls", async () => {
    const { requireWebAccess } = await import("../src/lib/web-access");
    expect(await requireWebAccess()).toEqual({ ok: true, userId, discordUserId, userName: "Yugi", source: "clerk" });
    expect(fetch).not.toHaveBeenCalledWith(`https://discord.com/api/v10/guilds/guild-1/members/${userId}`, expect.any(Object));
  });

  it("returns 503 when the session is unavailable", async () => {
    state.auth.mockRejectedValue(new Error("Session unavailable"));
    const { requireWebAccess } = await import("../src/lib/web-access");
    const actor = await requireWebAccess();
    expect(actor.ok).toBe(false);
    if (actor.ok) throw new Error("expected admin denial");
    expect(actor.response.status).toBe(503);
  });
});

describe("saved-deck actor", () => {
  it("resolves an integer owner through the common signed-in guard without creating a player", async () => {
    const { requireSavedDeckActor, loadDeckRegistrations } = await import("../src/lib/saved-decks");
    const actor = await requireSavedDeckActor();
    expect(actor.ok).toBe(true);
    if (!actor.ok) throw new Error("expected saved-deck actor");
    expect(actor).toMatchObject({ guildId: "guild-1", ownerUserId: userId, discordUserId });
    expect(loadDeckRegistrations("guild-1", actor.ownerUserId)).toEqual([]);
    expect(playerCount()).toEqual({ c: 0 });
  });

  it.each([401, 503])("blocks deck access on session failure %s", async (status) => {
    if (status === 401) state.auth.mockResolvedValue(null);
    else state.auth.mockRejectedValue(new Error("Session unavailable"));
    const { requireSavedDeckActor } = await import("../src/lib/saved-decks");
    const actor = await requireSavedDeckActor();
    expect(actor.ok).toBe(false);
    if (actor.ok) throw new Error("expected deck access denial");
    expect(actor.response.status).toBe(status);
    expect(playerCount()).toEqual({ c: 0 });
  });

  it("rejects a numeric JSON session ID before accessing saved decks", async () => {
    state.auth.mockResolvedValue({ user: { id: userId, discordUserId } });
    const { requireSavedDeckActor } = await import("../src/lib/saved-decks");
    const actor = await requireSavedDeckActor();
    expect(actor.ok).toBe(false);
    if (actor.ok) throw new Error("expected invalid owner denial");
    expect(actor.response.status).toBe(401);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("cube creator ownership", () => {
  function cube(guildId = "guild-1") {
    return Number(state.db!.prepare("insert into cubes(guild_id,name,created_by_user_id) values(?,?,?)")
      .run(guildId, "Owner cube", userId).lastInsertRowid);
  }

  it("compares integer owner IDs without asking Discord for owner writes", async () => {
    const cubeId = cube();
    const { cubeOwnerAccess } = await import("../src/lib/cube-access");
    expect(await cubeOwnerAccess(state.db!, cubeId, { userId })).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects a former admin who is not the creator", async () => {
    const cubeId = cube();
    const admin = createUserService(state.db!).ensureDiscord({ discordUserId: "900000000000000102", displayName: "Admin" });
    const { cubeOwnerAccess } = await import("../src/lib/cube-access");
    expect((await cubeOwnerAccess(state.db!, cubeId, { userId: admin.id }))?.status).toBe(404);
    expect(fetch).not.toHaveBeenCalledWith(`https://discord.com/api/v10/guilds/guild-1/members/${admin.id}`, expect.any(Object));
  });

  it("denies a non-creator without external checks", async () => {
    const cubeId = cube();

    const { cubeOwnerAccess } = await import("../src/lib/cube-access");
    const response = await cubeOwnerAccess(state.db!, cubeId, { userId: userId + 1 });
    expect(response?.status).toBe(404);
  });

  it("denies a non-creator even without Discord", async () => {
    const cubeId = cube();

    const { cubeOwnerAccess } = await import("../src/lib/cube-access");
    const response = await cubeOwnerAccess(state.db!, cubeId, { userId: userId + 1 });
    expect(response?.status).toBe(404);
  });

  it("does not expose a cube from a historical guild even to its owner", async () => {
    const cubeId = cube("historical-guild");
    const { cubeOwnerAccess } = await import("../src/lib/cube-access");
    expect((await cubeOwnerAccess(state.db!, cubeId, { userId }))?.status).toBe(404);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("remote duel API foundation", () => {
  const request = (path: string, body?: unknown) => new Request(`http://localhost/api/remote${path}`, {
    method: body === undefined ? "GET" : "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  it("accepts default-on and strict Deck publicity through creation and lobby rules", async () => {
    vi.stubEnv("REMOTE_DUELS", "1");
    const {POST}=await import("../app/api/remote/route");
    const {POST:configure}=await import("../app/api/remote/[slug]/format/route");
    for(const showCardsSetFromDeck of [undefined,true,false]) {
      const response=await POST(request("",{gameId:"ygo",seatCount:2,showCardsSetFromDeck}));
      expect(response.status).toBe(201);
      const room=await response.json(); expect(room.showCardsSetFromDeck).toBe(showCardsSetFromDeck ?? true);
      const context={params:Promise.resolve({slug:room.slug})};
      const changed=await configure(request("/format",{format:"normal",showCardsSetFromDeck:false}),context);
      expect(changed.status).toBe(200); expect((await changed.json()).showCardsSetFromDeck).toBe(false);
      expect((await configure(request("/format",{format:"normal",showCardsSetFromDeck:"false"}),context)).status).toBe(400);
    }
    for(const showCardsSetFromDeck of ["true",1,null]) expect((await POST(request("",{gameId:"ygo",seatCount:2,showCardsSetFromDeck}))).status).toBe(400);
  });
  it("creates a one-seat practice table only with solo, and starts it without Ready", async () => {
    vi.stubEnv("REMOTE_DUELS", "1");
    const { POST } = await import("../app/api/remote/route");
    expect((await POST(request("", { gameId: "ygo", seatCount: 1 }))).status).toBe(400);
    const response = await POST(request("", { gameId: "ygo", seatCount: 1, solo: true }));
    expect(response.status).toBe(201);
    const made = await response.json();
    expect(made).toMatchObject({ seatCount: 1, solo: true, seats: [{ seat: 0, bot: false }] });
    const { POST: start } = await import("../app/api/remote/[slug]/start/route");
    const started = await start(request(`/${made.slug}/start`, {}), { params: Promise.resolve({ slug: made.slug }) });
    expect(await started.json()).toMatchObject({ status: "active", state: { seatCount: 1, turn: 1, turnSeat: 0 } });
  });
  it.each([2, 3, 4])("creates a %i-seat solo table and authorizes only its owner to act as bots", async seatCount => {
    vi.stubEnv("REMOTE_DUELS", "1");
    const { POST } = await import("../app/api/remote/route");
    for (const solo of ["true", 1, null]) expect((await POST(request("", { gameId: "ygo", seatCount, solo }))).status).toBe(400);
    const response = await POST(request("", { gameId: "ygo", seatCount, solo: true }));
    expect(response.status).toBe(201);
    let room = await response.json();
    expect(room.solo).toBe(true); expect(room.seats.filter((s: { bot: boolean }) => s.bot)).toHaveLength(seatCount - 1);
    const context = { params: Promise.resolve({ slug: room.slug }) };
    const { POST: livekit } = await import("../app/api/remote/[slug]/livekit/route");
    const media = await livekit(request(`/${room.slug}/livekit`, {}), context);
    expect(media.status).toBe(200);
    expect(await media.json()).toMatchObject({ mode: "solo", required: false, code: "SOLO_LOCAL_PREVIEW" });
    const { POST: ready } = await import("../app/api/remote/[slug]/ready/route");
    await ready(request(`/${room.slug}/ready`, { ready: true }), context);
    const { POST: start } = await import("../app/api/remote/[slug]/start/route");
    room = await (await start(request(`/${room.slug}/start`, {}), context)).json();
    const { POST: act } = await import("../app/api/remote/[slug]/actions/route");
    const command = { baseSeq: room.lastSeq, action: { type: "twin.place", actorSeat: 1, idempotencyKey: "bot-field", seat: 1, zone: "monster", card: { ref: "bot", name: "Dark Magician" } } };
    const edited = await act(request(`/${room.slug}/actions`, command), context);
    expect(edited.status).toBe(200);
    expect((await edited.json()).state.seats[1].twin[0].name).toBe("Dark Magician");
    const guest = createUserService(state.db!).ensureDiscord({ discordUserId: "900000000000000008", displayName: "Guest" }).id;
    state.auth.mockResolvedValue({ user: { id: String(guest), name: "Guest" } });
    expect((await act(request(`/${room.slug}/actions`, command), context)).status).toBe(404);
    expect((await livekit(request(`/${room.slug}/livekit`, {}), context)).status).toBe(404);
    const { POST: join } = await import("../app/api/remote/[slug]/seat/route");
    expect((await join(request(`/${room.slug}/seat`, { seat: 1 }), context)).status).toBe(403);
    expect(playerCount()).toEqual({ c: 0 });
  });
  it("defaults off and uses the shared signed-in boundary when enabled", async () => {
    const { GET, POST } = await import("../app/api/remote/route");
    expect((await GET(request(""))).status).toBe(404);
    vi.stubEnv("REMOTE_DUELS", "1"); state.auth.mockResolvedValue(null);
    expect((await POST(request("", { gameId: "ygo", seatCount: 2 }))).status).toBe(401);
  });
  it("runs create, join, ready, start and an action using persisted seat identity", async () => {
    vi.stubEnv("REMOTE_DUELS", "1");
    const { GET, POST } = await import("../app/api/remote/route");
    const created = await POST(request("", { gameId: "ygo", seatCount: 2 }));
    expect(created.status).toBe(201);
    let room = await created.json(); const context = { params: Promise.resolve({ slug: room.slug }) };
    const { GET: read } = await import("../app/api/remote/[slug]/route");
    const guest = createUserService(state.db!).ensureDiscord({ discordUserId: "900000000000000008", displayName: "Guest" }).id;
    state.auth.mockResolvedValue({ user: { id: String(guest), name: "Guest" } });
    expect((await read(request(`/${room.slug}`), context)).status).toBe(404);
    const { POST: join } = await import("../app/api/remote/[slug]/seat/route");
    expect((await join(request(`/${room.slug}/seat`, { seat: 1 }), context)).status).toBe(200);
    // Ready and Start need each player's camera heartbeat (tests/remote-camera-gate.test.ts).
    const { reportCamera } = await import("../src/lib/remote/camera-gate");
    reportCamera(room.slug, guest, true); reportCamera(room.slug, userId, true);
    const { POST: ready } = await import("../app/api/remote/[slug]/ready/route");
    expect((await ready(request("/ready",{ready:true}),context)).status).toBe(200);
    const { POST: select } = await import("../app/api/remote/[slug]/deck/route");
    expect((await select(request("/deck",{savedDeckId:remoteSavedDeck(guest).id}),context)).status).toBe(200);
    await ready(request(`/${room.slug}/ready`, { ready: true }), context);
    state.auth.mockResolvedValue({ user: { id: String(userId), name: "Yugi" } });
    expect((await select(request("/deck",{savedDeckId:remoteSavedDeck(userId).id}),context)).status).toBe(200);
    await ready(request(`/${room.slug}/ready`, { ready: true }), context);
    const { POST: start } = await import("../app/api/remote/[slug]/start/route");
    room = await (await start(request(`/${room.slug}/start`, {}), context)).json();
    const { POST: act } = await import("../app/api/remote/[slug]/actions/route");
    const command = { baseSeq: room.lastSeq, action: { type: "lp.change", actorSeat: 0, idempotencyKey: "damage", seat: 1, delta: -500, reason: "effect" } };
    const response = await act(request(`/${room.slug}/actions`, command), context);
    expect(response.status).toBe(200); expect((await response.json()).state.seats[1].resources.lp).toBe(7500);
    expect((await act(request(`/${room.slug}/actions`, { ...command, action: { ...command.action, actorSeat: 1, idempotencyKey: "spoof" } }), context)).status).toBe(403);
    expect((await GET(request("?scope=mine"))).status).toBe(200);
    expect(playerCount()).toEqual({ c: 0 });
  }, 20_000); // Cold dynamic route imports after vi.resetModules: 4-5 s idle, 10 s on a loaded runner.
  it("authorizes format/deck setup, rejects foreign decks and blocks invalid ready-up", async () => {
    vi.stubEnv("REMOTE_DUELS","1");
    const { POST } = await import("../app/api/remote/route");
    expect((await POST(request("",{gameId:"ygo",seatCount:2,format:"domain",solo:true}))).status).toBe(400);
    // A Domain room made before the format closed keeps working.
    const { createRemoteDuelService } = await import("@yugidraft/shared/services");
    const room = createRemoteDuelService(state.db!,{openFormats:["domain"]}).create({guildId:"guild-1",userId,displayName:"Yugi",gameId:"ygo",seatCount:2,format:"domain",solo:true});
    const context = {params:Promise.resolve({slug:room.slug})};
    expect(room.format?.id).toBe("domain");
    const { POST: select } = await import("../app/api/remote/[slug]/deck/route");
    const owned = remoteSavedDeck(userId);
    const foreign = createUserService(state.db!).ensureDiscord({discordUserId:"900000000000000008",displayName:"Guest"}).id;
    expect((await select(request("/deck",{savedDeckId:remoteSavedDeck(foreign).id}),context)).status).toBe(404);
    const selected = await select(request("/deck",{savedDeckId:owned.id}),context);
    expect(selected.status).toBe(200);
    expect((await selected.json()).seats[0].deck.validation.issues.some((i:{message:string}) => /Deck Master/.test(i.message))).toBe(true);
    const { POST: ready } = await import("../app/api/remote/[slug]/ready/route");
    expect((await ready(request("/ready",{ready:true}),context)).status).toBe(409);
    const { POST: format } = await import("../app/api/remote/[slug]/format/route");
    expect((await format(request("/format",{format:"normal",userId:foreign}),context)).status).toBe(400);
    expect((await format(request("/format",{format:"normal",rules:{banlist:"made-up"}}),context)).status).toBe(400);
    expect((await format(request("/format",{format:"domain"}),context)).status).toBe(200);
    expect((await format(request("/format",{format:"normal"}),context)).status).toBe(200);
    expect((await format(request("/format",{format:"domain"}),context)).status).toBe(400);
    expect((await ready(request("/ready",{ready:true}),context)).status).toBe(200);
    state.auth.mockResolvedValue({user:{id:String(foreign),name:"Guest"}});
    expect((await format(request("/format",{format:"domain"}),context)).status).toBe(404);
  }, 20_000); // Cold dynamic route imports after vi.resetModules: 2-4 s idle, 10 s on a loaded runner.
  it("applies the REMOTE_DUELS_USERS rollout list to rooms, sockets and phones", async () => {
    vi.stubEnv("REMOTE_DUELS", "1"); vi.stubEnv("WS_INTERNAL_SECRET", "remote-secret");
    vi.stubEnv("OWNER_USER_IDS", String(userId)); // Phone pairing is for the owner list.
    vi.stubEnv("LIVEKIT_URL", "ws://127.0.0.1:7880"); vi.stubEnv("LIVEKIT_API_KEY", "devkey"); vi.stubEnv("LIVEKIT_API_SECRET", "secret");
    const { createRemoteDuelService, canReadRemote } = await import("@yugidraft/shared/services");
    const { GET } = await import("../app/api/remote/route");
    const { POST: connect } = await import("../app/api/remote/[slug]/phone/connect/route");
    const { issuePhone } = await import("../src/lib/remote/phone-server");
    const room = createRemoteDuelService(state.db!).create({ guildId: "guild-1", userId, displayName: "Yugi", gameId: "ygo", seatCount: 2 });
    const claims = { slug: room.slug, guildId: "guild-1", userId, seat: 0, expiresAt: Date.now() + 60_000 };
    const pairing = await issuePhone(room, userId);
    const phone = () => connect(request(`/${room.slug}/phone/connect`, { pair: pairing.token }), { params: Promise.resolve({ slug: room.slug }) });
    for (const list of [undefined, "*", ` ${userId + 1}, ${userId} `]) {
      vi.stubEnv("REMOTE_DUELS_USERS", list);
      expect((await GET(request(""))).status).toBe(200);
      expect(canReadRemote(state.db!, claims)).toBe(true);
    }
    for (const list of [String(userId + 1), ""]) {
      vi.stubEnv("REMOTE_DUELS_USERS", list);
      const denied = await GET(request(""));
      expect(denied.status).toBe(404); expect(await denied.json()).toEqual({ error: "Not found" });
      expect(canReadRemote(state.db!, claims)).toBe(false);
      const refused = await phone();
      expect(refused.status).toBe(404); expect(await refused.json()).toEqual({ error: "Not found" });
    }
    vi.stubEnv("REMOTE_DUELS_USERS", String(userId));
    expect((await phone()).status).toBe(200);
  });
  it("keeps connection identity server-side and returns 503 for missing media config", async () => {
    vi.stubEnv("REMOTE_DUELS", "1"); vi.stubEnv("WS_INTERNAL_SECRET", "remote-secret");
    const { POST } = await import("../app/api/remote/route");
    const room = await (await POST(request("", { gameId: "ygo", seatCount: 2 }))).json();
    const context = { params: Promise.resolve({ slug: room.slug }) };
    const { GET } = await import("../app/api/remote/[slug]/connection/route");
    expect((await GET(request(`/${room.slug}/connection?as=1`), context)).status).toBe(400);
    const connection = await (await GET(request(`/${room.slug}/connection`), context)).json();
    const { verifyRemoteConnectionToken } = await import("@yugidraft/shared/ws");
    expect(verifyRemoteConnectionToken(connection.token, "remote-secret")).toMatchObject({ userId, seat: 0, guildId: "guild-1" });
    const { POST: livekit } = await import("../app/api/remote/[slug]/livekit/route");
    const response = await livekit(request(`/${room.slug}/livekit`, {}), context);
    expect(response.status).toBe(503);
    expect((await response.json()).code).toBe("LIVEKIT_UNAVAILABLE");
  });
});

describe("remote LiveKit credentials", () => {
  it("mints short-lived camera/data grants for the stored seat and refuses foreign, absent, ended and idle memberships", async () => {
    vi.stubEnv("REMOTE_DUELS", "1");
    vi.stubEnv("LIVEKIT_URL", "ws://127.0.0.1:7880");
    vi.stubEnv("LIVEKIT_API_KEY", "devkey"); vi.stubEnv("LIVEKIT_API_SECRET", "secret");
    const { createRemoteDuelService } = await import("@yugidraft/shared/services");
    const remote = createRemoteDuelService(state.db!);
    const room = remote.create({ guildId: "guild-1", userId, displayName: "Yugi", gameId: "ygo", seatCount: 2 });
    const context = { params: Promise.resolve({ slug: room.slug }) };
    const { POST } = await import("../app/api/remote/[slug]/livekit/route");
    const request = () => new Request(`http://localhost/api/remote/${room.slug}/livekit`, { method: "POST", body: JSON.stringify({ seat: 1, room: "forged" }) });
    const response = await POST(request(), context);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const credentials = await response.json();
    const { TokenVerifier } = await import("livekit-server-sdk");
    const claims = await new TokenVerifier("devkey", "secret").verify(credentials.token);
    expect(credentials).toMatchObject({ url: "ws://127.0.0.1:7880", room: `remote-${room.slug}`, seat: 0 });
    expect(claims.sub).toBe(`remote-user-${userId}`);
    expect(JSON.parse(claims.metadata!)).toEqual({ guildId: "guild-1", tableId: room.slug, seat: 0, userId });
    expect(claims.exp! - claims.nbf!).toBeLessThanOrEqual(300);
    expect(claims.video).toMatchObject({ roomJoin: true, room: `remote-${room.slug}`, canPublish: true, canSubscribe: true, canPublishData: true, canPublishSources: ["camera"], canUpdateOwnMetadata: false });
    expect(JSON.stringify(credentials)).not.toContain('"secret"');
    state.auth.mockResolvedValue(null);
    expect((await POST(request(), context)).status).toBe(401);
    const guest = createUserService(state.db!).ensureDiscord({ discordUserId: "900000000000000008", displayName: "Guest" }).id;
    state.auth.mockResolvedValue({ user: { id: String(guest), name: "Guest" } });
    expect((await POST(request(), context)).status).toBe(404);
    remote.join(room.slug, "guild-1", guest, "Guest", 1);
    const guestCredentials = await (await POST(request(), context)).json();
    expect(guestCredentials.seat).toBe(1);
    vi.stubEnv("DISCORD_GUILD_ID", "foreign");
    expect((await POST(request(), context)).status).toBe(404);
    vi.stubEnv("DISCORD_GUILD_ID", "guild-1");
    state.db!.prepare("update remote_tables set last_event_at=? where slug=?").run(Date.now() - 600_001, room.slug);
    expect((await POST(request(), context)).status).toBe(409);
    state.db!.prepare("update remote_tables set status='ended',last_event_at=?,ended_at=? where slug=?").run(Date.now(), Date.now()-16*60_000, room.slug);
    expect((await POST(request(), context)).status).toBe(409);

    // Retained ended tables and account deletion must both retire their SFU rooms.
    const { Room, RoomServiceClient } = await import('livekit-server-sdk');
    const { deleteUserAccount } = await import('@yugidraft/shared/services');
    const keep=remote.create({guildId:'guild-1',userId:guest,displayName:'Guest',gameId:'ygo',seatCount:2});
    const media=new Set([`remote-${room.slug}`,`remote-${room.slug}-voice`,`remote-${keep.slug}`,'unrelated-room','remote-not-a-duel']);
    const list=vi.spyOn(RoomServiceClient.prototype,'listRooms').mockImplementation(async()=>[...media].map(name=>new Room({name})));
    const participants=vi.spyOn(RoomServiceClient.prototype,'listParticipants').mockResolvedValue([]);
    let fail=true;
    const drop=vi.spyOn(RoomServiceClient.prototype,'deleteRoom').mockImplementation(async name=>{
      if(fail){fail=false;throw new Error('temporary SFU failure');}media.delete(name);
    });
    const root=globalThis as typeof globalThis & {__remoteSpectatorJanitor?:ReturnType<typeof setInterval>};
    vi.useFakeTimers();
    try {
      const {startSpectatorCleanup}=await import('../src/lib/remote/spectator-server');
      startSpectatorCleanup();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(drop.mock.calls.map(([name])=>name)).toEqual([`remote-${room.slug}`,`remote-${room.slug}-voice`]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(media.has(`remote-${room.slug}`)).toBe(false);
      expect(media.has(`remote-${room.slug}-voice`)).toBe(false);
      expect(media.has(`remote-${keep.slug}`)).toBe(true);
      expect(drop).toHaveBeenCalledTimes(3);
      expect(state.db!.prepare('select 1 from remote_tables where slug=?').get(room.slug)).toBeDefined();
      deleteUserAccount(state.db!,userId);
      media.add(`remote-${room.slug}`); // A stale token must not recreate an abandoned room permanently.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(media.has(`remote-${room.slug}`)).toBe(false);
      expect(drop).toHaveBeenCalledTimes(4);
    } finally {
      clearInterval(root.__remoteSpectatorJanitor);delete root.__remoteSpectatorJanitor;
      vi.useRealTimers();list.mockRestore();participants.mockRestore();drop.mockRestore();
    }
  });
});
