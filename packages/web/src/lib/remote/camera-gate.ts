import { remoteAssert } from "@yugidraft/shared/remote";
import { NO_CAMERA_ENABLED } from "@/components/remote/ui/hidden-controls";
import { getDb } from "@/lib/db";
import { isE2EAuthEnabled } from "@/lib/e2e-auth";
import { waitingForCameras } from "./camera-wait";

/**
 * A lobby cannot start a duel while a seated player's camera is not set up (docs/remote-duels/contract.md, Camera gate).
 * The evidence is the seated player's own browser: it says every few seconds that it shows that player's camera picture
 * (its own webcam preview, or the companion's feed as it arrives from table video). Kept in memory in the one web process.
 */
export const CAMERA_GRACE_MS = 10_000;
/** A hidden tab's timers can be slowed to once a minute, so its last "live" counts this long. An explicit "not live" ends it at once. */
export const CAMERA_HIDDEN_GRACE_MS = 90_000;
const FORGET_MS = 10 * 60_000;
/** `tabs`: until when each tab's last "live" report counts. A tab that says "not live" takes its own entry out. */
type Beat = { liveAt?: number; seenAt: number; tabs: Map<string, number> };
const store = globalThis as typeof globalThis & { __remoteCameraBeats?: Map<string, Beat> };
const beats = () => store.__remoteCameraBeats ??= new Map<string, Beat>();
const keyOf = (slug: string, userId: number) => `${slug}:${userId}`;

export function reportCamera(slug: string, userId: number, live: boolean, from: { tab?: string; hidden?: boolean } = {}, now = Date.now()): void {
  const all = beats(), key = keyOf(slug, userId), beat = all.get(key) ?? { seenAt: now, tabs: new Map<string, number>() };
  const tab = from.tab ?? "";
  if (live) { beat.liveAt = now; beat.tabs.set(tab, now + (from.hidden ? CAMERA_HIDDEN_GRACE_MS : CAMERA_GRACE_MS)); }
  else {
    // A tab that counted as live until now had a picture until now: the grace for Ready starts here.
    if (now <= (beat.tabs.get(tab) ?? 0)) beat.liveAt = now;
    beat.tabs.delete(tab);
  }
  all.set(key, beat);
  for (const [other, entry] of all) if (now - (entry.liveAt ?? entry.seenAt) > FORGET_MS) all.delete(other);
}
/** The webcam page said that it has no picture: the same as "not live" from every tab. */
export function cameraLost(slug: string, userId: number, now = Date.now()): void {
  const beat = beats().get(keyOf(slug, userId));
  if (!beat) return;
  if (live(slug, userId, now)) beat.liveAt = now;
  beat.tabs.clear();
}
/** A person who takes or gives up a seat starts with no camera. */
export function forgetCamera(slug: string, userId: number): void { beats().delete(keyOf(slug, userId)); }

/** Some tab's last word is "live" and still counts. This is what Ready and Start need: an explicit loss ends it at once. */
const live = (slug: string, userId: number, now: number) => [...(beats().get(keyOf(slug, userId))?.tabs.values() ?? [])].some(until => now <= until);
/** A ready player stays ready: live now, or only a short loss or silence. */
const holds = (slug: string, userId: number, now: number) => {
  const liveAt = beats().get(keyOf(slug, userId))?.liveAt;
  return live(slug, userId, now) || (liveAt !== undefined && now - liveAt <= CAMERA_GRACE_MS);
};

export type LobbyCameraSeat = { seat: number; userId: number; name: string; ready: boolean };
/** The human seats of a lobby that needs cameras: none for a solo table or a table that left the lobby. Bot seats are not in remote_seats. */
export function cameraSeats(slug: string, guildId: string): LobbyCameraSeat[] {
  return (getDb().prepare(`select s.seat,s.user_id as userId,s.display_name as name,s.ready from remote_seats s join remote_tables t on t.id=s.table_id
    where t.slug=? and t.guild_id=? and t.status='lobby' and t.solo=0 order by s.seat`).all(slug, guildId) as (Omit<LobbyCameraSeat, "ready"> & { ready: number })[])
    .map(seat => ({ ...seat, ready: !!seat.ready }));
}

/** Only the isolated E2E stacks, whose API-driven tables have no browser camera, may switch the gate off. */
const gateOff = () => isE2EAuthEnabled() && process.env.REMOTE_CAMERA_GATE === "0";

/** `manual`: seats that chose to play without a camera. It counts only while that choice is offered. */
export function cameraPasses(slug: string, seat: LobbyCameraSeat, manual: readonly number[], now = Date.now()): boolean {
  return gateOff() || live(slug, seat.userId, now) || (NO_CAMERA_ENABLED && manual.includes(seat.seat));
}

/** Seats whose camera is live, and seats that had a camera and lost it for longer than the grace ("Camera off"). */
export function cameraStates(slug: string, seats: readonly LobbyCameraSeat[], now = Date.now()): { live: number[]; off: number[] } {
  return {
    live: seats.filter(seat => live(slug, seat.userId, now)).map(seat => seat.seat),
    off: seats.filter(seat => !holds(slug, seat.userId, now) && beats().get(keyOf(slug, seat.userId))?.liveAt !== undefined).map(seat => seat.seat),
  };
}

/**
 * Ready players whose camera has been gone for longer than the grace. A seat this process has not heard of yet (web restart)
 * gets the full grace from now.
 */
export function lostCameras(slug: string, seats: readonly LobbyCameraSeat[], manual: readonly number[], now = Date.now()): LobbyCameraSeat[] {
  return seats.filter(seat => {
    if (!seat.ready || cameraPasses(slug, seat, manual, now) || holds(slug, seat.userId, now)) return false;
    const key = keyOf(slug, seat.userId), beat = beats().get(key);
    if (!beat) { beats().set(key, { seenAt: now, tabs: new Map() }); return false; }
    return now - (beat.liveAt ?? beat.seenAt) > CAMERA_GRACE_MS;
  });
}

export function assertReadyCamera(slug: string, guildId: string, userId: number, manual: readonly number[]): void {
  const seat = cameraSeats(slug, guildId).find(item => item.userId === userId);
  // No seat or no lobby: the service gives its own refusal.
  remoteAssert(!seat || cameraPasses(slug, seat, manual), "Turn on your camera before you press Ready.", 409, "CAMERA_REQUIRED");
}

export function assertStartCameras(slug: string, guildId: string, userId: number, manual: readonly number[]): void {
  const seats = cameraSeats(slug, guildId);
  if (!seats.some(seat => seat.userId === userId)) return;
  const missing = seats.filter(seat => !cameraPasses(slug, seat, manual)).map(seat => seat.name);
  remoteAssert(!missing.length, waitingForCameras(missing), 409, "CAMERA_MISSING");
}
