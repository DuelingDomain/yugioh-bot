import { copyRemoteHistory, freezeRemoteValue } from "./position.js";
import { availableEffectCandidates } from "./effect-tracking.js";
import { ygoBattleAllowed } from "./phases.js";
import { remoteAssert, remoteOrderedPileContains, type RemoteAction } from "./actions.js";
import { remotePhysicalSlot, remotePublicCard } from "./deck-checks.js";
import { isRemoteTimerEdit, remoteTimerDurationLabel, startRemoteMatchClock } from "./match-clock.js";
import { REMOTE_EXTRA_TURNS, type RemoteMatchClock } from "./match-contract.js";
import { remoteFirstPending, remoteGameDecided } from "./match.js";
import { parkRemoteFieldDeparture, remoteFacingSeat, remoteFieldZone, remoteMirrorEmzSlot } from "./twin-placement.js";
import type { RemotePosition, RemoteState, RemoteUndoEntry } from "./types.js";

export const REMOTE_UNDO_LIMIT = 20;
/** LP changes by one player on one seat that follow each other this fast are one step for Undo (five taps on a step button are one mistake to take back). */
export const REMOTE_LP_MERGE_MS = 1200;
/** The most actions that one Undo step can hold besides its first. */
const LP_MERGE_LIMIT = 30;
export function remotePosition(state: RemoteState): RemotePosition {
  const { updatedAt: _at, undo: _undo, undoHistory: _history, ...position } = state;
  // Match the persisted JSON representation, including absent optional fields.
  return freezeRemoteValue(JSON.parse(JSON.stringify(position)));
}
const equal = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Three-way inverse: restore only this action's changes, preserving unrelated later edits. */
function restore(before: unknown, after: unknown, current: unknown): unknown {
  if (equal(before, after)) return structuredClone(current);
  if (equal(current, after)) return structuredClone(before);
  if (before === undefined && object(after) && object(current)) before = {};
  if (before === undefined && Array.isArray(after) && Array.isArray(current)) before = [];
  if (object(before) && object(after) && object(current)) {
    const result = structuredClone(current);
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const value = restore(before[key], after[key], current[key]);
      if (value === undefined) delete result[key]; else result[key] = value;
    }
    return result;
  }
  if (Array.isArray(before) && Array.isArray(after) && Array.isArray(current)) {
    // Physical cards, seats, instances, flags and effect origins have stable identities.
    const all = [...before, ...after, ...current];
    const key = ["ref", "id", "seat"].find(k => all.length && all.every(v => object(v) && v[k] !== undefined) &&
      [before, after, current].every(items => new Set(items.map(v => v[k])).size === items.length));
    if (key) {
      const result = structuredClone(current);
      for (const id of new Set([...before, ...after].map(v => v[key]))) {
        const old = before.find(v => v[key] === id), applied = after.find(v => v[key] === id);
        const index = result.findIndex(v => v[key] === id);
        const value = restore(old, applied, index < 0 ? undefined : result[index]);
        if (value === undefined) { if (index >= 0) result.splice(index, 1); }
        else if (index >= 0) result[index] = value;
        else result.splice(Math.min(before.findIndex(v => v[key] === id), result.length), 0, value);
      }
      return result;
    }
  }
  remoteAssert(false, "A later action changed state needed by this undo; undo that action first", 409, "UNDO_CONFLICT");
}

