import Database from "better-sqlite3";
import { migrate } from "@yugidraft/shared/db";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ db: null as Database.Database | null, authorization: "", discordId: "424242424242" }));
// Each request keeps its own Authorization header, so two requests can run at the same moment.
const perRequest = vi.hoisted(() => new (require("node:async_hooks") as typeof import("node:async_hooks")).AsyncLocalStorage<string>());
vi.mock("@/lib/db", () => ({ getDb: () => state.db! }));
vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn(async () => ({ userId: null })) }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => { const authorization = perRequest.getStore() ?? state.authorization; return new Headers(authorization ? { authorization } : {}); } }));
import { POST as signIn } from "../app/api/discord/token/route";
import { POST as instance } from "../app/api/discord/instance/route";
import { POST as tableSettings } from "../app/api/discord/instance/table/route";
import { POST as leave } from "../app/api/remote/[slug]/leave/route";
import { POST as spectate } from "../app/api/remote/[slug]/spectate/route";
import { POST as closeTable } from "../app/api/remote/[slug]/close/route";
import { GET as readRoom } from "../app/api/remote/[slug]/route";
import { resetActivityInstanceChecks } from "../src/lib/activity/verify-instance";
import { createRemoteDuelService } from "@yugidraft/shared/services";

beforeEach(() => {
  state.db = new Database(":memory:"); migrate(state.db); state.db.pragma("foreign_keys=on"); state.authorization = "";
  vi.stubEnv("DISCORD_ACTIVITY_ENABLED", "1"); vi.stubEnv("DISCORD_ACTIVITY_CLIENT_ID", "1577473754873864333");
  vi.stubEnv("DISCORD_ACTIVITY_CLIENT_SECRET", "activity-test-secret"); vi.stubEnv("DISCORD_GUILD_ID", "guild-1");
  vi.stubEnv("E2E_AUTH", "0"); vi.stubEnv("REMOTE_DUELS", "1"); vi.stubEnv("REMOTE_DUELS_USERS", ""); vi.stubEnv("WS_INTERNAL_URL", "");
  resetActivityInstanceChecks();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url).endsWith("/oauth2/token")
    ? Response.json({ access_token: "discord-access", token_type: "Bearer", scope: "identify" })
    : String(url).includes("/activity-instances/i-verified")
      ? Response.json({ application_id: "1577473754873864333", instance_id: "i-verified", location: { kind: "gc", channel_id: "333333333333", guild_id: "444444444444" }, users: ["424242424201"] })
      : String(url).includes("/activity-instances/") ? new Response("{}", { status: 404 })
      : Response.json({ id: state.discordId, username: `user${state.discordId.slice(-2)}` })));
});
afterEach(() => { state.db?.close(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function activitySession(discordId: string) {
  state.discordId = discordId;
  const body = await (await signIn(new Request("http://app.test/api/discord/token", { method: "POST", body: JSON.stringify({ code: `code${discordId}` }) }))).json();
  return `Bearer ${body.sessionToken}`;
}
const ask = (authorization: string, body: Record<string, unknown>) => {
  state.authorization = authorization;
  return perRequest.run(authorization, () => instance(new Request("http://app.test/api/discord/instance", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })));
};
const ids = { instanceId: "i-1234-gc-5678", channelId: "111111111111", guildId: "222222222222" };

it("binds one live table to a voice-channel Activity and routes the next person of the channel to it", async () => {
  const host = await activitySession("424242424201"), friend = await activitySession("424242424202");
  // No table yet: the launch pad offers Start table.
  expect(await (await ask(host, ids)).json()).toMatchObject({ table: null, elsewhere: null });

  const created = await ask(host, { ...ids, create: { seatCount: 2, format: "normal" } });
  expect(created.status).toBe(201);
  const first = await created.json();
  expect(first).toMatchObject({ created: true, table: { status: "lobby", seatCount: 2, seatsTaken: 1, mySeat: 0, hostedByMe: true, visibility: "public" } });
  // Labels only: the table stays in the one community.
  expect(state.db!.prepare("select guild_id,discord_instance_id,discord_channel_id,discord_guild_id from remote_tables where slug=?").get(first.table.slug))
    .toEqual({ guild_id: "guild-1", discord_instance_id: ids.instanceId, discord_channel_id: ids.channelId, discord_guild_id: ids.guildId });

  // A friend who opens the Activity in the same channel finds that table with no seat; a second Start makes no second table.
  expect(await (await ask(friend, ids)).json()).toMatchObject({ table: { slug: first.table.slug, mySeat: null, hostedByMe: false } });
  const again = await ask(friend, { ...ids, create: { seatCount: 4 } });
  expect(again.status).toBe(200);
  expect(await again.json()).toMatchObject({ created: false, table: { slug: first.table.slug, seatCount: 2 } });
  expect(state.db!.prepare("select count(*) as n from remote_tables").get()).toEqual({ n: 1 });

  // An ended table frees the channel.
  state.db!.prepare("update remote_tables set status='ended' where slug=?").run(first.table.slug);
  expect(await (await ask(friend, ids)).json()).toMatchObject({ table: null });

  // With the DuelCam bot token, Discord decides: a member of the instance gets Discord's channel and server labels, not the
  // client's; a person outside the instance and an instance Discord does not know are refused.
  vi.stubEnv("DISCORD_ACTIVITY_BOT_TOKEN", "bot-token");
  const verified = await (await ask(host, { instanceId: "i-verified", channelId: "999999999999", create: { seatCount: 2 } })).json();
  expect(state.db!.prepare("select discord_channel_id,discord_guild_id from remote_tables where slug=?").get(verified.table.slug))
    .toEqual({ discord_channel_id: "333333333333", discord_guild_id: "444444444444" });
  expect((await ask(friend, { instanceId: "i-verified" })).status).toBe(403);
  expect((await ask(host, { instanceId: "i-gone" })).status).toBe(404);
  vi.stubEnv("DISCORD_ACTIVITY_BOT_TOKEN", "");

  // Not for a website session or a bad instance id, and nothing at all with the switch off.
  expect((await ask("", ids)).status).toBe(401);
  expect((await ask(host, { ...ids, instanceId: "../x" })).status).toBe(400);
  vi.stubEnv("DISCORD_ACTIVITY_ENABLED", "0");
  expect((await ask(host, ids)).status).toBe(404);
});

it("opens DuelCam straight into the channel's lobby: first person hosts, the next ones sit, then watch", async () => {
  const host = await activitySession("424242424211"), friend = await activitySession("424242424212");
  const third = await activitySession("424242424213"), fourth = await activitySession("424242424214");
  // Discord verifies every instance here (check-ins are written only then). A group DM: no server id.
  vi.stubEnv("DISCORD_ACTIVITY_BOT_TOKEN", "bot-token");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const id = /activity-instances\/([^/?]+)/.exec(String(url))?.[1];
    return Response.json({ application_id: "1577473754873864333", instance_id: id, location: { kind: "pc", channel_id: "555555555555" }, users: ["424242424211", "424242424212", "424242424213", "424242424214"] });
  }));
  // Two people open DuelCam at the same moment: one table, two seats.
  const dm = { instanceId: "i-dm-1", channelId: "555555555555" };
  const [a, b] = await Promise.all([ask(host, { ...dm, enter: true }), ask(friend, { ...dm, enter: true })]);
  const opened = [await a.json(), await b.json()];
  expect(opened.map(item => item.table.slug)[0]).toBe(opened[1].table.slug);
  expect(opened.map(item => item.table.mySeat).sort()).toEqual([0, 1]);
  expect(opened[0]).toMatchObject({ created: true, table: { status: "lobby", seatCount: 2, visibility: "public", formatId: "normal" } });
  const slug = opened[0].table.slug as string;
  expect(state.db!.prepare("select count(*) as n from remote_tables where discord_instance_id=?").get(dm.instanceId)).toEqual({ n: 1 });
  expect(state.db!.prepare("select discord_guild_id from remote_tables where slug=?").get(slug)).toEqual({ discord_guild_id: null });

  // Full: the third person watches (no seat, no error). The host makes it a 3-way table; now the third person sits.
  expect(await (await ask(third, { ...dm, enter: true })).json()).toMatchObject({ seated: false, table: { slug, mySeat: null } });
  const settings = (who: string, change: Record<string, unknown>) => { state.authorization = who; return tableSettings(new Request("http://app.test/api/discord/instance/table", { method: "POST", body: JSON.stringify({ slug, ...change }) })); };
  const resize = (who: string, seatCount: number) => settings(who, { seatCount });
  expect((await resize(friend, 3)).status).toBe(403);
  // The host's rules stay when the seats change (owner rule): starting LP and best-of are kept.
  state.db!.prepare("update remote_tables set format_json=json_set(format_json,'$.settings.startingLP',6000) where slug=?").run(slug);
  expect((await resize(host, 3)).status).toBe(200);
  expect(state.db!.prepare("select json_extract(format_json,'$.settings.startingLP') as lp,json_extract(state_json,'$.match.bestOf') as bestOf from remote_tables where slug=?").get(slug))
    .toEqual({ lp: 6000, bestOf: 3 });
  expect(await (await ask(third, { ...dm, enter: true })).json()).toMatchObject({ seated: true, table: { slug, seatCount: 3, mySeat: 2 } });
  expect((await resize(host, 2)).status).toBe(409);
  // A person who left their seat comes back as a watcher (enter: false). Private: the people of the voice channel still watch.
  expect(await (await ask(fourth, { ...dm, enter: false })).json()).toMatchObject({ seated: false, table: { slug, mySeat: null } });
  expect((await settings(host, { visibility: "private" })).status).toBe(200);
  const watch = (who: string) => { state.authorization = who; return spectate(new Request(`http://app.test/api/remote/${slug}/spectate`, { method: "POST", body: "{}" }), { params: Promise.resolve({ slug }) }); };
  expect((await watch(fourth)).status).toBe(200);

  // Discord closed in the lobby: after the grace (90 s, the spectator slot rule) the seat frees; a host's seat passes on.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 60_000);
  await ask(friend, dm); await ask(third, dm);
  vi.setSystemTime(Date.now() + 60_000);
  expect(await (await ask(friend, dm)).json()).toMatchObject({ table: { slug, hostedByMe: true, seatsTaken: 2 } });
  vi.useRealTimers();

  // The players leave their seats; the table ends when the last one leaves.
  const out = (who: string) => { state.authorization = who; return leave(new Request(`http://app.test/api/remote/${slug}/leave`, { method: "POST" }), { params: Promise.resolve({ slug }) }); };
  expect((await out(third)).status).toBe(200);
  expect((await out(friend)).status).toBe(200);
  expect(await (await ask(friend, dm)).json()).toMatchObject({ table: null });

  // A running duel elsewhere: DuelCam in another channel offers "Return to your table" and makes nothing until the person stays.
  const duel = (await (await ask(host, { instanceId: "i-run", enter: true })).json()).table.slug as string;
  state.db!.prepare("update remote_tables set status='active',started_at=? where slug=?").run(Date.now(), duel);
  expect(await (await ask(host, { instanceId: "i-other", enter: true })).json()).toMatchObject({ table: null, created: false, elsewhere: { slug: duel } });
  const stayed = await (await ask(host, { instanceId: "i-other", enter: true, stay: true })).json();
  expect(stayed).toMatchObject({ created: true, table: { mySeat: 0 } });
  // The check-in after "Open this channel's table" names that table as the channel's (the page shows the voice-channel controls).
  expect(await (await ask(host, { instanceId: "i-other" })).json()).toMatchObject({ table: { slug: stayed.table.slug, hostedByMe: true, mySeat: 0 }, elsewhere: null });
});

