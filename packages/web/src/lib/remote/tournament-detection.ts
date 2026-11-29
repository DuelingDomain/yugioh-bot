import { REMOTE_DETECTION_DEFAULT, type RemoteRoom, type RemoteState } from '@yugidraft/shared/remote';

/** Each opponent sees the mode announced at the tournament table. */
/** What a player can pick. Manual is set by the app when no camera feed reads the board. */
export type PlayerMode='auto'|'tap';
export type TournamentMode=PlayerMode|'manual';
export type TournamentModeReason='start'|'player'|'slow-offer';

/** A tournament table has a match link. A normal Remote table has none. */
export const isTournamentTable=(room:Pick<RemoteRoom,'tournamentMatchId'>)=>room.tournamentMatchId!==undefined;
export const tournamentDetectionDefault=(room:Pick<RemoteRoom,'tournamentMatchId'|'detectionDefault'>)=>
  isTournamentTable(room)?room.detectionDefault??REMOTE_DETECTION_DEFAULT:undefined;

/**
 * The mode a seat last announced. The table state keeps it (`state.detection[seat]`), so a reload shows the same answer.
 * Undefined when the seat never announced one: show "Unknown", never a default.
 */
export function stateMode(state:Pick<RemoteState,'detection'>|null|undefined,seat:number):TournamentMode|undefined {
  return state?.detection?.[seat]?.mode;
}

/**
 * The mode this player announces. No camera feed on the board (camera off, no camera, or a phone in scan mode) is "manual",
 * whatever the Auto-detect switch says. Otherwise the switch decides between Auto-detect and Tap.
 */
export const ownDetectionMode=(input:{ownsSource:boolean;cameraOn:boolean;enabled:boolean}):TournamentMode=>
  !input.ownsSource||!input.cameraOn?'manual':input.enabled?'auto':'tap';

export const modeLabel=(mode:TournamentMode|undefined)=>mode==='tap'?'Tap to identify':mode==='auto'?'Auto-detect':mode==='manual'?'Manual':'Unknown';
/** The nameplate badge: a short word so a long player name stays readable on a phone. The full label is the tooltip and the screen reader text. */
export const modeShort=(mode:TournamentMode|undefined)=>mode==='tap'?'Tap':mode==='auto'?'Auto':mode==='manual'?'Manual':'Unknown';

/**
 * Another player's seat whose board is off: Auto-detect is off, so the camera does not keep it up to date.
 * Any of the signals is enough. The table state keeps the last announced mode (a tournament table, and later every table),
 * the field tracks say "tap" while the player is in Tap mode or still syncing the board after switching back,
 * and the peer vision chip says it for a seat that sends no tracks yet. My own seat uses my own switch, never these.
 */
export const seatBoardOff=(input:{stateMode?:TournamentMode;tracksTap:boolean;visionTap:boolean})=>input.stateMode==='tap'||input.tracksTap||input.visionTap;
