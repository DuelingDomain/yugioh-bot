import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { migrate } from "@yugidraft/shared/db";
import { createRemoteDuelService } from "@yugidraft/shared/services";
import { seedIdentity } from "../../shared/tests/helpers/identity";

const state = vi.hoisted(() => ({ db: null as Database.Database | null, auth: vi.fn() }));
vi.mock("@/lib/session-identity", async () => {
  const { sessionFixture } = await import("./fixtures/session"); return sessionFixture(state.auth);
});
vi.mock("@/lib/db", () => ({ getDb: () => state.db!, resolveDbPath: () => "/unused/bot.sqlite" }));
let slug: string;
beforeEach(() => {
  vi.resetModules(); state.auth.mockReset();
  state.db = new Database(":memory:"); migrate(state.db);
  for (const userId of [101, 102, 103, 104]) seedIdentity(state.db, { guildId: "cam-test", userId, playerId: userId - 100, name: `Player ${userId}` });
  vi.stubEnv("DISCORD_GUILD_ID", "cam-test"); vi.stubEnv("REMOTE_DUELS", "1"); vi.stubEnv("REMOTE_DUELS_USERS", "*");
  vi.stubEnv("DISCORD_ADMIN_OUTBOX_ENABLED", "1"); vi.stubEnv("DISCORD_MOD_LOG_CHANNEL_ID", "555");
  const remote = createRemoteDuelService(state.db);
  slug = remote.create({ guildId: "cam-test", userId: 101, displayName: "Player 101", gameId: "ygo", seatCount: 2, bestOf: 1, visibility: "public" }).slug;
  remote.join(slug, "cam-test", 102, "Player 102");
  remote.spectate(slug, "cam-test", 103);
});
afterEach(() => { state.db?.close(); vi.unstubAllEnvs(); });
async function report(userId: number, body: Record<string, unknown>) {
  state.auth.mockResolvedValue({ user: { id: String(userId), name: `Player ${userId}` } });
  const { POST } = await import("../app/api/remote/[slug]/report-camera/route");
  return POST(new Request(`http://localhost/api/remote/${slug}/report-camera`, { method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json" } }), { params: Promise.resolve({ slug }) });
}

it("stores a report from a seated player or a spectator, alerts the admins once, and refuses the rest", async () => {
  expect((await report(101, { seat: 1, reason: "harassment", details: "rude `gestures` *bold* @everyone http://x.test" })).status).toBe(200);
  expect(await (await report(101, { seat: 1, reason: "other" })).json()).toMatchObject({ code: "CAMERA_REPORT_RECENT" }); // ten-minute limit
  expect((await report(103, { seat: 0, reason: "not_game" })).status).toBe(200); // spectator
  expect((await report(101, { seat: 0, reason: "other" })).status).toBe(400); // own camera
  expect((await report(102, { seat: 0, reason: "spam" })).status).toBe(400); // unknown reason
  expect((await report(104, { seat: 0, reason: "other" })).status).toBe(404); // not at the table
  const db = state.db!;
  expect(db.prepare("select reporter_user_id,target_seat,target_user_id,reason,details from remote_camera_reports order by id").all()).toEqual([
    { reporter_user_id: 101, target_seat: 1, target_user_id: 102, reason: "harassment", details: "rude  gestures  *bold* @everyone http://x.test" },
    { reporter_user_id: 103, target_seat: 0, target_user_id: 101, reason: "not_game", details: null },
  ]);
  const alerts = db.prepare("select kind,channel_id,subject_hash,payload_json from discord_outbox order by id").all() as { kind: string; channel_id: string; subject_hash: string | null; payload_json: string }[];
  expect(alerts.map(row => [row.kind, row.channel_id, !!row.subject_hash])).toEqual([["camera_report", "555", true], ["camera_report", "555", true]]);
  expect(alerts[0]!.payload_json).toContain("\\\\*bold\\\\*"); // Discord Markdown escaped
  expect(alerts[0]!.payload_json).toContain("@\u200beveryone"); // no mention
  expect(alerts[0]!.payload_json).toContain("http:\u200b//x.test"); // no link
  // Ten reports an hour per reporter, over all tables.
  for (let i = 0; i < 9; i++) db.prepare("insert into remote_camera_reports(table_slug,reporter_user_id,target_seat,reason,created_at) values('old',103,0,'other',?)").run(Date.now());
  expect(await (await report(103, { seat: 1, reason: "other" })).json()).toMatchObject({ code: "CAMERA_REPORT_LIMIT" });
  expect(db.prepare("select props_json from product_events where name='camera_reported' order by id").all().map(row => JSON.parse((row as { props_json: string }).props_json)))
    .toEqual([{ reason: "harassment", spectator: false }, { reason: "not_game", spectator: true }]);
});

it("stores optional diagnostics JSON on camera reports and caps oversized payloads", async () => {
  const res = await report(101, {
    seat: 1,
    reason: "not_game",
    diagnostics: { camera: "OBS Virtual Camera", width: 1280, height: 720 },
  });
  expect(res.status).toBe(200);
  const { createCameraReportService, CAMERA_REPORT_DIAGNOSTICS_MAX_BYTES } = await import("@yugidraft/shared/services");
  const rows = createCameraReportService(state.db!).recent(5);
  expect(rows[0]!.diagnosticsJson).toBe(JSON.stringify({ camera: "OBS Virtual Camera", width: 1280, height: 720 }));

  // Oversized payload passed directly to the service is capped cleanly.
  const huge = { blob: "x".repeat(CAMERA_REPORT_DIAGNOSTICS_MAX_BYTES + 2000) };
  createCameraReportService(state.db!).report({
    slug,
    guildId: "cam-test",
    reporterUserId: 102,
    targetSeat: 0,
    reason: "other",
    diagnostics: huge,
    spectator: false,
  });
  const latest = createCameraReportService(state.db!).recent(1)[0]!;
  expect(latest.diagnosticsJson).not.toBeNull();
  expect(Buffer.byteLength(latest.diagnosticsJson!, "utf8")).toBeLessThanOrEqual(CAMERA_REPORT_DIAGNOSTICS_MAX_BYTES);
  expect(JSON.parse(latest.diagnosticsJson!)).toMatchObject({ truncated: true });
});

it("accepts POST /api/remote/[slug]/report-bug for seated players and records remote_bug_reported", async () => {
  state.auth.mockResolvedValue({ user: { id: "101", name: "Player 101" } });
  const { POST } = await import("../app/api/remote/[slug]/report-bug/route");
  const res = await POST(
    new Request(`http://localhost/api/remote/${slug}/report-bug`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        category: "camera",
        summary: "  Camera froze after turn 2  ",
        details: "Black screen on opponent feed",
        diagnostics: { fps: 0, iceState: "disconnected" },
      }),
    }),
    { params: Promise.resolve({ slug }) },
  );
  expect(res.status).toBe(200);
  const body = await res.json() as { ok: boolean; id: number };
  expect(body.ok).toBe(true);
  const row = state.db!.prepare("select path, description, expected, diagnostics_json from bug_reports where id = ?").get(body.id) as {
    path: string; description: string; expected: string; diagnostics_json: string;
  };
  expect(row).toEqual({
    path: `/duels/remote/${slug}`,
    description: "Camera froze after turn 2",
    expected: "Black screen on opponent feed",
    diagnostics_json: JSON.stringify({ fps: 0, iceState: "disconnected" }),
  });
  const ev = state.db!.prepare("select props_json from product_events where name='remote_bug_reported'").get() as { props_json: string };
  expect(JSON.parse(ev.props_json)).toEqual({ slug, source: "web" });

  // Validation: empty summary refused
  const bad = await POST(
    new Request(`http://localhost/api/remote/${slug}/report-bug`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ summary: "   " }),
    }),
    { params: Promise.resolve({ slug }) },
  );
  expect(bad.status).toBe(400);
});
