import { remoteAssert } from "@yugidraft/shared/remote";
import { getDb } from "../db";
import { cameraFailed, isHardProblem, longAfterMs, resolveSetup, stepIndex, type Browser, type CamState, type SetupNow, type SetupView } from "./setup-help";

/**
 * The live setup state of each seated player in a lobby, for the others at the table: the step and the problem.
 * Display only, kept in the memory of the one web process, never saved, not game state.
 * Seats and user ids come from the caller's own authentication, never from a request body.
 * It goes away when the player leaves their seat, is Ready, or the table starts. Only a webcam page's one-time "closed"
 * stays for a Ready player, so the table can still say why that camera is gone.
 */
export type SetupSeat = { seat: number; userId: number };
type TableSeat = SetupSeat & { ready: boolean; bot?: boolean };
type Entry = {
  seat: number;
  /** The last write of the player themselves; an entry without one for TTL_MS is dropped. */
  at: number;
  /** The lobby's report and the webcam page's report grow old on their own: a live one never keeps the other. */
  lobby?: SetupNow & { at: number; changedAt: number };
  cam?: { state: CamState; pairId: string; at: number };
  browser?: Browser;
  /** The webcam page load whose report counted last. It outlives `cam`, for a late "closed". */
  tab?: number;
  shown?: { key: string; since: number };
  writes: { from: number; count: number };
};

const TTL_MS = 3 * 60_000;
/** The lobby repeats its step every 45 s; a hidden window may run that late by a minute. */
const LOBBY_TTL_MS = 150_000;
/** The webcam page repeats every 10 s while it sends no picture. */
const CAM_TTL_MS = 30_000;
const WINDOW_MS = 10_000;
const WRITES_PER_WINDOW = 40;

const key = Symbol.for("yugidraft.remote-setup-help");
const store = () => {
  const root = globalThis as typeof globalThis & { [key]?: Map<string, Map<number, Entry>> };
  return root[key] ??= new Map<string, Map<number, Entry>>();
};

function prune(now: number) {
  for (const [slug, table] of store()) {
    for (const [userId, entry] of table) if (now - entry.at > TTL_MS) table.delete(userId);
    if (!table.size) store().delete(slug);
  }
}
/** The player's own write: makes the entry, marks it fresh and counts it against the rate limit. */
function own(slug: string, me: SetupSeat, now: number): Entry {
  prune(now);
  let table = store().get(slug);
  if (!table) store().set(slug, table = new Map());
  let entry = table.get(me.userId);
  if (!entry || entry.seat !== me.seat) table.set(me.userId, entry = { seat: me.seat, at: now, writes: { from: now, count: 0 } });
  if (now - entry.writes.from >= WINDOW_MS) entry.writes = { from: now, count: 0 };
  remoteAssert(++entry.writes.count <= WRITES_PER_WINDOW, "Too many setup updates. Wait a few seconds.", 429, "SETUP_RATE_LIMIT");
  entry.at = now;
  return entry;
}
const clearState = (entry: Entry) => { delete entry.lobby; delete entry.cam; delete entry.shown; };

/** The present step and since when. */
function settle(entry: Entry, now: number): (SetupNow & { since: number }) | null {
  if (entry.lobby && now - entry.lobby.at > LOBBY_TTL_MS) delete entry.lobby;
  const cam = entry.cam;
  // "closed" is said once, so it stays longer. A lobby that reached a live picture after it knows better.
  if (cam && (now - cam.at > (cam.state === "closed" ? TTL_MS : CAM_TTL_MS)
    || (cam.state === "closed" && !!entry.lobby && entry.lobby.changedAt > cam.at && stepIndex(entry.lobby.step) >= stepIndex("aim")))) delete entry.cam;
  if (!entry.lobby && !entry.cam) return null;
  const current = resolveSetup(entry.lobby ?? { step: "open", problem: null }, entry.cam?.state);
  const name = `${current.step}:${current.problem ?? ""}`;
  if (entry.shown?.key !== name) entry.shown = { key: name, since: now };
  return { ...current, since: entry.shown.since };
}

