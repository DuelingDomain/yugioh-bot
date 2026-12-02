import Database from "better-sqlite3";
import { migrate } from "@yugidraft/shared/db";
import { isRemoteDuelAccount, isRemoteDuelUser } from "@yugidraft/shared/access/remote-duel-users";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ db: null as Database.Database | null, authorization: "" }));
vi.mock("@/lib/db", () => ({ getDb: () => state.db! }));
vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn(async () => { throw new Error("Clerk must not run for an Activity session"); }) }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers(state.authorization ? { authorization: state.authorization } : {}) }));
import { POST } from "../app/api/discord/token/route";
import { resolveSessionIdentity } from "../src/lib/session-identity";

beforeEach(() => {
  state.db = new Database(":memory:"); migrate(state.db); state.db.pragma("foreign_keys=on"); state.authorization = "";
  vi.stubEnv("DISCORD_ACTIVITY_ENABLED", "1"); vi.stubEnv("DISCORD_ACTIVITY_CLIENT_ID", "1577473754873864333");
  vi.stubEnv("DISCORD_ACTIVITY_CLIENT_SECRET", "activity-test-secret"); vi.stubEnv("DISCORD_GUILD_ID", "guild-1");
  vi.stubEnv("E2E_AUTH", "0"); vi.stubEnv("REMOTE_DUELS_USERS", "");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url).endsWith("/oauth2/token")
    ? Response.json({ access_token: "discord-access", token_type: "Bearer", scope: "identify" })
    : Response.json({ id: "424242424242", username: "yugi", global_name: "Yugi Muto" })));
});
afterEach(() => { state.db?.close(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("signs in a Discord-only player without Clerk or the waitlist and resolves the Bearer token to that user", async () => {
  const response = await POST(new Request("http://app.test/api/discord/token", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: "abc123" }) }));
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).toMatchObject({ access_token: "discord-access", sessionToken: expect.stringMatching(/^dd_da_/), user: { discordUserId: "424242424242", displayName: "Yugi Muto" } });
  // A users row with no email and no Clerk id, and a player in the one community.
  expect(state.db!.prepare("select clerk_user_id, email, discord_user_id from users where id=?").get(body.user.id)).toEqual({ clerk_user_id: null, email: null, discord_user_id: "424242424242" });
  expect(state.db!.prepare("select guild_id, discord_user_id from players where user_id=?").all(body.user.id)).toEqual([{ guild_id: "guild-1", discord_user_id: "424242424242" }]);

  state.authorization = `Bearer ${body.sessionToken}`;
  const session = await resolveSessionIdentity();
  expect(session).toMatchObject({ ok: true, identity: { userId: body.user.id, clerkUserId: null, source: "discord_activity" } });
  // The empty production rollout list does not stop an Activity session, and it still stops everybody else.
  expect(isRemoteDuelUser(body.user.id, "discord_activity")).toBe(true);
  expect(isRemoteDuelUser(body.user.id)).toBe(false);
  // The stored marker admits the same person where no session exists (ws, SFU sweep, phones).
  expect(isRemoteDuelAccount(state.db!, body.user.id)).toBe(true);

  // A second sign-in reuses the row. A forged token, or the switch off, gives no session.
  const again = await (await POST(new Request("http://app.test/api/discord/token", { method: "POST", body: JSON.stringify({ code: "def456" }) }))).json();
  expect(again.user.id).toBe(body.user.id);
  state.authorization = `Bearer ${body.sessionToken.slice(0, -2)}xx`;
  expect(await resolveSessionIdentity()).toEqual({ ok: false, status: 401 });
  // Switch off: the header is ignored and the request goes to Clerk as before (the mock Clerk fails, so no session).
  vi.stubEnv("DISCORD_ACTIVITY_ENABLED", "0"); state.authorization = `Bearer ${body.sessionToken}`;
  expect(await resolveSessionIdentity()).toMatchObject({ ok: false });
  expect((await POST(new Request("http://app.test/api/discord/token", { method: "POST", body: JSON.stringify({ code: "abc123" }) }))).status).toBe(404);
});
