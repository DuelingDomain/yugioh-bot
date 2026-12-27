import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { recordProductEvent } from "../analytics/index.js";
import { enqueueOutbox } from "../discord-admin/outbox.js";
import { remoteAssert } from "../remote/actions.js";

export const CAMERA_REPORT_REASONS = ["inappropriate", "harassment", "not_game", "other"] as const;
export type CameraReportReason = (typeof CAMERA_REPORT_REASONS)[number];
export const CAMERA_REPORT_REASON_LABEL: Record<CameraReportReason, string> = {
  inappropriate: "Inappropriate content", harassment: "Harassment", not_game: "Not showing the game", other: "Other",
};
/** One report per reporter, table and target seat in this window. */
export const CAMERA_REPORT_WINDOW_MS = 10 * 60_000;
export const CAMERA_REPORT_DETAILS_MAX = 500;
export const CAMERA_REPORT_DIAGNOSTICS_MAX_BYTES = 16_384;

/** Compact JSON serializer for remote report diagnostics, capped to CAMERA_REPORT_DIAGNOSTICS_MAX_BYTES. */
export function serializeRemoteDiagnostics(input: unknown, maxBytes = CAMERA_REPORT_DIAGNOSTICS_MAX_BYTES): string | null {
  if (input === undefined || input === null) return null;
  let json: string | undefined;
  try {
    json = JSON.stringify(input);
  } catch {
    return null;
  }
  if (json === undefined) return null;
  const byteLength = Buffer.byteLength(json, "utf8");
  if (byteLength <= maxBytes) return json;
  return JSON.stringify({ truncated: true, originalBytes: byteLength });
}

export const isCameraReportReason = (value: unknown): value is CameraReportReason =>
  typeof value === "string" && (CAMERA_REPORT_REASONS as readonly string[]).includes(value);

export interface CameraReportInput {
  slug: string; guildId: string; reporterUserId: number; targetSeat: number;
  reason: CameraReportReason; details?: string | null;
  diagnostics?: unknown;
  /** True when the reporter has no seat at this table. The caller checks access first (seat or live spectator slot). */
  spectator: boolean;
  now?: number;
}
export interface CameraReportRow {
  id: number; tableSlug: string; reporterUserId: number; reporterName: string | null;
  targetSeat: number; targetUserId: number | null; targetName: string | null;
  reason: CameraReportReason; details: string | null; diagnosticsJson: string | null; createdAt: number;
}

/** One reporter may send this many reports per hour, over all tables. */
export const CAMERA_REPORT_HOURLY_CAP = 10;

