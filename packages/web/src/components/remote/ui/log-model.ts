import { remoteUndoneActionIds, type RemoteAction, type RemoteEvent, type RemoteSystemAction } from "@yugidraft/shared/remote";
import { describeEvent, type LogKind } from "./describe";
import { PHASE_ABBR, deckIdsOf, hasDeck, notInDecklist, sg } from "./model";
import type { ChainLink } from "./think-model";
import { MERGED } from "./twins";

/** What a line is about. `voice` is the spoken-command lines of this browser. */
export type LogCat = "chain" | "move" | "lp" | "phase" | "voice" | "other";
/** The filter pills of the drawer log: `play` = what players did to cards, LP, phases and turns; `detect` = what the camera or the card reader did by itself. */
export type LogFilter = "all" | "play" | "detect";
/** Fast LP changes by one player on one seat show as one row when each follows the last within this time. */
export const LP_ROW_MERGE_MS = 1200;

export type LogRow = {
  id: string; at: number; time: string; cat: LogCat; kind: LogKind;
  /** Who did it, for the name in the seat colour. Null for table lines. */
  actorSeat: number | null; actor: string | null;
  /** The plain action text without the actor name. */
  rest: string;
  cardId?: number; cardName?: string;
  /** Chain link number, for the CHAIN n pill. */
  chain?: number;
  /** A short label in the box where a card picture would be (phase, LP). */
  badge?: string;
  /** An LP row: whose LP, by how much, and the totals before and after. No totals when the loaded events do not prove them. */
  lp?: { seat: number; delta: number; from?: number; to?: number };
  /** The pill (besides All) that keeps this line. Chain, voice and table lines show under All only. */
  filter: Exclude<LogFilter, "all"> | null;
  /** Taken back by an Undo: hidden in the effective log, dimmed when undone actions are shown. */
  undone?: boolean;
  /** An Undo line: the ids of the events it took back. */
  undoes?: string[];
  /** An identified card that the seat's decklist does not have. */
  notInDeck?: { seat: number; cardId: number };
  fresh: boolean;
};
export type LogTurn = { key: string; turn: number; seat: number | null; rows: LogRow[] };

const CAT: Record<string, LogCat> = {
  "effect.activated": "chain", "chain.respond": "chain", "chain.ok": "chain", "chain.thinking": "chain", "random.roll": "chain",
  "lp.change": "lp",
  "phase.set": "phase", "phase.advance": "phase", "turn.end": "phase", "table.started": "phase", "match.first": "phase",
  "time.called": "phase", "time.extraTurn": "phase", "time.result": "phase", "time.off": "phase", "time.set": "phase",
};
const MOVES = /^(twin\.|card\.identified|cards\.identified|deck\.|pile\.|monsters\.|attack\.|effect\.(choose|announce))/;
const catOf = (type: string): LogCat => CAT[type] ?? (MOVES.test(type) ? "move" : "other");

/** The camera or the card reader did this by itself. A read the player asked for or confirmed is the player's own action. */
function detected(action: RemoteAction | RemoteSystemAction): boolean {
  if (action.type === "twin.merge") return action.reason.startsWith(MERGED);
  return "source" in action && action.source === "auto" && !("cam" in action && action.cam?.by === "player");
}
function filterOf(action: RemoteAction | RemoteSystemAction): LogRow["filter"] {
  if (detected(action)) return "detect";
  return ["move", "lp", "phase"].includes(catOf(action.type)) ? "play" : null;
}

/** Does this line show? Without `showUndone` the log is the effective one: no undone action and no Undo line. */
export function logRowShown(row: LogRow, filter: LogFilter, showUndone: boolean): boolean {
  return (showUndone || !row.undone && !row.undoes) && (filter === "all" || row.filter === filter);
}

/** Every seat has the starting LP again after these: the duel starts, or the match goes on to its next game. */
const LP_RESET = new Set<string>(["table.started", "match.continue", "side.ready", "side.timeout"]);
type LpTotal = { from: number; to: number };
/**
 * LP before and after each LP change, undone ones too. From the start of a game it plays the changes forward, because LP stops at 0 and
 * a total of 0 does not tell what was there before. When the loaded events do not reach back to that start, it counts back from the LP now.
 */
