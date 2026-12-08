import Database from "better-sqlite3";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { migrate } from "@yugidraft/shared/db";
import { createRemoteDuelService } from "@yugidraft/shared/services";
import { seedIdentity } from "../../shared/tests/helpers/identity";

const state = vi.hoisted(() => ({ db: null as Database.Database | null, userId: 0, source: "clerk" }));
vi.mock("@/lib/session-identity", () => ({ resolveSessionIdentity: async () => ({ ok: true,
  identity: { userId: state.userId, clerkUserId: null, name: `Player ${state.userId}`, email: null, image: null, discordUserId: null, conflict: null, source: state.source } }) }));
vi.mock("@/lib/db", () => ({ getDb: () => state.db!, resolveDbPath: () => "/unused/bot.sqlite" }));

// 101 is the owner and is seated, 102 is the seated opponent, 103 is an owner who is not at this table.
let dir: string, slug: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dev-clip-"));
  state.db = new Database(":memory:"); migrate(state.db);
  for (const userId of [101, 102, 103]) seedIdentity(state.db, { guildId: "clip-test", userId, playerId: userId - 100, name: `Player ${userId}` });
  vi.stubEnv("DISCORD_GUILD_ID", "clip-test"); vi.stubEnv("REMOTE_DUELS", "1"); vi.stubEnv("REMOTE_DUELS_USERS", "*");
  vi.stubEnv("OWNER_USER_IDS", "101,103"); vi.stubEnv("REMOTE_RECORDINGS_DIR", dir);
  const remote = createRemoteDuelService(state.db);
  slug = remote.create({ guildId: "clip-test", userId: 101, displayName: "Player 101", gameId: "ygo", seatCount: 2, bestOf: 1, visibility: "private" }).slug;
  remote.join(slug, "clip-test", 102, "Player 102");
});
afterEach(async () => { state.db?.close(); vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); });

const zip = (size = 64) => { const data = new Uint8Array(size); data.set([0x50, 0x4b, 0x03, 0x04]); return data; };
async function post(userId: number, body: Uint8Array, source = "clerk") {
  state.userId = userId; state.source = source;
  const { POST } = await import("../app/api/remote/[slug]/dev-clip/route");
  return POST(new Request(`http://localhost/api/remote/${slug}/dev-clip`, { method: "POST", body: body as BodyInit, headers: { "content-type": "application/zip" } }), { params: Promise.resolve({ slug }) });
}
async function get(userId: number, query = "", source = "clerk") {
  state.userId = userId; state.source = source;
  const { GET } = await import("../app/api/remote/[slug]/dev-clip/route");
  return GET(new Request(`http://localhost/api/remote/${slug}/dev-clip${query}`));
}

it("saves, lists and downloads diagnostic clips for the owner only", async () => {
  expect((await post(102, zip())).status).toBe(403);
  expect((await post(102, zip(), "discord_activity")).status).toBe(403);
  // An owner with no seat at this table gets nothing stored.
  expect((await post(103, zip())).ok).toBe(false);
  expect((await post(101, new Uint8Array([1, 2, 3, 4, 5]))).status).toBe(400);
  expect((await post(101, zip(32 * 1024 * 1024 + 1))).status).toBe(413);
  expect(await readdir(dir)).toEqual([]);

  // The owner can send from the DuelCam Activity; the name comes from the server alone.
  const sent = await post(101, zip(), "discord_activity");
  expect(sent.status).toBe(200);
  const { id, bytes, ok } = await sent.json();
  expect({ ok, bytes }).toEqual({ ok: true, bytes: 64 });
  expect(id).toMatch(/^clip-[0-9TZ-]+-u101-s0-[0-9a-f]{8}\.ddclip$/);
  expect(await readdir(join(dir, "dev-clips"))).toEqual([id]);
  expect(await readFile(join(dir, "dev-clips", id))).toEqual(Buffer.from(zip()));

  expect((await get(102)).status).toBe(403);
  expect((await get(102, `?id=${id}`)).status).toBe(403);
  expect((await get(101, "", "discord_activity")).status).toBe(403);
  expect((await (await get(101)).json()).clips).toEqual([{ id, bytes: 64, createdAt: expect.any(String) }]);
  const download = await get(101, `?id=${id}`);
  expect(download.headers.get("content-disposition")).toContain(id);
  expect(new Uint8Array(await download.arrayBuffer())).toEqual(zip());
  expect((await get(101, "?id=..%2F..%2Fbot.sqlite")).status).toBe(400);

  // Only the newest 30 stay.
  for (let n = 0; n < 31; n += 1) expect((await post(101, zip())).status).toBe(200);
  const kept = await readdir(join(dir, "dev-clips"));
  expect(kept).toHaveLength(30);
  expect(kept).not.toContain(id);
});
