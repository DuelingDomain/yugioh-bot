import { cloneRemoteCurrent } from "../position.js";
import { applyRemoteGive, applyRemoteHand, HAND_ACTIVATION_FALLBACK_MS, HAND_ACTIVATION_LINK_MS, moveRemoteCardToHand, pendingRemoteHandActivations, reduceRemoteHandAction, restoreOwnerIdentity, sendGivenCardsHome } from "../hand.js";
import { rememberRemoteAction, undoRemoteAction } from "../undo.js";
import { ensureRemoteMatch, finishRemoteGame, initialRemoteMatch, remoteGameDecided, reduceRemoteMatch, remoteActionLocksOwnFirst, remoteFirstPending, remoteOwnFirstPending, syncRemoteSideStart } from "../match.js";
import { REMOTE_EXTRA_TURNS } from "../match-contract.js";
import { isRemoteTimerEdit, pauseRemoteMatchClock, remoteConfiguredMatchMinutes, remoteTimeLpLeaders, remoteTimeTurn } from "../match-clock.js";
import { remoteActionEventSchema, remoteActionSchema, remoteActivationKey, remoteActivationNotice, remoteAssert, remoteOrderedPileContains, remoteSummonKinds, type RemoteAction, type TwinCard } from "../actions.js";
import type { GameModule, RemoteSeatState, RemoteState } from "../types.js";
import { resolveAttack } from "../attack-resolver.js";
import { parseRemoteCommand } from "../command-parser.js";
import { initialDeckChecks, isInRemoteDeck, remotePhysicalSlot, remotePublicCard, type RemoteReductionContext } from "../deck-checks.js";
import { applyLiveDeckChecks } from "../live-deck-checks.js";
import { cameraTwinGuardOn, clearTwinConfirmation, guardTwinPlacement, obsoleteCameraTwinAction, parkRemoteFieldDeparture, pruneRemoteProxyLayouts, remoteCardIsProxy, remoteFieldZone, remoteProxyClashMessage, remoteProxyInSlot, remoteProxyLayoutKey, remoteProxyOnField, sameTwinIdentity } from "../twin-placement.js";

import { applyRemoteEffectTracking, availableEffectCandidates } from "../effect-tracking.js";
import { battleEnteredThisTurn, ygoBattleAllowed, ygoPhases as phases } from "../phases.js";
export { ygoBattleAllowed } from "../phases.js";

/** The mirrored Extra Monster Zone slot in the facing seat's view (1 <-> 2). */
export const remoteMirrorEmzSlot = (slot: number): 1 | 2 => (slot === 1 ? 2 : 1);

/**
 * The seat that faces `seat` and shares its Extra Monster Zones:
 * 2-player pairs 0<->1; 3-player pairs 0<->1 (seat 2 is unpaired); 4-player pairs 0<->1 and 2<->3.
 */
export function remoteFacingSeat(seat: number, seatCount: number): number | null {
  if (seatCount === 2) return seat === 0 ? 1 : seat === 1 ? 0 : null;
  if (seatCount === 3) return seat === 0 ? 1 : seat === 1 ? 0 : null;
  if (seatCount === 4) return seat >= 0 && seat < 4 ? seat ^ 1 : null;
  return null;
}

/** Checks whether an Extra Monster Zone slot is occupied on either `seatIndex` or its facing seat (ordinary cards and proxies). */
export function remoteEmzSlotOccupant(
  seats: readonly RemoteSeatState[],
  seatCount: number,
  seatIndex: number,
  slot: number,
  exceptRef?: string,
  materials: readonly string[] = [],
): { seat: number; card: TwinCard } | undefined {
  const physicalSlot = remotePhysicalSlot("extra-monster", slot);
  if (physicalSlot === undefined) return undefined;
  const own = seats[seatIndex];
  const ownCard = own?.twin.find(card =>
    card.ref !== exceptRef && !materials.includes(card.ref) &&
    card.zone === "extra-monster" && remotePhysicalSlot(card.zone, card.slot) === physicalSlot
  );
  if (ownCard) return { seat: seatIndex, card: ownCard };
  const facingIndex = remoteFacingSeat(seatIndex, seatCount);
  const facing = facingIndex !== null ? seats[facingIndex] : undefined;
  if (!facing || facing.eliminated) return undefined;
  const mirrored = remoteMirrorEmzSlot(physicalSlot);
  const facingCard = facing.twin.find(card =>
    card.ref !== exceptRef &&
    card.zone === "extra-monster" && remotePhysicalSlot(card.zone, card.slot) === mirrored
  );
  return facingCard ? { seat: facingIndex!, card: facingCard } : undefined;
}

const zones = [
  { id: "monster", name: "Monster", shape: "row" }, { id: "spell-trap", name: "Spell / Trap", shape: "row" },
  { id: "extra-monster", name: "Extra Monster", shape: "row" }, { id: "field", name: "Field", shape: "single" },
  { id: "graveyard", name: "Graveyard", shape: "pile" }, { id: "banished", name: "Banished", shape: "pile" },
  { id: "hand", name: "Hand (hidden)", shape: "pile" }, { id: "deck", name: "Deck (hidden)", shape: "pile" },
  { id: "extra", name: "Extra Deck", shape: "pile" }, { id: "pendulum", name: "Pendulum", shape: "row" },
  { id: "hand-reveal", name: "Hand reveal", shape: "pile" },
  { id: "material", name: "Xyz material", shape: "pile" },
] as const;
const MONSTER_ZONES = new Set(["monster", "extra-monster"]);
/** Nibiru, the Primal Being and its alternate art. */
const NIBIRU_IDS: ReadonlySet<number> = new Set([27204311, 27204313]);
const FIELD_ZONES = new Set(["monster", "extra-monster", "spell-trap", "field", "pendulum"]);
const TYPE_PENDULUM = 0x1000000;
/** A material that the summon may take: on the field, or sent to the hand by the camera moments ago. */
const SUMMON_DEPARTURE_MS = 30_000;
/** A rule-default pile departure holds its Xyz materials this long (then they go to the GY with the Xyz). */
const PILE_HOLD_MS = 6_000;
/** A card the camera just sent from the field: to the hand, or (guard 6) to the GY, banished or Extra Deck by default. */
const lifted = (card: TwinCard, at: number, monster: boolean, window = SUMMON_DEPARTURE_MS) => (card.zone === "hand" || card.zone === "graveyard" || card.zone === "banished" || card.zone === "extra" || card.zone === "departing") &&
  !!card.departedFrom && (card.zone === "hand" || card.zone === "departing" || !!card.departedFrom.auto) && (!monster || MONSTER_ZONES.has(card.departedFrom.zone)) &&
  card.departedFrom.at !== undefined && at - card.departedFrom.at <= window;
const validMaterial = (card: TwinCard | undefined, top: TwinCard, at: number): card is TwinCard => !!card && card !== top &&
  (MONSTER_ZONES.has(card.zone) || lifted(card, at, true));