/** Stored text: control characters and backticks become spaces, bounded. */
const plain = (value: string, max: number) => value.replace(/[`\u0000-\u001f]/g, " ").trim().slice(0, max);
/** Discord embed text: Markdown characters escaped and every @ broken with a zero-width space (the outbox also sets allowed_mentions). */
export const discordText = (value: string, max: number) => plain(value, max).replace(/[\\*_~|>[\]()#]/g, "\\$&").replace(/@/g, "@\u200b").replace(/:\/\//g, ":\u200b//");
/** Subject of a camera report alert in discord_outbox: account deletion of the reported person removes a pending alert by this hash. */
export const cameraReportSubjectHash = (userId: number) => createHash("sha256").update(`site-user:${userId}`).digest("hex");

/**
 * Camera reports for Remote Duels. The report row, the analytics event and the admin alert commit together.
 * The admin alert uses the shared Discord outbox (bot poller posts it) when DISCORD_ADMIN_OUTBOX_ENABLED=1 and DISCORD_MOD_LOG_CHANNEL_ID is set.
 */
export function createCameraReportService(db: Database.Database) {
  return {
    report(input: CameraReportInput): { id: number } {
      const now = input.now ?? Date.now();
      remoteAssert(isCameraReportReason(input.reason), "Choose a reason");
      remoteAssert(Number.isInteger(input.targetSeat) && input.targetSeat >= 0 && input.targetSeat <= 3, "Invalid seat");
      const details = input.details == null ? null : plain(String(input.details), CAMERA_REPORT_DETAILS_MAX) || null;
      const diagnosticsJson = serializeRemoteDiagnostics(input.diagnostics);
      return db.transaction(() => {
        const table = db.prepare("select id,slug from remote_tables where slug=? and guild_id=?").get(input.slug, input.guildId) as { id: number; slug: string } | undefined;
        remoteAssert(table, "Remote table not found", 404, "REMOTE_NOT_FOUND");
        const target = db.prepare("select user_id,display_name from remote_seats where table_id=? and seat=?").get(table.id, input.targetSeat) as { user_id: number; display_name: string } | undefined;
        remoteAssert(target && target.user_id != null, "Nobody sits in that seat", 404, "CAMERA_REPORT_NO_SEAT");
        remoteAssert(target.user_id !== input.reporterUserId, "You cannot report your own camera", 400, "CAMERA_REPORT_SELF");
        const recent = db.prepare(`select 1 from remote_camera_reports where table_slug=? and reporter_user_id=? and target_seat=? and created_at>?`)
          .get(table.slug, input.reporterUserId, input.targetSeat, now - CAMERA_REPORT_WINDOW_MS);
        remoteAssert(!recent, "You already reported this camera. It stays hidden for you.", 429, "CAMERA_REPORT_RECENT");
        const { count } = db.prepare("select count(*) count from remote_camera_reports where reporter_user_id=? and created_at>?").get(input.reporterUserId, now - 3_600_000) as { count: number };
        remoteAssert(count < CAMERA_REPORT_HOURLY_CAP, "You sent many reports in the last hour. Try again later.", 429, "CAMERA_REPORT_LIMIT");
        const id = Number(db.prepare(`insert into remote_camera_reports(table_id,table_slug,reporter_user_id,target_seat,target_user_id,reason,details,diagnostics_json,created_at)
          values(?,?,?,?,?,?,?,?,?)`).run(table.id, table.slug, input.reporterUserId, input.targetSeat, target.user_id, input.reason, details, diagnosticsJson, now).lastInsertRowid);
        recordProductEvent(db, "camera_reported", input.reporterUserId, { reason: input.reason, spectator: input.spectator });
        const channelId = process.env.DISCORD_MOD_LOG_CHANNEL_ID?.trim();
        if (process.env.DISCORD_ADMIN_OUTBOX_ENABLED === "1" && channelId) {
          const web = (process.env.WEB_URL ?? "").replace(/\/+$/, "");
          const reporter = db.prepare("select display_name from users where id=?").get(input.reporterUserId) as { display_name: string } | undefined;
          enqueueOutbox(db, {
            idempotencyKey: `camera_report:${id}`, kind: "camera_report", channelId, subjectHash: cameraReportSubjectHash(target.user_id),
            payload: { embeds: [{
              title: "Camera report: needs a look", color: 0xe45a4d, timestamp: new Date(now).toISOString(),
              ...(web.startsWith("https://") ? { url: `${web}/duels/remote/${encodeURIComponent(table.slug)}` } : {}),
              fields: [
                { name: "Reason", value: CAMERA_REPORT_REASON_LABEL[input.reason], inline: true },
                { name: "Table", value: discordText(table.slug, 64), inline: true },
                { name: "Reported seat", value: `Seat ${input.targetSeat + 1}: ${discordText(target.display_name, 64) || "Player"} (user ${target.user_id})` },
                { name: "Reporter", value: `${discordText(reporter?.display_name ?? "", 64) || "Player"} (user ${input.reporterUserId}, ${input.spectator ? "spectator" : "seated"})` },
                ...(details ? [{ name: "Note", value: discordText(details, 1000) }] : []),
              ],
            }] },
          });
        }
        return { id };
      }).immediate();
    },
    /** Reports since a time, for the admin console count. */
    countSince(since: number): number {
      return (db.prepare("select count(*) count from remote_camera_reports where created_at>?").get(since) as { count: number }).count;
    },
    /** Account deletion: remove the person's reports and the Discord alerts about them (by report key and by subject hash). Call inside the deletion transaction. */
    deleteForUser(userId: number): number {
      db.prepare(`delete from discord_outbox where kind='camera_report' and (subject_hash=? or idempotency_key in
        (select 'camera_report:'||id from remote_camera_reports where reporter_user_id=? or target_user_id=?))`).run(cameraReportSubjectHash(userId), userId, userId);
      return db.prepare("delete from remote_camera_reports where reporter_user_id=? or target_user_id=?").run(userId, userId).changes;
    },
    /** Newest first, for the admin console. */
    recent(limit = 50): CameraReportRow[] {
      const rows = db.prepare(`select r.id,r.table_slug,r.reporter_user_id,ru.display_name reporter_name,r.target_seat,r.target_user_id,tu.display_name target_name,
          r.reason,r.details,r.diagnostics_json,r.created_at from remote_camera_reports r left join users ru on ru.id=r.reporter_user_id left join users tu on tu.id=r.target_user_id
          order by r.created_at desc,r.id desc limit ?`).all(Math.max(1, Math.min(200, Math.trunc(limit)))) as {
        id: number; table_slug: string; reporter_user_id: number; reporter_name: string | null; target_seat: number; target_user_id: number | null;
        target_name: string | null; reason: CameraReportReason; details: string | null; diagnostics_json: string | null; created_at: number }[];
      return rows.map(r => ({ id: r.id, tableSlug: r.table_slug, reporterUserId: r.reporter_user_id, reporterName: r.reporter_name, targetSeat: r.target_seat,
        targetUserId: r.target_user_id, targetName: r.target_name, reason: r.reason, details: r.details, diagnosticsJson: r.diagnostics_json ?? null, createdAt: r.created_at }));
    },
  };
}
