import { DuelSettingsError, normalizeDuelSettings, PINNED_TCG_BANLIST_ID, type DuelSettings, type DuelSettingsMode } from "../duels/settings.js";
import type { DuelDeck, DuelDeckValidation } from "../duels/index.js";
import type { CardInsightFormat } from "../services/card-insights.js";
import { remoteAssert, RemoteDuelError } from "./actions.js";
import type { RemoteState, SeatCount } from "./types.js";

export type RemoteFormat = { id: CardInsightFormat; mode: DuelSettingsMode; settings: DuelSettings };
export const REMOTE_FORMATS = [
  { value: "normal", label: "Advanced" }, { value: "domain", label: "Domain" },
  { value: "genesys", label: "Genesys" }, { value: "genesys-domain", label: "Genesys Domain" },
] as const;
/** The formats a new Remote room may use. Add a value here to open it; every format rule stays in place until then. */
export const REMOTE_OPEN_FORMATS: readonly string[] = ["normal"];
/** The same mode, banlist defaults and Genesys normalizer used by ordinary tables. */
export function normalizeRemoteFormat(id: unknown = "normal", rules?: unknown, seatCount:SeatCount=2): RemoteFormat {
  remoteAssert(REMOTE_FORMATS.some(f => f.value === id), "Unknown duel format");
  const format = id as CardInsightFormat;
  const mode = format.includes("domain") ? "domain" : "normal";
  remoteAssert(rules === undefined || (!!rules && typeof rules === "object" && !Array.isArray(rules)), "Invalid rules");
  const raw = (rules ?? {}) as Record<string, unknown>;
  try {
    const settings = normalizeDuelSettings(mode, {
      ...raw, validateDeck: true,
      banlist: raw.banlist ?? (format === "normal" ? PINNED_TCG_BANLIST_ID : "none"),
      genesys: format.includes("genesys") ? raw.genesys ?? {} : null,
    },seatCount===3?'ffa3':seatCount===4?'ffa4':'1v1');
    return { id: format, mode, settings };
  } catch (error) {
    if (error instanceof DuelSettingsError) throw new RemoteDuelError(error.message);
    throw error;
  }
}
export type RemoteDeckRegistration = { savedDeckId: number | null; name: string; deck: DuelDeck; validation: DuelDeckValidation };
export type RemoteCardFact = { code: number; copyKey: number; name: string; limit: number; section: "main" | "extra"; type?: number };
export type RemoteCardFacts = Record<number, RemoteCardFact>;
export type RemoteCardInstance = {
  id: string; seat: number; code: number; copyKey: number; name: string; limit: number;
  refs: string[]; zone?: string; slot?: number; public: boolean; anchored: boolean;
};
export type RemoteDeckFlag = {
  id: string; seat: number; copyKey: number; count: number; limit: number; message: string;
  private?: boolean; instanceIds: string[]; proof: string[]; dismissed: boolean; reason?: string;
};
export type RemoteDeckChecks = {
  format: RemoteFormat; registrations: Record<number, RemoteDeckRegistration | null>;
  instances: RemoteCardInstance[]; flags: RemoteDeckFlag[];
};
/** Server-resolved facts are persisted beside the command, never accepted from a client. */
export type RemoteReductionContext = {
  /** Trusted account-deletion concession, persisted for replay. */
  accountDeletion?: 1;
  /** Preserve pre-review declaration and first-choice rules on historical replay. 2 adds the countdown before the next game. */
  matchFlowVersion?: 1 | 2;
  /** Timer edits can be undone. Historical turn-off events stay outside Undo history. */
  matchTimerEdits?: 1;
  /** Siding gives every seat the same deadline. 2: that deadline is 3 minutes, also with a deck list. */
  sharedSideClock?: 1 | 2;
  /** Historic events only: a casual table gave every game the full match time, so siding dropped the running timer. */
  matchTimerReset?: 1;
  /** One timer for the whole match: it pauses when a game ends and continues from the time left when the next game's duel phase starts. */
  matchTimerPause?: 1;
  /** Server-owned solo seats readied with the human; persisted for deterministic replay. */
  soloBotSeats?: number[];
  /** Versioned undo semantics for already accepted event replay. */
  undoVersion?: 1;
  /** Event-time rule; absent on events recorded before Deck publicity existed. */
  showCardsSetFromDeck?: boolean;
  effect?: { source: import("./effect-filters.js").RemoteEffectSource; plans: import("./effect-filters.js").RemoteEffectPlan[] };
  /** Catalog rules for the card played by this action. Older events omit them. */
  spellTrapPlay?: { field?: true; activationLimit?: string };
  privateRecognition?: boolean;
  publicEffectChoice?: boolean;
  /** Private hand/deck payloads are removed from public event projections. */
  privateHandIdentity?: boolean;
  /** Review fixes are versioned independently of the original hand feature. */
  handReview?: 1;
  facts?: RemoteCardFacts; registration?: RemoteDeckRegistration;
  identified?: { notInDecklist: boolean; addErrors: string[] };
  /** Trusted replay only: retain slot conflicts accepted before the live guard. */
  replay?: boolean;
  /** Persisted by the service: old events replay with the original placement semantics. */
  twinPlacementGuard?: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11;
  pileArrivalGuard?: 1 | 2;
  /** Version 2 keeps public knowledge from in-place camera flips as well as manual Sets. */
  fieldFaceState?: 1 | 2;
  /** Record whether a card sent to Hand was face-up so an in-place Set return can stay known. */
  setReturnFaceState?: 1;
  /** Public added-to-hand semantics, absent on historic events. */
  handKnowledge?: 1;
  /** Refund a canceled unidentified face-up camera placement; historic events keep their count. */
  handCountCorrections?: 1;
  /** A quit during a live game only concedes that game; historic quits left the match at once. */
  quitGameOnly?: 1;
  /** Any seated player may put a token on another field; its creator may move or remove it. Absent on historic events. */
  foreignTokens?: 1;
  /** A card can be given to an opponent's field as a proxy; the owner can edit it there and the camera never moves it. Absent on historic events. */
  givenCards?: 1;
  /** Preserve a player's confirmed identity against later camera reads of the same ref. */
  playerIdentityLock?: 1 | 2;
  /** New camera placements only reuse physical copies. */
  proxyPlacementGuard?: 1;
  /** A confirmed replacement can use a just-vacated slot while the original card awaits its destination. */
  fieldDepartureVersion?: 1;
  /** A fan read can name an unread pile member in its existing position. */
  pileFanVersion?: 1;
  /** A name confirmation keeps the card in its existing zone. */
  nameInPlace?: 1;
  namedPileDepartures?: 1;
  provenDepartureDefaults?: 1;
  /** Quick LP changes in a row are one Undo step. Absent on historic events: each change keeps its own step there. */
  lpUndoMerge?: 1;
};
/** Persist current reducer semantics for live actions and account-deletion concessions. */
export const REMOTE_REDUCTION_VERSIONS = {
  undoVersion: 1, matchFlowVersion: 2, matchTimerEdits: 1, sharedSideClock: 2, matchTimerPause: 1, twinPlacementGuard: 11, fieldFaceState: 2, setReturnFaceState: 1,
  pileArrivalGuard: 2, handKnowledge: 1, handReview: 1, handCountCorrections: 1, quitGameOnly: 1, foreignTokens: 1, givenCards: 1, playerIdentityLock: 2, proxyPlacementGuard: 1,
  fieldDepartureVersion: 1, pileFanVersion: 1, nameInPlace: 1, namedPileDepartures: 1, provenDepartureDefaults: 1, lpUndoMerge: 1,
} as const satisfies RemoteReductionContext;

