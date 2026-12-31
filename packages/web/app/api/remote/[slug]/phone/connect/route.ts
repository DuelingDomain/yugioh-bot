import { remoteBody, remoteDuelsEnabled, remoteError, remoteJson, type RemoteRouteContext } from "@/lib/remote-duels";
import { remoteAssert } from "@yugidraft/shared/remote";
import { companionSeat, connectPhone, limitPhoneAttempts, previewPair } from "@/lib/remote/phone-server";
import { getDb } from "@/lib/db";
import { BROWSERS, CAM_STATES, isOneOf, TIP_REPLIES } from "@/lib/remote/setup-help";
import { askHelp, ownHelp, replyTip, reportCam, setupTable } from "@/lib/remote/setup-help-server";
export const runtime = "nodejs";
/**
 * The webcam page tells the table where its player is (closed lists only), and reads the help on it. Its token names the
 * player and the seat; the body cannot. `ask` asks the others for help; `reply` answers the tip that `of` names.
 */
function setupReport(slug: string, body: Record<string, unknown>) {
  const { report, cam, browser, ask, reply, of } = body;
  remoteAssert(Object.keys(body).every(name => ["report", "cam", "browser", "ask", "reply", "of"].includes(name))
    && isOneOf(CAM_STATES, cam) && isOneOf(BROWSERS, browser)
    && (ask === undefined || typeof ask === "boolean") && (reply === undefined || isOneOf(TIP_REPLIES, reply)) && (reply === undefined ? of === undefined : Number.isSafeInteger(of)), "Invalid setup report");
  const me = companionSeat(slug, report);
  const table = setupTable(slug, me.guildId);
  const seat = table?.seats.find(item => item.userId === me.userId && item.seat === me.seat);
  if (!table || !seat || seat.ready || table.solo || table.status !== "lobby") return { asked: false, tip: null, others: false };
  reportCam(slug, me, { state: cam, browser, pairId: me.pairId });
  if (ask !== undefined) askHelp(slug, me, ask);
  // An answer to a tip that is gone changes nothing: this response carries the present tip.
  if (reply !== undefined) replyTip(slug, me, of as number, reply);
  const help = ownHelp(slug, me, table.seats);
  // The helper's table name, which the player already sees at the table. Read only when there is a tip to show.
  const from = help.tip ? (getDb().prepare("select s.display_name as name from remote_seats s join remote_tables t on t.id=s.table_id where t.slug=? and s.user_id=?")
    .get(slug, help.tip.fromUserId) as { name: string } | undefined)?.name ?? "A player" : "";
  return { asked: help.asked, tip: help.tip ? { ref: help.tip.ref, id: help.tip.id, from, at: help.tip.at } : null, others: table.seats.length > 1 };
}
export async function POST(request:Request,context:RemoteRouteContext) {
  if (!remoteDuelsEnabled()) return remoteJson({error:"Not found"},404);
  try {
    const {slug} = await context.params;
    const body = await remoteBody(request,["pair","code","device","preview","credential","report","cam","browser","ask","reply","of"]);
    if (body.report !== undefined) return remoteJson(setupReport(slug, body));
    remoteAssert(["cam","browser","ask","reply","of"].every(name => body[name] === undefined), "Invalid JSON object or unexpected fields");
    // Before a camera link is used: whose seat and which table (the page asks for one Start click). Not a redemption.
    if (body.preview !== undefined) { limitPhoneAttempts(request,slug); return remoteJson(previewPair(slug,body.preview,body.credential)); }
    remoteAssert(body.credential === undefined, "Unexpected credential",400);
    remoteAssert(Object.keys(body).length === 1 && Object.values(body).every(value => typeof value === "string" && value.length>0 && value.length<=4096), "Choose one pairing credential",400);
    if (!body.device) limitPhoneAttempts(request,slug);
    const connected = await connectPhone(slug,body);
    return connected ? remoteJson(connected) : remoteJson({error:"Not found"},404);
  } catch(e) { return remoteError(e); }
}