it("keeps a website player's seat, and holds the channel for a rematch after a finished match", async () => {
  vi.stubEnv("DISCORD_ACTIVITY_BOT_TOKEN", "bot-token");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url).endsWith("/oauth2/token")
    ? Response.json({ access_token: "discord-access", token_type: "Bearer", scope: "identify" })
    : String(url).includes("/activity-instances/")
      ? Response.json({ application_id: "1577473754873864333", instance_id: "i-held", location: { kind: "gc", channel_id: "333333333333", guild_id: "444444444444" }, users: ["424242424221", "424242424222", "424242424223"] })
      : Response.json({ id: state.discordId, username: `user${state.discordId.slice(-2)}` })));
  const host = await activitySession("424242424221"), friend = await activitySession("424242424222"), late = await activitySession("424242424223");
  const held = { instanceId: "i-held" };
  const slug = (await (await ask(host, { ...held, enter: true })).json()).table.slug as string;
  await ask(friend, { ...held, enter: true });
  const remote = createRemoteDuelService(state.db!);
  const friendId = (state.db!.prepare("select user_id from remote_seats s join remote_tables t on t.id=s.table_id where t.slug=? and s.seat=1").get(slug) as { user_id: number }).user_id;
  // The friend goes on in a website tab: their old Activity check-in must not free the seat later.
  remote.seenFromWebsite(slug, "guild-1", friendId);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 120_000);
  expect(await (await ask(host, held)).json()).toMatchObject({ table: { slug, seatsTaken: 2 } });
  vi.useRealTimers();

  // A finished match: someone who opens DuelCam now gets the finished table (Rematch can still take the channel), not a new one.
  state.db!.prepare("update remote_tables set status='ended',started_at=?,ended_at=?,end_reason='game' where slug=?").run(Date.now() - 60_000, Date.now(), slug);
  expect(await (await ask(late, { ...held, enter: true })).json()).toMatchObject({ table: null, created: false, hold: { slug } });
  expect(state.db!.prepare("select count(*) as n from remote_tables where discord_instance_id='i-held'").get()).toEqual({ n: 1 });
  // An asked rematch that nobody answers for 5 minutes frees the channel; a declined one frees it at once.
  const tableId = (state.db!.prepare("select id from remote_tables where slug=?").get(slug) as { id: number }).id;
  state.db!.prepare("insert into remote_rematches(table_id,requested_by,accepted_json,declined_by,new_slug,updated_at) values(?,0,'[0]',null,null,?)").run(tableId, Date.now() - 6 * 60_000);
  state.db!.prepare("update remote_tables set ended_at=? where slug=?").run(Date.now() - 6 * 60_000, slug);
  expect(await (await ask(late, held)).json()).toMatchObject({ hold: null });
  state.db!.prepare("update remote_rematches set updated_at=? where table_id=?").run(Date.now(), tableId);
  expect(await (await ask(late, held)).json()).toMatchObject({ hold: { slug } });
  state.db!.prepare("update remote_rematches set declined_by=1 where table_id=?").run(tableId);
  expect(await (await ask(late, { ...held, enter: true })).json()).toMatchObject({ created: true, hold: null, table: { mySeat: 0 } });
});

