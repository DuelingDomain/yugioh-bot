import { manualSeats, notifyRemoteChange, remoteBody, remoteError, remoteJson, remoteTabId, requireRemoteActor, type RemoteRouteContext } from "@/lib/remote-duels";
import { cameraSeats, cameraStates, lostCameras, reportCamera } from "@/lib/remote/camera-gate";
import { seatOfUser, setupSteps } from "@/lib/remote/setup-steps";
import { getDb } from "@/lib/db";
import { remoteAssert, type RemoteRoom } from "@yugidraft/shared/remote";
export const runtime = "nodejs";

/** Seat numbers only; no video, device or pairing data. */
async function lobbyCameras(slug: string, guildId: string) {
  const seats = getDb().prepare("select s.seat,s.user_id as userId from remote_seats s join remote_tables t on t.id=s.table_id where t.slug=? and t.guild_id=? and s.user_id is not null order by s.seat")
    .all(slug, guildId) as { seat: number; userId: number }[];
  return {
    on: setupSteps({ slug, seats } as unknown as RemoteRoom).filter(item => item.step >= 2).map(item => item.seat),
    manual: await manualSeats(slug, guildId),
    ...cameraStates(slug, cameraSeats(slug, guildId)),
  };
}

/**
 * Lobby camera state of each seat: `on` (past the camera step of the lobby checklist), `manual` (plays without a camera),
 * `live` (the player's browser shows the camera picture now) and `off` (it did, and stopped).
 */
export async function GET(_request: Request, context: RemoteRouteContext) {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  try {
    const { slug } = await context.params;
    // Seated players and live spectator slots only.
    actor.remote.connectionAccess(slug, actor.guildId, actor.userId);
    return remoteJson(await lobbyCameras(slug, actor.guildId));
  } catch (error) { return remoteError(error); }
}

/**
 * A seated player's heartbeat: `{live}` says whether this browser shows the player's camera picture (`tab` names the page,
 * `hidden` says it is in the background, where its timers can be slow). A ready player whose
 * camera stays gone past the grace becomes not ready. The answer is the same as GET.
 */
export async function POST(request: Request, context: RemoteRouteContext) {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  try {
    const { slug } = await context.params;
    const body = await remoteBody(request, ["live", "tab", "hidden"]);
    remoteAssert(typeof body.live === "boolean" && (body.hidden === undefined || typeof body.hidden === "boolean"), "Invalid camera state");
    remoteAssert(seatOfUser(slug, actor.guildId, actor.userId) >= 0, "Remote table not found", 404, "REMOTE_NOT_FOUND");
    reportCamera(slug, actor.userId, body.live, { tab: remoteTabId(body.tab), hidden: body.hidden === true });
    const lost = lostCameras(slug, cameraSeats(slug, actor.guildId), await manualSeats(slug, actor.guildId));
    for (const seat of lost) actor.remote.ready(slug, actor.guildId, seat.userId, false);
    if (lost.length) await notifyRemoteChange(slug, actor.guildId);
    return remoteJson(await lobbyCameras(slug, actor.guildId));
  } catch (error) { return remoteError(error); }
}
