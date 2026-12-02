import { remoteError, remoteJson, remoteRoomForViewer, requireRemoteActor, type RemoteRouteContext } from "@/lib/remote-duels";
import { remoteAssert } from "@yugidraft/shared/remote";
export const runtime = "nodejs";
export async function GET(request: Request, context: RemoteRouteContext) {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  try {
    const { slug } = await context.params;
    const raw = new URL(request.url).searchParams.get("afterSeq");
    remoteAssert(raw === null || /^(0|[1-9]\d*)$/.test(raw), "Invalid event cursor");
    // A website session at a DuelCam voice-channel table: its Activity check-ins stop counting (no stale seat release).
    if (actor.source !== "discord_activity") actor.remote.seenFromWebsite(slug, actor.guildId, actor.userId);
    return remoteJson(remoteRoomForViewer(actor.remote.get(slug, actor.guildId, actor.userId, raw === null ? undefined : Number(raw)), actor.userId));
  } catch (error) { return remoteError(error); }
}
