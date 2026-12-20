import { createCameraReportService, isCameraReportReason, CAMERA_REPORT_DETAILS_MAX } from "@yugidraft/shared/services";
import { remoteAssert } from "@yugidraft/shared/remote";
import { getDb } from "@/lib/db";
import { readSmallJsonObject } from "@/lib/read-small-body";
import { remoteError, remoteJson, requireRemoteActor, type RemoteRouteContext } from "@/lib/remote-duels";
export const runtime = "nodejs";

const ALLOWED_KEYS = ["seat", "reason", "details", "diagnostics"] as const;
const MAX_BODY_BYTES = 24_576;

/**
 * Report another seat's camera. Seated players and live spectators of this table only (connectionAccess refuses everyone else),
 * for every session source, the Discord Activity included. The browser hides the feed for the reporter at once; this stores the report
 * and queues the admin alert. One report per reporter, table and seat in ten minutes (429 CAMERA_REPORT_RECENT).
 */
export async function POST(request: Request, context: RemoteRouteContext) {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  try {
    const { slug } = await context.params;
    const access = actor.remote.connectionAccess(slug, actor.guildId, actor.userId);
    const body = await readSmallJsonObject(request, MAX_BODY_BYTES);
    remoteAssert(body && Object.keys(body).every(key => (ALLOWED_KEYS as readonly string[]).includes(key)), "Invalid JSON object or unexpected fields");
    remoteAssert(typeof body.seat === "number" && Number.isInteger(body.seat) && body.seat >= 0 && body.seat <= 3, "Invalid seat");
    remoteAssert(body.seat !== access.seat, "You cannot report your own camera", 400, "CAMERA_REPORT_SELF");
    remoteAssert(isCameraReportReason(body.reason), "Choose a reason");
    remoteAssert(body.details === undefined || body.details === null || (typeof body.details === "string" && body.details.length <= CAMERA_REPORT_DETAILS_MAX),
      `The note can have ${CAMERA_REPORT_DETAILS_MAX} characters at most`);
    const result = createCameraReportService(getDb()).report({
      slug: access.slug, guildId: actor.guildId, reporterUserId: actor.userId, targetSeat: body.seat, reason: body.reason,
      details: typeof body.details === "string" ? body.details : null,
      diagnostics: body.diagnostics,
      spectator: access.seat === null,
    });
    return remoteJson({ ok: true, id: result.id });
  } catch (error) { return remoteError(error); }
}
