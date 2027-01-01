import { remoteBody, remoteError, remoteJson, requireRemoteActor, type RemoteRouteContext } from "@/lib/remote-duels";
import { remoteAssert } from "@yugidraft/shared/remote";
import { phoneCameraAllowed } from "@yugidraft/shared/access/owner-access";
import { cameraSeats, cameraStates } from "@/lib/remote/camera-gate";
import { setupViews } from "@/lib/remote/setup-help-server";
import { issuePhone, phoneRoster, phoneWaitingAt, removePhones, unremovedPhones, confirmRemoval, cameraModes, setCameraMode, startCleanup, cameraDevicesEnabled, type PairKind } from "@/lib/remote/phone-server";
export const runtime = "nodejs";
async function handle(method:string, context:RemoteRouteContext, kind:PairKind = "phone", confirmOnly = false) {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  try {
    const { slug } = await context.params; const room = actor.remote.get(slug,actor.guildId,actor.userId);
    startCleanup(slug);
    // Revoke works after the match too: it stops the phone from following to the next table.
    remoteAssert(method === "DELETE" || room.status !== "ended", "Table has ended",409);
    if(method === "POST") return remoteJson(await issuePhone(room,actor.userId,{kind,allowDesktop:actor.source === "discord_activity"}),201);
    if(method === "DELETE") { await (confirmOnly ? confirmRemoval(actor.userId) : removePhones(slug,actor.userId)); return remoteJson({ok:true}); }
    const phones = phoneRoster(room);
    // The setup status of each seat, for seated players; spectators read a shorter form from /cameras.
    const help = room.mySeat >= 0 ? setupViews(slug, room.status, room.seats.flatMap(s => s.userId === null ? [] : [{seat:s.seat,userId:s.userId,ready:s.ready,bot:s.bot}]),
      new Map(phones.map(p => [p.seat, p.id])), cameraStates(slug, cameraSeats(slug, actor.guildId)).off) : [];
    const phoneBack = room.status === "lobby" && room.mySeat >= 0 && !phones.some(p => p.seat === room.mySeat) ? phoneWaitingAt(slug, actor.userId) : null;
    const unremoved = room.mySeat >= 0 ? unremovedPhones(actor.userId, room.mySeat) : [];
    return remoteJson({phones,...(unremoved.length ? {unremoved} : {}),modes:cameraModes(room),help,phoneCameraAllowed:room.mySeat >= 0 && phoneCameraAllowed(actor.userId),...(phoneBack ? {phoneBack} : {})});
  } catch(e) { return remoteError(e); }
}
export const GET = (_request:Request,ctx:RemoteRouteContext) => handle("GET",ctx);
export async function POST(request:Request,ctx:RemoteRouteContext) {
  // Strict small bodies; no client may select a different user or seat. `kind: "desktop"` is the DuelCam webcam companion link.
  let kind: PairKind = "phone";
  try {
    const body = await remoteBody(request,["kind"]);
    remoteAssert(body.kind === undefined || body.kind === "phone" || (body.kind === "desktop" && cameraDevicesEnabled()), "Invalid camera kind");
    if (body.kind === "desktop") kind = "desktop";
  } catch(e) { return remoteError(e); }
  return handle("POST",ctx,kind);
}
// `?pending=1`: only ask again about cameras that are already removed and not confirmed.
export const DELETE = (request:Request,ctx:RemoteRouteContext) => handle("DELETE",ctx,"phone",new URL(request.url).searchParams.has("pending"));

export async function PATCH(request:Request,context:RemoteRouteContext) {
  const actor=await requireRemoteActor();if(!actor.ok)return actor.response;
  try {
    const {slug}=await context.params;const room=actor.remote.get(slug,actor.guildId,actor.userId);
    const body=await remoteBody(request,["mode"]);await setCameraMode(room,actor.userId,body.mode);return remoteJson({ok:true});
  }catch(e){return remoteError(e);}
}