export function initialDeckChecks(format = normalizeRemoteFormat()): RemoteDeckChecks {
  return { format, registrations: {}, instances: [], flags: [] };
}
export function applyRemoteFormat(input: RemoteState, format: RemoteFormat): RemoteState {
  const state = structuredClone(input);
  state.deckChecks ??= initialDeckChecks();
  state.deckChecks.format = structuredClone(format);
  for (const seat of state.seats) seat.resources.lp = format.settings.startingLP;
  state.undo = null;
  delete state.undoHistory;
  return state;
}
/** Full-validator callback must be deterministic for the supplied catalog/points snapshot. */
export function proposeRemoteDeckAddition(
  registration: RemoteDeckRegistration, fact: RemoteCardFact, inspect: (deck: DuelDeck) => DuelDeckValidation,
): RemoteDeckRegistration {
  const deck = structuredClone(registration.deck);
  deck[fact.section].push(fact.code);
  return { ...structuredClone(registration), deck, validation: inspect(deck) };
}
export function isInRemoteDeck(deck: DuelDeck, fact: RemoteCardFact, facts: RemoteCardFacts): boolean {
  return [...deck.main, ...deck.extra, ...deck.side, ...(deck.deckMaster ? [deck.deckMaster] : [])]
    .some(code => code === fact.code || facts[code]?.copyKey === fact.copyKey);
}
export function remotePublicZone(zone?: string, faceUp = true): boolean {
  return faceUp && !!zone && ["monster", "spell-trap", "extra-monster", "field", "graveyard", "banished", "extra", "pendulum"].includes(zone);
}
export function remotePublicCard(card: {zone?: string; faceUp?: boolean; publicIdentity?: boolean; pendulumUp?: true}): boolean {
  // The Extra Deck is hidden, except a face-up Pendulum Monster.
  if (card.zone === "extra") return !!card.pendulumUp && card.faceUp === true;
  return !!card.zone && !["deck","extra","departing"].includes(card.zone) && (remotePublicZone(card.zone, card.faceUp) || !!card.publicIdentity);
}
export function remotePhysicalSlot(zone?: string, slot?: number): number | undefined {
  const max = zone === "monster" || zone === "spell-trap" ? 5 : zone === "extra-monster" || zone === "pendulum" ? 2 : 0;
  return slot !== undefined && slot >= 1 && slot <= max ? slot : undefined;
}
export function remoteLocationsDistinct(a: { zone?: string; slot?: number }, b: { zone?: string; slot?: number }): boolean {
  if (!a.zone || !b.zone) return false;
  if (a.zone !== b.zone) return true;
  const left = remotePhysicalSlot(a.zone, a.slot), right = remotePhysicalSlot(b.zone, b.slot);
  return left !== undefined && right !== undefined && left !== right;
}
export function instanceLocation(instance: Pick<RemoteCardInstance, "zone" | "slot">): string {
  const name = instance.zone === "monster" ? "field" : instance.zone === "graveyard" ? "GY" : instance.zone ?? "revealed card";
  const slot = remotePhysicalSlot(instance.zone, instance.slot);
  return name + (slot ? " zone " + slot : "");
}
type Sighting = { seat: number; fact: RemoteCardFact; zone?: string; slot?: number; ref?: string; faceUp?: boolean; publicIdentity?: boolean; observationId?: string; distinct?: boolean; newCopy?: boolean; legacyVisibility?: boolean };
/** Pure. Unlocated/repeated sightings cannot prove new copies. */
export function observeRemoteCard(input: RemoteDeckChecks, sight: Sighting, actionId: string, used: ReadonlySet<string> = new Set()): { checks: RemoteDeckChecks; instance: RemoteCardInstance } {
  const checks = structuredClone(input);
  const { fact, seat, zone, ref } = sight;
  const slot = remotePhysicalSlot(zone, sight.slot);
  // Separate resolved Deck choices prove separate copies, even in an unslotted hand pile.
  const same = (sight.distinct || sight.newCopy) ? [] : checks.instances.filter(i => i.seat === seat && i.copyKey === fact.copyKey);
  const publicView = sight.legacyVisibility ? remotePublicZone(zone,sight.faceUp) : remotePublicCard(sight);
  const samePlace = (i: RemoteCardInstance) => publicView && i.public && i.zone === zone && !remoteLocationsDistinct(i, { zone, slot });
  const pinned = ref ? checks.instances.find(i => i.seat === seat && i.refs.includes(ref)) : undefined;
  // A batch's distinct physical regions exclude already-used instances; a repeated coordinate does not.
  const atPlace = same.find(i => samePlace(i) && (slot !== undefined || !used.has(i.id)));
  let instance = pinned ?? atPlace ?? same.find(i => !i.public && !used.has(i.id));
  if (!instance && sight.observationId && (!publicView || zone === undefined))
    instance = same.find(i => !used.has(i.id));
  if (!instance && !sight.observationId && !publicView) instance = same[0];
  if (!instance && !sight.observationId && publicView && !ref) {
    // Only an anchored twin in another public place supplies cross-event proof.
    const anchor = same.find(i => i.public && i.anchored && remoteLocationsDistinct(i, { zone, slot }));
    if (!anchor) instance = same[0];
  }
  if (!instance && !sight.observationId && publicView && ref) {
    // Two unspecified positions in one row/pile are not proof of two different places.
    instance = same.find(i => samePlace(i));
  }
  if (!instance) {
    instance = { id: "instance:" + actionId + ":" + checks.instances.length, seat, ...fact, refs: [], public: false, anchored: false };
    checks.instances.push(instance);
  }
  // A known ref can be corrected by recognition; its identity is never a second instance.
  Object.assign(instance, fact);
  if (ref && !instance.refs.includes(ref)) instance.refs.push(ref);
  if (zone !== undefined) {
    instance.zone = zone; instance.slot = slot;
    instance.public = publicView;
    instance.anchored = publicView && !!ref;
  }
  return { checks, instance };
}
/** Only concurrent known locations count; lifetime scans and hidden instances never accumulate. */
export function flagRemoteCopies(input: RemoteDeckChecks, seen: RemoteCardInstance[], actionId: string, batch = false): RemoteDeckChecks {
  const checks = structuredClone(input);
  const groups = new Map<string, RemoteCardInstance[]>();
  for (const instance of seen) {
    const key = instance.seat + ":" + instance.copyKey;
    if (!groups.has(key)) groups.set(key, []);
    const group = groups.get(key)!;
    if (!group.some(i => i.id === instance.id)) group.push(instance);
  }
  for (const observed of groups.values()) {
    const lead = observed[0];
    const privateFlag=observed.every(i=>i.zone!==undefined && i.zone!=="hand-reveal" && !i.public);
    const concurrent: RemoteCardInstance[] = [];
    const publicCopies = checks.instances.filter(i => i.seat === lead.seat && i.copyKey === lead.copyKey && i.public)
      .sort((a, b) => Number(remotePhysicalSlot(b.zone, b.slot) !== undefined) - Number(remotePhysicalSlot(a.zone, a.slot) !== undefined));
    for (const i of publicCopies) if (concurrent.every(c => remoteLocationsDistinct(c, i))) concurrent.push(i);
    if (batch) for (const i of observed) {
      if (concurrent.some(c => c.id === i.id)) continue;
      const precise = remotePhysicalSlot(i.zone, i.slot) !== undefined || i.zone === "field";
      if (precise && concurrent.some(c => c.zone === i.zone && !remoteLocationsDistinct(c, i))) continue;
      concurrent.push(i);
    }
    const count = Math.max(1, concurrent.length);
    if (count <= lead.limit) continue;
    const ids = (concurrent.length ? concurrent : [lead]).map(i => i.id).sort();
    if (checks.flags.some(f => !!f.private===privateFlag && f.seat === lead.seat && f.copyKey === lead.copyKey && f.count >= count &&
      (f.limit === 0 || ids.every(id => f.instanceIds.includes(id))))) continue;
    const label = checks.format.mode === "domain" ? checks.format.id === "genesys-domain" ? "Genesys Domain" : "Domain" : checks.format.id === "genesys" ? "Genesys" : "Advanced";
    const proof = (concurrent.length ? concurrent : [lead]).map(i => instanceLocation(i));
    if (batch) proof.push("same recognition batch");
    const message = "Deck no longer valid: " + count + " " + (count === 1 ? "copy" : "copies") + " of " + lead.name +
      " seen (" + label + " allows " + lead.limit + "). " +
      (count > 1 ? count + " copies of " + lead.name + " seen at the same time: " : "Seen: ") + proof.join(" and ");
    checks.flags.push({ id: "flag:" + actionId + ":" + checks.flags.length, seat: lead.seat, copyKey: lead.copyKey,
      ...(privateFlag ? {private:true} : {}), count, limit: lead.limit, message, instanceIds: ids, proof, dismissed: false });
  }
  return checks;
}