/** Qualified refs avoid collisions between players using the same camera-generated ref. */
function touchedCards(action: RemoteAction, before: RemotePosition, after: RemotePosition): string[] {
  const refs = new Set<string>();
  const add = (seat: number, ref?: string) => { if (ref) refs.add(`${seat}:${ref}`); };
  switch (action.type) {
    case "twin.place": add(action.seat, action.card.ref); break;
    case "twin.move": case "twin.flip": case "twin.remove": case "twin.counters": case "card.identified": add(action.seat, action.cardRef); break;
    case "cards.identified": for (const card of action.cards) add(action.seat, card.cardRef); break;
    case "pile.lift": for (const ref of action.cardRefs) add(action.seat, ref); break;
    case "monsters.tribute": for (const t of action.targets) add(t.seat, t.cardRef); break;
    // Only the cards whose place changed: a reorder must not block Undo of earlier pile actions.
    case "pile.order": { const old = before.seats[action.seat]?.twin.filter(c => remoteOrderedPileContains(action.zone, c)).map(c => c.ref) ?? [];
      action.cardRefs.forEach((ref, i) => { if (old[i] !== ref) add(action.seat, ref); }); break; }
    case "pile.set": {
      for (const card of before.seats[action.seat].twin) if (card.zone === action.zone) add(action.seat, card.ref);
      for (const card of action.entries) add(action.seat, card.ref);
      break;
    }
    case "effect.activated": add(action.actorSeat, action.source.cardRef); break;
    case "effect.choose": case "effect.announce": {
      const origin = before.effectTracking?.origins.find(o => o.id === action.originId);
      if (origin) add(origin.seat, origin.ref); break;
    }
    case "twin.merge": for (const i of before.deckChecks.instances)
      if ([action.keepInstanceId, action.removeInstanceId].includes(i.id)) for (const ref of i.refs) add(i.seat, ref);
      break;
    case "attack.declare": add(action.attackerSeat, action.attackerCardRef); add(action.targetSeat, action.targetCardRef); break;
    case "attack.resolve": if (before.attack) {
      add(before.attack.attackerSeat, before.attack.attackerCardRef); add(before.attack.targetSeat, before.attack.targetCardRef);
    } break;
  }
  for (const seat of before.seats) for (const ref of new Set([...seat.twin, ...after.seats[seat.seat].twin].map(c => c.ref))) {
    if (!equal(seat.twin.find(c => c.ref === ref), after.seats[seat.seat].twin.find(c => c.ref === ref))) add(seat.seat, ref);
  }
  return [...refs];
}

function prune(history: RemoteUndoEntry[], turn: number): RemoteUndoEntry[] {
  const counts = new Map<number, number>();
  const kept = [...history].sort((a,b)=>b.order-a.order).filter(entry => {
    const count = (counts.get(entry.actorSeat) ?? 0) + 1; counts.set(entry.actorSeat, count);
    return count <= REMOTE_UNDO_LIMIT && entry.turn >= turn - 1 && entry.turn <= turn;
  }).reverse();
  const ids = new Set(kept.map(e => e.actionId));
  for (const entry of kept) {
    if (entry.blockedBy?.some(id => !ids.has(id))) entry.blocked = true;
    entry.blockedBy = entry.blockedBy?.filter(id => ids.has(id));
  }
  return kept;
}

