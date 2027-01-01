import { remoteBody, remoteDuelsEnabled, remoteError, remoteJson, type RemoteRouteContext } from "@/lib/remote-duels";
import { remoteAssert } from "@yugidraft/shared/remote";
import { companionSeat, connectPhone, followPhonePair, limitPhoneAttempts, previewPair } from "@/lib/remote/phone-server";
import { BROWSERS, CAM_STATES, cameraFailed, isOneOf } from "@/lib/remote/setup-help";
import { cameraLost } from "@/lib/remote/camera-gate";
import { reportCam, setupTable } from "@/lib/remote/setup-help-server";
export const runtime = "nodejs";
/** A camera page (webcam companion or phone) tells the table where its player is (closed lists only). Its token names the player and the seat; the body cannot. */
function setupReport(slug: string, body: Record<string, unknown>) {
  const { report, cam, browser, tab } = body;
  remoteAssert(Object.keys(body).every(name => ["report", "cam", "browser", "tab"].includes(name)) && isOneOf(CAM_STATES, cam) && isOneOf(BROWSERS, browser)
    && Number.isSafeInteger(tab) && (tab as number) > 0, "Invalid setup report");
  const me = companionSeat(slug, report);
  const table = setupTable(slug, me.guildId);
  const seat = table?.seats.find(item => item.userId === me.userId && item.seat === me.seat);
  if (table && seat && !table.solo && table.status === "lobby") {
    // A page without a picture counts for the camera gate at once. A Ready player has no setup state, except that the page closed.
    const counted = (!seat.ready || cam === "closed") && reportCam(slug, me, { state: cam, browser, pairId: me.pairId, tab: tab as number });
    if (cameraFailed(cam) && (counted || seat.ready)) cameraLost(slug, me.userId);
  }
  return { ok: true };
}
export async function POST(request:Request,context:RemoteRouteContext) {
  if (!remoteDuelsEnabled()) return remoteJson({error:"Not found"},404);
  try {
    const {slug} = await context.params;
    // A header, not a body field: an older server ignores it.
    const phonePage = request.headers.get("x-camera-page") === "phone";
    const body = await remoteBody(request,["pair","code","device","follow","preview","credential","report","cam","browser","tab"]);
    if (body.report !== undefined) return remoteJson(setupReport(slug, body));
    remoteAssert(body.cam === undefined && body.browser === undefined && body.tab === undefined, "Invalid JSON object or unexpected fields");
    // A phone after a match: a link to the rematch or lobby table, or "idle". Its proof is the old table's device token.
    if (body.follow !== undefined) {
      remoteAssert(Object.keys(body).length === 1 && typeof body.follow === "string" && body.follow.length>0 && body.follow.length<=4096, "Choose one pairing credential",400);
      const next = await followPhonePair(slug, body.follow);
      return next ? remoteJson(next) : remoteJson({error:"Not found"},404);
    }
    // Before a camera link is used: whose seat and which table (the page asks for one Start click). Not a redemption.
    if (body.preview !== undefined) { limitPhoneAttempts(request,slug); return remoteJson(previewPair(slug,body.preview,body.credential,phonePage)); }
    remoteAssert(body.credential === undefined, "Unexpected credential",400);
    remoteAssert(Object.keys(body).length === 1 && Object.values(body).every(value => typeof value === "string" && value.length>0 && value.length<=4096), "Choose one pairing credential",400);
    if (!body.device) limitPhoneAttempts(request,slug);
    const connected = await connectPhone(slug,body,phonePage);
    return connected ? remoteJson(connected) : remoteJson({error:"Not found"},404);
  } catch(e) { return remoteError(e); }
}
