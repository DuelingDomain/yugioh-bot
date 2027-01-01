import type { RemoteAction, RemoteActionProposal, RemoteProxyLayout, TwinCard } from "./actions.js";
import type { AttackHints, AttackResolution } from "./attack-resolver.js";
import type { RemoteDeckChecks, RemoteDeckRegistration, RemoteFormat, RemoteReductionContext } from "./deck-checks.js";

import type { RemoteEffectTracking } from "./effect-tracking.js";
import type { RemoteBestOf, RemoteFirstPlayerMode, RemoteMatch, RemoteMatchMinutes, RemoteOpening, RemoteTimeEvent } from "./match-contract.js";

/** 1 is the solo practice table: one player, no opponent. Every other table has 2 to 4 seats. */
export type SeatCount = 1 | 2 | 3 | 4;
export type RemoteRevealedHand = 'until-played' | 'one-turn';
export type RemoteVisibility = 'public' | 'private';
export const REMOTE_DETECTION_DEFAULT = "tap";
export const REMOTE_DETECTION_DEFAULTS = ["tap", "auto", "player"] as const;
export type RemoteDetectionDefault = typeof REMOTE_DETECTION_DEFAULTS[number];
export const isRemoteDetectionDefault = (value: unknown): value is RemoteDetectionDefault =>
  REMOTE_DETECTION_DEFAULTS.some(mode => mode === value);