export function rememberRemoteAction(before: RemoteState, next: RemoteState, action: RemoteAction, undoWith?: string, handKnownId?: string, mergeLp = false): void {
  const previous = remotePosition(before), after = remotePosition(next);
  const cards = touchedCards(action, previous, after);
  const history = copyRemoteHistory(before.undoHistory ?? []);
  // A camera correction of a card it just placed (the first read named it early)
  // joins that placement: one Undo still removes the card in one step.
  if (action.type === "card.identified" && action.source === "auto" && action.cam?.ui !== "tap-read" &&
    !before.seats[action.seat].twin.find(c=>c.ref===action.cardRef)?.nameCandidates) {
    const ref = `${action.seat}:${action.cardRef}`, newest = [...history].sort((a,b)=>b.order-a.order)[0];
    if (newest && !newest.undone && newest.actorSeat === action.actorSeat && newest.action.type === "twin.place" && newest.action.source === "auto" &&
      `${newest.action.seat}:${newest.action.card.ref}` === ref && cards.every(c => newest.cards.includes(c)) && before.undo?.actionId === newest.actionId) {
      newest.after = after; newest.at = next.updatedAt;
      // The log strikes the joined read together with its placement.
      newest.merged = [...(newest.merged ?? []), action.idempotencyKey].slice(-LP_MERGE_LIMIT);
      next.undoHistory = prune(history, next.turn);
      next.undo = { actionId: newest.actionId, at: next.updatedAt, before: newest.before! };
      return;
    }
  }
  // Quick LP changes in a row join the first one: the same player, seat and reason, and nothing else happened at the table since it
  // (`updatedAt` is still its time). A change that asks for a result confirmation, or that ends a game, stays its own step.
  // So does one that cancels the step (a total of 0).
  if (mergeLp && action.type === "lp.change") {
    const newest = [...history].sort((a,b)=>b.order-a.order)[0];
    const total = newest?.action.type === "lp.change" ? newest.action.delta + action.delta : 0;
    if (newest && !newest.undone && !newest.blocked && !newest.blockedBy?.length && newest.before && newest.actorSeat === action.actorSeat &&
      newest.action.type === "lp.change" && newest.action.seat === action.seat && newest.action.reason === action.reason &&
      before.undo?.actionId === newest.actionId && newest.turn === before.turn &&
      before.updatedAt === newest.at && next.updatedAt - newest.at <= REMOTE_LP_MERGE_MS && (newest.merged?.length ?? 0) < LP_MERGE_LIMIT &&
      total !== 0 && Math.abs(total) <= 999999 &&
      !before.match?.pendingResult && !next.match?.pendingResult && !before.ended && !next.ended && !next.seats[action.seat].eliminated) {
      newest.after = after; newest.at = next.updatedAt;
      newest.action = { ...newest.action, delta: total };
      newest.merged = [...(newest.merged ?? []), action.idempotencyKey];
      next.undoHistory = prune(history, next.turn);
      next.undo = { actionId: newest.actionId, at: next.updatedAt, before: newest.before };
      return;
    }
  }
  for (const entry of history) if (!entry.undone && entry.cards.some(ref => cards.includes(ref)))
    (entry.blockedBy ??= []).push(action.idempotencyKey);
  const linked = undoWith && history.find(e => e.actionId === undoWith);
  if (linked) {
    if (linked.action.type === "effect.activated") linked.handPlacementId = action.idempotencyKey;
    if (!linked.blockedBy?.includes(action.idempotencyKey)) (linked.blockedBy ??= []).push(action.idempotencyKey);
  }
  history.push({ actionId: action.idempotencyKey, actorSeat: action.actorSeat, at: next.updatedAt, turn: before.turn,
    action, cards, order: Math.max(0, ...history.map(e=>e.order)) + 1, before: previous, after, blockedBy: [],
    ...(linked ? { undoWith: linked.actionId } : {}), ...(handKnownId ? { handKnownId } : {}) });
  next.undoHistory = prune(history, next.turn);
  next.undo = { actionId: action.idempotencyKey, at: next.updatedAt, before: previous };
}

function timerSetting(clock: RemoteMatchClock | undefined) {
  if (!clock) return clock;
  const setting = { ...clock };
  delete setting.startedAt; delete setting.remainingMs;
  return setting;
}

/** The timer as it would stand if the edit had not happened: the time played since the edit also counts on the old timer, and pauses still do not. */
function timerBeforeEdit(current: RemoteMatchClock | undefined, entry: RemoteUndoEntry, before: RemoteMatchClock, after: RemoteMatchClock | undefined): RemoteMatchClock {
  const used = (clock: RemoteMatchClock | undefined) => clock?.startedAt !== undefined ? entry.at - clock.startedAt
    : clock?.remainingMs !== undefined ? clock.minutes * 60_000 - clock.remainingMs : 0;
  const difference = used(before) - used(after);
  const restored = { ...before };
  delete restored.startedAt; delete restored.remainingMs;
  if (current?.startedAt !== undefined) return { ...restored, startedAt: current.startedAt - difference };
  if (before.startedAt === undefined && before.remainingMs === undefined && current?.remainingMs === undefined) return restored;
  const sinceEdit = current?.remainingMs !== undefined && after ? after.minutes * 60_000 - current.remainingMs : 0;
  const duration = before.minutes * 60_000;
  return { ...restored, remainingMs: Math.min(duration, Math.max(0, duration - sinceEdit - difference)) };
}

