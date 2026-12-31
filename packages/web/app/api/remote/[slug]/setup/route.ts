import { remoteAssert } from "@yugidraft/shared/remote";
import { remoteBody, remoteError, remoteJson, requireRemoteActor, type RemoteRouteContext } from "@/lib/remote-duels";
import { isOneOf, SETUP_PROBLEMS, SETUP_STEPS, TIP_IDS, TIP_REPLIES } from "@/lib/remote/setup-help";
import { askHelp, muteHelper, replyTip, reportLobby, sendTip, setupTable } from "@/lib/remote/setup-help-server";
import { seatOfUser, setSetupStep } from "@/lib/remote/setup-steps";
export const runtime = "nodejs";
const ACTIONS = ["at", "ask", "tip", "reply", "mute"] as const;
// Display only: a player's lobby setup, so the other seats can see it and help. No game event, no broadcast.
// The other seats read it from the phone roster poll (GET /api/remote/[slug]/phone).
// `{step}` is the short 1 to 3 step of every lobby. The DuelCam setup help sends exactly one of:
// `{at, problem}` (my step), `{ask}`, `{tip, to}` (a ready-made tip to another seat), `{reply, of}` (`of`: the tip's ref),
// `{mute}` (a seat, or null for all on again).
// The writer's seat comes from the session, never from the body.
export async function POST(request: Request, context: RemoteRouteContext) {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  try {
    const { slug } = await context.params;
    const body = await remoteBody(request, ["step", "at", "problem", "ask", "tip", "to", "reply", "of", "mute"]);
    if (body.step !== undefined) {
      remoteAssert(Object.keys(body).length === 1, "Invalid setup step");
      const seat = seatOfUser(slug, actor.guildId, actor.userId);
      if (seat >= 0) setSetupStep(slug, seat, actor.userId, body.step);
      return remoteJson({ ok: true });
    }
    const action = ACTIONS.filter(name => body[name] !== undefined);
    remoteAssert(action.length === 1 && (body.problem === undefined || action[0] === "at") && (body.to === undefined || action[0] === "tip")
      && (body.of === undefined || action[0] === "reply"), "Invalid setup update");
    const table = setupTable(slug, actor.guildId);
    const me = table?.seats.find(seat => seat.userId === actor.userId);
    remoteAssert(table && me, "Take a seat at this table first.", 403, "SETUP_NOT_SEATED");
    remoteAssert(table.status === "lobby" && !table.solo, "The setup of this table is over.", 409, "SETUP_OVER");
    switch (action[0]) {
      case "at": {
        const problem = body.problem ?? null;
        remoteAssert(isOneOf(SETUP_STEPS, body.at) && (problem === null || isOneOf(SETUP_PROBLEMS, problem)), "Invalid setup step");
        // A Ready player has no setup state.
        if (!me.ready) reportLobby(slug, me, { step: body.at, problem });
        break;
      }
      case "ask":
        remoteAssert(typeof body.ask === "boolean", "Invalid help request");
        askHelp(slug, me, body.ask);
        break;
      case "tip": {
        const to = table.seats.find(seat => seat.seat === body.to);
        remoteAssert(isOneOf(TIP_IDS, body.tip) && to && !to.ready, "Invalid tip");
        sendTip(slug, me, to, body.tip);
        break;
      }
      case "reply":
        remoteAssert(isOneOf(TIP_REPLIES, body.reply) && Number.isSafeInteger(body.of), "Invalid answer");
        remoteAssert(replyTip(slug, me, body.of as number, body.reply), "That tip changed. Read the new one.", 409, "SETUP_TIP_GONE");
        break;
      case "mute": {
        const helper = body.mute === null ? null : table.seats.find(seat => seat.seat === body.mute && seat.userId !== me.userId)?.userId;
        remoteAssert(helper !== undefined, "Invalid seat");
        muteHelper(slug, me, helper);
        break;
      }
    }
    return remoteJson({ ok: true });
  } catch (error) { return remoteError(error); }
}
