import { remoteBody, remoteError, remoteJson, requireRemoteActor, type RemoteRouteContext } from "@/lib/remote-duels";
import { seatOfUser, setSetupStep } from "@/lib/remote/setup-steps";
export const runtime = "nodejs";
// Display only: a player's lobby setup step, so the other seats can show "2/3". No game event, no broadcast.
// The other seats read the steps from the phone roster poll (GET /api/remote/[slug]/phone).
export async function POST(request: Request, context: RemoteRouteContext) {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  try {
    const { slug } = await context.params;
    const body = await remoteBody(request, ["step"]);
    const seat = seatOfUser(slug, actor.guildId, actor.userId);
    if (seat >= 0) setSetupStep(slug, seat, actor.userId, body.step);
    return remoteJson({ ok: true });
  } catch (error) { return remoteError(error); }
}