/** `sharedZones` false only for the replay of a saved log: it must give the same result as when it was recorded. */
function restoredPosition(state: RemoteState, entry: RemoteUndoEntry, fieldDeparturesOn = true, sharedZones = true): RemotePosition {
  const before = entry.before ?? (state.undo?.actionId === entry.actionId ? state.undo.before : undefined);
  const after = entry.after ?? (state.undo?.actionId === entry.actionId ? remotePosition(state) : undefined);
  remoteAssert(before && after, "Undo history is unavailable", 409, "UNDO_UNAVAILABLE");
  if (isRemoteTimerEdit(entry.action)) {
    const afterClock = after.match.clock;
    // First-player choice and reopening a game can start the clock without changing its duration.
    const clockMayHaveStarted = (remoteFirstPending(after.match) && !remoteFirstPending(state.match)) ||
      (after.match.phase === "result" && state.match.phase === "duel");
    const startedAt = afterClock?.startedAt === undefined && clockMayHaveStarted ? state.match.clock?.startedAt : undefined;
    const expectedClock = afterClock && startedAt !== undefined ? { ...afterClock, startedAt } : afterClock;
    const superseded = state.undoHistory?.some(item => item.order > entry.order && !item.undone && isRemoteTimerEdit(item.action));
    // Starting, pausing and continuing the timer between games is not a change of the timer.
    remoteAssert(!superseded && equal(timerSetting(state.match.clock), timerSetting(expectedClock)), "The match timer changed after this action", 409, "UNDO_CONFLICT");
    const clock = before.match.clock;
    const calledTurn = clock?.offAt === undefined ? clock?.called?.turn : undefined;
    remoteAssert(calledTurn == null || (state.match.phase === "duel" && state.turn >= calledTurn && state.turn <= calledTurn + REMOTE_EXTRA_TURNS),
      "The duel has moved beyond those extra turns", 409, "UNDO_CONFLICT");
    const restored = structuredClone(remotePosition(state));
    if (clock) restored.match.clock = structuredClone(clock);
    else delete restored.match.clock;
    if (startedAt !== undefined) startRemoteMatchClock(restored.match, startedAt);
    return restored;
  }
  // Candidate lists and the current game's result are derived from the restored
  // board. An earlier Undo may already have reopened this game; do not inverse
  // the same result twice. Declarations still follow normal inverse semantics.
  const withoutDerivedState = (position: RemotePosition) => {
    const copy = structuredClone(position);
    const activated = entry.handKnownId && copy.seats[entry.actorSeat].knownHand?.find(card => card.id === entry.handKnownId);
    if (activated) delete activated.revealExpired;
    // Device reports belong to the table; even a coalesced camera action must not undo them.
    copy.detection = structuredClone(state.detection ?? {});
    // Where a proxy is drawn on a camera picture is not a game action: no Undo moves it back, and a drag never blocks an Undo.
    if (state.proxyLayouts) copy.proxyLayouts = structuredClone(state.proxyLayouts); else delete copy.proxyLayouts;
    for (const origin of copy.effectTracking?.origins ?? []) if (origin.pool) delete origin.candidates;
    copy.ended = state.ended; copy.winnerSeat = state.winnerSeat;
    copy.match = structuredClone(state.match);
    // Rejecting or correcting an LP declaration resolves the request separately
    // from the original LP edit. Undoing that edit must not revive the request.
    const resolvedLp = entry.action.type === "lp.change" && after.match.pendingResult?.lpSeat !== undefined &&
      after.match.pendingResult.id === entry.actionId && state.match.pendingResult?.id !== entry.actionId;
    const pending = resolvedLp ? state.match.pendingResult : position.match?.pendingResult;
    if (pending) copy.match.pendingResult = structuredClone(pending);
    else delete copy.match.pendingResult;
    return copy;
  };
  const restored = restore(withoutDerivedState(before), withoutDerivedState(after), withoutDerivedState(remotePosition(state))) as RemotePosition;
  if (entry.handKnownId && state.seats[entry.actorSeat].knownHand?.some(card => card.id === entry.handKnownId && card.revealExpired)) {
    const seat = restored.seats[entry.actorSeat];
    seat.knownHand = seat.knownHand?.filter(card => card.id !== entry.handKnownId);
  }
  const lpSeat = restored.match.pendingResult?.lpSeat;
  if (lpSeat !== undefined && (restored.seats[lpSeat].resources.lp !== 0 || restored.seats[lpSeat].eliminated)) delete restored.match.pendingResult;
  // Returning a card to an ordered pile restores its old place. Other cards
  // that entered that pile later keep their newer positions, including reentries.
  const later = (state.undoHistory ?? []).filter(item => !item.undone && item.order > entry.order && item.before && item.after);
  for (const seat of before.seats) {
    const twins = restored.seats[seat.seat].twin;
    for (let i = seat.twin.length - 1; i >= 0; i--) {
      const old = seat.twin[i];
      if (!["graveyard", "banished"].includes(old.zone) || after.seats[seat.seat].twin.find(card => card.ref === old.ref)?.zone === old.zone) continue;
      const index = twins.findIndex(card => card.ref === old.ref && card.zone === old.zone);
      if (index < 0) continue;
      const newer = new Set(later.flatMap(item => item.after!.seats[seat.seat].twin.filter(card => card.zone === old.zone &&
        item.before!.seats[seat.seat].twin.find(previous => previous.ref === card.ref)?.zone !== old.zone).map(card => card.ref)));
      const [card] = twins.splice(index, 1);
      const anchor = (neighbor: typeof old) => neighbor.zone !== old.zone || newer.has(neighbor.ref) ? -1 :
        twins.findIndex(current => current.ref === neighbor.ref && current.zone === old.zone);
      const following = seat.twin.slice(i + 1).map(anchor).filter(n => n >= 0);
      const preceding = seat.twin.slice(0, i).map(anchor).filter(n => n >= 0);
      const first = twins.findIndex(current => current.zone === old.zone);
      const destination = following.length ? Math.min(...following) : preceding.length ? Math.max(...preceding) + 1 : first < 0 ? twins.length : first;
      twins.splice(destination, 0, card);
    }
  }
  if (entry.action.type === "pile.set") {
    const { seat, zone } = entry.action;
    const twins = restored.seats[seat].twin, old = before.seats[seat].twin.filter(card => card.zone === zone);
    const pile = new Map(twins.filter(card => card.zone === zone).map(card => [card.ref, card]));
    const ordered = old.flatMap(card => { const present = pile.get(card.ref); return present ? [present] : []; });
    const refs = new Set(ordered.map(card => card.ref));
    let index = 0;
    restored.seats[seat].twin = twins.map(card => card.zone === zone && refs.has(card.ref) ? ordered[index++] : card);
  }
  for (const seat of restored.seats) if (state.seats[seat.seat].accountDeleted) {
    seat.accountDeleted = true; seat.eliminated = true; seat.twin = []; seat.knownHand = [];
  }
  const living = restored.seats.filter(s=>!s.eliminated);
  restored.ended = remoteGameDecided(restored);
  restored.winnerSeat = restored.ended ? living[0]?.seat ?? null : null;
  // In FFA, undoing an earlier elimination can reopen a game ended by another
  // player's later action. The three-way inverse keeps that later result, so
  // remove it when the board again has more than one living seat.
  if (!restored.ended && restored.match && ["result", "done"].includes(restored.match.phase)) {
    restored.match.games.pop(); restored.match.phase = "duel";
    delete restored.match.winnerSeat; delete restored.match.firstChooser; delete restored.match.firstSeat;
  }
  // A later play may have used a cell after an unanswered departure defaulted.
  // Undo the destination and keep the replacement in its own cell.
  if (fieldDeparturesOn && entry.action.type === "twin.move" && entry.action.fieldDeparture) {
    const { seat, cardRef } = entry.action;
    const twins = restored.seats[seat].twin;
    const card = twins.find(candidate => candidate.ref === cardRef);
    if (card && remoteFieldZone(card.zone) && twins.some(other => other !== card && other.zone === card.zone &&
      (card.zone === "field" || card.slot !== undefined && other.slot === card.slot))) {
      parkRemoteFieldDeparture(card, state.updatedAt);
      const instance = restored.deckChecks.instances.find(item => item.seat === seat && item.refs.includes(cardRef));
      if (instance) {
        instance.zone = "departing";
        delete instance.slot;
        instance.public = false;
        instance.anchored = false;
      }
    }
    if (card?.zone === "departing" && card.departedFrom) card.departedFrom.needsChoice = true;
  }
  remoteAssert(!restored.attack || (restored.phase === "battle" && restored.turnSeat === restored.attack.attackerSeat &&
    ygoBattleAllowed(restored) && !restored.seats[restored.attack.attackerSeat].eliminated && !restored.seats[restored.attack.targetSeat].eliminated),
    "Resolve or undo the later attack before undoing this action", 409, "UNDO_CONFLICT");
  for (const origin of restored.effectTracking?.origins ?? []) if (origin.pool)
    origin.candidates = availableEffectCandidates({...restored,updatedAt:state.updatedAt,undo:null}, origin.pool, origin.seat, origin.minimumCopies, origin.searchSource);
  // A later move of another card may have occupied the slot this undo would restore.
  for (const seat of restored.seats) for (const card of seat.twin) {
    const slot = remotePhysicalSlot(card.zone, card.slot);
    if (slot === undefined && card.zone !== "field") continue;
    const collides = (cards: typeof seat.twin) => cards.some(c => c.ref !== card.ref && c.zone === card.zone &&
      (card.zone === "field" || remotePhysicalSlot(c.zone, c.slot) === slot));
    const old = before.seats[seat.seat].twin;
    remoteAssert(!collides(seat.twin) || (old.some(c => c.ref === card.ref && c.zone === card.zone && c.slot === card.slot) && collides(old)),
      "Cannot undo: the original physical field slot is occupied", 409, "UNDO_CONFLICT");
  }
  // Facing seats share their Extra Monster Zones: a card that this Undo puts back must find that zone free on both sides.
  if (sharedZones) for (const seat of restored.seats) {
    const facingIndex = remoteFacingSeat(seat.seat, state.seatCount);
    const facing = facingIndex === null ? undefined : restored.seats[facingIndex];
    if (!facing || facing.eliminated) continue;
    for (const card of seat.twin) {
      const slot = card.zone === "extra-monster" ? remotePhysicalSlot(card.zone, card.slot) : undefined;
      if (slot === undefined || state.seats[seat.seat].twin.some(c => c.ref === card.ref && c.zone === card.zone && c.slot === card.slot)) continue;
      remoteAssert(!facing.twin.some(c => c.zone === "extra-monster" && remotePhysicalSlot(c.zone, c.slot) === remoteMirrorEmzSlot(slot)),
        "Cannot undo: the original physical field slot is occupied", 409, "UNDO_CONFLICT");
    }
  }
  // A Trap Monster's held Spell & Trap Zone counts as taken: never restore a hold onto a used zone, or a card onto a held one.
  for (const seat of restored.seats) {
    const held = (cards: typeof seat.twin) => cards.some(a => a.trapZone !== undefined && cards.some(b => b.ref !== a.ref &&
      (b.trapZone === a.trapZone || b.zone === "spell-trap" && remotePhysicalSlot(b.zone, b.slot) === a.trapZone)));
    remoteAssert(!held(seat.twin) || held(before.seats[seat.seat].twin), "Cannot undo: that Spell & Trap Zone is in use", 409, "UNDO_CONFLICT");
  }
  return restored;
}