function lpTotals(events: readonly RemoteEvent[], startingLp: number, lpNow: (seat: number) => number): Map<string, LpTotal> {
  const order = [...events].sort((a, b) => a.seq - b.seq), byId = new Map(order.map(event => [event.id, event]));
  const totals = new Map<string, LpTotal>(), lp = new Map<number, number>();
  /** The LP changes an Undo took back, oldest first. */
  const takenBack = (action: Extract<RemoteAction, { type: "undo" }>) => [action.targetActionId, ...action.alsoUndid ?? []].flatMap(id => byId.get(id) ?? [])
    .sort((a, b) => a.seq - b.seq).flatMap(event => event.action.type === "lp.change" ? [{ id: event.id, seat: event.action.seat, delta: event.action.delta }] : []);
  let start = -1;
  order.forEach((event, index) => {
    const action = event.action;
    if (LP_RESET.has(action.type)) { start = index; lp.clear(); }
    else if (start < 0) return;
    else if (action.type === "lp.change") {
      const from = lp.get(action.seat) ?? startingLp, to = Math.max(0, from + action.delta);
      totals.set(event.id, { from, to }); lp.set(action.seat, to);
    } else if (action.type === "undo") for (const change of takenBack(action).reverse()) { const total = totals.get(change.id); if (total) lp.set(change.seat, total.from); }
  });
  if (start >= 0 && [...lp].every(([seat, value]) => value === lpNow(seat))) return totals;
  const back = new Map<number, number | undefined>();
  const after = (seat: number) => back.has(seat) ? back.get(seat) : lpNow(seat);
  for (const event of order.slice(start + 1).reverse()) {
    const action = event.action;
    totals.delete(event.id);
    if (action.type === "undo") for (const change of takenBack(action)) { const from = after(change.seat); back.set(change.seat, from === undefined ? undefined : Math.max(0, from + change.delta)); }
    else if (action.type === "lp.change") {
      const to = after(action.seat), from = to === undefined || to === 0 && action.delta < 0 ? undefined : to - action.delta;
      if (to !== undefined && from !== undefined) totals.set(event.id, { from, to });
      back.set(action.seat, from);
    }
  }
  return totals;
}

export type LogInput = {
  events: readonly RemoteEvent[];
  /** Turn number and owner now. */
  turn: number; turnSeat: number;
  name: (seat: number) => string;
  cardName: (id: number | undefined) => string | undefined;
  refName: (seat: number, ref: string) => string | undefined;
  /** The card id of a twin that every player may see (face up, public, in a pile). */
  publicCode: (seat: number, ref: string) => number | undefined;
  chain: ReadonlyMap<string, ChainLink>;
  lpNow: (seat: number) => number;
  room: Parameters<typeof notInDecklist>[0];
  fmtTime: (at: number) => string;
  firstSeq: number;
  /** Spoken-command lines of this browser (kind VX). Their id is `vx:<ms>`. */
  voice: readonly { id: string; time: string; text: string }[];
};

/** The card a line is about: the picture in its thumbnail. Only public cards give an id. */
function cardOf(action: RemoteAction | RemoteSystemAction, input: LogInput): { id?: number; name?: string } {
  const a = action as unknown as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  switch (action.type) {
    case "effect.activated": return { id: a.source?.cardId, name: a.source?.name };
    case "twin.place": return a.card?.token || a.card?.faceUp === false ? {} : { id: a.card?.cardId ?? a.card?.passcode, name: a.card?.name };
    case "card.identified": return { id: a.cardId ?? a.passcode, name: a.name };
    case "deck.add": return { id: a.cardId };
    case "twin.move": case "twin.flip": case "twin.attach": case "twin.detach": case "twin.counters": case "twin.remove": case "twin.control": {
      if (typeof a.seat !== "number" || typeof a.cardRef !== "string") return {};
      const id = input.publicCode(a.seat, a.cardRef); return id ? { id, name: input.refName(a.seat, a.cardRef) } : {};
    }
    default: return {};
  }
}

