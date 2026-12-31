import { randomInt } from "node:crypto";
import { remoteAssert } from "@yugidraft/shared/remote";
import { getDb } from "../db";
import { mayTip, resolveSetup, stepIndex, type Browser, type CamState, type SetupNow, type SetupStep, type SetupView, type TipId, type TipReply } from "./setup-help";

/**
 * The live setup state of each seated player in a lobby, for the others at the table: the step, the problem, a help
 * request and ready-made tips. Display only, kept in the memory of the one web process, never saved, not game state.
 * Seats and user ids come from the caller's own authentication, never from a request body.
 * It goes away when the player leaves their seat, is Ready, or the table starts.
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
  shown?: { key: string; step: SetupStep; since: number };
  asked?: number;
  tip?: { ref: number; id: TipId; fromUserId: number; fromSeat: number; at: number; reply: TipReply | null; repliedAt?: number };
  /** The last tip from anybody. */
  tippedAt?: number;
  muted: Set<number>;
  /** Tips of each helper. */
  sent: Map<number, number>;
  writes: { from: number; count: number };
};

const TTL_MS = 3 * 60_000;
/** The lobby repeats its step every 45 s; a hidden window may run that late by a minute. */
const LOBBY_TTL_MS = 150_000;
/** The webcam page repeats every 3 s while it sends no picture. */
const CAM_TTL_MS = 30_000;
const WINDOW_MS = 10_000;
const WRITES_PER_WINDOW = 40;
export const TIP_COOLDOWN_MS = 8_000;
const TIPS_PER_HELPER = 12;
const TIP_OPEN_MS = 3 * 60_000;
const REPLY_SHOWN_MS = 45_000;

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
const find = (slug: string, me: SetupSeat) => {
  const entry = store().get(slug)?.get(me.userId);
  return entry && entry.seat === me.seat ? entry : undefined;
};
/** The player's own write: makes the entry, marks it fresh and counts it against the rate limit. */
function own(slug: string, me: SetupSeat, now: number): Entry {
  prune(now);
  let table = store().get(slug);
  if (!table) store().set(slug, table = new Map());
  let entry = table.get(me.userId);
  if (!entry || entry.seat !== me.seat) table.set(me.userId, entry = { seat: me.seat, at: now, muted: new Set(), sent: new Map(), writes: { from: now, count: 0 } });
  if (now - entry.writes.from >= WINDOW_MS) entry.writes = { from: now, count: 0 };
  remoteAssert(++entry.writes.count <= WRITES_PER_WINDOW, "Too many setup updates. Wait a few seconds.", 429, "SETUP_RATE_LIMIT");
  entry.at = now;
  return entry;
}
const clearState = (entry: Entry) => { delete entry.lobby; delete entry.cam; delete entry.shown; delete entry.asked; delete entry.tip; };

