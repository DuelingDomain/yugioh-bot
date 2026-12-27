import type { RemoteRoom } from "@yugidraft/shared/remote";
import { getDb } from "@/lib/db";
import { remoteError, remoteJson, requireRemoteActor, type RemoteRouteContext } from "@/lib/remote-duels";
import { cameraModes } from "@/lib/remote/phone-server";
import { setupSteps } from "@/lib/remote/setup-steps";
export const runtime = "nodejs";
/**
 * Lobby camera state of each seat, for the people who watch: `on` (past the camera step of the lobby checklist) and
 * `manual` (plays without a camera). Seat numbers only; no video, device or pairing data.
 */
export async function GET(_request: Request, context: RemoteRouteContext) {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  try {
    const { slug } = await context.params;
    // Seated players and live spectator slots only.
    actor.remote.connectionAccess(slug, actor.guildId, actor.userId);
    const seats = getDb().prepare("select s.seat,s.user_id as userId from remote_seats s join remote_tables t on t.id=s.table_id where t.slug=? and t.guild_id=? and s.user_id is not null order by s.seat")
      .all(slug, actor.guildId) as { seat: number; userId: number }[];
    // Both readers use only the slug and the seats.
    const room = { slug, seats } as unknown as RemoteRoom;
    return remoteJson({
      on: setupSteps(room).filter(item => item.step >= 2).map(item => item.seat),
      manual: cameraModes(room).filter(item => item.mode === "manual").map(item => item.seat),
    });
  } catch (error) { return remoteError(error); }
}
