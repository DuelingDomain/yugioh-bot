import { recordPresence } from "@yugidraft/shared/presence";
import { remoteAssert } from "@yugidraft/shared/remote";
import { getDb } from "@/lib/db";
import { remoteError, remoteJson, remoteRoomForViewer, requireRemoteActor, type RemoteRouteContext } from "@/lib/remote-duels";
import { lobbyPolled } from "@/lib/remote/lobby-presence";
export const runtime = "nodejs";
export async function GET(request: Request, context: RemoteRouteContext) {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  try {
    const { slug } = await context.params;
    const raw = new URL(request.url).searchParams.get("afterSeq");
    remoteAssert(raw === null || /^(0|[1-9]\d*)$/.test(raw), "Invalid event cursor");
    // An Activity read tells a remembered camera PC which table to follow. A website read ends that: the table's Activity
    // check-ins stop counting (no stale seat release, and a remembered PC never takes a website table).
    if (actor.source === "discord_activity") {
      actor.remote.seenFromActivity(slug, actor.guildId, actor.userId);
      recordPresence(getDb(), actor.userId, "/discord/remote/[slug]");
    } else actor.remote.seenFromWebsite(slug, actor.guildId, actor.userId);
    await lobbyPolled(actor.remote, slug, actor.guildId, actor.userId);
    return remoteJson(remoteRoomForViewer(actor.remote.get(slug, actor.guildId, actor.userId, raw === null ? undefined : Number(raw)), actor.userId));
  } catch (error) { return remoteError(error); }
}