function takeMaterial(seat: RemoteSeatState, top: TwinCard, ref: string, at: number): TwinCard {
  const card = seat.twin.find(c => c.ref === ref);
  remoteAssert(validMaterial(card, top, at), "A material must be a monster on the field or one that just left it", 409);
  for (const key of ["slot", "departedFrom", "trapZone", "equippedTo", "publicIdentity"] as const) delete card[key];
  if (cardKnown(card)) card.faceUp = true;
  card.position = "attack";
  return card;
}
const cardKnown = (card: Pick<TwinCard, "cardId" | "passcode" | "name">) => !!(card.cardId || card.passcode || card.name);
/** A card another player controls goes back to its owner's twin when it leaves the field: the owner gets it and its identity. */
function returnToOwner(seats: readonly RemoteSeatState[], holder: RemoteSeatState, card: TwinCard, dropIfOwnerOut = false) {
  if (card.ownerSeat === undefined) return;
  const owner = card.ownerSeat !== holder.seat ? seats[card.ownerSeat] : undefined;
  delete card.ownerSeat;
  if (owner && !owner.eliminated && !owner.twin.some(c => c.ref === card.ref)) {
    const i = holder.twin.indexOf(card); if (i >= 0) holder.twin.splice(i, 1);
    owner.twin.push(card); restoreOwnerIdentity(card);
  } else if (dropIfOwnerOut && owner?.eliminated) {
    // The owner is out and has no pile any more: the card just leaves the board, never into the holder's Graveyard.
    const i = holder.twin.indexOf(card); if (i >= 0) holder.twin.splice(i, 1);
  }
}
/** Send a card to the Graveyard (end of the pile). A controlled card goes to its owner's Graveyard. */
function sendToGrave(seats: readonly RemoteSeatState[], holder: RemoteSeatState, card: TwinCard, dropIfOwnerOut = false) {
  delete card.materialOf;
  const i = holder.twin.indexOf(card); if (i >= 0) holder.twin.splice(i, 1);
  holder.twin.push(card); card.zone = "graveyard";
  returnToOwner(seats, holder, card, dropIfOwnerOut);
}
/** Xyz: the materials go under the card (an Xyz material brings its own: rank-up). Others: the materials go to the GY. */
function applySummon(seats: readonly RemoteSeatState[], seat: RemoteSeatState, top: TwinCard, kind: (typeof remoteSummonKinds)[number], refs: readonly string[], at: number, strict: boolean, dropIfOwnerOut = false) {
  if (kind === "xyz") remoteAssert(MONSTER_ZONES.has(top.zone) && top.faceUp, "Xyz materials need a face-up Xyz Monster on the field", 409);
  // A camera placement keeps a good read: a material that changed since the read (moved to the GY …) is skipped, not fatal.
  const usable = refs.filter(ref => validMaterial(seat.twin.find(c => c.ref === ref), top, at));
  if (strict) remoteAssert(usable.length === refs.length, "A material must be a monster on the field or one that just left it", 409);
  for (const ref of usable) {
    const card = takeMaterial(seat, top, ref, at);
    if (kind !== "xyz") {
      sendToGrave(seats, seat, card, dropIfOwnerOut); continue;
    }
    const carried = card.materials ?? [];delete card.materials;
    top.materials = [...(top.materials ?? []).filter(m => m !== card.ref && !carried.includes(m)), ...carried, card.ref];
    for (const m of carried) { const under = seat.twin.find(c => c.ref === m); if (under) under.materialOf = top.ref; }
    card.zone = "material"; card.materialOf = top.ref;
  }
}
/** Trap Monster zones and Equip links last only while the cards are on the field. */
function clearZoneLinks(state: RemoteState, at: number, dropIfOwnerOut = false) {
  // Xyz materials stay only under a face-up Xyz Monster on the field; else they go to the GY (bottom first).
  // A camera lift to the hand (the default for a card out of view) holds them for 30 s: the Xyz may come back.
  for (const seat of state.seats) {
    // A token that left the Monster Zones (sent anywhere, or taken as a material) disappears.
    if (seat.twin.some(card => card.token && !MONSTER_ZONES.has(card.zone))) seat.twin = seat.twin.filter(card => !card.token || MONSTER_ZONES.has(card.zone));
    for (const card of seat.twin) if (card.zone !== "material") delete card.materialOf;
    for (const card of [...seat.twin]) if (card.materials) {
      const keep = card.zone === "departing" || MONSTER_ZONES.has(card.zone) && card.faceUp || !!card.departedFrom?.auto && lifted(card, at, true, card.zone === "hand" ? SUMMON_DEPARTURE_MS : PILE_HOLD_MS);
      const live = card.materials.map(ref => seat.twin.find(c => c.ref === ref)).filter((m): m is TwinCard => !!m && m.zone === "material" && m.materialOf === card.ref);
      if (!keep) for (const m of live) sendToGrave(state.seats, seat, m, dropIfOwnerOut);
      if (keep && live.length) card.materials = live.map(m => m.ref); else delete card.materials;
    }
    for (const card of [...seat.twin]) if (card.zone === "material" && !seat.twin.some(c => c.ref === card.materialOf && c.materials?.includes(card.ref))) {
      sendToGrave(state.seats, seat, card, dropIfOwnerOut);
    }
  }
  // A practice proxy that left the field (to a pile, the hand or the Deck) disappears, like a token. Under an Xyz Monster it stays.
  for (const seat of state.seats) if (seat.twin.some(card => card.proxy))
    seat.twin = seat.twin.filter(card => !card.proxy || FIELD_ZONES.has(card.zone) || card.zone === "material");
  for (const seat of state.seats) for (const card of seat.twin) {
    const confirmed = card.identityConfirmed;
    const pendingOrigin = card.zone === "departing" ? card.departedFrom : undefined;
    if (confirmed && (confirmed.seat !== seat.seat || confirmed.zone !== (pendingOrigin?.zone ?? card.zone) ||
      confirmed.slot !== (pendingOrigin?.slot ?? card.slot))) delete card.identityConfirmed;
    if (card.knownFaceDown && (!card.publicIdentity || card.faceUp || card.zone !== "departing" && !remoteFieldZone(card.zone))) delete card.knownFaceDown;
    if (card.deckTop && card.zone !== "deck") delete card.deckTop;
    if (card.trapZone !== undefined && !MONSTER_ZONES.has(card.zone)) delete card.trapZone;
    if (card.counters !== undefined && !FIELD_ZONES.has(card.zone)) delete card.counters;
    if (card.equippedTo && (!FIELD_ZONES.has(card.zone) || !state.seats[card.equippedTo.seat]?.twin.some(c => c.ref === card.equippedTo!.ref && MONSTER_ZONES.has(c.zone)))) delete card.equippedTo;
  }
}
/** Graveyard and banished piles are ordered by the twin list: oldest first, newest last. Undo restores the list as it was. */
const enteringPile = (from: string, to: string) => from !== to && (to === "graveyard" || to === "banished");
function reduce(state: RemoteState, input: RemoteAction, context?: RemoteReductionContext): RemoteState {
  const parsed = (context?.replay ? remoteActionEventSchema : remoteActionSchema).safeParse(input);
  remoteAssert(parsed.success, "Invalid remote action");
  const action = parsed.data;
  const fieldDeparturesOn = !context?.replay || context.fieldDepartureVersion === 1;
  const nameInPlace = !context?.replay || context.nameInPlace === 1;
  if ((action.type === "twin.place" && action.vacatedRef) ||
      (action.type === "twin.move" && (action.vacatedRef || action.fieldDeparture || action.deckPlacement)))
    remoteAssert(fieldDeparturesOn, "Field departure rules are unavailable");
  let deckAction = action;
  let linkedHandActivation: ReturnType<typeof pendingRemoteHandActivations>[number] | undefined;
  let correctedFallbackId: string | undefined;
  /** A token action changes table state only: it skips deck, effect and hand tracking. */
  let tokenAction = false;
  const at = action.at ?? state.updatedAt;
  remoteAssert(at >= state.updatedAt, "Action time precedes state");
  remoteAssert(state.seats[action.actorSeat], "Invalid actor seat");
  if (!state.match) state = ensureRemoteMatch(cloneRemoteCurrent(state));
  if (isRemoteTimerEdit(action)) {
    // A solo practice table has no clock.
    if (state.seatCount === 1) return state;
    const edits = !context?.replay || context.matchTimerEdits === 1;
    const clock = state.match.clock;
    if (state.match.phase === "done" || clock?.result) return state;
    if (action.type === "time.off" ? !clock?.minutes || clock.offAt !== undefined : !edits) return state;
    const next = cloneRemoteCurrent(state);
    if (action.type === "time.off") next.match.clock!.offAt = at;
    else next.match.clock = {
      minutes: action.minutes, tie: "draw",
      configuredMinutes: remoteConfiguredMatchMinutes(clock) ?? 0,
      ...(state.match.phase === "duel" && !remoteFirstPending(state.match) ? { startedAt: at } : {}),
    };
    next.updatedAt = at;
    // Tournament hosts retain the original permanent shutoff.
    if (edits && !(state.tournament && action.type === "time.off")) rememberRemoteAction(state, next, action);
    return next;
  }
  if (action.type === "detection.mode") {
    if (action.reason === "start" && state.detection?.[action.actorSeat]?.mode === action.mode) return state;
    return { ...cloneRemoteCurrent(state), detection: { ...state.detection, [action.actorSeat]: { mode: action.mode, at } }, updatedAt: at };
  }
  if (action.type === "twin.layout") {
    // Where a proxy is drawn. Like a device report it makes no Undo entry, settles no pending confirmation and is not part of the game record a player reads.
    remoteAssert(!state.ended, "Game has ended", 409);
    remoteAssert(!state.seats[action.actorSeat].eliminated, "Actor seat is eliminated", 403);
    const holder = state.seats[action.seat];
    const card = holder && !holder.eliminated ? holder.twin.find(c => c.ref === action.cardRef) : undefined;
    remoteAssert(card && remoteProxyOnField(card, action.seat), "Only a proxy on the field can be moved on the camera picture", 409);
    remoteAssert(action.actorSeat === action.seat || action.actorSeat === card.ownerSeat, "Only the controller or the owner can move this proxy", 403);
    const key = remoteProxyLayoutKey(action.seat, action.cardRef), old = state.proxyLayouts?.[key];
    const round = (n: number) => Math.round(n * 10000) / 10000;
    const layout = action.layout ? { ...(action.layout.x !== undefined && action.layout.y !== undefined ? { x: round(action.layout.x), y: round(action.layout.y) } : {}),
      ...(action.layout.scale !== undefined && action.layout.scale !== 1 ? { scale: round(action.layout.scale) } : {}) } : {};
    const empty = !Object.keys(layout).length;
    if (empty ? !old : JSON.stringify(old) === JSON.stringify(layout)) return state;
    const next = cloneRemoteCurrent(state);
    next.proxyLayouts = { ...next.proxyLayouts };
    if (empty) delete next.proxyLayouts[key]; else next.proxyLayouts[key] = layout;
    pruneRemoteProxyLayouts(next);
    next.updatedAt = at;
    return next;
  }
  // A seat that left cannot touch the match flow (Ready, Not ready, a first-choice pick, Continue) or stall a countdown. The clock check stays open to everyone.
  if (state.seats[action.actorSeat].accountDeleted && action.type !== "side.timeout" && /^(match|side)\./.test(action.type)) remoteAssert(false, "You left this match", 403, "LEFT_MATCH");
  if (action.type === "player.leave") remoteAssert(!state.seats[action.actorSeat].accountDeleted, "You already left this match", 409, "ALREADY_LEFT");
  // A leave during a live game only concedes that game, unless the player confirmed that they quit the match: the siding countdown can end
  // before the request arrives. Historic events have no `quitMatch` and keep their meaning.
  if (action.type === "player.leave" && !action.quitMatch && !state.ended && !state.seats[action.actorSeat].eliminated && (!context?.replay || context.quitGameOnly === 1))
    return reduce(state, { ...action, type: "player.concede" }, context);
  if (action.type === "player.leave" || action.type === "player.concede" && context?.accountDeletion === 1) {
    // A departed FFA seat cannot return in a later game, including a deletion during siding.
    // Quitting is the same departure as an account deletion: a live game is conceded first, then the seat leaves the match.
    const playing = !state.ended && !state.seats[action.actorSeat].eliminated;
    const { quitMatch: _, ...conceded } = action as Extract<RemoteAction, { type: "player.leave" }>;
    const next = playing ? reduce(state,{...conceded,type:"player.concede"},{...context,accountDeletion:undefined}) : {...cloneRemoteCurrent(state),updatedAt:at};
    // A quit is final: nothing before it can be undone, and it cannot be undone itself.
    if (action.type === "player.leave") { next.undo = null; delete next.undoHistory; }
    const seat = next.seats[action.actorSeat];
    seat.accountDeleted = true; seat.eliminated = true; seat.twin = []; seat.knownHand = [];
    delete next.match.pendingResult;
    const remaining = next.seats.filter(s => !s.accountDeleted);
    // The match ends only when one player is left. A live game that this departure decided was already finished by the concession above (Bo1 ends the match, Bo3 goes on to the result).
    if (remaining.length <= 1) {
      const winner = remaining[0]?.seat ?? null;
      next.ended = true; next.winnerSeat = winner; next.attack = null;
      next.match.phase = "done"; next.match.winnerSeat = winner;
      delete next.match.siding; delete next.match.firstChooser; delete next.match.firstSeat;
    } else {
      if (next.match.firstChooser != null && next.seats[next.match.firstChooser].accountDeleted) next.match.firstChooser = remaining[0].seat;
      if (next.match.firstSeat != null && next.seats[next.match.firstSeat].accountDeleted) delete next.match.firstSeat;
      if (next.match.siding && !next.match.siding.ready.includes(seat.seat)) next.match.siding.ready.push(seat.seat);
      if (context?.matchFlowVersion === 2) syncRemoteSideStart(next, at);
    }
    return next;
  }
  const matchResult = reduceRemoteMatch(state, action, ygoModule.initialState, context);
  if (matchResult) {
    if (action.type === "match.confirm" && action.accept && state.match.pendingResult?.lpSeat !== undefined) {
      clearZoneLinks(matchResult, at, !context?.replay || context.givenCards === 1);
      rememberRemoteAction(state, matchResult, action);
      // Admission is undoable by the owner. Its LP declaration cannot be undone
      // underneath it; undoing the admission first restores the pending request.
      const declaration = matchResult.undoHistory?.find(entry => entry.actionId === state.match.pendingResult!.id);
      if (declaration) (declaration.blockedBy ??= []).push(action.idempotencyKey);
    }
    return matchResult;
  }
  if (action.type === "undo") {
    if (state.match.phase === "siding") {
      const entry = state.undoHistory?.find(item => item.actionId === action.targetActionId);
      remoteAssert(entry && isRemoteTimerEdit(entry.action), "Undo is unavailable during siding", 409, "UNDO_UNAVAILABLE");
    }
    if (!context?.replay || context.undoVersion === 1) { const undone = undoRemoteAction(state, action, fieldDeparturesOn, !context?.replay || context.matchTimerPause === 1); pruneRemoteProxyLayouts(undone); return undone; }
    // Preserve the semantics of already accepted legacy events, including cross-seat undo.
    const undo = state.undo;
    remoteAssert(undo && undo.actionId === action.targetActionId && at - undo.at <= 5000, "Undo expired or action is no longer the latest reversible action", 409, "UNDO_UNAVAILABLE");
    return { ...structuredClone(undo.before), detection: structuredClone(state.detection ?? {}), updatedAt: at, undo: null };
  }
  remoteAssert(!remoteFirstPending(state.match) || action.type === "player.concede", remoteOwnFirstPending(state.match) ? "Waiting for a player to say who goes first" : "Waiting for the die-roll winner to choose who goes first", 409, "OPENING_PENDING");
  remoteAssert(!state.ended, "Game has ended", 409);
  remoteAssert(!state.seats[action.actorSeat].eliminated, "Actor seat is eliminated", 403);
  if (cameraTwinGuardOn(context) && obsoleteCameraTwinAction(state, action)) return state;
  let next: RemoteState = { ...cloneRemoteCurrent(state), updatedAt: at };
  // "Roll your own dice": the first action of the game ends the time to change who goes first.
  if (next.match.ownFirst?.chosenSeat !== undefined && remoteActionLocksOwnFirst(action.type)) next.match.ownFirst.locked = true;
  const fieldFaceVersion = context?.replay ? context.fieldFaceState : 2;
  const identityLock = !context?.replay || context.playerIdentityLock !== undefined;
  const strictIdentityLock = !context?.replay || context.playerIdentityLock === 2;
  const cameraIdentity = identityLock && 'source' in action && action.source === 'auto';
  next.deckChecks ??= initialDeckChecks();
  const keepsConfirmedIdentity = (seat: number, card: TwinCard, read: { cardId?: number; passcode?: number; bestMatch?: boolean; nameCandidates?: unknown }) => {
    if (!cameraIdentity || !card.identityConfirmed) return false;
    if (strictIdentityLock) return true;
    const deck = next.deckChecks.registrations[seat]?.deck;
    const previous = card.cardId ?? card.passcode, observed = read.cardId ?? read.passcode;
    if (!deck || !previous || !observed || read.bestMatch || read.nameCandidates) return true;
    const facts = context?.facts ?? {};
    const registered = (code: number) => facts[code] ? isInRemoteDeck(deck, facts[code], facts)
      : deck.main.includes(code) || deck.extra.includes(code) || deck.side.includes(code) || deck.deckMaster === code;
    return registered(previous) || !registered(observed);
  };
  // Given cards (control proxies): replays recorded without the flag keep the older rules.
  const givenCardsOn = !context?.replay || context.givenCards === 1;
  if (action.type === "chain.respond" || action.type === "chain.thinking" || action.type === "chain.ok" || action.type === "random.roll") { /* a public signal: it never settles or cancels a pending twin confirmation */ }
  else if (!context?.replay || (context.twinPlacementGuard ?? 0) >= 3) { delete next.twinConfirmation; delete next.twinConfirmationQueue; }
  else if (context.twinPlacementGuard !== 2 && action.type !== "log.note") delete next.twinConfirmation;
  const ownTurn = () => remoteAssert(action.actorSeat === state.turnSeat || state.seats[state.turnSeat].eliminated, "Only the turn player can advance", 403);
  const seat = (n: number) => {
    const s = next.seats[n]; remoteAssert(s && !s.eliminated, "Target seat is unavailable", 409); return s;
  };
  const ownField = (n: number) => { remoteAssert(n === action.actorSeat, "Only the field owner can edit their twin", 403); return seat(n); };
  /** A token may sit on any living seat's field. Only the live reducer (or a replay that recorded the rule) allows a foreign one. */
  const tokenField = (n: number) => {
    if (n === action.actorSeat) return ownField(n);
    remoteAssert(!context?.replay || context.foreignTokens === 1, "Only the field owner can edit their twin", 403);
    return seat(n);
  };
  const validZone = (z: string) => remoteAssert(zones.some(item => item.id === z), "Unknown zone");
  const play = context?.spellTrapPlay;
  const activate = (seat: number, fromActivation?: string, awaitingPlacement?: string) => {
    if (!play?.activationLimit) return;
    const name = play.activationLimit;
    const notice = remoteActivationNotice(next, seat, name, fromActivation);
    remoteAssert(!notice, notice ?? "", 409, "ACTIVATION_LIMIT");
    const used = (next.spellTrapActivations ??= {})[seat] ??= {};
    used[remoteActivationKey(name)] = { turn: next.turn, ...(awaitingPlacement ? {awaitingPlacement} : {}) };
  };
  const replaceFieldSpell = (holder: RemoteSeatState, incomingRef: string) => {
    const proxy = !context?.replay && remoteProxyInSlot(holder.twin, { zone: "field" }, incomingRef);
    if (proxy) remoteAssert(false, remoteProxyClashMessage(proxy), 409, "TWIN_SLOT_OCCUPIED");
    for (const old of holder.twin.filter(c => c.zone === "field" && c.ref !== incomingRef)) {
      if (strictIdentityLock && cameraIdentity && old.identityConfirmed) {
        remoteAssert(action.cam?.by === "player" && action.cam.ui === "replace-card" ||
          action.cam?.by === "camera" && action.cam.ui === "field-replace-clear",
        "Confirm the Field Spell replacement", 409, "TWIN_SLOT_OCCUPIED");
      }
      delete old.slot; delete old.departedFrom;
      old.faceUp = true; old.position = "attack";
      sendToGrave(next.seats, holder, old, givenCardsOn);
    }
  };
  const freeSlot = (s: RemoteSeatState, zone: string, slot?: number, exceptRef?: string, materials: readonly string[] = []) => {
    const shape = zones.find(item => item.id === zone)?.shape;
    if (shape === "pile") return;
    const physicalSlot = remotePhysicalSlot(zone, slot);
    remoteAssert(shape !== "row" || slot === undefined || physicalSlot !== undefined, "Invalid physical slot");
    // Legacy row twins without a slot do not identify a physical position.
    if (shape === "row" && physicalSlot === undefined) return;
    if (context?.replay) return;
    const twins = materials.length ? s.twin.filter(card => !materials.includes(card.ref)) : s.twin;
    const facingIndex = zone === "extra-monster" && physicalSlot !== undefined ? remoteFacingSeat(s.seat, next.seatCount) : null;
    const facing = facingIndex !== null ? next.seats[facingIndex] : undefined;
    const mirroredSlot = physicalSlot !== undefined ? remoteMirrorEmzSlot(physicalSlot) : undefined;
    const proxy = remoteProxyInSlot(twins, { zone, slot }, exceptRef) || (facing && !facing.eliminated && mirroredSlot !== undefined &&
      remoteProxyInSlot(facing.twin, { zone, slot: mirroredSlot }, exceptRef));
    if (proxy) remoteAssert(false, remoteProxyClashMessage(proxy), 409, "TWIN_SLOT_OCCUPIED");
    // A Trap Monster holds its Spell & Trap Zone; Pendulum Zones 1/2 are S1/S5.
    const heldSlot = zone === "spell-trap" ? physicalSlot : zone === "pendulum" ? (physicalSlot === 1 ? 1 : physicalSlot === 2 ? 5 : undefined) : undefined;
    // An Xyz goes on top of its materials: their slot is free for it.
    const facingOccupied = Boolean(facing && !facing.eliminated && mirroredSlot !== undefined &&
      facing.twin.some(card => card.ref !== exceptRef && card.zone === "extra-monster" &&
        remotePhysicalSlot(card.zone, card.slot) === mirroredSlot));
    remoteAssert(!facingOccupied && !s.twin.some(card => card.ref !== exceptRef && !materials.includes(card.ref) && (card.zone === zone &&
      (shape === "single" || remotePhysicalSlot(card.zone, card.slot) === physicalSlot) ||
      card.trapZone !== undefined && card.trapZone === heldSlot)),
    "Physical field slot is occupied", 409, "TWIN_SLOT_OCCUPIED");
  };
  const parkDeparture = (s: RemoteSeatState, ref: string, zone: string, slot: number | undefined, incomingRef: string) => {
    const card = s.twin.find(c => c.ref === ref);
    const physicalSlot = remotePhysicalSlot(zone, slot);
    remoteAssert(s.seat === action.actorSeat && card && !card.token && !remoteCardIsProxy(card) &&
      ref !== incomingRef && card.zone === zone && FIELD_ZONES.has(zone) &&
      (zone === "field" || physicalSlot !== undefined && physicalSlot === card.slot),
    "The departure must match the occupied field slot", 409, "TWIN_SLOT_OCCUPIED");
    parkRemoteFieldDeparture(card, at);
  };
  const endTurn = () => {
    ownTurn(); remoteAssert(!state.attack, "Resolve the attack first", 409);
    if (remoteTimeTurn(state) === REMOTE_EXTRA_TURNS) {
      const leaders = remoteTimeLpLeaders(next);
      next.phase = "end";
      finishRemoteGame(next, leaders.length === 1 ? leaders[0] : null, "timeout", at);
      return;
    }
    let n = state.turnSeat;
    do { n = (n + 1) % state.seatCount; } while (next.seats[n].eliminated);
    next.turnSeat = n; next.turn++; next.phase = "draw"; next.battleEntered = false;
    if (!next.startedSeats.includes(n)) next.startedSeats.push(n);
  };
  const setPhase = (phase: string) => {
    ownTurn(); remoteAssert(!state.attack, "Resolve the attack first", 409);
    remoteAssert(phases.some(p => p.id === phase), "Unknown phase");
    // Setting the phase it is already in changes nothing (a repeated click on a slow reply): no new event. Old logs replay as they were recorded.
    if (phase === state.phase && !context?.replay) return false;
    // Backward phase.set is a same-turn correction with the normal Undo snapshot.
    if (!context?.replay && phases.findIndex(p => p.id === phase) < phases.findIndex(p => p.id === state.phase))
      remoteAssert(action.actorSeat === state.turnSeat, "Only the turn player can go back a phase", 403);
    remoteAssert(phase !== "battle" || ygoBattleAllowed(state), "Battle Phase is unavailable in the opening turns", 409);
    next.battleEntered = battleEnteredThisTurn(state) || phase === "battle";
    next.phase = phase;
    return true;
  };
  switch (action.type) {
    case "hand.add": case "hand.reveal": case "hand.forget": case "hand.count": case "hand.draw": case "deck.count":
      if(!reduceRemoteHandAction(next, action, context))return state;
      break;
    case "phase.set": if (!setPhase(action.phase)) return state; break;
    case "phase.advance": {
      const index = phases.findIndex(p => p.id === state.phase);
      if (index === phases.length - 1) endTurn();
      else {
        let nextIndex = index + 1;
        if (phases[nextIndex].id === "battle" && !ygoBattleAllowed(state)) nextIndex++;
        setPhase(phases[nextIndex].id);
      }
      break;
    }
    case "turn.end": endTurn(); break;
    case "lp.change": {
      const s = seat(action.seat);
      remoteAssert(s.resources.lp + action.delta <= 999999, "LP exceeds supported maximum");
      s.resources.lp = Math.max(0, s.resources.lp + action.delta);
      if (next.match.pendingResult?.lpSeat === s.seat && s.resources.lp > 0) delete next.match.pendingResult;
      if (next.tournament && action.actorSeat !== s.seat && s.resources.lp === 0) {
        remoteAssert(!next.match.pendingResult, "A result declaration is already pending", 409);
        const others = next.seats.filter(other => other.seat !== s.seat && !other.eliminated);
        next.match.pendingResult = { id: action.idempotencyKey, winnerSeat: others.length === 1 ? others[0].seat : null,
          confirmed: [action.actorSeat], lpSeat: s.seat };
      // A practice table goes on at 0 LP: the player corrects it or plays on.
      } else s.eliminated = s.resources.lp === 0 && state.seatCount !== 1;
      break;
    }
    case "player.concede": next.seats[action.actorSeat].eliminated = true; break;
    case "attack.declare":
      ownTurn(); seat(action.targetSeat);
      remoteAssert(action.attackerSeat === action.actorSeat && action.targetSeat !== action.actorSeat, "Invalid attacker or target seat");
      remoteAssert(state.phase === "battle" && ygoBattleAllowed(state) && !state.attack, "Attack requires an available Battle Phase and no pending attack", 409);
      remoteAssert(action.direct === true ? !action.targetCardRef : !!action.targetCardRef, "Choose a target card or a direct attack");
      if (action.attackerCardRef) remoteAssert(seat(action.attackerSeat).twin.some(c => c.ref === action.attackerCardRef), "Unknown attacker card");
      if (action.targetCardRef) remoteAssert(seat(action.targetSeat).twin.some(c => c.ref === action.targetCardRef), "Unknown target card");
      next.attack = { id: action.idempotencyKey, attackerSeat: action.attackerSeat, attackerCardRef: action.attackerCardRef, targetSeat: action.targetSeat, targetCardRef: action.targetCardRef, direct: action.direct };
      break;
    case "attack.resolve":
      remoteAssert(state.attack?.id === action.attackId, "Attack is no longer pending", 409);
      remoteAssert(action.actorSeat === state.attack.attackerSeat || action.actorSeat === state.attack.targetSeat, "Only the attacker or target can resolve an attack", 403);
      next.attack = null; break;
    case "card.identified": case "cards.identified": {
      seat(action.seat);
      const sightings = action.type === "card.identified" ? [action] : action.cards;
      const accepted: (typeof sightings)[number][] = [];
      for (const card of sightings) {
        remoteAssert(card.cardId || card.passcode, "A cardId or passcode is required");
        if (card.zone) validZone(card.zone);
        if (card.cardRef) {
          const holder = ownField(action.seat);
          const target = holder.twin.find(c => c.ref === card.cardRef);
          remoteAssert(target, "Unknown twin card", 409);
          remoteAssert(!target.token, "A token has no physical card to identify", 409);
          if (keepsConfirmedIdentity(action.seat, target, card)) continue;
          if (action.type === "card.identified" && target.faceUp && remoteFieldZone(target.zone)) {
            if (!cardKnown(target)) activate(action.seat);
            if (!nameInPlace && play?.field && target.zone !== "field") {
              replaceFieldSpell(holder, target.ref);
              target.zone = "field"; delete target.slot; target.position = "attack";
              deckAction = { ...action, zone: "field", slot: undefined };
            }
          }
        }
        accepted.push(card);
      }
      if (!accepted.length) return state;
      if (action.type === "cards.identified" && accepted.length < sightings.length) deckAction = { ...action, cards: action.cards.filter(card => accepted.includes(card)) };
      break;
    }
    case "effect.activated":
      if (action.fromHand) {
        activate(action.actorSeat, undefined, action.idempotencyKey);
        if (action.handDestination && context?.effect) deckAction = { ...action, source: context.effect.source };
      }
      break;
    case "effect.choose": case "effect.announce": case "effect.context.clear": case "effect.note.dismiss": break;
    case "deck.add": ownField(action.seat); break;
    case "deck.flag.dismiss": break;
    case "twin.merge": ownField(action.seat); break;
    case "twin.place": {
      if (action.vacatedRef) remoteAssert(!action.give && !action.card.token &&
        action.fromRef !== action.vacatedRef && action.originRequestRef !== action.vacatedRef, "Only an own-field card can replace a pending departure");
      if (action.give) {
        // A card given from the hand (a Kaiju, Lava Golem): it appears on the opponent's field as a proxy that the giver owns. Nothing physical backs it there.
        remoteAssert(!context?.replay || context.givenCards === 1, "Invalid remote action");
        const card = action.card, to = seat(action.seat);
        // A row zone needs its slot; the Field Zone (a Field Spell that an effect places on the other side) has none.
        const row = action.zone === "monster" || action.zone === "spell-trap";
        remoteAssert(action.seat !== action.actorSeat && action.source !== "auto" && !card.token && !card.nameCandidates &&
          (row ? card.slot !== undefined && card.slot >= 1 && card.slot <= 5 : action.zone === "field" && card.slot === undefined),
          "A given card goes into a free Main Monster Zone, Spell & Trap Zone or Field Zone of an opponent", 409);
        const giver = seat(action.actorSeat);
        remoteAssert(!next.seats.some(o => o.twin.some(c => c.ref === card.ref && !(o === giver && c.zone === "hand"))) && to.twin.length < 100, "Duplicate card ref or field is full", 409);
        giver.twin = giver.twin.filter(c => c.ref !== card.ref);
        freeSlot(to, action.zone, card.slot);
        // Only the card's own fields cross: nothing a client adds (publicIdentity, bestMatch, a hold) is kept.
        const given: TwinCard = { ref: card.ref, ...(row ? { slot: card.slot } : {}), faceUp: card.faceUp, position: card.position, zone: action.zone, ownerSeat: action.actorSeat };
        for (const key of ["cardId", "passcode", "name", "race"] as const) if (card[key] !== undefined) (given as Record<string, unknown>)[key] = card[key];
        // A face-down card keeps its identity for its owner only, as with any control change.
        if (!remotePublicCard(given)) {
          const kept: NonNullable<TwinCard["ownerIdentity"]> = {};
          for (const key of ["cardId", "passcode", "name", "race"] as const) if (given[key] !== undefined) (kept as Record<string, unknown>)[key] = given[key];
          if (Object.keys(kept).length) given.ownerIdentity = kept;
          for (const key of ["cardId", "passcode", "name", "race"] as const) delete given[key];
        }
        to.twin.push(given);
        // The card leaves the giver's hand and is checked against the giver's decklist. Effects and the receiver's hand are not touched.
        next = applyLiveDeckChecks(next, action, context);
        applyRemoteGive(next, action.actorSeat, card.cardId ?? card.passcode, context);
        tokenAction = true; break;
      }
      if (action.practiceProxy) {
        // Solo practice: no other player can give a card, so the player puts the proxy on the own mat. It costs no hand card and is no copy from the deck.
        const card = action.card, row = action.zone === "monster" || action.zone === "spell-trap";
        remoteAssert(state.seatCount === 1, "Only a practice table takes a proxy on its own mat", 409);
        remoteAssert(action.source !== "auto" && !action.summon && !action.vacatedRef && !card.token && !card.nameCandidates && cardKnown(card) &&
          (row ? card.slot !== undefined : action.zone === "field" && card.slot === undefined),
          "A proxy is a named card in a free Main Monster Zone, Spell & Trap Zone or Field Zone", 409);
        const own = ownField(action.seat);
        remoteAssert(own.twin.length < 100 && !own.twin.some(c => c.ref === card.ref), "Duplicate card ref or field is full", 409);
        freeSlot(own, action.zone, card.slot);
        const placed: TwinCard = { ref: card.ref, ...(row ? { slot: card.slot } : {}), faceUp: card.faceUp, position: card.position, zone: action.zone, proxy: true };
        for (const key of ["cardId", "passcode", "name", "race"] as const) if (card[key] !== undefined) (placed as Record<string, unknown>)[key] = card[key];
        own.twin.push(placed);
        tokenAction = true; break;
      }
      const s = action.card.token ? tokenField(action.seat) : ownField(action.seat); validZone(action.zone);
      if (action.pendulum) remoteAssert(action.zone === "extra" && action.card.faceUp && !action.card.token && (action.card.cardId || action.card.passcode), "A face-up Extra Deck arrival needs a named card", 409);
      const lockedTwin = cameraIdentity && !action.confirmIdentity ? s.twin.find(card => card.ref === action.card.ref &&
        card.identityConfirmed && card.zone === action.zone && (action.card.slot === undefined || card.slot === action.card.slot)) : undefined;
      if (lockedTwin && lockedTwin.faceUp === action.card.faceUp && lockedTwin.position === action.card.position) return state;
      if(!lockedTwin&&action.card.nameCandidates)remoteAssert(action.source==='auto'&&action.card.faceUp&&remoteFieldZone(action.zone)&&!action.card.token&&action.card.nameCandidates[0]?.cardId===(action.card.cardId??action.card.passcode),'Unsure names require a named public field placement',409);
      if (action.card.token) {
        const token = action.card;
        remoteAssert(action.source !== "auto" && action.zone === "monster" && token.slot !== undefined && token.slot >= 1 && token.slot <= 5 && token.faceUp && !token.cardId && !token.passcode,
          "A token goes face-up into a Main Monster Zone", 409);
        remoteAssert(s.twin.length < 100 && !s.twin.some(c => c.ref === token.ref), "Duplicate card ref or field is full", 409);
        freeSlot(s, "monster", token.slot);
        // The creator is recorded by the reducer, never taken from the client.
        const { by: _by, ...stats } = token.token!;
        s.twin.push({ ...token, token: action.seat === action.actorSeat ? stats : { ...stats, by: action.actorSeat }, zone: "monster" });
        tokenAction = true; break;
      }
      const fieldSpell = !lockedTwin && play?.field && remoteFieldZone(action.zone);
      const placement = lockedTwin ? { ...action, card: { ...action.card, slot: lockedTwin.slot } }
        : fieldSpell ? { ...action, zone: "field", card: { ...action.card, slot: undefined, position: "attack" as const } } : action;
      let handTwin: TwinCard | undefined;
      if (action.handFallback || action.fromActivation && (!context?.replay || state.undoHistory?.some(entry =>
        entry.actionId === action.fromActivation && entry.action.type === "effect.activated" && !!entry.action.handDestination))) {
        const pile = action.zone === "graveyard" || action.zone === "banished";
        const activation = pendingRemoteHandActivations(state, action.actorSeat).find(entry => entry.actionId === action.fromActivation);
        if (activation) {
          remoteAssert(action.source === "auto" && action.card.faceUp && !action.summon &&
            (action.card.cardId ?? action.card.passcode) === activation.cardId &&
            (action.handFallback ? !action.fromRef && action.zone === activation.destination && at - activation.at >= HAND_ACTIVATION_FALLBACK_MS
              : (pile || remoteFieldZone(action.zone)) && at - activation.at < HAND_ACTIVATION_LINK_MS),
            "Invalid hand activation placement", 409);
          linkedHandActivation = activation;
          const matching = s.twin.filter(card => card.zone === "hand" && !card.inspectionFrom && sameTwinIdentity(state, action.seat, action.card, card, context));
          handTwin = action.fromRef ? matching.find(card => card.ref === action.fromRef) : matching[0];
          remoteAssert(!action.fromRef || handTwin, "The activated card is no longer in hand", 409);
        } else if (!action.handFallback && action.source === "auto" && action.card.faceUp && (pile || remoteFieldZone(action.zone)) &&
          action.fromRef && action.fromRef === action.card.ref && !action.summon) {
          const fallback = state.undoHistory?.find(entry => !entry.undone && !entry.blocked && !entry.blockedBy?.length &&
            entry.actorSeat === action.actorSeat && entry.undoWith === action.fromActivation && entry.action.type === "twin.place" &&
            entry.action.handFallback && entry.action.card.ref === action.fromRef);
          const from = state.undoHistory?.find(entry => entry.actionId === action.fromActivation);
          handTwin = fallback && from && at - from.at < HAND_ACTIVATION_LINK_MS ? s.twin.find(card =>
            card.ref === action.fromRef && (card.zone === "graveyard" || card.zone === "banished") && card.zone !== placement.zone &&
            sameTwinIdentity(state, action.seat, action.card, card, context)) : undefined;
          if (!fallback || !handTwin) return state;
          correctedFallbackId = fallback.actionId;
        } else {
          if (!action.handFallback && action.source === "auto" && action.card.faceUp && remoteFieldZone(action.zone))
            activate(action.seat, action.fromActivation);
          return state;
        }
      }
      if (action.vacatedRef) parkDeparture(s, action.vacatedRef, placement.zone, placement.card.slot, action.card.ref);
      const reuse = lockedTwin ? { ref: lockedTwin.ref, card: lockedTwin }
        : handTwin ? { ref: handTwin.ref, card: handTwin }
        : !linkedHandActivation && (!context?.replay || context.twinPlacementGuard !== undefined) ? guardTwinPlacement(next, placement, context) : undefined;
      if (reuse && "noop" in reuse) return cameraTwinGuardOn(context) ? state : next;
      if (reuse && "pending" in reuse) return next;
      if (nameInPlace && action.cam?.by === "player" && ["identify", "tap-read", "replace-card"].includes(action.cam.ui ?? "") &&
          reuse?.card && remoteFieldZone(reuse.card.zone) &&
          (reuse.card.zone !== placement.zone || reuse.card.slot !== placement.card.slot)) return state;
      let observation = placement.card;
      if (cameraIdentity && !action.confirmIdentity && reuse?.card?.identityConfirmed) {
        // The reused twin owns the name. The camera can still update its face and position.
        const { cardId, passcode, name, bestMatch, nameCandidates, ...physical } = observation;
        if (lockedTwin) delete physical.race;
        observation = physical;
      }
      if (!context?.replay || (context.twinPlacementGuard ?? 0) >= 2) clearTwinConfirmation(next,action.seat,action.originRequestRef??action.card.ref);
      const ref = reuse?.ref ?? action.card.ref;
      remoteAssert((!!reuse?.card || s.twin.length < 100) && (!s.twin.some(c => c.ref === ref) || !!reuse?.card), "Duplicate card ref or field is full", 409);
      const namingPlaceholder = cameraTwinGuardOn(context) && reuse?.card && !cardKnown(reuse.card) && cardKnown(placement.card);
      if (!lockedTwin && placement.card.faceUp && remoteFieldZone(placement.zone) && (namingPlaceholder || !(reuse?.card?.faceUp && remoteFieldZone(reuse.card.zone))))
        activate(action.seat, action.source === "auto" ? action.fromActivation : undefined);
      if (fieldSpell) replaceFieldSpell(s, ref);
      freeSlot(s, placement.zone, placement.card.slot, reuse?.ref, action.summon?.materialRefs);
      const card = { ...reuse?.card, ...observation, ref, zone: placement.zone };
      if (identityLock && action.confirmIdentity && (placement.card.cardId || placement.card.passcode))
        card.identityConfirmed = { seat: action.seat, zone: card.zone, ...(card.slot === undefined ? {} : { slot: card.slot }) };
      if (card.zone !== "hand") delete card.departedFrom;
      if (action.pendulum) card.pendulumUp = true;
      else if (card.zone !== "extra") delete card.pendulumUp;
      if(!card.faceUp&&!reuse?.card?.publicIdentity || ["hand","deck","extra"].includes(card.zone)) delete card.publicIdentity;
      if (placement.card.slot === undefined) delete card.slot;
      // Reusing a ref during placement does not establish a tracked face-down move.
      if (fieldFaceVersion === 2 && !card.faceUp && (reuse?.card?.zone !== card.zone || reuse.card.slot !== card.slot)) delete card.publicIdentity;
      if (reuse?.card && (enteringPile(reuse.card.zone, placement.zone) || action.pendulum && !remoteOrderedPileContains("extra", reuse.card))) { s.twin.splice(s.twin.indexOf(reuse.card), 1); s.twin.push(card); }
      else if (reuse?.card) s.twin[s.twin.indexOf(reuse.card)] = card;
      else s.twin.push(card);
      if (action.summon) applySummon(next.seats, s, card, action.summon.kind, action.summon.materialRefs, at, false, givenCardsOn);
      deckAction = { ...placement, card };
      break;
    }
    case "twin.move": case "twin.flip": case "twin.remove": {
      // A token belongs to the field it sits on and to the seat that placed it there.
      const tokenHere = action.seat !== action.actorSeat ? next.seats[action.seat]?.twin.find(c => c.ref === action.cardRef) : undefined;
      // A card that another seat controls stays editable by its owner too (a given proxy).
      const ownerEdit = !!tokenHere && !tokenHere.token && tokenHere.ownerSeat === action.actorSeat && tokenHere.zone !== "material" && (!context?.replay || context.givenCards === 1);
      const s = tokenHere?.token && tokenHere.token.by === action.actorSeat ? tokenField(action.seat) : ownerEdit ? seat(action.seat) : ownField(action.seat);
      const card = s.twin.find(c => c.ref === action.cardRef);
      // A camera write can win the race with a player's Remove click.
      if (!card && action.type === "twin.remove" && action.source !== "auto" && cameraTwinGuardOn(context)) return state;
      remoteAssert(card, "Unknown twin card", 409);
      if (card.zone === "departing" && action.type === "twin.flip" && action.source === "auto") return state;
      if(action.type==="twin.move" && action.setRef)remoteAssert(action.source==="auto" && action.faceUp===false && !card.token && card.ownerSeat===undefined && card.zone==="hand" && card.departedFrom?.auto &&
        FIELD_ZONES.has(card.departedFrom.zone) && FIELD_ZONES.has(action.zone) && !s.twin.some(c=>c.ref===action.setRef),
        "A face-down return needs a departed hand card and a fresh ref",409);
      // The camera never moves a card that another seat controls: its paper card is not in that zone.
      if (card.ownerSeat !== undefined && "source" in action && action.source === "auto" && (!context?.replay || context.givenCards === 1)) return state;
      if (card.proxy) {
        if ("source" in action && action.source === "auto") return state;
        remoteAssert(action.type !== "twin.move" || !action.vacatedRef && !action.fieldDeparture, "A proxy has no paper card that left the field", 409);
        // Table state only, like a token: no hand, Deck or effect tracking.
        tokenAction = true;
      }
      // A face-up flip by anyone shows the card the owner kept hidden.
      if (action.type === "twin.flip" && action.faceUp && card.ownerIdentity && (!context?.replay || context.givenCards === 1)) restoreOwnerIdentity(card);
      remoteAssert(card.token || action.type !== "twin.flip" || !action.tokenStats, "Only a token has ATK/DEF to set", 409);
      if (card.token) {
        if (action.type === "twin.move") remoteAssert(!action.vacatedRef && !action.fieldDeparture && !action.deckPlacement, "A token has no card destination");
        // The camera never touches a token: nothing physical backs it.
        if ("source" in action && action.source === "auto") return state;
        tokenAction = true;
        const gone = () => { s.twin = s.twin.filter(c => c !== card); };
        if (action.type === "twin.remove") { gone(); break; }
        if (action.type === "twin.flip") {
          remoteAssert(action.faceUp, "A token stays face-up", 409);
          if (action.position !== undefined) card.position = action.position;
          if (action.tokenStats) card.token = { ...card.token, ...action.tokenStats };
          break;
        }
        validZone(action.zone);
        // Leaving the Main Monster Zones means the token disappears; it never goes to an Extra Monster Zone.
        if (action.zone === "extra-monster") remoteAssert(false, "A token stays in the Main Monster Zones", 409);
        if (action.zone !== "monster") { gone(); break; }
        remoteAssert(action.faceUp !== false, "A token stays face-up", 409);
        const slot = action.slot ?? (card.zone === action.zone ? card.slot : undefined);
        remoteAssert(slot !== undefined, "A token needs a Monster Zone slot", 409);
        freeSlot(s, action.zone, slot, card.ref);
        card.zone = action.zone; card.slot = slot;
        if (action.position !== undefined) card.position = action.position;
        break;
      }
      // Recorded v1 camera flips hid the card, while manual Sets kept it public to players.
      const cameraSet = action.type === "twin.flip" && !action.faceUp && action.source === "auto";
      const pendingOrigin = fieldDeparturesOn && card.zone === "departing" ? card.departedFrom : undefined;
      const beforeZone = pendingOrigin?.zone ?? card.zone, beforeSlot = pendingOrigin?.slot ?? card.slot;
      const settingInPlace = action.type === "twin.flip" ? !action.faceUp && !action.identityUncertain : action.type === "twin.move" &&
        action.faceUp === false && action.zone === beforeZone && (action.slot ?? beforeSlot) === beforeSlot && !action.physicalZoneChanged;
      if (settingInPlace && remoteFieldZone(beforeZone)) {
        if (fieldFaceVersion === 2 && card.faceUp && cardKnown(card)) {
          card.publicIdentity = true;
          card.knownFaceDown = true;
        } else if (fieldFaceVersion === 1 && !cameraSet && remotePublicCard(card) && (card.cardId || card.passcode)) {
          card.publicIdentity = true;
        }
      }
      if (action.type === "twin.move") {
        // The card left the field and no pile is known: free its cell now. A later move names the destination.
        if (action.fieldDeparture && action.zone === "departing") {
          remoteAssert(FIELD_ZONES.has(card.zone) && card.ownerSeat === undefined && !action.vacatedRef && !action.deckPlacement && action.cardId === undefined,
            "The card has already left the field", 409);
          parkRemoteFieldDeparture(card, at);
          if (!card.faceUp) delete card.nameCandidates;
          break;
        }
        validZone(action.zone);
        if (action.fieldDeparture) {
          remoteAssert(FIELD_ZONES.has(beforeZone), "The card has already left the field", 409);
          if ((!context?.replay || context.provenDepartureDefaults === 1) && action.source === "auto" &&
              action.cam?.by === "camera" && action.cam.ui === "departure-default" && !action.cam.departureProven) return state;
          remoteAssert(FIELD_ZONES.has(action.zone) || ["graveyard", "banished", "hand", "deck", "extra"].includes(action.zone),
            "Unknown field departure destination");
          if (action.pendulum) {
            const code = Number(card.cardId ?? card.passcode), type = context?.facts?.[code]?.type;
            remoteAssert(action.zone === "extra" && action.faceUp === true && code > 0 && (type === undefined || (type & TYPE_PENDULUM) !== 0),
              "A face-up Extra Deck arrival needs a named Pendulum Monster", 409);
          }
        }
        if (action.deckPlacement) remoteAssert(action.zone === "deck", "Deck placement requires the Deck destination");
        const faceUp = action.faceUp ?? card.faceUp;
        const publicPile = action.zone === "graveyard" || action.zone === "banished" && faceUp;
        if (action.cardId !== undefined) {
          remoteAssert(action.fieldDeparture && action.source === "auto" && action.confirmed && publicPile &&
            faceUp && !cardKnown(card), "A pile identity requires a witnessed unnamed field departure", 409);
          card.cardId = action.cardId;
          card.name = context?.facts?.[action.cardId]?.name ?? action.name;
        }
        if ((!context?.replay || context.namedPileDepartures === 1) && FIELD_ZONES.has(beforeZone) &&
            action.source === "auto" && publicPile && !cardKnown(card)) return state;
        const fieldSpell = play?.field && (action.zone === "field" || action.source === "auto" && faceUp && remoteFieldZone(action.zone));
        const zone = fieldSpell ? "field" : action.zone;
        const slot = fieldSpell ? undefined : action.slot ?? (beforeZone === zone ? beforeSlot : undefined);
        if (faceUp && remoteFieldZone(zone) && (!card.faceUp || !remoteFieldZone(beforeZone))) activate(action.seat);
        if (action.vacatedRef) parkDeparture(s, action.vacatedRef, zone, slot, card.ref);
        if (fieldSpell) replaceFieldSpell(s, card.ref);
        freeSlot(s, zone, slot, card.ref);
        const origin = card.departedFrom;
        const knownSetReturn = fieldFaceVersion === 2 && action.setRef && origin?.wasKnownFaceUp &&
          origin.at !== undefined && action.at !== undefined && action.at - origin.at <= 3000 &&
          zone === origin.zone && slot === origin.slot && !action.physicalZoneChanged && cardKnown(card);
        if (fieldFaceVersion === 2 && (beforeZone !== zone || beforeSlot !== slot || action.physicalZoneChanged)) {
          if (faceUp === false || (card.knownFaceDown && !remoteFieldZone(zone))) delete card.publicIdentity;
        }
        // Guard 6: a card the camera sends from the field to a pile or the Extra Deck keeps its field origin too, so a card put back
        // (or taken as a summon material) is the same copy, not a duplicate.
        // Guard 8: a face-up Pendulum the camera lifted to the hand and the tag then sends to the Extra Deck still leaves the field (stays face-up, public).
        const handLift = (!context?.replay || (context.twinPlacementGuard ?? 0) >= 8) && card.zone === "hand" && !!card.departedFrom?.auto && FIELD_ZONES.has(card.departedFrom.zone);
        const leavesField = FIELD_ZONES.has(beforeZone), guardSix = !context?.replay || (context.twinPlacementGuard ?? 0) >= 6;
        const wasKnownFaceUp = (!context?.replay || context.setReturnFaceState === 1) && action.zone === "hand" &&
          action.source === "auto" && card.faceUp && cardKnown(card);
        if ((!context?.replay || (context.twinPlacementGuard ?? 0) >= 2) && leavesField && (zone === "hand" || guardSix && action.source === "auto" && !action.confirmed && (zone === "graveyard" || zone === "banished" || zone === "extra")))
          card.departedFrom = { zone: beforeZone, ...(beforeSlot ? { slot: beforeSlot } : {}), ...(!context?.replay || (context.twinPlacementGuard ?? 0) >= 3 ? {at} : {}), ...(action.source === "auto" ? { auto: true } : {}), ...(wasKnownFaceUp ? {wasKnownFaceUp:true} : {}) };
        else if (zone !== "hand" || guardSix && card.zone !== "hand") delete card.departedFrom;
        // A Trap Monster still occupies the Spell & Trap Zone it was activated in.
        if (action.trapMonster && card.zone === "spell-trap" && remotePhysicalSlot(card.zone, card.slot) !== undefined && MONSTER_ZONES.has(zone)) card.trapZone = card.slot;
        if (slot === undefined) delete card.slot; else card.slot = slot;
        // GY and banished keep their order in the twin list (oldest first), so a card that enters goes to the end.
        if (enteringPile(card.zone, zone) || action.deckPlacement === "top") { s.twin = s.twin.filter(c => c !== card); s.twin.push(card); }
        if (action.deckPlacement === "top") card.deckTop = true;
        if (action.deckPlacement === "shuffle") for (const member of s.twin) delete member.deckTop;
        card.zone = zone;
        if (fieldSpell) deckAction = { ...action, zone, slot, position: "attack" };
        if(action.setRef || action.physicalZoneChanged && (action.faceUp ?? card.faceUp) === false ||
          (fieldFaceVersion?["hand","deck","extra"]:["deck","extra"]).includes(card.zone)) delete card.publicIdentity;
        if(action.setRef)delete card.setBy;
        if(knownSetReturn){card.publicIdentity=true;card.knownFaceDown=true;}
        if (fieldSpell) card.position = "attack";
        else if (action.position !== undefined) card.position = action.position;
        const faceUpBefore = card.faceUp !== false;
        if (action.faceUp !== undefined) card.faceUp = action.faceUp;
        if (card.zone === "extra" && card.faceUp === true && action.pendulum && (leavesField || handLift) && (faceUpBefore || action.fieldDeparture)) card.pendulumUp = true; else delete card.pendulumUp;
      }
      if (action.type === "twin.flip") {
        if (strictIdentityLock && cameraIdentity && card.identityConfirmed && action.identityUncertain) return state;
        const clearsIdentity = !fieldFaceVersion || (fieldFaceVersion === 1 && cameraSet) ||
          (action.identityUncertain && (card.faceUp || !card.setBy));
        const ignoredIdentity = !!action.cardId && !action.confirmIdentity && keepsConfirmedIdentity(action.seat, card, action);
        const namingFront = nameInPlace && action.confirmIdentity && action.cam?.by === "player" && action.cam.ui === "identify";
        const fieldSpell = action.faceUp && !ignoredIdentity && !namingFront && play?.field && remoteFieldZone(card.zone);
        if (action.faceUp && remoteFieldZone(card.zone) && !card.faceUp) {
          activate(action.seat);
          if (fieldSpell) {
            replaceFieldSpell(s, card.ref);
            card.zone = "field"; delete card.slot;
          }
        }
        card.faceUp = action.faceUp;
        if (!action.faceUp && clearsIdentity) delete card.publicIdentity;
        if (fieldSpell) card.position = "attack";
        else if (action.position !== undefined) card.position = action.position;
        if(action.faceUp&&action.cardId&&!ignoredIdentity){remoteAssert(remoteFieldZone(card.zone)||['graveyard','banished','hand-reveal'].includes(card.zone),'Reveal identity requires a public card zone',409);deckAction={type:'card.identified',idempotencyKey:action.idempotencyKey,actorSeat:action.actorSeat,seat:action.seat,at:action.at,cardRef:card.ref,cardId:action.cardId,name:action.name,bestMatch:action.bestMatch,zone:card.zone,slot:card.slot,source:identityLock&&action.confirmIdentity?'click':action.source??'click'};}
      }
      if(!card.faceUp)delete card.nameCandidates;
      if (action.type === "twin.remove") s.twin = s.twin.filter(c => c.ref !== action.cardRef);
      // A controlled card that leaves the field goes to its owner's side (their Graveyard, hand, Deck…).
      if (action.type !== "twin.remove" && card.ownerSeat !== undefined && !FIELD_ZONES.has(card.zone)) returnToOwner(next.seats, s, card, givenCardsOn);
      break;
    }
    case "twin.counters": {
      // Same reach as a move or flip: my own field, a token I placed on another field, or a proxy I gave to another field.
      const there = action.seat !== action.actorSeat ? seat(action.seat).twin.find(c => c.ref === action.cardRef) : undefined;
      const mine = !!there && (there.token ? there.token.by === action.actorSeat : there.ownerSeat === action.actorSeat && there.zone !== "material" && (!context?.replay || context.givenCards === 1));
      const card = (mine ? seat(action.seat) : ownField(action.seat)).twin.find(c => c.ref === action.cardRef);
      remoteAssert(card && FIELD_ZONES.has(card.zone), "Counters go on a card on the field", 409);
      const count = Math.min(99, Math.max(0, (card.counters ?? 0) + action.delta));
      remoteAssert(count !== (card.counters ?? 0), "No counters to change", 409);
      if (count > 0) card.counters = count; else delete card.counters;
      break;
    }
    case "twin.equip": {
      const s = ownField(action.seat); const card = s.twin.find(c => c.ref === action.cardRef);
      remoteAssert(card && !card.token && FIELD_ZONES.has(card.zone), "Only a card on the field can be an Equip Card", 409);
      if (!action.target) { delete card.equippedTo; break; }
      const target = next.seats[action.target.seat]?.twin.find(c => c.ref === action.target!.ref);
      remoteAssert(target && target !== card && MONSTER_ZONES.has(target.zone), "Equip target must be a monster on the field", 409);
      card.equippedTo = { seat: action.target.seat, ref: target.ref };
      break;
    }
    case "twin.control": {
      remoteAssert(action.actorSeat === action.seat || action.actorSeat === action.toSeat, "Only the new or the current controller can change control", 403);
      remoteAssert(action.seat !== action.toSeat, "The card is already on that side", 409);
      const from = seat(action.seat), to = seat(action.toSeat);
      const card = from.twin.find(c => c.ref === action.cardRef);
      remoteAssert(card && !card.token && (FIELD_ZONES.has(card.zone) || card.zone === "graveyard" || card.zone === "banished"), "Only a card on the field or in a Graveyard or banished pile can change control", 409);
      remoteAssert(!to.twin.some(c => c.ref === card.ref) && to.twin.length < 100, "Duplicate card ref or field is full", 409);
      validZone(action.zone);
      const pile = action.zone === "graveyard" || action.zone === "banished";
      const owner = card.ownerSeat ?? from.seat;
      // A Graveyard or banished pile belongs to the owner of the card: control never puts a card in the other player's pile.
      remoteAssert(!pile || owner === to.seat, "A card goes to its owner's Graveyard or banished pile only", 409);
      // A face-down card on the field stays face-down whatever the client sends: flipping is twin.flip's job, and a flip here would reveal it.
      const stayDown = !card.faceUp && (MONSTER_ZONES.has(card.zone) || card.zone === "spell-trap");
      const faceUp = pile ? true : stayDown ? false : action.faceUp ?? card.faceUp;
      const hiddenTransfer = fieldFaceVersion === 2 && !faceUp;
      if (hiddenTransfer) delete card.publicIdentity;
      // The controller sees only what the table already showed: a face-down card keeps its identity for its owner only.
      if ((hiddenTransfer || !remotePublicCard(card)) && !(hiddenTransfer && owner === to.seat)) {
        const kept: NonNullable<TwinCard["ownerIdentity"]> = {};
        for (const key of ["cardId", "passcode", "name", "race"] as const) if (card[key] !== undefined) (kept as Record<string, unknown>)[key] = card[key];
        if (Object.keys(kept).length && !card.ownerIdentity && owner !== to.seat) card.ownerIdentity = kept;
        for (const key of ["cardId", "passcode", "name", "race", "bestMatch", "nameCandidates", "publicIdentity"] as const) delete card[key];
      }
      if (!pile) freeSlot(to, action.zone, action.slot, card.ref);
      // Xyz materials stay under the Xyz and change sides with it (they go to their owner's Graveyard when it leaves the field).
      const under = card.zone === "monster" || card.zone === "extra-monster" ? (card.materials ?? []).map(ref => from.twin.find(c => c.ref === ref)).filter((m): m is TwinCard => !!m && m.zone === "material" && m.materialOf === card.ref) : [];
      remoteAssert(!under.some(m => to.twin.some(c => c.ref === m.ref)) && to.twin.length + 1 + under.length <= 100, "Duplicate card ref or field is full", 409);
      from.twin = from.twin.filter(c => c !== card && !under.includes(c));
      for (const key of ["slot", "trapZone", "equippedTo", "departedFrom", "materialOf"] as const) delete card[key];
      for (const m of under) { const mOwner = m.ownerSeat ?? from.seat; if (mOwner === to.seat) { delete m.ownerSeat; restoreOwnerIdentity(m); } else m.ownerSeat = mOwner; }
      to.twin.push(...under);
      // Other cards that point to this monster follow it to the new side.
      for (const other of next.seats) for (const item of other.twin) if (item.equippedTo?.seat === from.seat && item.equippedTo.ref === card.ref) item.equippedTo = { seat: to.seat, ref: card.ref };
      if (under.length) card.materials = under.map(m => m.ref); else delete card.materials;
      if (owner === to.seat) { delete card.ownerSeat; restoreOwnerIdentity(card); } else card.ownerSeat = owner;
      card.zone = action.zone;
      if (action.slot !== undefined && !pile) card.slot = action.slot;
      if (action.position !== undefined) card.position = action.position;
      // A card taken from or returned to the field keeps its face; only a card sent to a pile shows face up.
      card.faceUp = faceUp;
      to.twin.push(card);
      break;
    }
    case "twin.attach": {
      const foreign = action.materialSeat !== undefined && action.materialSeat !== action.seat;
      if (foreign) remoteAssert(action.actorSeat === action.materialSeat, "Only the owner of the card can put it under another player's Xyz Monster", 403);
      const s = foreign ? seat(action.seat) : ownField(action.seat); const card = s.twin.find(c => c.ref === action.cardRef);
      remoteAssert(card && !card.token && MONSTER_ZONES.has(card.zone), "Summon materials need the summoned monster on the field", 409);
      if (foreign) {
        // A card of the other player goes under this Xyz and stays theirs: detached, it returns to its owner's Graveyard.
        remoteAssert(action.kind === "xyz", "Only an Xyz Monster takes a card from the other field", 409);
        const from = seat(action.materialSeat!);
        for (const ref of action.materialRefs) {
          const material = from.twin.find(c => c.ref === ref);
          remoteAssert(validMaterial(material, card, at) && !material.token && !material.materials?.length && !s.twin.some(c => c.ref === ref) && s.twin.length < 100, "A material must be a monster on the field or one that just left it", 409);
          const owner = material.ownerSeat ?? from.seat;
          from.twin = from.twin.filter(c => c !== material);
          if (owner === s.seat) delete material.ownerSeat; else material.ownerSeat = owner;
          s.twin.push(material);
        }
      }
      applySummon(next.seats, s, card, action.kind, action.materialRefs, at, true, givenCardsOn);
      break;
    }
    case "twin.detach": {
      const s = ownField(action.seat); const card = s.twin.find(c => c.ref === action.cardRef);
      const material = s.twin.find(c => c.ref === action.materialRef);
      remoteAssert(card?.materials?.includes(action.materialRef) && material?.zone === "material" && material.materialOf === card.ref, "That card is not a material of this Xyz Monster", 409);
      if (!card?.materials || !material) break;
      card.materials = card.materials.filter(ref => ref !== material.ref); if (!card.materials.length) delete card.materials;
      delete material.materialOf;
      if (material.proxy) tokenAction = true;
      if (enteringPile("material", action.zone)) { s.twin.splice(s.twin.indexOf(material), 1); s.twin.push(material); }
      material.zone = action.zone;
      if (["hand", "deck", "extra"].includes(action.zone)) { delete material.publicIdentity; if (action.zone !== "hand") material.faceUp = false; delete material.pendulumUp; }
      // A material that another player owns goes to its owner, wherever it was sent.
      returnToOwner(next.seats, s, material, givenCardsOn);
      break;
    }
    case "monsters.tribute": {
      // Any seated player may send monsters from any field (Nibiru, the Tuning Tribute): each goes to its owner's Graveyard, a token just leaves.
      remoteAssert(action.seat === action.actorSeat, "A tribute is made by its own player", 403);
      // Nibiru: the activator's own monsters plus those of ONE opponent (the one who made the summons), and only while a face-up Nibiru is on the activator's field.
      remoteAssert(new Set(action.targets.map(t => t.seat).filter(n => n !== action.actorSeat)).size <= 1, "A Tribute reaches one opponent only", 409);
      remoteAssert(next.seats[action.actorSeat].twin.some(c => !c.token && c.faceUp && MONSTER_ZONES.has(c.zone) && (NIBIRU_IDS.has(Number(c.cardId ?? c.passcode)) || c.name?.toLowerCase() === "nibiru, the primal being")),
        "A Tribute needs your face-up Nibiru, the Primal Being on the field", 409);
      let sent = 0;
      for (const target of action.targets) {
        const holder = seat(target.seat), card = holder.twin.find(c => c.ref === target.cardRef);
        // A card that left the field since the list was read is skipped.
        if (!card || !MONSTER_ZONES.has(card.zone) || card.faceUp === false) continue;
        delete card.slot; delete card.trapZone; delete card.equippedTo; delete card.departedFrom;
        sendToGrave(next.seats, holder, card, givenCardsOn);
        sent++;
      }
      remoteAssert(sent > 0, "No monster was left to send", 409);
      break;
    }
    case "pile.order": {
      const s = ownField(action.seat); const pile = s.twin.filter(c => remoteOrderedPileContains(action.zone, c));
      remoteAssert(pile.length === action.cardRefs.length && action.cardRefs.every(ref => pile.some(c => c.ref === ref)), "The order must list every card of the pile", 409);
      const ordered = action.cardRefs.map(ref => pile.find(c => c.ref === ref)!);let i = 0;
      s.twin = s.twin.map(c => remoteOrderedPileContains(action.zone, c) ? ordered[i++] : c);
      break;
    }
    case "pile.set": {
      remoteAssert(action.source !== "auto", "Replacing a pile requires a player action", 409);
      const s = ownField(action.seat);
      const pile = s.twin.filter(c => c.zone === action.zone);
      const expected = action.expectedRefs;
      remoteAssert(!expected || (pile.length === expected.length && pile.every((c, i) => c.ref === expected[i])),
        "The pile changed. Re-check it before applying", 409);
      const other = s.twin.filter(c => c.zone !== action.zone);
      remoteAssert(other.length + action.entries.length <= 100 && action.entries.every(entry => !other.some(c => c.ref === entry.ref)),
        "Duplicate card ref or field is full", 409);
      const ordered = action.entries.map(({ ref, cardId, name, faceUp }): TwinCard => {
        const existing = pile.find(c => c.ref === ref);
        if(existing) {
          if(faceUp === undefined)return existing;
          const fanNaming = (!context?.replay || context.pileFanVersion === 1) && faceUp && existing.faceUp &&
            existing.ownerSeat === undefined && !cardKnown(existing) && !!cardId;
          remoteAssert(fanNaming, "A retained pile entry takes only its ref", 409);
          return { ...existing, cardId, name };
        }
        remoteAssert(faceUp !== undefined, "A card left that pile before it was saved", 409);
        return { ref, cardId, name, faceUp: action.zone === "graveyard" || faceUp, zone: action.zone, position: "attack" };
      });
      if(pile.length === ordered.length && pile.every((c, i) => c === ordered[i])) return state;
      s.twin = [...other, ...ordered];
      break;
    }
    case "pile.lift": {
      remoteAssert(action.source !== "auto" || context?.replay, "Picking up pile cards requires a player action", 409);
      const s = ownField(action.seat);
      for (const ref of action.cardRefs) {
        const card = s.twin.find(c => c.ref === ref);
        remoteAssert(card && card.zone === action.zone, "A card left that pile before it was picked up", 409);
        moveRemoteCardToHand(card);
        if (action.destination === "deck") card.zone = "deck";
        if (action.destination) {
          delete card.inspectionFrom;
          delete card.nameCandidates;
        } else if (!context?.replay || context.handReview === 1) card.inspectionFrom = action.zone;
      }
      break;
    }
    case "chain.ok":
      rememberRemoteAction(state, next, action);
      return next;
    case "random.roll":
      // The server filled the result; a replay reads it from the stored action.
      remoteAssert(action.result !== undefined && (action.kind === "die" || action.result <= 2), "Missing roll result", 409);
      return next;
    case "log.note": case "chain.respond": case "chain.thinking": return next;
  }
  let handKnownId: string | undefined;
  if (!tokenAction) {
    applyRemoteEffectTracking(next, state, deckAction, context);
    next = applyLiveDeckChecks(next, deckAction, context);
    const handAction = linkedHandActivation || action.type === "effect.activated" || action.type === "cards.identified" ? deckAction : action;
    handKnownId = applyRemoteHand(next, state, handAction, context, linkedHandActivation?.knownId);
  }
  for(const origin of next.effectTracking?.origins ?? []) if(origin.pool)
    origin.candidates=availableEffectCandidates(next,origin.pool,origin.seat,origin.minimumCopies,origin.searchSource);
  for (const s of next.seats) if (s.eliminated) {
    if (givenCardsOn) sendGivenCardsHome(next, s);
    s.twin = [];
  }
  if (next.attack && (next.seats[next.attack.attackerSeat].eliminated || next.seats[next.attack.targetSeat].eliminated)) next.attack = null;
  const living = next.seats.filter(s => !s.eliminated);
  if (!next.ended && remoteGameDecided(next)) finishRemoteGame(next, living[0]?.seat ?? null, action.type === "player.concede" ? "concede" : "lp", at);
  else if (action.type === "player.concede" || action.type === "lp.change" && next.seats[action.seat].eliminated) {
    const eliminatedSeat = action.type === "player.concede" ? action.actorSeat : action.seat;
    if (next.match.pendingResult?.lpSeat === undefined || next.match.pendingResult.lpSeat === eliminatedSeat) delete next.match.pendingResult;
  }
  // After merges and eliminations, so no hold or link points to a card that is gone.
  clearZoneLinks(next, at, givenCardsOn);
  // A proxy that left its field takes its saved place on the camera picture with it.
  pruneRemoteProxyLayouts(next);
  // Apply the ordinary hand and deck accounting first, then retire the ref visible in the hand.
  if(action.type==="twin.move" && action.setRef){
    const {seat,cardRef,setRef}=action;
    const card=next.seats[seat].twin.find(c=>c.ref===cardRef);
    if(card){
      card.ref=setRef;
      for(const instance of next.deckChecks.instances)if(instance.seat===seat)instance.refs=instance.refs.map(ref=>ref===cardRef?setRef:ref);
      for(const origin of next.effectTracking?.origins??[])if(origin.id===action.idempotencyKey+":set")origin.ref=setRef;
    }
  }
  // Camera placements may retain an existing physical ref. History must point to the card actually placed.
  const remembered = action.type === "twin.place" && deckAction.type === "twin.place"
    ? { ...action, card: { ...action.card, ref: deckAction.card.ref } } : action.type === "effect.activated" ? deckAction : action;
  rememberRemoteAction(state, next, remembered, correctedFallbackId ?? linkedHandActivation?.actionId, handKnownId, !context?.replay || context.lpUndoMerge === 1);
  return next;
}
/** A table without a running game never has a running timer. This repairs tables saved before the pause rule. */
function pauseIdleClock(state: RemoteState): RemoteState {
  const match = state.match, clock = match?.clock;
  if (!clock || match.phase === "duel") return state;
  // Before the pause rule a casual game had its own timer: the time call of a finished game does not carry over.
  if (!state.tournament && match.phase !== "done" && clock.called && !clock.result && clock.offAt === undefined) {
    const fresh = { ...clock };
    delete fresh.called; delete fresh.startedAt; delete fresh.remainingMs;
    return { ...state, match: { ...match, clock: fresh } };
  }
  if (clock.startedAt === undefined) return state;
  return { ...state, match: { ...match, clock: pauseRemoteMatchClock(clock, match.games.at(-1)?.endedAt ?? state.updatedAt) } };
}

