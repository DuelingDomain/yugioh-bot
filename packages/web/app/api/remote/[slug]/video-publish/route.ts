import { createRemoteVideoPublishToken, REMOTE_VIDEO_PUBLISH_TTL_MS } from "@yugidraft/shared/ws";
import { remoteAssert } from "@yugidraft/shared/remote";
import { remoteError, remoteJson, requireRemoteActor, type RemoteRouteContext } from "@/lib/remote-duels";
export const runtime = "nodejs";
/** A short token for the table link of the signed-in player's own seat (`/remote-video`, role `table`). Nothing in the request picks a seat. */
export async function GET(request: Request, context: RemoteRouteContext) {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  try {
    remoteAssert(new URL(request.url).searchParams.size === 0, "Connection identity cannot be changed");
    const { slug } = await context.params;
    const access = actor.remote.connectionAccess(slug, actor.guildId, actor.userId);
    remoteAssert(access.seat !== null, "Spectators have no camera", 403, "SPECTATOR_READ_ONLY");
    remoteAssert(access.status !== "ended", "Table has ended", 409, "TABLE_ENDED");
    const secret = process.env.WS_INTERNAL_SECRET;
    if (!secret) return remoteJson({ error: "Realtime is unavailable", code: "REALTIME_UNAVAILABLE" }, 503);
    const expiresAt = Date.now() + REMOTE_VIDEO_PUBLISH_TTL_MS;
    const token = createRemoteVideoPublishToken({ slug: access.slug, guildId: actor.guildId, userId: actor.userId, seat: access.seat, expiresAt }, secret);
    return remoteJson({ token, seat: access.seat, expiresAt });
  } catch (error) { return remoteError(error); }
}
