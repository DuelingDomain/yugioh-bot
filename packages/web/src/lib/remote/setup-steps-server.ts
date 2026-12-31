import { remoteAssert, type RemoteRoom } from "@yugidraft/shared/remote";
import { getDb } from "../db";
import { LOBBY_STEPS } from "./setup-steps";

/**
 * Which lobby setup step each seated player is on, as its number in `LOBBY_STEPS` (the website checklist).
 * Display only: the lobby shows it as "2/3" beside a player's seat. It is kept in memory, never saved, and it is not game state.
 * A client sends its step when it changes and again every 45 s, so an entry that stops coming is dropped.
 * The steps ride in the lobby's existing phone-roster poll (`setupSteps(room)`), so they need no poll of their own.
 */
const TTL_MS = 3 * 60_000;
type Entry = { seat: number; step: number; at: number };
const key = Symbol.for("yugidraft.remote-setup-steps");
const store = () => {
  const root = globalThis as typeof globalThis & { [key]?: Map<string, Entry> };
  return root[key] ??= new Map<string, Entry>();
};
const entryKey = (slug: string, userId: number) => `${slug}:${userId}`;
function prune(map: Map<string, Entry>, now: number) {
  for (const [name, entry] of map) if (now - entry.at > TTL_MS) map.delete(name);
}

/** The seat this player holds at the table, from one small query (not the whole room). -1 when not seated. */
export function seatOfUser(slug: string, guildId: string, userId: number) {
  const row = getDb().prepare("select s.seat from remote_seats s join remote_tables t on t.id=s.table_id where t.slug=? and t.guild_id=? and s.user_id=?")
    .get(slug, guildId, userId) as { seat: number } | undefined;
  return row?.seat ?? -1;
}

export function setSetupStep(slug: string, seat: number, userId: number, step: unknown) {
  remoteAssert(typeof step === "number" && Number.isInteger(step) && step >= 1 && step <= LOBBY_STEPS.length, "Invalid setup step");
  const now = Date.now(), map = store();
  prune(map, now);
  map.set(entryKey(slug, userId), { seat, step: step as number, at: now });
}

/** Steps of the players still seated, so a player who left or changed seat shows nothing. */
export function setupSteps(room: RemoteRoom) {
  const now = Date.now(), map = store();
  prune(map, now);
  return room.seats.flatMap(seat => {
    const entry = seat.userId === null ? undefined : map.get(entryKey(room.slug, seat.userId));
    return entry && entry.seat === seat.seat ? [{ seat: seat.seat, step: entry.step }] : [];
  });
}