export type RemoteKnownHandCard = {
  id: string; cardId: number; source: 'deck' | 'gy' | 'banish' | 'extra' | 'field' | 'unknown';
  by?: {cardId: number; name: string}; at: number; revealed: true;
  /** An explicit owner reveal can publish a Deck addition even when automatic Deck publicity is off. */
  publicIdentity?: true;
  /** The one-turn reveal has expired, while its linked physical discard is still pending. */
  revealExpired?: true;
};
export type RemoteSeatState = {
  /** An FFA privacy concession survives the next game of a match. */
  accountDeleted?: true;
  knownHand?: RemoteKnownHandCard[];
  /** Public count. Absent until a movement or an owner correction sets it. */
  handCount?: number;
  /** Private count; only the owner receives it. */
  deckCount?: number;
  seat: number; resources: Record<string, number>; eliminated: boolean; twin: TwinCard[];
};
export type RemoteTwinConfirmation = {
  seat:number;cardRef:string;existingRefs:string[];message:string;anotherCopyAllowed:boolean;
  options?:{ref?:string;label:string}[];placement?:Extract<RemoteAction,{type:"twin.place"}>;
};
export type RemotePosition = {
  /** Fixed at table creation. Legacy and casual tables omit this flag. */
  tournament?: boolean;
  /** Public device mode per seat, retained across games. Manual means no camera or phone scan. Legacy snapshots may omit it. */
  detection?: Partial<Record<number, { mode: Extract<RemoteAction, { type: "detection.mode" }>["mode"]; at: number }>>;
  match: RemoteMatch;
  gameId: string; seatCount: SeatCount; phase: string; turn: number; turnSeat: number;
  /** Same-turn phase corrections preserve this; Undo restores it. Absent in legacy snapshots. */
  battleEntered?: boolean;
  /** The automatic draw of this turn. A voice "draw" in the Draw Phase uses it once, so a draw is not counted twice. */
  turnDraw?: { turn: number; seat: number; used?: boolean };
  startedSeats: number[]; seats: RemoteSeatState[]; ended: boolean; winnerSeat: number | null;
  attack: { id: string; attackerSeat: number; attackerCardRef?: string; targetSeat: number; targetCardRef?: string; direct?: boolean } | null;
  identified: { seat: number; cardRef?: string; private?: boolean; cardId?: number; passcode?: number; zone?: string; source: "click" | "auto" | "voice" | "typed"; name?: string; notInDecklist?: boolean; addErrors: string[] } | null;
  deckChecks: RemoteDeckChecks;
  effectTracking?: RemoteEffectTracking;
  /** Public, named Spell/Trap card activations. A held activation can be followed by one physical placement. */
  spellTrapActivations?: Record<number, Record<string, { turn: number; awaitingPlacement?: string }>>;
  /** Older JSON snapshots omit this default-on table rule. */
  showCardsSetFromDeck?: boolean;
  revealedHand?: RemoteRevealedHand;
  /** Table option "Who goes first". Absent on older tables: digital dice. */
  firstPlayer?: RemoteFirstPlayerMode;
  /**
   * Where each proxy is drawn on its controller's camera feed, by `remoteProxyLayoutKey(seat, ref)`. Presentation only.
   * It lives beside the cards, not on them, so a move of a proxy never conflicts with the Undo of a game action.
   */
  proxyLayouts?: Record<string, RemoteProxyLayout>;
  /** Pending physical origin choice. No pile is changed until the owner answers. */
  twinConfirmation?: RemoteTwinConfirmation;
  twinConfirmationQueue?: RemoteTwinConfirmation[];
};
export type RemoteUndoEntry = {
  actionId: string; actorSeat: number; at: number; turn: number; order: number; action: RemoteAction; cards: string[];
  /** Both actions are reversed atomically when the linked placement is undone. */
  handPlacementId?: string; undoWith?: string; handKnownId?: string;
  /** Later actions that joined this entry (quick LP changes in a row, a camera read that corrects its own placement): one Undo reverses them all. */
  merged?: string[];
  /** Server-only snapshots and dependency tracking; omitted from client history. */
  before?: RemotePosition; after?: RemotePosition; blockedBy?: string[]; blocked?: boolean;
  undone?: boolean; reason?: string;
};
export type RemoteState = RemotePosition & {
  updatedAt: number;
  undoHistory?: RemoteUndoEntry[];
  undo: { actionId: string; at: number; before: RemotePosition } | null;
};
export interface GameModule {
  id: string;
  name: string;
  phases: readonly { id: string; name: string }[];
  seatsAllowed: readonly SeatCount[];
  resources: readonly { id: string; name: string; start: number; min: number; loseAtZero: boolean }[];
  zones: readonly { id: string; name: string; shape: "row" | "pile" | "single" }[];
  initialState(input: { seatCount: SeatCount; firstSeat?: number; bestOf?: RemoteBestOf; tournament?: boolean }): RemoteState;
  /** Pure. No clocks, I/O, randomness, or catalog/engine calls. `action.at` is the injected clock. */
  reduce(state: RemoteState, action: RemoteAction, context?: RemoteReductionContext): RemoteState;
  /** Null means no proposal. An empty effect source asks the UI which card; it must not be submitted. */
  parseCommand(input: {
    text: string; actorSeat: number; state: RemoteState;
    /** Inject the current clock so an idle table cannot keep a recent card alive indefinitely. */
    now?: number;
    /** Already loaded catalog facts; parsing performs no I/O. */
    lookupCard?: (code: number) => { name: string; type?: string } | undefined;
  }): RemoteActionProposal | null;
  /** Pure board-based suggestions, never execution. Multiple fitting pairs require a quick pick. */
  resolveAttack(state: RemoteState, input: string | AttackHints, actorSeat: number): AttackResolution;
}
export type RemoteStatus = "lobby" | "active" | "ended";
export type RemoteSeat = { seat: number; userId: number | null; bot: boolean; displayName: string; ready: boolean; deckRegistered?: boolean; deck?: RemoteDeckRegistration | null };
export type RemoteSystemAction =
  | { type: "table.created"; gameId: string; seatCount: SeatCount; tournament?: boolean; bestOf?: RemoteBestOf; solo?: boolean; format?: RemoteFormat; showCardsSetFromDeck?: boolean; revealedHand?: RemoteRevealedHand; firstPlayer?: RemoteFirstPlayerMode; matchTimeMinutes?: RemoteMatchMinutes }
  | { type: "table.configured"; format: RemoteFormat; bestOf?: RemoteBestOf; registrations: RemoteDeckChecks["registrations"]; showCardsSetFromDeck?: boolean; revealedHand?: RemoteRevealedHand; firstPlayer?: RemoteFirstPlayerMode; matchTimeMinutes?: RemoteMatchMinutes }
  | { type: "seat.deck"; seat: number; registration: RemoteDeckRegistration | null }
  | { type: "seat.joined"; seat: number; userId: number | null; bot?: boolean }
  | { type: "seat.left"; seat: number; userId: number | null }
  | { type: "seat.ready"; seat: number; ready: boolean }
  | { type: "table.started"; handCounts?: 1; opening?: RemoteOpening; ownFirst?: 1 }
  | { type: "idle.warning"; closesAt: number }
  /** An admin started or stopped watching. A public fact: who and when, never camera data. */
  | { type: "admin.watching"; userId: number | null; name: string; watching: boolean }
  | { type: "table.ended"; reason: "idle" | "account-deleted" | "creator-left" | "tournament-closed" | "match-completed" | "match-voided" }
  | RemoteTimeEvent;
