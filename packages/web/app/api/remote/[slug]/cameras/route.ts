import { manualSeats, notifyRemoteChange, remoteBody, remoteError, remoteJson, remoteTabId, requireRemoteActor, type RemoteRouteContext } from "@/lib/remote-duels";
import { cameraSeats, cameraStates, lostCameras, reportCamera } from "@/lib/remote/camera-gate";
import { lobbyPolled } from "@/lib/remote/lobby-presence";
import { cameraFault, setupTable, setupViews } from "@/lib/remote/setup-help-server";
import { phoneRoster } from "@/lib/remote/phone-server";
import { remoteAssert, type RemoteRoom } from "@yugidraft/shared/remote";
export const runtime = "nodejs";

/** Seat numbers and the closed setup lists only; no video, device or pairing data. */
async function lobbyCameras(slug: string, guildId: string) {
  const states = cameraStates(slug, cameraSeats(slug, guildId));
  const table = setupTable(slug, guildId);
  // The readers use only the slug and the seats.
  const pairs = new Map(phoneRoster({ slug, seats: table?.seats ?? [] } as unknown as RemoteRoom).filter(item => item.kind === "desktop").map(item => [item.seat, item.id]));
  return {
    manual: await manualSeats(slug, guildId),
    ...states,
    setup: setupViews(slug, table?.status ?? "ended", table?.seats ?? [], pairs, states.off).map(({ seat, step, problem, long, minutes }) => ({ seat, step, problem, long, minutes })),
  };
}

/**
 * Lobby camera state of each seat, for everybody at the table: `manual` (plays without a camera), `live` (the player's
 * browser shows the camera picture now), `off` (it did, and stopped) and `setup` (the setup step and problem).
 */
export async function GET(_request: Request, context: RemoteRouteContext) {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  try {
    const { slug } = await context.params;
    // Seated players and live spectator slots only.
    actor.remote.connectionAccess(slug, actor.guildId, actor.userId);
    await lobbyPolled(actor.remote, slug, actor.guildId, actor.userId);
    return remoteJson(await lobbyCameras(slug, actor.guildId));
  } catch (error) { return remoteError(error); }
}

/**
 * A seated player's heartbeat: `{live}` says whether this browser shows the player's camera picture (`tab` names the page,
 * `hidden` says it is in the background, where its timers can be slow). A webcam page that reported a fault overrules it.
 * A ready player whose camera stays gone past the grace becomes not ready. The answer is the same as GET.
 */
export async function POST(request: Request, context: RemoteRouteContext) {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  try {
    const { slug } = await context.params;
    const body = await remoteBody(request, ["live", "tab", "hidden"]);
    remoteAssert(typeof body.live === "boolean" && (body.hidden === undefined || typeof body.hidden === "boolean"), "Invalid camera state");
    remoteAssert(setupTable(slug, actor.guildId)?.seats.some(seat => seat.userId === actor.userId), "Remote table not found", 404, "REMOTE_NOT_FOUND");
    reportCamera(slug, actor.userId, body.live && !cameraFault(slug, actor.userId), { tab: remoteTabId(body.tab), hidden: body.hidden === true });
    await lobbyPolled(actor.remote, slug, actor.guildId, actor.userId);
    const lost = lostCameras(slug, cameraSeats(slug, actor.guildId), await manualSeats(slug, actor.guildId));
    for (const seat of lost) actor.remote.ready(slug, actor.guildId, seat.userId, false);
    if (lost.length) await notifyRemoteChange(slug, actor.guildId);
    return remoteJson(await lobbyCameras(slug, actor.guildId));
  } catch (error) { return remoteError(error); }
}
