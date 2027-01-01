import { remoteBody, remoteError, remoteJson, requireRemoteActor, type RemoteRouteContext } from "@/lib/remote-duels";
import { confirmRemoval } from "@/lib/remote/phone-server";
export const runtime = "nodejs";
/**
 * Try again for this table's cameras that are already removed and not confirmed. It revokes nothing. Its own route, not a
 * DELETE of /phone: an older server answers 404 here and never takes it for "revoke the current camera".
 */
export async function POST(request:Request,context:RemoteRouteContext) {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  try {
    await remoteBody(request,[]);
    const { slug } = await context.params; actor.remote.get(slug,actor.guildId,actor.userId);
    await confirmRemoval(actor.userId,slug);
    return remoteJson({ok:true});
  } catch(e) { return remoteError(e); }
}