/** `restore` false skips the last check (a dry run of the restore, the slow part); Undo itself always runs it. */
export function remoteUndoReason(state: RemoteState, entry: RemoteUndoEntry, actorSeat: number, restore = true, linked = false, fieldDeparturesOn = true, sharedZones = true): string | undefined {
  const gameNumber = (position: RemotePosition) => position.match.games.length + (position.ended ? 0 : 1);
  if ((state.match?.phase === "siding" && !isRemoteTimerEdit(entry.action)) || (entry.before?.match && gameNumber(entry.before) !== gameNumber(state))) return "Undo cannot cross games";
  const clock = state.match.clock;
  if (clock?.offAt === undefined && clock?.called?.turn != null && entry.before && entry.after &&
    entry.before.turn < clock.called.turn && entry.after.turn >= clock.called.turn) return "Undo cannot change which turn time was called";
  if (entry.actorSeat !== actorSeat) return "You can only undo your own actions";
  if (entry.undone) return "This action has already been undone";
  if (entry.turn < state.turn - 1 || entry.turn > state.turn) return "Undo is limited to the current and previous turn";
  if (entry.blocked || entry.blockedBy?.length) return entry.action.type === "lp.change" && entry.after?.match.pendingResult?.lpSeat !== undefined
    ? "Undo the seat owner's LP confirmation first" : "A later action touched the same card; undo that action first";
  const newest = [...(state.undoHistory ?? [])].sort((a,b)=>b.order-a.order).find(e => e.actorSeat === actorSeat && !e.undone);
  if (entry.handPlacementId && !linked) return "Undo the linked placement to undo this activation";
  if (!linked && newest?.actionId !== entry.actionId && entry.cards.length !== 1) return "Undo your newer actions first; only single-card actions can be targeted out of order";
  if (restore) try {
    if (entry.undoWith) restoreRemoteUndo(state, entry, fieldDeparturesOn, sharedZones);
    else restoredPosition(state, entry, fieldDeparturesOn, sharedZones);
  } catch (error) { return (error as Error).message; }
}