/** The present step and since when. A step forward ends the help request: the player got past it. */
function settle(entry: Entry, now: number): (SetupNow & { since: number }) | null {
  if (entry.lobby && now - entry.lobby.at > LOBBY_TTL_MS) delete entry.lobby;
  const cam = entry.cam;
  // "closed" is said once, so it stays longer. A lobby that reached a live picture after it knows better.
  if (cam && (now - cam.at > (cam.state === "closed" ? TTL_MS : CAM_TTL_MS)
    || (cam.state === "closed" && !!entry.lobby && entry.lobby.changedAt > cam.at && stepIndex(entry.lobby.step) >= stepIndex("aim")))) delete entry.cam;
  if (!entry.lobby && !entry.cam) return null;
  const current = resolveSetup(entry.lobby ?? { step: "open", problem: null }, entry.cam?.state);
  const name = `${current.step}:${current.problem ?? ""}`;
  if (entry.shown?.key !== name) {
    if (entry.shown && stepIndex(current.step) > stepIndex(entry.shown.step)) { delete entry.asked; if (entry.tip && !entry.tip.reply) delete entry.tip; }
    entry.shown = { key: name, step: current.step, since: now };
  }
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

/** What the lobby sees of its own player. */
export function reportLobby(slug: string, me: SetupSeat, step: SetupNow, now = Date.now()) {
  const entry = own(slug, me, now);
  const changed = entry.lobby?.step !== step.step || entry.lobby.problem !== step.problem;
  entry.lobby = { ...step, at: now, changedAt: changed ? now : entry.lobby!.changedAt };
  settle(entry, now);
}
/** What the webcam page sees. `pairId`: the camera link it speaks for, so a replaced link stops counting. */
export function reportCam(slug: string, me: SetupSeat, report: { state: CamState; browser: Browser; pairId: string }, now = Date.now()) {
  const entry = own(slug, me, now);
  entry.cam = { state: report.state, pairId: report.pairId, at: now };
  entry.browser = report.browser;
  settle(entry, now);
}
export function askHelp(slug: string, me: SetupSeat, on: boolean, now = Date.now()) {
  const entry = own(slug, me, now);
  if (on) entry.asked ??= now; else delete entry.asked;
}
/** "Fixed" ends the help request; "Still stuck" asks again. False: the tip that `ref` names is not open any more. */
export function replyTip(slug: string, me: SetupSeat, ref: number, reply: TipReply, now = Date.now()) {
  const entry = own(slug, me, now);
  if (!entry.tip || entry.tip.ref !== ref || entry.tip.reply) return false;
  entry.tip.reply = reply; entry.tip.repliedAt = now;
  if (reply === "fixed") delete entry.asked; else entry.asked ??= now;
  return true;
}
/** Turns one helper's tips off (the tip on screen goes too), or turns all of them on again with `helper` null. */
export function muteHelper(slug: string, me: SetupSeat, helper: number | null, now = Date.now()) {
  const entry = own(slug, me, now);
  if (helper === null) { entry.muted.clear(); return; }
  entry.muted.add(helper);
  if (entry.tip?.fromUserId === helper) delete entry.tip;
}

export function sendTip(slug: string, from: SetupSeat, to: SetupSeat, id: TipId, now = Date.now()) {
  own(slug, from, now);
  remoteAssert(from.userId !== to.userId, "Choose another player.", 400, "SETUP_TIP_SELF");
  const target = find(slug, to);
  const current = target ? settle(target, now) : null;
  remoteAssert(target && current && mayTip(current, !!target.asked, now - current.since), "This player does not need a tip now.", 409, "SETUP_TIP_NOT_NEEDED");
  remoteAssert(!target.muted.has(from.userId), "This player turned your tips off.", 403, "SETUP_TIP_MUTED");
  // One cooldown for the player who reads, whoever sends.
  remoteAssert(target.tippedAt === undefined || now - target.tippedAt >= TIP_COOLDOWN_MS, "A tip just arrived. Wait a few seconds.", 429, "SETUP_TIP_RATE_LIMIT");
  const sent = target.sent.get(from.userId) ?? 0;
  remoteAssert(sent < TIPS_PER_HELPER, "That is enough tips. Talk in voice chat.", 429, "SETUP_TIP_RATE_LIMIT");
  target.sent.set(from.userId, sent + 1);
  target.tippedAt = now;
  target.tip = { ref: randomInt(1, 2 ** 47), id, fromUserId: from.userId, fromSeat: from.seat, at: now, reply: null };
}

/** A tip leaves with its sender, so the next person in that seat never gets their name on it. */
function dropDeparted(entry: Entry, seats: readonly SetupSeat[]) {
  const tip = entry.tip;
  if (tip && !seats.some(s => s.userId === tip.fromUserId && s.seat === tip.fromSeat)) delete entry.tip;
}

const tipView = (entry: Entry, now: number): SetupView["tip"] => {
  const tip = entry.tip;
  if (!tip || (tip.reply ? now - tip.repliedAt! > REPLY_SHOWN_MS : now - tip.at > TIP_OPEN_MS)) return null;
  return { ref: tip.ref, id: tip.id, fromSeat: tip.fromSeat, fromUserId: tip.fromUserId, at: tip.at, reply: tip.reply };
};

/**
 * Every seat's setup, for one reader who may see this table. `pairs`: the current webcam link of each seat.
 * Ready seats, left seats and started tables drop their state here.
 */
export function setupViews(slug: string, status: string, seats: readonly TableSeat[], pairs: ReadonlyMap<number, string>, viewerUserId: number, now = Date.now()): SetupView[] {
  const table = store().get(slug);
  if (!table) return [];
  if (status !== "lobby") { store().delete(slug); return []; }
  for (const [userId, entry] of table) if (now - entry.at > TTL_MS || !seats.some(s => !s.bot && s.userId === userId && s.seat === entry.seat)) table.delete(userId);
  return seats.flatMap(seat => {
    const entry = table.get(seat.userId);
    if (!entry || entry.seat !== seat.seat) return [];
    if (seat.ready) { clearState(entry); return []; }
    if (entry.cam && pairs.get(seat.seat) !== entry.cam.pairId) delete entry.cam;
    dropDeparted(entry, seats);
    const current = settle(entry, now);
    if (!current) return [];
    return [{ seat: seat.seat, step: current.step, problem: current.problem, since: current.since, cam: entry.cam?.state ?? null, browser: entry.browser ?? null,
      asked: entry.asked ?? null, tip: tipView(entry, now), muted: entry.muted.has(viewerUserId), hasMutes: seat.userId === viewerUserId && entry.muted.size > 0 }];
  });
}

/** What the webcam page shows its own player: the help request and the tip on it. */
export function ownHelp(slug: string, me: SetupSeat, seats: readonly SetupSeat[], now = Date.now()) {
  const entry = find(slug, me);
  if (entry) dropDeparted(entry, seats);
  const tip = entry ? tipView(entry, now) : null;
  return { asked: !!entry?.asked, tip: tip && !tip.reply ? tip : null };
}
