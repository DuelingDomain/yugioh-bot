import type { RemoteAction } from "./actions.js";
import { REMOTE_EXTRA_TURNS, remoteMatchMinutesSchema, type RemoteMatch, type RemoteMatchClock, type RemoteMatchMinutes, type RemoteMatchTimeResult, type RemoteTimeEvent } from "./match-contract.js";
import { cloneRemoteCurrent } from "./position.js";
import type { RemoteState } from "./types.js";

export function isRemoteTimerEdit(action: RemoteAction): action is Extract<RemoteAction, { type: "time.set" | "time.off" }> {
  return action.type === "time.set" || action.type === "time.off";
}

export function remoteTimerDurationLabel(minutes: number): string {
  return `${String(minutes).padStart(2, "0")}:00`;
}

export function remoteConfiguredMatchMinutes(clock: RemoteMatchClock | undefined): RemoteMatchMinutes | undefined {
  if (!clock) return undefined;
  return clock.configuredMinutes ?? remoteMatchMinutesSchema.safeParse(clock.minutes).data;
}

/** Starts the match timer, or continues a paused one from the time that was left. */
export function startRemoteMatchClock(match: RemoteMatch, at: number): void {
  const clock = match.clock;
  if (!clock?.minutes || clock.startedAt !== undefined) return;
  if (clock.remainingMs !== undefined) {
    // A timer that was turned off keeps its used time, so Undo can bring it back.
    clock.startedAt = at - (clock.minutes * 60_000 - clock.remainingMs);
    delete clock.remainingMs;
  } else if (clock.offAt === undefined) clock.startedAt = at;
}

/** Stops a running match timer and keeps the time that is left. */
export function pauseRemoteMatchClock(clock: RemoteMatchClock, at: number): RemoteMatchClock {
  const { startedAt, ...rest } = clock;
  if (startedAt === undefined) return clock;
  const duration = clock.minutes * 60_000;
  return { ...rest, remainingMs: Math.min(duration, Math.max(0, startedAt + duration - at)) };
}

export function remoteMatchDeadline(clock: RemoteMatchClock | undefined): number | undefined {
  if (!clock?.minutes || clock.startedAt === undefined || clock.offAt !== undefined) return undefined;
  return clock.startedAt + clock.minutes * 60_000;
}

export function remoteTimeTurn(state: Pick<RemoteState, "match" | "turn">): number | undefined {
  const clock = state.match.clock;
  if (clock?.offAt !== undefined || clock?.called?.turn == null) return undefined;
  return state.turn - clock.called.turn;
}

export function remoteTimeLpLeaders(state: RemoteState): number[] {
  const living = state.seats.filter(seat => !seat.eliminated);
  const highest = Math.max(...living.map(seat => seat.resources.lp));
  return living.filter(seat => seat.resources.lp === highest).map(seat => seat.seat);
}

export function remoteTimeResult(state: RemoteState, reason: RemoteMatchTimeResult): Extract<RemoteTimeEvent, { type: "time.result" }> {
  const contenders = state.seats.filter(seat => !seat.accountDeleted);
  const wins = contenders.map(seat => ({ seat: seat.seat, wins: state.match.games.filter(game => game.winnerSeat === seat.seat).length }));
  const highest = Math.max(...wins.map(player => player.wins));
  const leaders = wins.filter(player => player.wins === highest).map(player => player.seat);
  const lpLeaders = reason === "lp" ? remoteTimeLpLeaders(state) : [];
  const winners = reason === "lp" && state.seatCount > 2 ? lpLeaders : leaders;
  return { type: "time.result", reason, winnerSeat: winners.length === 1 ? winners[0] : null,
    ...(winners.length > 1 && state.seatCount > 2 ? { tiedSeats: winners } : {}) };
}

export function remoteTimeResultAfterGame(before: RemoteState, after: RemoteState): Extract<RemoteTimeEvent, { type: "time.result" }> | undefined {
  if (remoteTimeTurn(after) === undefined || after.match.games.length <= before.match.games.length) return undefined;
  return remoteTimeResult(after, after.match.games.at(-1)?.reason === "timeout" ? "lp" : "game-ended");
}

/** Time events are recorded by the service and applied the same way to live state and replay. */
export function applyRemoteTimeEvent(state: RemoteState, action: RemoteTimeEvent, at: number): RemoteState {
  if (action.type === "time.extraTurn" || !state.match.clock) return state;
  const next = cloneRemoteCurrent(state);
  const clock = next.match.clock!;
  next.updatedAt = Math.max(at, state.updatedAt);
  if (action.type === "time.called") {
    clock.called = { at, turn: action.turn, seat: action.seat };
  } else {
    clock.result = action.reason;
    if (action.tiedSeats) clock.tiedSeats = [...action.tiedSeats];
    next.match.phase = "done";
    next.match.winnerSeat = action.winnerSeat;
    delete next.match.siding;
    delete next.match.firstSeat;
    delete next.match.firstChooser;
    delete next.match.pendingResult;
    next.ended = true;
    // winnerSeat on the board is the last game's result. Match winner lives on match.winnerSeat.
    next.attack = null;
    next.undo = null;
    delete next.undoHistory;
  }
  return next;
}

export function remoteExtraTurnEvent(state: RemoteState): Extract<RemoteTimeEvent, { type: "time.extraTurn" }> | undefined {
  const extraTurn = remoteTimeTurn(state);
  if (extraTurn === undefined || extraTurn < 1 || extraTurn > REMOTE_EXTRA_TURNS) return undefined;
  return { type: "time.extraTurn", extraTurn, turn: state.turn, seat: state.turnSeat };
}
