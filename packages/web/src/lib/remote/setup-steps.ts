import { remoteAssert, type RemoteRoom } from "@yugidraft/shared/remote";

/**
 * Which lobby setup step each seated player is on (1 camera, 2 camera check, 3 deck and Ready).
 * Display only: the lobby shows it as "2/3" beside a player's seat. It is kept in memory, never saved, and it is not game state.
 * A client sends its step when it changes and again every minute, so an entry that stops coming is dropped.
 */
const TTL_MS = 3 * 60_000;
type Entry = { seat: number; step: number; at: number };
const key = Symbol.for("yugidraft.remote-setup-steps");
const store = () => {
  const root = globalThis as typeof globalThis & { [key]?: Map<string, Entry> };
  return root[key] ??= new Map<string, Entry>();
};
const entryKey = (slug: string, userId: number) => `${slug}:${userId}`;

export function setSetupStep(room: RemoteRoom, userId: number, step: unknown) {
  remoteAssert(typeof step === "number" && Number.isInteger(step) && step >= 1 && step <= 3, "Invalid setup step");
  const now = Date.now(), map = store();
  for (const [name, entry] of map) if (now - entry.at > TTL_MS) map.delete(name);
  map.set(entryKey(room.slug, userId), { seat: room.mySeat, step: step as number, at: now });
}

/** Steps of the players still seated, so a player who left or changed seat shows nothing. */
export function setupSteps(room: RemoteRoom) {
  const now = Date.now(), map = store();
  return room.seats.flatMap(seat => {
    const entry = seat.userId === null ? undefined : map.get(entryKey(room.slug, seat.userId));
    return entry && entry.seat === seat.seat && now - entry.at <= TTL_MS ? [{ seat: seat.seat, step: entry.step }] : [];
  });
}