/**
 * Newest first, with complete action params even when the room's event page has rolled over.
 * `reasons: "newest"` runs the restore check only for the newest entry (the Undo button); older entries get the quick
 * checks, and a restore conflict there shows when Undo is pressed. A saved old-format entry keeps its stored reason.
 */
export function remoteUndoHistory(state: RemoteState, actorSeat: number, reasons: "all" | "newest" = "all"): RemoteUndoEntry[] {
  return [...(state.undoHistory ?? [])].sort((a,b)=>b.order-a.order).filter(e => e.actorSeat === actorSeat && !e.undone).map((entry, index) => {
    const { before: _before, after: _after, blockedBy: _blockedBy, blocked: _blocked, ...summary } = entry;
    return { ...summary, reason: entry.before && entry.after ? remoteUndoReason(state, entry, actorSeat, reasons === "all" || index === 0) : entry.reason };
  });
}

function reverseUndoEntry(state: RemoteState, entry: RemoteUndoEntry, fieldDeparturesOn: boolean, sharedZones: boolean): RemoteState {
  const restored = restoredPosition(state, entry, fieldDeparturesOn, sharedZones);
  const history = copyRemoteHistory(state.undoHistory!);
  for (const item of history) {
    item.blockedBy = item.blockedBy?.filter(id => id !== entry.actionId);
    if (item.turn > restored.turn) item.turn = restored.turn;
    if (item.actionId === entry.actionId) { item.undone = true; delete item.before; delete item.after; }
  }
  return { ...restored, updatedAt: state.updatedAt, undo: null, undoHistory: prune(history, restored.turn) };
}

