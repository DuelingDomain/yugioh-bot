import { remoteAssert } from "@yugidraft/shared/remote";
import { remoteBody, remoteError, remoteJson, requireRemoteActor, type RemoteRouteContext } from "@/lib/remote-duels";
import { isOneOf, SETUP_PROBLEMS, SETUP_STEPS } from "@/lib/remote/setup-help";
import { reportLobby, setupTable } from "@/lib/remote/setup-help-server";
import { seatOfUser, setSetupStep } from "@/lib/remote/setup-steps-server";
export const runtime = "nodejs";
// Display only: a player's lobby setup, so the other seats and spectators can see it. No game event, no broadcast.
// The seated players read it from the phone roster poll (GET /api/remote/[slug]/phone).
// `{step}` is the short 1 to 3 step of the website checklist. `{at, problem}` is the step and problem the table reads.
// The writer's seat comes from the session, never from the body.
export async function POST(request: Request, context: RemoteRouteContext) {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  try {
    const { slug } = await context.params;
    const body = await remoteBody(request, ["step", "at", "problem"]);
    if (body.step !== undefined) {
      remoteAssert(Object.keys(body).length === 1, "Invalid setup step");
      const seat = seatOfUser(slug, actor.guildId, actor.userId);
      if (seat >= 0) setSetupStep(slug, seat, actor.userId, body.step);
      return remoteJson({ ok: true });
    }
    const problem = body.problem ?? null;
    remoteAssert(isOneOf(SETUP_STEPS, body.at) && (problem === null || isOneOf(SETUP_PROBLEMS, problem)), "Invalid setup step");
    const table = setupTable(slug, actor.guildId);
    const me = table?.seats.find(seat => seat.userId === actor.userId);
    remoteAssert(table && me, "Take a seat at this table first.", 403, "SETUP_NOT_SEATED");
    remoteAssert(table.status === "lobby" && !table.solo, "The setup of this table is over.", 409, "SETUP_OVER");
    // A Ready player has no setup state.
    if (!me.ready) reportLobby(slug, me, { step: body.at, problem });
    return remoteJson({ ok: true });
  } catch (error) { return remoteError(error); }
}