export type RemoteEvent = {
  id: string; seq: number; actorSeat: number | null; userId: number | null; at: number;
  action: RemoteAction | RemoteSystemAction;
  effects?: RemoteReductionContext;
  messages?: string[];
};
/**
 * What follows a finished match. Seats, not user ids; `slug` is the new table: a rematch once every player agreed, or (`lobby`)
 * the lobby that the player in `requestedBy` opened with "Return to lobby".
 */
export type RemoteRematch = { requestedBy: number; accepted: number[]; declinedBy?: number; slug?: string; lobby?: true };
export type RemoteTable = {
  /** Only on a table read for a room view, after the match ended and someone asked for a rematch or returned to the lobby. */
  rematch?: RemoteRematch;
  tournamentMatchId?: number;
  /** Starting mode chosen for this tournament table. Player's choice uses each player's saved preference. */
  detectionDefault?: RemoteDetectionDefault;
  bestOf?: RemoteBestOf;
  slug: string; guildId: string; gameId: string; seatCount: SeatCount; status: RemoteStatus; solo: boolean;
  createdBy: number | null; createdAt: number; startedAt: number | null; endedAt: number | null;
  lastEventAt: number; lastSeq: number; endReason: string | null; idleWarningAt: number | null;
  seats: RemoteSeat[];
  format?: RemoteFormat;
  showCardsSetFromDeck?: boolean;
  revealedHand?: RemoteRevealedHand;
  /** "dice" (default) or "own": the players roll their own dice on camera. */
  firstPlayer?: RemoteFirstPlayerMode;
  /** Same words as normal duels. Public tables can be watched; private tables take no spectators. */
  visibility?: RemoteVisibility;
  /** Admins who watch now. Shown to the players as "Admin watching". Only on a table read for a room view. */
  adminWatchers?: { userId: number; name: string }[];
  /** People who watch now. Only on a table read for a room view, so socket updates keep the count current. */
  spectatorCount?: number;
  /** Present (true) when a seated player is a test-recording user: every seated player's own table camera is then recorded for the whole match. Only on a table read for a room view. */
  recorded?: boolean;
};
/** `isDeveloper` is decided on the server (owner list); the browser only reads it to show developer tools. */
export type RemoteRoom = RemoteTable & { state: RemoteState; events: RemoteEvent[]; mySeat: number; isDeveloper?: boolean; /** The viewer is an owner-listed account at their own seat: they may capture and send diagnostic clips. */ devClip?: boolean;
  /** The viewer holds a seat and may pair a phone as their camera (`phoneCameraAllowed` on the server). */ phoneCameraAllowed?: boolean;
  /** Viewer capabilities added by the web server, never inferred from browser env or room broadcasts. */
  unsureNamesEnabled?: boolean;
  voiceEnabled?: boolean; voiceDiagnosticsEnabled?: boolean;
  /** The server allows test recording of this viewer's own table camera: the table is recorded (some seated player is in REMOTE_RECORD_USERS) and the viewer is seated. Players only; the browser never reads an env for it. */ recordingEnabled?: boolean;
  /** This viewer watches: mySeat is -1 and state/events are the spectator projection. */ spectator?: boolean;
  /** An owner-listed account that watches: it draws its chosen playmat overlay. Nothing else comes with it. */ skinOwner?: boolean;
  /** People who watch now. */ spectatorCount?: number };