function restoreRemoteUndo(state: RemoteState, entry: RemoteUndoEntry, fieldDeparturesOn: boolean, sharedZones: boolean): RemoteState {
  const next = reverseUndoEntry(state, entry, fieldDeparturesOn, sharedZones);
  if (!entry.undoWith) return next;
  const previous = next.undoHistory?.find(item => item.actionId === entry.undoWith);
  remoteAssert(previous, "The linked action is outside Undo history", 409, "UNDO_UNAVAILABLE");
  const reason = remoteUndoReason(next, previous, entry.actorSeat, false, true, fieldDeparturesOn, sharedZones);
  remoteAssert(!reason, reason ?? "Undo unavailable", 409, "UNDO_CONFLICT");
  return restoreRemoteUndo(next, previous, fieldDeparturesOn, sharedZones);
}

/** Every other action that one Undo of `targetActionId` also reverses: its linked actions, and the actions merged into any of them. */
export function remoteUndoLinkedIds(state: RemoteState, targetActionId: string): string[] {
  const entry = (id: string) => state.undoHistory?.find(item => item.actionId === id);
  const ids: string[] = [...(entry(targetActionId)?.merged ?? [])];
  let id = targetActionId;
  for (let links = 0; links < 2; links++) {
    const linked = entry(id)?.undoWith;
    if (!linked) break;
    ids.push(linked, ...(entry(linked)?.merged ?? []));
    id = linked;
  }
  return ids;
}

export function undoRemoteAction(state: RemoteState, action: Extract<RemoteAction, {type: "undo"}>, fieldDeparturesOn = true, pausedClock = true, sharedZones = true): RemoteState {
  const entry = state.undoHistory?.find(e => e.actionId === action.targetActionId);
  remoteAssert(entry, "Undo is limited to your last 20 recent actions in the current and previous turn", 409, "UNDO_UNAVAILABLE");
  const reason = remoteUndoReason(state, entry, action.actorSeat, false, false, fieldDeparturesOn, sharedZones);
  remoteAssert(!reason, reason ?? "Undo unavailable", 409, "UNDO_CONFLICT");
  const next = restoreRemoteUndo(state, entry, fieldDeparturesOn, sharedZones);
  next.updatedAt = action.at ?? state.updatedAt;
  const before = entry.before?.match?.clock;
  if (pausedClock && isRemoteTimerEdit(entry.action) && entry.before && before) {
    next.match = { ...next.match, clock: timerBeforeEdit(state.match.clock, entry, before, entry.after?.match?.clock) };
  }
  if (next.match.phase === "duel" && !remoteFirstPending(next.match)) {
    startRemoteMatchClock(next.match, next.updatedAt);
  }
  // The legacy `undo` pointer is the same live and in replay: no shared-zone check here.
  const latest = [...next.undoHistory!].reverse().find(e => !e.undone && !remoteUndoReason(next, e, e.actorSeat, true, false, fieldDeparturesOn, false));
  if (latest?.before) next.undo = { actionId: latest.actionId, at: latest.at, before: freezeRemoteValue(remotePosition(restoreRemoteUndo(next, latest, fieldDeparturesOn, false))) };
  return next;
}

