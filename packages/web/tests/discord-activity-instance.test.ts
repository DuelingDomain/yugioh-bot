import Database from "better-sqlite3";
import { migrate } from "@yugidraft/shared/db";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ db: null as Database.Database | null, authorization: "", discordId: "424242424242" }));
vi.mock("@/lib/db", () => ({ getDb: () => state.db! }));
vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn(async () => ({ userId: null })) }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers(state.authorization ? { authorization: state.authorization } : {}) }));
import { POST as signIn } from "../app/api/discord/token/route";
import { POST as instance } from "../app/api/discord/instance/route";

beforeEach(() => {
  state.db = new Database(":memory:"); migrate(state.db); state.db.pragma("foreign_keys=on"); state.authorization = "";
  vi.stubEnv("DISCORD_ACTIVITY_ENABLED", "1"); vi.stubEnv("DISCORD_ACTIVITY_CLIENT_ID", "1577473754873864333");
  vi.stubEnv("DISCORD_ACTIVITY_CLIENT_SECRET", "activity-test-secret"); vi.stubEnv("DISCORD_GUILD_ID", "guild-1");
  vi.stubEnv("E2E_AUTH", "0"); vi.stubEnv("REMOTE_DUELS", "1"); vi.stubEnv("REMOTE_DUELS_USERS", ""); vi.stubEnv("WS_INTERNAL_URL", "");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url).endsWith("/oauth2/token")
    ? Response.json({ access_token: "discord-access", token_type: "Bearer", scope: "identify" })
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
  return instance(new Request("http://app.test/api/discord/instance", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
};
const ids = { instanceId: "i-1234-gc-5678", channelId: "111111111111", guildId: "222222222222" };

it("binds one live table to a voice-channel Activity and routes the next person of the channel to it", async () => {
  const host = await activitySession("424242424201"), friend = await activitySession("424242424202");
  // No table yet: the launch pad offers Start table.
  expect(await (await ask(host, ids)).json()).toEqual({ table: null });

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
  expect(await (await ask(friend, ids)).json()).toEqual({ table: null });

  // Not for a website session or a bad instance id, and nothing at all with the switch off.
  expect((await ask("", ids)).status).toBe(401);
  expect((await ask(host, { ...ids, instanceId: "../x" })).status).toBe(400);
  vi.stubEnv("DISCORD_ACTIVITY_ENABLED", "0");
  expect((await ask(host, ids)).status).toBe(404);
});
