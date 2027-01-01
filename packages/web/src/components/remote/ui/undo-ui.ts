import { remoteUndoLabel, type RemoteAction, type RemoteState, type RemoteSystemAction, type RemoteUndoEntry } from "@yugidraft/shared/remote";
import { PHASE_LONG, cellKeyOf, zoneLabel } from "./model";

type AnyAction = RemoteAction | RemoteSystemAction;

/** Short zone names for the Undo label: "Dark Magician → M3". */
function zoneShort(zone: string, slot?: number): string {
  const n = slot ?? "";
  switch (zone) {
    case "monster": return `M${n}`;
    case "spell-trap": return `S${n}`;
    case "pendulum": return `P${n}`;
    case "extra-monster": return `EMZ${n}`;
    case "field": return "Field";
    case "graveyard": return "GY";
    case "banished": return "Banished";
    case "hand": return "Hand";
    case "extra": return "Extra Deck";
    case "deck": return "Deck";
    default: return zone;
  }
}

/** Refs of the physical cards an action touches. Empty for actions that are not about one card. */
export function actionCardRefs(action: AnyAction): string[] {
  switch (action.type) {
    case "twin.move": case "twin.flip": case "twin.remove": return [action.cardRef];
    case "pile.lift": return action.cardRefs;
    case "monsters.tribute": return action.targets.map(t => t.cardRef);
    case "twin.place": return action.card.ref ? [action.card.ref] : [];
    case "card.identified": return action.cardRef ? [action.cardRef] : [];
    case "effect.activated": return action.source.cardRef ? [action.source.cardRef] : [];
    case "attack.declare": return [action.attackerCardRef, action.targetCardRef].filter((ref): ref is string => !!ref);
    default: return [];
  }
}

/**
 * The short label of an undo entry (the history list and the "Undid" note). Returns null when the action has no short form,
 * so the caller falls back to the longer log line.
 */
export function shortUndoLabel(event: { action: unknown }, cardName: (seat: number, ref: string) => string | undefined, name: (seat: number) => string, state?: RemoteState): string | null {
  const a = event.action as AnyAction;
  switch (a.type) {
    case "time.set": case "time.off": return remoteUndoLabel(a);
    case "twin.move": {
      const moved = a.setRef ? cardName(a.seat, a.setRef) : undefined;
      return `${a.name ?? moved ?? cardName(a.seat, a.cardRef) ?? "Card"} → ${zoneShort(a.zone, a.slot)}`;
    }
    case "twin.place":
      // The timer put an activated hand card in its pile: name what happened, as the toast does.
      if (a.fromActivation) return `${a.card.name ?? cardName(a.seat, a.card.ref) ?? "Card"} activated from hand → ${zoneShort(a.zone, a.card.slot)}`;
      return `${a.card.name ?? cardName(a.seat, a.card.ref) ?? "Card"} placed → ${zoneShort(a.zone, a.card.slot)}`;
    case "twin.counters": {
      const field = state?.seats[a.seat]?.twin;
      const card = field?.find(c => c.ref === a.cardRef);
      const key = card && cellKeyOf(card, field);
      const zone = key === "e1" || key === "e2" ? `EMZ${key[1]}` : key ? zoneLabel(key) : "off field";
      return `${name(a.seat)} ${zone} · ${remoteUndoLabel(a, state)}`;
    }
    case "twin.flip": return `${cardName(a.seat, a.cardRef) ?? "Card"} flipped ${a.faceUp ? "up" : "down"}`;
    case "twin.remove": return `${cardName(a.seat, a.cardRef) ?? "Card"} removed`;
    case "monsters.tribute": return `Tribute (${a.targets.length})`;
    case "pile.lift": return remoteUndoLabel(a);
    case "lp.change": return `${name(a.seat)} ${a.delta < 0 ? "−" : "+"}${Math.abs(a.delta)} LP`;
    case "phase.set": return PHASE_LONG[a.phase] ?? a.phase;
    case "chain.ok": return "OK";
    default: return null;
  }
}

/** What an Undo came to. `reason` is the text for the player: the known block reason or the server's refusal. */
export type UndoResult = { ok: true } | { ok: false; reason: string };

/**
 * The one place that knows how to go back a phase: phase.set to the earlier phase. The caller picks the target,
 * the previous phase from `previousYgoPhase(state)` or the earlier phase the player clicked.
 */
export function phaseBackAction(actorSeat: number, phase: string): RemoteAction {
  return { type: "phase.set", actorSeat, phase } as RemoteAction;
}

/**
 * My own recent actions, newest first, from the server's undo history (it already holds the rejection reason
 * for an action that cannot be undone now). A solo table plays every seat, so it shows all of them.
 */
export function ownUndoEntries(state: RemoteState, solo: boolean, mySeat: number): RemoteUndoEntry[] {
  return [...(state.undoHistory ?? [])].filter(entry => !entry.undone && (solo || entry.actorSeat === mySeat)).sort((a, b) => b.order - a.order);
}