const summonName = (kind: string) => `${kind === "xyz" ? "Xyz" : kind[0].toUpperCase() + kind.slice(1)} Summon`;
/** Public log labels use identities only when the physical card was public. */
export function remoteUndoLabel(action: RemoteAction, position?: RemotePosition): string {
  const ref = action.type === "twin.place" ? action.card.ref : "cardRef" in action ? action.cardRef : undefined;
  // After a control change the card stands on the other side: look there.
  const seat = action.type === "twin.control" ? action.toSeat : "seat" in action ? action.seat : action.actorSeat;
  const twin = position?.seats[seat].twin.find(c=>c.ref===ref);
  const name = twin && remotePublicCard(twin) ? twin.name ?? position?.deckChecks.instances.find(i=>i.seat===seat && i.refs.includes(twin.ref))?.name ?? "Card" : "Card";
  const zone = (z: string, slot?: number) => ({departing:"Off the field", monster:"M", "spell-trap":"S", pendulum:"P", "extra-monster":"EMZ"}[z] ?? z) + (slot ?? "");
  switch (action.type) {
    case "time.set": return `Set the timer to ${remoteTimerDurationLabel(action.minutes)}`;
    case "time.off": return "Turned off the match timer";
    case "twin.move": return `${name} → ${action.deckPlacement === "top" ? "Top of Deck" : action.deckPlacement === "shuffle" ? "Deck (shuffle)" : zone(action.zone, action.slot)}`;
    case "twin.place": return action.practiceProxy ? `${name} (proxy) placed → ${zone(action.zone, action.card.slot)}` : action.summon ? `${summonName(action.summon.kind)}: ${name} (${action.summon.materialRefs.length} material${action.summon.materialRefs.length === 1 ? "" : "s"})` : `${name} placed → ${zone(action.zone, action.card.slot)}`;
    case "twin.attach": return `${summonName(action.kind)}: ${name} (${action.materialRefs.length} material${action.materialRefs.length === 1 ? "" : "s"})`;
    case "twin.detach": return `${name}: material detached`;
    case "twin.flip": return action.tokenStats ? `${name} ATK/DEF set` : `${name} flipped ${action.faceUp ? "up" : "down"}`;
    case "twin.remove": return `${name} removed`;
    case "twin.counters": return `${name} ${action.delta > 0 ? "+" : "−"}${Math.abs(action.delta)} counter${Math.abs(action.delta) === 1 ? "" : "s"}`;
    case "twin.equip": return action.target ? `${name} equipped` : `${name} unequipped`;
    case "twin.control": return `${name}: control changed`;
    case "hand.add": return "Added card to hand";
    case "hand.reveal": return "Revealed card in hand";
    case "hand.forget": return "Forgot known hand card";
    case "hand.count": return "Changed hand count";
    case "hand.draw": return `Drew ${action.count} card${action.count===1?'':'s'}`;
    case "deck.count": return "Changed Deck count";
    case "pile.order": return `${action.zone === "graveyard" ? "Graveyard" : action.zone === "banished" ? "Banished" : "Extra Deck"} order changed`;
    case "pile.set": return `${action.zone === "graveyard" ? "Graveyard" : "Banished pile"} updated`;
    case "monsters.tribute": return `Tribute: ${action.targets.length} monster${action.targets.length === 1 ? "" : "s"} sent to the Graveyard`;
    case "pile.lift": return `${action.zone === "graveyard" ? "Graveyard" : "Banished"} ${action.destination === "deck" ? "shuffled into Deck" : "picked up"} (${action.cardRefs.length} card${action.cardRefs.length === 1 ? "" : "s"})`;
    case "lp.change": return `${action.delta < 0 ? "−" : "+"}${Math.abs(action.delta)} LP`;
    case "phase.set": return action.phase;
    case "chain.ok": return "OK";
    case "turn.end": return "Passed the turn";
    default: return action.type;
  }
}