/** The match timer runs only while a game is played: it stops when the game ends and continues when the next duel phase starts. */
function reduceWithPausedClock(input: RemoteState, action: RemoteAction, context?: RemoteReductionContext): RemoteState {
  if (context?.replay && context.matchTimerPause !== 1) return reduce(input, action, context);
  const state = pauseIdleClock(input);
  const next = reduce(state, action, context);
  if (next === state) return input;
  const match = next.match, clock = match?.clock;
  if (!clock || match.phase === "duel" || clock.startedAt === undefined) return next;
  const stoppedAt = state.match?.phase === "duel" ? action.at ?? next.updatedAt : match.games.at(-1)?.endedAt ?? next.updatedAt;
  return { ...next, match: { ...match, clock: pauseRemoteMatchClock(clock, stoppedAt) } };
}

export const ygoModule: GameModule = {
  id: "ygo", name: "Yu-Gi-Oh!", phases, seatsAllowed: [1, 2, 3, 4],
  resources: [{ id: "lp", name: "LP", start: 8000, min: 0, loseAtZero: true }], zones,
  initialState({ seatCount, firstSeat = 0, bestOf, tournament }) {
    remoteAssert([1, 2, 3, 4].includes(seatCount) && Number.isInteger(firstSeat) && firstSeat >= 0 && firstSeat < seatCount, "Invalid seats");
    return { gameId: "ygo", seatCount, ...(tournament ? { tournament: true } : {}), detection: {}, match: initialRemoteMatch(seatCount, bestOf), phase: "draw", turn: 1, turnSeat: firstSeat, battleEntered: false, startedSeats: [firstSeat],
      seats: Array.from({ length: seatCount }, (_, seat) => ({ seat, resources: { lp: 8000 }, eliminated: false, twin: [], knownHand: [] })),
      ended: false, winnerSeat: null, attack: null, identified: null, deckChecks: initialDeckChecks(), showCardsSetFromDeck: true, revealedHand: "until-played", updatedAt: 0, undo: null };
  }, reduce: reduceWithPausedClock, parseCommand: parseRemoteCommand, resolveAttack,
};