/** The table's status and human seats, in one small query (not the whole room). */
export function setupTable(slug: string, guildId: string) {
  const rows = getDb().prepare(`select t.status, t.solo, s.seat, s.user_id as userId, s.ready from remote_tables t left join remote_seats s on s.table_id=t.id
    where t.slug=? and t.guild_id=?`).all(slug, guildId) as { status: string; solo: number; seat: number | null; userId: number | null; ready: number | null }[];
  if (!rows.length) return null;
  return { status: rows[0]!.status, solo: !!rows[0]!.solo,
    seats: rows.flatMap(row => row.seat === null || row.userId === null ? [] : [{ seat: row.seat, userId: row.userId, ready: !!row.ready }]) };
}

/** The webcam page of this player said that it has no picture. The camera gate believes it over the lobby's heartbeat. */
export function cameraFault(slug: string, userId: number, now = Date.now()): boolean {
  const entry = store().get(slug)?.get(userId);
  if (!entry) return false;
  settle(entry, now);
  return cameraFailed(entry.cam?.state);
}

/** What the lobby sees of its own player. */
export function reportLobby(slug: string, me: SetupSeat, step: SetupNow, now = Date.now()) {
  const entry = own(slug, me, now);
  const changed = entry.lobby?.step !== step.step || entry.lobby.problem !== step.problem;
  entry.lobby = { ...step, at: now, changedAt: changed ? now : entry.lobby!.changedAt };
  settle(entry, now);
}
const sendsVideo = (state: CamState) => state === "sending" || state === "slow";
/**
 * What the webcam page sees. `pairId`: the camera link it speaks for, so a replaced link stops counting. `tab`: the page
 * load that speaks. After a reload, or with a second tab, the old page can report late: its "closed" counts only when no
 * newer page has reported, and while a page sends video no other page's fault counts.
 */
export function reportCam(slug: string, me: SetupSeat, report: { state: CamState; browser: Browser; pairId: string; tab: number }, now = Date.now()): boolean {
  const entry = own(slug, me, now);
  if (entry.tab !== undefined && entry.tab !== report.tab) {
    const cam = entry.cam;
    const videoOn = !!cam && sendsVideo(cam.state) && cam.pairId === report.pairId && now - cam.at <= CAM_TTL_MS;
    if (report.state === "closed" || (videoOn && !sendsVideo(report.state))) return false;
  }
  entry.tab = report.tab;
  entry.cam = { state: report.state, pairId: report.pairId, at: now };
  entry.browser = report.browser;
  settle(entry, now);
  return true;
}
/**
 * Every seat's setup, for one reader who may see this table. `pairs`: the current webcam link of each seat.
 * Ready seats, left seats and started tables drop their state here. `off`: seats whose camera stopped (the camera gate),
 * so a status never reads as fine for a camera that the gate refuses.
 */
export function setupViews(slug: string, status: string, seats: readonly TableSeat[], pairs: ReadonlyMap<number, string>, off: readonly number[] = [], now = Date.now()): SetupView[] {
  const table = store().get(slug);
  if (!table) return [];
  if (status !== "lobby") { store().delete(slug); return []; }
  for (const [userId, entry] of table) if (now - entry.at > TTL_MS || !seats.some(s => !s.bot && s.userId === userId && s.seat === entry.seat)) table.delete(userId);
  return seats.flatMap(seat => {
    const entry = table.get(seat.userId);
    if (!entry || entry.seat !== seat.seat) return [];
    if (seat.ready) { const closed = entry.cam?.state === "closed" ? entry.cam : undefined; clearState(entry); if (closed) entry.cam = closed; return []; }
    if (entry.cam && pairs.get(seat.seat) !== entry.cam.pairId) delete entry.cam;
    const current = settle(entry, now);
    if (!current) return [];
    const age = now - current.since;
    const stopped = off.includes(seat.seat) && !isHardProblem(current.problem);
    // Set up and only not ready: the seat says "Not ready", there is no setup step to show.
    if (!stopped && current.step === "ready" && !current.problem) return [];
    return [{ seat: seat.seat, step: stopped ? "open" : current.step, problem: stopped ? "stopped" : current.problem, long: age >= longAfterMs(current), minutes: Math.floor(age / 60_000),
      cam: entry.cam?.state ?? null, browser: entry.browser ?? null }];
  });
}
