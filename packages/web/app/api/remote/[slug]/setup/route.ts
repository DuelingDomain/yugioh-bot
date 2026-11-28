import { remoteBody, remoteError, remoteJson, requireRemoteActor, type RemoteRouteContext } from "@/lib/remote-duels";
import { setSetupStep, setupSteps } from "@/lib/remote/setup-steps";
export const runtime = "nodejs";
// Display only: a player's lobby setup step, so the other seats can show "2/3". No game event, no broadcast.
export async function GET(_request: Request, context: RemoteRouteContext) {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  try {
    const { slug } = await context.params;
    return remoteJson({ steps: setupSteps(actor.remote.get(slug, actor.guildId, actor.userId)) });
  } catch (error) { return remoteError(error); }
}
export async function POST(request: Request, context: RemoteRouteContext) {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  try {
    const { slug } = await context.params;
    const body = await remoteBody(request, ["step"]);
    const room = actor.remote.get(slug, actor.guildId, actor.userId);
    if (room.mySeat >= 0 && room.seats.some(seat => seat.seat === room.mySeat && seat.userId === actor.userId)) setSetupStep(room, actor.userId, body.step);
    return remoteJson({ ok: true });
  } catch (error) { return remoteError(error); }
}
