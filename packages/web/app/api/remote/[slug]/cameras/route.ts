import type { RemoteRoom } from "@yugidraft/shared/remote";
import { getDb } from "@/lib/db";
import { remoteError, remoteJson, requireRemoteActor, type RemoteRouteContext } from "@/lib/remote-duels";
import { cameraModes, phoneRoster } from "@/lib/remote/phone-server";
import { setupViews } from "@/lib/remote/setup-help-server";
import { setupSteps } from "@/lib/remote/setup-steps";
export const runtime = "nodejs";
/**
 * Lobby camera state of each seat, for the people who watch: `on` (past the camera step of the lobby checklist),
 * `manual` (plays without a camera) and `setup` (the DuelCam setup step and problem, closed lists). No video, device or pairing data.
 */
export async function GET(_request: Request, context: RemoteRouteContext) {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  try {
    const { slug } = await context.params;
    // Seated players and live spectator slots only.
    actor.remote.connectionAccess(slug, actor.guildId, actor.userId);
    const rows = getDb().prepare("select t.status,s.seat,s.user_id as userId,s.ready from remote_seats s join remote_tables t on t.id=s.table_id where t.slug=? and t.guild_id=? and s.user_id is not null order by s.seat")
      .all(slug, actor.guildId) as { status: string; seat: number; userId: number; ready: number }[];
    const seats = rows.map(row => ({ seat: row.seat, userId: row.userId, ready: !!row.ready }));
    // The readers use only the slug and the seats.
    const room = { slug, seats } as unknown as RemoteRoom;
    const pairs = new Map(phoneRoster(room).filter(item => item.kind === "desktop").map(item => [item.seat, item.id]));
    return remoteJson({
      on: setupSteps(room).filter(item => item.step >= 2).map(item => item.seat),
      manual: cameraModes(room).filter(item => item.mode === "manual").map(item => item.seat),
      // The setup step and problem of each seat. No help requests or tips: those stay between the players.
      setup: setupViews(slug, rows[0]?.status ?? "ended", seats, pairs, actor.userId).map(({ seat, step, problem, since }) => ({ seat, step, problem, since })),
    });
  } catch (error) { return remoteError(error); }
}