/** Plain text of one event without the actor name, split from the line `describeEvent` writes. A "Chain n: " lead is dropped too: the CHAIN n pill shows it. */
function split(line: string, actor: string | null) {
  const text = line.replace(/^Chain \d+: /, "");
  if (actor && text.startsWith(`${actor} `)) return text.slice(actor.length + 1);
  return text;
}

/**
 * The drawer log: turn groups, newest first. Turn numbers count back from the turn now (a turn.end belongs to the turn it ended).
 * A turn's owner is the seat that passed it; the turn now has `turnSeat`.
 * It keeps every event: undone actions are marked, and `logRowShown` makes the effective view.
 */
export function buildLog(input: LogInput): LogTurn[] {
  const { events, name } = input;
  const sorted = [...events].sort((a, b) => b.seq - a.seq);
  const byId = new Map(events.map(event => [event.id, event]));
  const bySeq = new Map(events.map(event => [event.seq, event.action]));
  const undone = remoteUndoneActionIds(events);
  const totals = lpTotals(events, input.room.format?.settings.startingLP ?? 8000, input.lpNow);
  /** Which Undo took an event back, so two LP changes undone apart stay two rows. */
  const undoneBy = new Map(events.flatMap(event => event.action.type === "undo" ? [event.action.targetActionId, ...event.action.alsoUndid ?? []].map(id => [id, event.id] as const) : []));
  const signed = (seat: number, delta: number) => `${name(seat)} ${sg(delta)} LP`;
  /** "Kaiba: Yugi −1000 LP (8000 → 7000)". */
  const lpText = (actorSeat: number | null, lp: NonNullable<LogRow["lp"]>) => `${lp.seat === actorSeat ? `their own LP ${sg(lp.delta)}` : signed(lp.seat, lp.delta)}${lp.from === undefined ? "" : ` (${lp.from} → ${lp.to})`}`;
  /** What an Undo line took back. Merged LP changes read as one sum. */
  const undidText = (ids: string[]) => {
    const parts: string[] = [], lp = new Map<number, number>();
    for (const id of ids) {
      const target = byId.get(id); if (!target) continue;
      if (target.action.type === "lp.change") { lp.set(target.action.seat, (lp.get(target.action.seat) ?? 0) + target.action.delta); continue; }
      const line = describeEvent(target, name, input.cardName, input.refName);
      if (line) parts.push(split(line.text, target.actorSeat === null ? null : name(target.actorSeat)));
    }
    parts.push(...[...lp].map(([seat, delta]) => signed(seat, delta)));
    return parts.length ? `undid: ${parts.join("; ")}` : "undid an earlier action";
  };
  /** The newest LP row and the time of the oldest change in it, while no other line came between. */
  let lpRow: { row: LogRow; oldest: number; by: string | undefined } | null = null;
  const turns: LogTurn[] = []; let cur = Math.max(1, input.turn);
  const groupFor = (turn: number, seat: number | null) => {
    let group = turns.find(item => item.turn === turn);
    if (!group) { group = { key: `t${turn}`, turn, seat, rows: [] }; turns.push(group); }
    else if (group.seat === null && seat !== null) group.seat = seat;
    return group;
  };
  groupFor(cur, input.turnSeat);
  const turnOfAt: { at: number; turn: number }[] = [];
  for (const event of sorted) {
    const action = event.action as RemoteAction | RemoteSystemAction;
    const following = bySeq.get(event.seq + 1);
    const endedOnTime = following?.type === "time.result" && following.reason === "lp";
    const ends = !undone.has(event.id) && !endedOnTime && (action.type === "turn.end" || action.type === "phase.advance" && following?.type === "time.extraTurn");
    if (ends) cur = Math.max(1, (following?.type === "time.extraTurn" ? following.turn : cur) - 1);
    const timedTurn = action.type === "time.called" || action.type === "time.extraTurn" ? action : undefined;
    const group = groupFor(timedTurn?.turn ?? cur, timedTurn?.seat ?? (ends ? event.actorSeat : null));
    turnOfAt.push({ at: event.at, turn: cur });
    const link = input.chain.get(event.id);
    const response = action.type === "effect.activated" && action.respondsTo ? byId.get(action.respondsTo) : undefined;
    const line = describeEvent(event, name, input.cardName, input.refName, response ? { n: link?.n ?? 2, of: response } : link);
    // An action this log does not know (a newer or a display-only type) has no line.
    if (!line) continue;
    const actorSeat = event.actorSeat;
    const actor = actorSeat === null ? null : name(actorSeat);
    if (action.type === "lp.change" && lpRow && group.rows.at(-1) === lpRow.row && lpRow.row.actorSeat === actorSeat && lpRow.row.lp!.seat === action.seat
      && lpRow.oldest - event.at <= LP_ROW_MERGE_MS && lpRow.by === undoneBy.get(event.id)) {
      const { row } = lpRow, from = totals.get(event.id)?.from, to = row.lp!.to;
      // The oldest change gives the row its id, so the row stays the same one while more changes join it.
      row.id = event.id; row.lp = { seat: action.seat, delta: row.lp!.delta + action.delta, ...(from !== undefined && to !== undefined ? { from, to } : {}) }; row.rest = lpText(actorSeat, row.lp);
      lpRow.oldest = event.at; continue;
    }
    const card = cardOf(action, input);
    const cardName = card.name ?? input.cardName(card.id);
    const row: LogRow = {
      id: event.id, at: event.at, time: input.fmtTime(event.at), cat: catOf(action.type), kind: line.kind, actorSeat, actor,
      rest: split(line.text, actor), cardId: card.id, cardName, filter: filterOf(action), fresh: event.seq > input.firstSeq,
    };
    if (undone.has(event.id)) row.undone = true;
    if (action.type === "undo") {
      row.undoes = [action.targetActionId, ...action.alsoUndid ?? []]; row.rest = undidText(row.undoes);
      const target = byId.get(action.targetActionId)?.action; if (target) row.filter = filterOf(target);
    }
    // An undone activation is not a link of the chain any more.
    if (action.type === "effect.activated" && !row.undone) row.chain = Math.max(link?.n ?? 1, response ? 2 : 1);
    if (action.type === "lp.change") {
      row.badge = "LP"; row.lp = { seat: action.seat, delta: action.delta, ...totals.get(event.id) }; row.rest = lpText(actorSeat, row.lp);
      lpRow = { row, oldest: event.at, by: undoneBy.get(event.id) };
    } else if (action.type === "phase.set") row.badge = PHASE_ABBR[action.phase] ?? "PH";
    else if (action.type === "phase.advance") row.badge = "PH";
    else if (action.type === "turn.end") row.badge = "END";
    else if (row.cat === "phase" || row.cat === "other") row.badge = row.cat === "phase" ? "PH" : "·";
    else if (!card.id) row.badge = action.type === "random.roll" ? "RNG" : row.cat === "chain" ? "CH" : row.cat === "move" ? "·" : undefined;
    if (action.type === "card.identified" && card.id && !row.undone && notInDecklist(input.room, action.seat, card.id)) row.notInDeck = { seat: action.seat, cardId: card.id };
    group.rows.push(row);
  }
  // Spoken-command lines go to the turn that was running when they were said.
  for (const entry of input.voice) {
    const at = Number(entry.id.split(":")[1]) || 0;
    const turn = turnOfAt.find(item => item.at <= at)?.turn ?? Math.max(1, input.turn);
    const group = turns.find(item => item.turn === turn) ?? turns[0];
    group.rows.push({ id: entry.id, at, time: entry.time, cat: "voice", kind: "VX", actorSeat: null, actor: null, rest: entry.text, badge: "VX", filter: null, fresh: true });
  }
  for (const group of turns) group.rows.sort((a, b) => b.at - a.at);
  return turns.sort((a, b) => b.turn - a.turn);
}

export { deckIdsOf, hasDeck };
