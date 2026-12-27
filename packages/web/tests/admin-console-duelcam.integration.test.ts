import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "@yugidraft/shared/db";
import { recordProductEvent } from "@yugidraft/shared/analytics";
import { presenceRoute, recordPresence } from "@yugidraft/shared/presence";
import { createCameraReportService, createRemoteDuelService } from "@yugidraft/shared/services";
import { resolveDuelRange } from "../src/lib/admin-console/duel-range";
import { loadDuelCamAnalytics } from "../src/lib/admin-console/duelcam";
import { computeStats } from "../src/lib/admin-console/stats";

const GUILD = "guild-1";

describe("Discord DuelCam analytics & presence tracking", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db);
  });

  afterEach(() => {
    db.close();
  });

  it("maps /discord and /remote routes cleanly in presenceRoute", () => {
    expect(presenceRoute("/discord")).toBe("/discord");
    expect(presenceRoute("/discord/remote/abc123")).toBe("/discord/remote/[slug]");
    expect(presenceRoute("/remote/abc123")).toBe("/remote/[slug]");
  });

  it("splits Discord DuelCam duels, Solo demos, sign-ups, servers, funnel and feature telemetry", () => {
    const now = Date.now();
    // Discord-only user (no clerk_user_id)
    db.prepare("insert into users(id, username, display_name, discord_user_id, first_sign_in_at, activity_seen_at) values(1, 'kaiba', 'Kaiba', '111', ?, ?)").run(now - 60_000, now - 10_000);
    // Second Discord user
    db.prepare("insert into users(id, username, display_name, discord_user_id, first_sign_in_at, activity_seen_at) values(2, 'yugi', 'Yugi', '222', ?, ?)").run(now - 50_000, now - 10_000);
    // Web user (has clerk_user_id)
    db.prepare("insert into users(id, username, display_name, clerk_user_id, first_sign_in_at, last_seen_at, last_route) values(3, 'joey', 'Joey', 'user_clerk_3', ?, ?, '/dashboard')").run(now - 40_000, now - 10_000);

    expect(recordPresence(db, 1, "/discord/remote/[slug]", now)).toBe(true);

    const remote = createRemoteDuelService(db);
    // Discord 1v1 table
    const d1 = remote.create({ guildId: GUILD, userId: 1, displayName: "Kaiba", gameId: "ygo", seatCount: 2, source: "discord_activity" }, now - 30_000);
    db.prepare("update remote_tables set discord_instance_id='inst-1', discord_guild_id='srv-999' where slug=?").run(d1.slug);
    remote.join(d1.slug, GUILD, 2, "Yugi", undefined, now - 25_000);
    remote.ready(d1.slug, GUILD, 1, true, now - 20_000);
    remote.ready(d1.slug, GUILD, 2, true, now - 20_000);
    remote.start(d1.slug, GUILD, 1, now - 15_000);

    // Discord Solo demo table (no discord_instance_id, tagged via source)
    const solo = remote.create({ guildId: GUILD, userId: 1, displayName: "Kaiba", gameId: "ygo", seatCount: 2, solo: true, source: "discord_activity" }, now - 10_000);
    remote.ready(solo.slug, GUILD, 1, true, now - 8_000);
    remote.start(solo.slug, GUILD, 1, now - 5_000);

    // Activity open + feature telemetry + remembered webcam
    recordProductEvent(db, "activity_opened", 1, { inServer: true });
    recordProductEvent(db, "activity_opened", 2, { inServer: true });
    recordProductEvent(db, "remote_feature_used", 1, { source: "discord_activity", feature: "pip_mode" });
    recordProductEvent(db, "remote_feature_used", 1, { source: "discord_activity", feature: "autodetect_on" });
    recordProductEvent(db, "remote_feature_used", 2, { source: "discord_activity", feature: "webcam_companion" });
    db.exec(`CREATE TABLE IF NOT EXISTS remote_camera_devices (
      id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, guild_id TEXT NOT NULL, secret_hash TEXT NOT NULL, label TEXT NOT NULL,
      created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER)`);
    db.prepare("insert into remote_camera_devices(id, user_id, guild_id, secret_hash, label, created_at, last_seen_at, expires_at) values('dev1', 1, ?, 'h', 'PC', ?, ?, ?)").run(GUILD, now - 10_000, now - 5_000, now + 60_000);

    const range = resolveDuelRange(new URLSearchParams("range=7d"), now);
    expect(range.ok).toBe(true);
    if (!range.ok) return;

    const data = loadDuelCamAnalytics(db, GUILD, range.range, true);
    expect(data.summary.uniqueDiscordServers).toBe(1);
    expect(data.summary.activityOpens).toBe(2);
    expect(data.summary.discordSignups).toBe(2);
    expect(data.summary.webSignups).toBe(1);
    expect(data.summary.duelcamDuels).toBe(1);
    expect(data.summary.duelcamSolo).toBe(1);
    expect(data.summary.activePlayersDiscord).toBe(2);
    expect(data.features.pipUsers).toBe(1);
    expect(data.features.autodetectUsers).toBe(1);
    expect(data.features.webcamCompanionUsers).toBe(1);
    expect(data.features.rememberedWebcams).toBe(1);
    expect(data.recentDiscordSignups.map((u) => u.name)).toContain("Kaiba");

    // 7d stats now include remote tables & Discord active users
    const stats = computeStats(db, GUILD, now);
    expect(stats.last7Days.duelsStarted).toBe(2);
    expect(stats.last7Days.activeUsers).toBeGreaterThanOrEqual(3);

    // Camera report with diagnostics + bug report + remote_bug_reported event
    createCameraReportService(db).report({
      slug: d1.slug,
      guildId: GUILD,
      reporterUserId: 1,
      targetSeat: 1,
      reason: "not_game",
      details: "Test note",
      diagnostics: { ice: "connected", fps: 30 },
      spectator: false,
      now: now - 3_000,
    });
    const reports = createCameraReportService(db).recent(5);
    expect(reports[0]!.diagnosticsJson).toBe(JSON.stringify({ ice: "connected", fps: 30 }));

    db.prepare("insert into players(id, guild_id, user_id, display_name, created_at) values(10, ?, 1, 'Kaiba', ?)").run(GUILD, new Date(now - 60_000).toISOString());
    db.prepare(`insert into bug_reports(guild_id, player_id, created_at, path, duel_slug, description, expected, context_json, submitter_json, diagnostics_json, public_id)
      values(?, 10, ?, ?, null, 'Audio dropped', 'Heard opponent', '{}', ?, ?, 'pub123456')`)
      .run(GUILD, new Date(now - 2_000).toISOString(), `/discord/remote/${d1.slug}`, JSON.stringify({ userId: 1, username: "kaiba", email: null }), JSON.stringify({ audio: "muted" }));
    recordProductEvent(db, "remote_bug_reported", 1, { slug: d1.slug, source: "discord_activity" });

    // Load again with explicit now to assert liveTables, recentSessions, activityFeed, recentBugReports
    const enriched = loadDuelCamAnalytics(db, GUILD, range.range, true, now);
    expect(enriched.liveTables.length).toBe(2);
    const live1 = enriched.liveTables.find((t) => t.slug === d1.slug)!;
    expect(live1).toMatchObject({
      slug: d1.slug,
      source: "discord_activity",
      status: "active",
      solo: false,
      seatCount: 2,
      discordGuildId: "srv-999",
      watchHref: `/duels/remote/${d1.slug}?watch=1`,
    });
    expect(live1.players).toEqual(["Kaiba", "Yugi"]);

    expect(enriched.recentSessions.length).toBe(2);
    const sess1 = enriched.recentSessions.find((s) => s.slug === d1.slug)!;
    expect(sess1).toMatchObject({
      slug: d1.slug,
      source: "discord_activity",
      status: "active",
      solo: false,
      seatCount: 2,
      durationMs: null,
      replayHref: `/duels/remote/${d1.slug}/replay`,
    });
    expect(sess1.players).toEqual(["Kaiba", "Yugi"]);

    // Stale tables should be excluded from liveTables
    db.prepare("update remote_tables set last_event_at = ? where slug = ?").run(now - 20 * 60_000, solo.slug);
    const afterIdle = loadDuelCamAnalytics(db, GUILD, range.range, true, now);
    expect(afterIdle.liveTables.map((t) => t.slug)).toEqual([d1.slug]);

    // Activity feed includes signup, open, duel_started, camera_report, bug_report sorted newest first
    const kinds = new Set(enriched.activityFeed.map((item) => item.kind));
    expect(kinds.has("signup")).toBe(true);
    expect(kinds.has("open")).toBe(true);
    expect(kinds.has("duel_started")).toBe(true);
    expect(kinds.has("camera_report")).toBe(true);
    expect(kinds.has("bug_report")).toBe(true);
    const bugItem = enriched.activityFeed.find((item) => item.kind === "bug_report")!;
    expect(bugItem.href).toBe(`/duels/remote/${d1.slug}`);
    for (let i = 1; i < enriched.activityFeed.length; i++) {
      expect(enriched.activityFeed[i - 1]!.at).toBeGreaterThanOrEqual(enriched.activityFeed[i]!.at);
    }

    // Recent bug reports
    expect(enriched.recentBugReports).toHaveLength(1);
    expect(enriched.recentBugReports[0]).toMatchObject({
      summary: "Audio dropped",
      reporterName: "Kaiba",
      diagnosticsJson: JSON.stringify({ audio: "muted" }),
    });
    expect(enriched.recentBugReports[0]!.href).toMatch(/^\/settings\/bug-reports\/\d+$/);
  });

  it("idempotently migrates remote_camera_reports lacking diagnostics_json", () => {
    const legacy = new Database(":memory:");
    try {
      legacy.exec(`create table remote_camera_reports (
        id integer primary key autoincrement,
        table_id integer,
        table_slug text not null,
        reporter_user_id integer not null,
        target_seat integer not null,
        target_user_id integer,
        reason text not null,
        details text,
        created_at integer not null
      )`);
      migrate(legacy);
      migrate(legacy);
      const cols = legacy.prepare("pragma table_info(remote_camera_reports)").all() as { name: string }[];
      expect(cols.map((c) => c.name)).toContain("diagnostics_json");
    } finally {
      legacy.close();
    }
  });
});
