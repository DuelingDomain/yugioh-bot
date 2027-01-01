import { remoteAssert } from "@yugidraft/shared/remote";
import { remoteBody, remoteError, remoteJson, requireRemoteActor, type RemoteRouteContext } from "@/lib/remote-duels";
import { isOneOf, SETUP_PROBLEMS, SETUP_STEPS } from "@/lib/remote/setup-help";
import { reportLobby, setupTable } from "@/lib/remote/setup-help-server";
export const runtime = "nodejs";
// Display only: a player's lobby setup, so the other seats and spectators can see it. No game event, no broadcast.
// The seated players read it from the phone roster poll (GET /api/remote/[slug]/phone).
// `{at, problem}` is the step and problem the table reads. The writer's seat comes from the session, never from the body.
export async function POST(request: Request, context: RemoteRouteContext) {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  try {
    const { slug } = await context.params;
    const body = await remoteBody(request, ["at", "problem"]);
    const problem = body.problem ?? null;
    // A page that was open before the release still reports the old Deck step: both setup steps are done there.
    const at = body.at === "deck" ? "ready" : body.at;
    remoteAssert(isOneOf(SETUP_STEPS, at) && (problem === null || isOneOf(SETUP_PROBLEMS, problem)), "Invalid setup step");
    const table = setupTable(slug, actor.guildId);
    const me = table?.seats.find(seat => seat.userId === actor.userId);
    remoteAssert(table && me, "Take a seat at this table first.", 403, "SETUP_NOT_SEATED");
    remoteAssert(table.status === "lobby" && !table.solo, "The setup of this table is over.", 409, "SETUP_OVER");
    // A Ready player has no setup state.
    if (!me.ready) reportLobby(slug, me, { step: at, problem });
    return remoteJson({ ok: true });
  } catch (error) { return remoteError(error); }
}
