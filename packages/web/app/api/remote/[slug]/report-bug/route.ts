import { randomBytes } from "node:crypto";
import { recordProductEvent } from "@yugidraft/shared/analytics";
import { remoteAssert } from "@yugidraft/shared/remote";
import {
  BugReportServiceError,
  createBugReportService,
  createPlayerService,
  serializeRemoteDiagnostics,
} from "@yugidraft/shared/services";
import { getDb } from "@/lib/db";
import { readSmallJsonObject } from "@/lib/read-small-body";
import { remoteError, remoteJson, requireRemoteActor, type RemoteRouteContext } from "@/lib/remote-duels";

export const runtime = "nodejs";

const ALLOWED_KEYS = ["category", "summary", "details", "diagnostics"] as const;
const MAX_BODY_BYTES = 24_576;
const SUMMARY_MAX = 200;
const DETAILS_MAX = 2_000;
const CATEGORY_MAX = 64;

/**
 * In-table bug report for both Discord Activity (DuelCam) and Web Remote Duels.
 * Uses requireRemoteActor() so it works with Activity session auth as well as Clerk web auth.
 * Persists into the shared bug_reports table with compact zero-storage diagnostics and records remote_bug_reported.
 */
export async function POST(request: Request, context: RemoteRouteContext) {
  const actor = await requireRemoteActor();
  if (!actor.ok) return actor.response;
  try {
    const { slug } = await context.params;
    const access = actor.remote.connectionAccess(slug, actor.guildId, actor.userId);
    const body = await readSmallJsonObject(request, MAX_BODY_BYTES);
    remoteAssert(body && Object.keys(body).every(key => (ALLOWED_KEYS as readonly string[]).includes(key)), "Invalid JSON object or unexpected fields");

    remoteAssert(typeof body.summary === "string", "Enter a short summary of the bug");
    const summary = body.summary.trim();
    remoteAssert(summary.length >= 1, "Enter a short summary of the bug");
    remoteAssert(summary.length <= SUMMARY_MAX, `The summary can have ${SUMMARY_MAX} characters at most`);

    remoteAssert(body.details === undefined || body.details === null || typeof body.details === "string", "Invalid details");
    const detailsRaw = typeof body.details === "string" ? body.details.trim() : "";
    remoteAssert(detailsRaw.length <= DETAILS_MAX, `Details can have ${DETAILS_MAX} characters at most`);
    const details = detailsRaw.length > 0 ? detailsRaw : null;

    remoteAssert(body.category === undefined || body.category === null || typeof body.category === "string", "Invalid category");
    const categoryRaw = typeof body.category === "string" ? body.category.trim().slice(0, CATEGORY_MAX) : "";
    const category = categoryRaw.length > 0 ? categoryRaw : null;

    const db = getDb();
    const player = createPlayerService(db).findOrCreate(actor.guildId, actor.userId, actor.displayName);
    const reports = createBugReportService(db);
    const now = Date.now();
    const source: "web" | "discord_activity" = actor.source === "discord_activity" ? "discord_activity" : "web";
    const path = source === "discord_activity" ? `/discord/remote/${access.slug}` : `/duels/remote/${access.slug}`;
    const diagnosticsJson = serializeRemoteDiagnostics(body.diagnostics);
    const contextJson = JSON.stringify({
      source,
      slug: access.slug,
      ...(category ? { category } : {}),
      spectator: access.seat === null,
      userAgent: request.headers.get("user-agent")?.slice(0, 300) ?? null,
    });

    const id = db.transaction(() => {
      reports.assertWithinLimit(actor.guildId, player.id, { now });
      const userRow = db.prepare("select id, username, email from users where id = ?").get(actor.userId) as
        | { id: number; username: string; email: string | null }
        | undefined;
      const submitterJson = JSON.stringify(
        userRow
          ? { userId: userRow.id, username: userRow.username, email: userRow.email ?? null }
          : { userId: actor.userId, username: actor.displayName, email: null },
      );
      const publicId = randomBytes(9).toString("base64url");
      const info = db.prepare(`
        insert into bug_reports (guild_id, player_id, created_at, path, duel_slug, description, expected, context_json, duplicate_of, submitter_json, diagnostics_json, public_id, submission_key)
        values (?, ?, ?, ?, null, ?, ?, ?, null, ?, ?, ?, null)
      `).run(
        actor.guildId,
        player.id,
        new Date(now).toISOString(),
        path,
        summary,
        details,
        contextJson,
        submitterJson,
        diagnosticsJson,
        publicId,
      );
      recordProductEvent(db, "remote_bug_reported", actor.userId, { slug: access.slug, source });
      return Number(info.lastInsertRowid);
    }).immediate();

    return remoteJson({ ok: true, id });
  } catch (error) {
    if (error instanceof BugReportServiceError) {
      const response = remoteJson({ error: error.message }, error.status);
      if (error.retryAfterSeconds) response.headers.set("Retry-After", String(error.retryAfterSeconds));
      return response;
    }
    return remoteError(error);
  }
}
