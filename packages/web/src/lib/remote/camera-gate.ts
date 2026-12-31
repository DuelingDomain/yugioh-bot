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
const FORGET_MS = 10 * 60_000;
type Beat = { liveAt?: number; seenAt: number };
const store = globalThis as typeof globalThis & { __remoteCameraBeats?: Map<string, Beat> };
const beats = () => store.__remoteCameraBeats ??= new Map<string, Beat>();
const keyOf = (slug: string, userId: number) => `${slug}:${userId}`;

export function reportCamera(slug: string, userId: number, live: boolean, now = Date.now()): void {
  const all = beats(), key = keyOf(slug, userId), beat = all.get(key) ?? { seenAt: now };
  if (live) beat.liveAt = now;
  all.set(key, beat);
  for (const [other, entry] of all) if (now - (entry.liveAt ?? entry.seenAt) > FORGET_MS) all.delete(other);
}
/** A person who takes or gives up a seat starts with no camera. */
export function forgetCamera(slug: string, userId: number): void { beats().delete(keyOf(slug, userId)); }

const live = (slug: string, userId: number, now: number) => {
  const liveAt = beats().get(keyOf(slug, userId))?.liveAt;
  return liveAt !== undefined && now - liveAt <= CAMERA_GRACE_MS;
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

/** Seats whose camera is live, and seats that had a camera and lost it ("Camera off"). */
export function cameraStates(slug: string, seats: readonly LobbyCameraSeat[], now = Date.now()): { live: number[]; off: number[] } {
  return {
    live: seats.filter(seat => live(slug, seat.userId, now)).map(seat => seat.seat),
    off: seats.filter(seat => !live(slug, seat.userId, now) && beats().get(keyOf(slug, seat.userId))?.liveAt !== undefined).map(seat => seat.seat),
  };
}

/**
 * Ready players whose camera has been gone for longer than the grace. A seat this process has not heard of yet (web restart)
 * gets the full grace from now.
 */
export function lostCameras(slug: string, seats: readonly LobbyCameraSeat[], manual: readonly number[], now = Date.now()): LobbyCameraSeat[] {
  return seats.filter(seat => {
    if (!seat.ready || cameraPasses(slug, seat, manual, now)) return false;
    const key = keyOf(slug, seat.userId), beat = beats().get(key);
    if (!beat) { beats().set(key, { seenAt: now }); return false; }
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
