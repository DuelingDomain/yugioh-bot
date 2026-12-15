import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "@yugidraft/shared/db";
import { recordProductEvent } from "@yugidraft/shared/analytics";
import { presenceRoute, recordPresence } from "@yugidraft/shared/presence";
import { createRemoteDuelService } from "@yugidraft/shared/services";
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
  });
});