it("keeps other voice-channel people out of a private table, and lets only the host close it", async () => {
  vi.stubEnv("DISCORD_ACTIVITY_BOT_TOKEN", "bot-token");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url).endsWith("/oauth2/token")
    ? Response.json({ access_token: "discord-access", token_type: "Bearer", scope: "identify" })
    : String(url).includes("/activity-instances/")
      ? Response.json({ application_id: "1577473754873864333", instance_id: "i-private", location: { kind: "gc", channel_id: "333333333333", guild_id: "444444444444" }, users: ["424242424231", "424242424232"] })
      : Response.json({ id: state.discordId, username: `user${state.discordId.slice(-2)}` })));
  const host = await activitySession("424242424231"), other = await activitySession("424242424232");
  const channel = { instanceId: "i-private" };
  const slug = (await (await ask(host, { ...channel, enter: true })).json()).table.slug as string;
  state.db!.prepare("update remote_tables set visibility='private' where slug=?").run(slug);

  for (const body of [{ ...channel, enter: true }, channel])
    expect(await (await ask(other, body)).json()).toMatchObject({ privateTable: true, table: null, hold: null });
  const count = (sql: string) => (state.db!.prepare(sql).get(slug) as { n: number }).n;
  expect(count("select count(*) as n from remote_seats s join remote_tables t on t.id=s.table_id where t.slug=?")).toBe(1);
  // No membership row either, so the private table's link stays shut for them.
  expect(count("select count(*) as n from remote_instance_members m join remote_tables t on t.id=m.table_id where t.slug=?")).toBe(1);

  const close = async (authorization: string) => {
    state.authorization = authorization;
    return closeTable(new Request(`https://domain.test/api/remote/${slug}/close`, { method: "POST" }), { params: Promise.resolve({ slug }) });
  };
  expect((await close(other)).status).toBeGreaterThanOrEqual(403);
  expect((await close(host)).status).toBe(200);
  expect(state.db!.prepare("select status from remote_tables where slug=?").get(slug)).toEqual({ status: "ended" });
});

