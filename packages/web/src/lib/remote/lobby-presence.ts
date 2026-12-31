import { REMOTE_SPECTATOR_SLOT_MS, type createRemoteDuelService } from "@yugidraft/shared/services";
import { log } from "@yugidraft/shared/observability";
import { getDb } from "@/lib/db";
import { forgetCamera } from "./camera-gate";

/**
 * Who of a not-started voice-channel lobby is still here (docs/remote-duels/contract.md, Spectators). Each seated player's
 * lobby poll is noted, and the poll of anybody else at the table frees a seat that was silent for too long. So a closed
 * Discord frees its seat without any Discord check. The times are in the memory of the one web process: after a restart
 * every seat starts again.
 */
/** A hidden page's timers can be slowed to once a minute, so an open one always passes. */
export const LOBBY_ABSENT_MS = REMOTE_SPECTATOR_SLOT_MS;
const key = Symbol.for("yugidraft.remote-lobby-presence");
const store = () => {
  const root = globalThis as typeof globalThis & { [key]?: Map<string, Map<number, number>> };
  return root[key] ??= new Map<string, Map<number, number>>();
};

/** A person who takes or gives up a seat starts again. */
export function forgetLobbyPresence(slug: string, userId: number): void { store().get(slug)?.delete(userId); }

/** Call on a lobby poll. It does nothing for a person with no seat and no spectator slot at this table. */
export async function lobbyPolled(remote: ReturnType<typeof createRemoteDuelService>, slug: string, guildId: string, userId: number, now = Date.now()): Promise<void> {
  const rows = getDb().prepare(`select t.status, t.discord_instance_id as instance, s.user_id as userId,
      exists(select 1 from remote_spectators w where w.table_id=t.id and w.user_id=? and w.last_seen_at>?) as watching
    from remote_tables t left join remote_seats s on s.table_id=t.id where t.slug=? and t.guild_id=?`)
    .all(userId, now - REMOTE_SPECTATOR_SLOT_MS, slug, guildId) as { status: string; instance: string | null; userId: number | null; watching: number }[];
  if (rows[0]?.status !== "lobby" || rows[0].instance === null) { store().delete(slug); return; }
  const seated = rows.flatMap(row => row.userId === null ? [] : [row.userId]);
  if (!seated.includes(userId) && !rows[0].watching) return;
  const seen = store().get(slug) ?? new Map<number, number>();
  store().set(slug, seen);
  for (const id of seen.keys()) if (!seated.includes(id)) seen.delete(id);
  if (seated.includes(userId)) seen.set(userId, now);
  const absent = seated.filter(id => {
    const at = seen.get(id);
    if (at === undefined) seen.set(id, now);
    return id !== userId && at !== undefined && now - at > LOBBY_ABSENT_MS;
  });
  if (!absent.length) return;
  const freed = remote.freeAbsentSeats(slug, guildId, absent, now);
  if (!freed.length) return;
  for (const id of freed) { forgetCamera(slug, id); seen.delete(id); }
  const { cleanupPhones } = await import("./phone-server");
  await cleanupPhones(slug).catch(() => log("warn", "Phone participant cleanup pending", { slug }));
  // Loaded here: remote-duels imports this module.
  const { notifyRemoteChange } = await import("@/lib/remote-duels");
  await notifyRemoteChange(slug, guildId);
}
