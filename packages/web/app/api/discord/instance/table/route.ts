import { remoteAssert, type RemoteRoom } from "@yugidraft/shared/remote";
import { getDb } from "@/lib/db";
import { isDiscordActivityEnabled } from "@/lib/discord-activity-token";
import { notifyRemoteChange, remoteBody, remoteError, remoteJson, remoteRoomForViewer, remoteSeatCount, requireRemoteActor } from "@/lib/remote-duels";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The host of a DuelCam voice-channel table changes, in the lobby, its number of seats (`seatCount`, 2 to 4) or who may watch
 * (`visibility`: public = anyone with the link and the voice channel; private = the people of the voice channel and players
 * with the code). Body `{ slug, seatCount? , visibility? }`. Only a table bound to an Activity instance: a website table keeps
 * what it was made with. Activity sessions only; 404 unless DISCORD_ACTIVITY_ENABLED=1.
 */
export async function POST(request: Request) {
  if (!isDiscordActivityEnabled()) return remoteJson({ error: "Not found" }, 404);
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  if (actor.source !== "discord_activity") return remoteJson({ error: "Not found" }, 404);
  try {
    const body = await remoteBody(request, ["slug", "seatCount", "visibility"]);
    const slug = body.slug;
    remoteAssert(typeof slug === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(slug), "Invalid table");
    remoteAssert((body.seatCount === undefined) !== (body.visibility === undefined), "Change one setting at a time");
    remoteAssert(getDb().prepare("select 1 from remote_tables where slug=? and guild_id=? and discord_instance_id is not null").get(slug, actor.guildId),
      "Remote table not found", 404, "REMOTE_NOT_FOUND");
    let room: RemoteRoom;
    if (body.seatCount !== undefined) room = actor.remote.resizeLobby(slug, actor.guildId, actor.userId, remoteSeatCount(body.seatCount));
    else {
      remoteAssert(body.visibility === "public" || body.visibility === "private", "Invalid visibility");
      room = actor.remote.setVisibility(slug, actor.guildId, actor.userId, body.visibility);
    }
    await notifyRemoteChange(room.slug, actor.guildId);
    return remoteJson(remoteRoomForViewer(room, actor.userId));
  } catch (error) { return remoteError(error); }
}