it("frees a silent seat of a voice-channel lobby on another person's lobby poll, without a Discord check", async () => {
  const host = await activitySession("424242424241"), friend = await activitySession("424242424242");
  const channel = { instanceId: "i-silent" };
  const slug = (await (await ask(host, { ...channel, enter: true })).json()).table.slug as string;
  await ask(friend, { ...channel, enter: true });
  const poll = async (authorization: string) => {
    state.authorization = authorization;
    return (await perRequest.run(authorization, () => readRoom(new Request(`http://app.test/api/remote/${slug}`), { params: Promise.resolve({ slug }) }))).json();
  };
  vi.useFakeTimers({ toFake: ["Date"] });
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
  await poll(host); await poll(friend);
  // A hidden page can poll only once a minute: the host stays.
  later(60_000);
  expect((await poll(friend)).seats).toHaveLength(2);
  await poll(host);
  later(60_000);
  expect((await poll(friend)).seats).toHaveLength(2);
  // An outage (or a restart) of more than 90 s: the first one back does not evict the other, with a check-in or a poll.
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("yugidraft.remote-lobby-presence")];
  later(300_000);
  await ask(friend, { ...channel, enter: true });
  expect((await poll(friend)).seats).toHaveLength(2);
  await poll(host);
  later(60_000);
  expect((await poll(friend)).seats).toHaveLength(2);
  // Silent for more than 90 s: the seat is free, and the friend is the host.
  later(31_000);
  const room = await poll(friend);
  expect(room.seats).toHaveLength(1);
  expect(room).toMatchObject({ status: "lobby", mySeat: 1, createdBy: room.seats[0].userId });
  // A started duel keeps every seat, however long somebody is silent.
  await ask(host, { ...channel, enter: true });
  state.db!.prepare("update remote_tables set status='active',started_at=? where slug=?").run(Date.now(), slug);
  later(600_000);
  expect((await poll(friend)).seats).toHaveLength(2);
  vi.useRealTimers();
});
