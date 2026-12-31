"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { useRouter } from "next/navigation";
import type { DuelDeck } from "@yugidraft/shared/duels";
import type { RemoteActionProposal, RemoteRoom } from "@yugidraft/shared/remote";
import { formatLp } from "@/components/duel/constants";
import { duelFontClasses } from "@/components/duel/fonts";
import { ResultTitle } from "@/components/duel/duel-result";
import { Section, Tile, type Tag } from "@/components/duel/between-games";
import { useDeckCardMeta } from "@/components/duel/deck-card-types";
import { DeckCardPreview } from "@/components/duel/deck-card-preview";
import { cx, SheetButton } from "@/components/duel/sheet-ui";
import ui from "@/components/duel/sheet-ui.module.css";
import resultStyles from "@/components/duel/duel-result.module.css";
import betweenStyles from "@/components/duel/between-games.module.css";
import seriesStyles from "@/components/duel/series.module.css";
import {
  hasMarks, isExtraDeckType, isMarkedIn, isMarkedOut, NO_MARKS, planSideDeck, toggleIn, toggleOut, type SideMarks, type SwapSection,
} from "@/components/duel/side-deck-model";
import {
  attachedDeck, clock, HEADLINE, matchScore, matchTimeReason, outcomeFor, reasonLine, seatDeadline, SIDE_MS, sidingHasSeatDeadlines, sidingTotalMs, winsBySeat, type Match,
} from "./match-model";
import { remotePath } from "@/lib/activity/runtime";
import { spectate, watchesAsAdmin } from "@/lib/remote/spectator-slot";
import { MatchTimer } from "./chrome";
import s from "./match-ui.module.css";
import { deckSheetClass, deckSheetRoot } from "./deck-sheet";

/** The longest title animation ends near 1.0 s; the buttons wake up just after it. */
const INTRO_MS = 1050;

type Act = (proposal: RemoteActionProposal) => Promise<unknown>;

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => { try { setReduced(window.matchMedia("(prefers-reduced-motion: reduce)").matches); } catch { /* keep motion */ } }, []);
  return reduced;
}

/**
 * A dialog that covers the table: focus moves in (to `[data-autofocus]` or the dialog itself) once `ready`, Tab stays inside it,
 * and the focus goes back to where it was when the dialog closes.
 */
function useDialogFocus(ref: RefObject<HTMLElement | null>, ready = true, trap = true) {
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    return () => { try { before?.focus?.(); } catch { /* the element is gone */ } };
  }, []);
  useEffect(() => {
    if (!ready) return;
    const root = ref.current; if (!root) return;
    const target = root.querySelector<HTMLElement>("[data-autofocus]:not(:disabled)") ?? root;
    target.focus({ preventScroll: true });
  }, [ready, ref]);
  useEffect(() => {
    const root = ref.current; if (!root || !trap) return undefined;
    const onKey = (event: KeyboardEvent) => {
      // A question opened over this dialog (Quit match) owns Tab while it has the focus.
      if (event.key !== "Tab" || document.activeElement?.closest("[data-layer]")) return;
      const items = Array.from(root.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex='-1'])"))
        .filter(item => item.getClientRects().length > 0);
      if (!items.length) { event.preventDefault(); return; }
      const first = items[0], last = items[items.length - 1], active = document.activeElement;
      if (event.shiftKey && (active === first || active === root)) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
      else if (!root.contains(active)) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [ref, trap]);
}

/** Re-renders a few times a second so a countdown stays current. */
function useNow(now: () => number, on = true): number {
  const [value, setValue] = useState(() => now());
  useEffect(() => {
    if (!on) return undefined;
    setValue(now());
    const timer = window.setInterval(() => setValue(now()), 250);
    return () => window.clearInterval(timer);
  }, [now, on]);
  return value;
}

/** The Life Points of each seat, for the "won on LP" reason line. */
const lpOf = (room: RemoteRoom) => ({ of: (seat: number) => room.state.seats[seat]?.resources.lp ?? 0, seats: room.seatCount, out: (seat: number) => !!room.state.seats[seat]?.eliminated });

/**
 * The result of a game, or of the whole match. It uses the simulator's result screen look: the big word, the reason,
 * the Life Points tray and the match score. A game that did not decide the match offers Continue to side decking;
 * the final screen names the match winner.
 */
export function MatchResultScreen({ room, match, mySeat, name, final, busy, error, undo, tournamentResult, rematch, matchTimeControl, onQuit, onContinue, onLeave, onClose }: {
  room: RemoteRoom; match: Match; mySeat: number; name: (seat: number) => string; final: boolean; busy: boolean;
  /** The last action was refused: shown here, above the result. */ error?: string | null;
  /** A wrong result is fixed with Undo; null when there is nothing to undo. */ undo: { label: string; onUndo: () => void } | null;
  /** The tournament's Confirm or Dispute panel, under the scoreboard, for a tournament match. */ tournamentResult?: ReactNode;
  /** What follows a finished match, for a seated player: null when there is nothing (spectator, solo, tournament, a seat that quit a 3/4-player match). */
  rematch?: RematchControl | null;
  matchTimeControl?: ReactNode;
  /** Quit the whole match between games (asks first). Absent when this viewer cannot quit. */ onQuit?: (opener: HTMLElement) => void;
  onContinue: () => void; onLeave: () => void; onClose: () => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  const [timedOut, setTimedOut] = useState(false);
  const [skipped, setSkipped] = useState(false);
  useEffect(() => { const timer = window.setTimeout(() => setTimedOut(true), INTRO_MS); return () => window.clearTimeout(timer); }, []);
  const settled = reduced || skipped || timedOut;
  useDialogFocus(rootRef, settled);
  const game = match.games[match.games.length - 1];
  const decided = final ? (match.winnerSeat ?? null) : (game?.winnerSeat ?? null);
  const outcome = outcomeFor(decided, mySeat, room.solo);
  const headline = HEADLINE[outcome];
  const seatCount = room.seatCount;
  const score = matchScore(match, seatCount, mySeat);
  const wins = winsBySeat(match, seatCount);
  const gameNumber = game?.n ?? match.games.length;
  // A match that a player quit names them: their seat is marked as gone.
  const quitters = final && room.endReason === "forfeit" ? room.seats.map(seat => seat.seat).filter(seat => room.state.seats[seat]?.accountDeleted) : [];
  const quitLine = quitters.length ? `${quitters.map(seat => seat === mySeat ? "You" : name(seat)).join(" and ")} quit the match.` : undefined;
  const reason = final
    ? quitLine ?? matchTimeReason(match, name, lpOf(room)) ?? (outcome === "win" ? "You won the match." : outcome === "lose" ? `${name(decided as number)} won the match.` : outcome === "draw" ? "Nobody won the match." : decided === null ? "Nobody won the match." : `${name(decided)} won the match.`)
    : reasonLine(game, name, mySeat, game?.winnerSeat ?? null);
  const titleId = "match-result-title";
  const seats = room.seats.map(seat => seat.seat);
  const leave = () => onLeave();
  const rematching = !!(final && rematch && mySeat >= 0);
  return <div ref={rootRef} data-rematch={rematching || undefined} className={cx(duelFontClasses, resultStyles.root, s.resultRoot, deckSheetClass)} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}
    data-testid="match-result" data-final={final || undefined} data-outcome={outcome === "spectator" ? "ended" : outcome} data-title={outcome === "win" ? "win" : outcome === "lose" ? "lose" : "calm"}
    data-phase={settled ? "settled" : "play"} data-reduced={reduced ? "true" : "false"} onClick={() => { if (!settled) setSkipped(true); }}>
    <div className={cx(resultStyles.backdrop, s.resultScrim)} aria-hidden="true" />
    <div className={resultStyles.flash} aria-hidden="true" />
    <div className={resultStyles.scroll}><div className={resultStyles.col}>
      <div className={resultStyles.hero}>
        <div className={resultStyles.light} aria-hidden="true" />
        <p className={s.kicker} data-testid="match-kicker">{final ? "Match over" : `Game ${gameNumber}${match.bestOf === 3 ? " of 3" : ""}`}</p>
        <ResultTitle id={titleId} text={headline} outcome={outcome === "spectator" ? "ended" : outcome} />
        {reason ? <p className={resultStyles.reason} data-testid="match-reason">{reason}</p> : null}
      </div>

      {score ? <p className={s.matchScore} data-testid="match-score"><span>Match score</span><b>{score}</b><span>Best of 3</span></p> : null}

      <ul className={resultStyles.scoreboard} aria-label="Result" data-layout={seats.length === 2 ? "duo" : "rows"}>
        {seats.map(seat => {
          const lp = room.state.seats[seat]?.resources.lp ?? 0;
          const winner = decided === seat;
          return <li key={seat} className={resultStyles.score} data-winner={winner ? "true" : "false"} data-out={lp <= 0 ? "true" : "false"} data-seat={seat}>
            <div className={resultStyles.scoreText}>
              <span className={resultStyles.scoreName}>
                <span className={resultStyles.name}>{name(seat)}</span>
                {seat === mySeat && !room.solo ? <span className={resultStyles.tag} data-tag="you">You</span> : null}
                {winner ? <span className={resultStyles.tag} data-tag="winner">{final ? "Match winner" : "Winner"}</span> : null}
              </span>
              <span className={resultStyles.scoreLp}>
                {final || match.bestOf === 3 ? <><b>{wins[seat]}</b><i className={resultStyles.lpUnit}>{wins[seat] === 1 ? "win" : "wins"}</i></>
                  : <><b>{formatLp(lp)}</b><i className={resultStyles.lpUnit} aria-hidden="true">LP</i><span className={resultStyles.srOnly}> Life Points</span></>}
              </span>
            </div>
          </li>;
        })}
      </ul>

      {tournamentResult}
      {!final && match.clock ? <div className={s.matchTimer} data-testid="result-match-timer"><span>Match timer</span><MatchTimer match={match} turn={room.state.turn} />{matchTimeControl}</div> : null}
      {error ? <p className={s.resultError} role="alert" data-testid="match-error">{error}</p> : null}
      {rematching ? <RematchPanel room={room} mySeat={mySeat} name={name} {...rematch} /> : null}
      <div className={cx(resultStyles.actions, rematching && s.endActions)} data-count={!final && undo && onQuit ? 3 : final || undo || onQuit ? 2 : 1}>
        {final
          ? <button type="button" className={resultStyles.btn} data-kind={rematching ? "quiet" : "primary"} data-autofocus={rematching ? undefined : true} onClick={leave} data-testid="match-leave">Leave</button>
          : <button type="button" className={resultStyles.btn} data-kind="primary" data-autofocus disabled={busy} onClick={onContinue} data-testid="match-continue">Continue to side decking</button>}
        {undo ? <button type="button" className={resultStyles.btn} data-kind={rematching ? "quiet" : "secondary"} disabled={busy} onClick={undo.onUndo} title={undo.label} data-testid="match-undo">Undo last action</button> : null}
        {final ? <button type="button" className={resultStyles.btn} data-kind={rematching ? "quiet" : "secondary"} onClick={onClose} data-testid="match-view-board">View board</button> : null}
        {!final && onQuit ? <button type="button" className={cx(resultStyles.btn, s.quit)} data-kind="secondary" aria-haspopup="dialog" data-layer-opener disabled={busy} onClick={event => onQuit(event.currentTarget)} data-testid="match-quit">Quit match</button> : null}
      </div>
    </div></div>
  </div>;
}

type RematchControl = {
  busy: boolean; onAnswer: (answer: "request" | "accept" | "decline") => void;
  /** "Return to lobby": the same players and decks, in a lobby where they can change things before they start. */
  onLobby: () => void;
  /** Join the lobby that another player returned to. */
  onJoin: (slug: string) => void;
};

/**
 * Under the final result: Rematch (a new duel at once, when everyone agrees) or Return to lobby (one player is enough), and the
 * answer to the player who asked. Every way ends at one new table.
 */
function RematchPanel({ room, mySeat, name, busy, onAnswer, onLobby, onJoin }: RematchControl & { room: RemoteRoom; mySeat: number; name: (seat: number) => string }) {
  const offer = room.rematch;
  const next = offer?.slug;
  const lobby = !!offer?.lobby && !!next;
  const declined = !next && offer?.declinedBy !== undefined;
  const open = !!offer && !next && !declined;
  const mine = open && offer.accepted.includes(mySeat);
  const answering = open && !mine;
  // The players who go to a rematch: not those who quit a 3/4-player match, and not a deleted account. One player alone cannot rematch.
  const stayers = room.seats.filter(seat => seat.userId !== null && (room.seatCount === 2 || !room.state.seats[seat.seat]?.accountDeleted)).length;
  const canRematch = stayers >= 2;
  let line: string | null = null;
  if (lobby) line = offer.requestedBy === mySeat ? "You returned to the lobby." : `${name(offer.requestedBy)} returned to the lobby.`;
  else if (next) line = "Starting the rematch…";
  else if (declined) line = `${offer!.declinedBy === mySeat ? "You" : name(offer!.declinedBy!)} declined the rematch.`;
  else if (mine) line = `Rematch asked. ${offer.accepted.length} of ${stayers} agreed.`;
  else if (open) line = `${name(offer.requestedBy)} wants a rematch.`;
  const state = lobby ? "lobby" : next ? "starting" : declined ? "declined" : open ? (mine ? "waiting" : "asked") : "idle";
  return <div className={s.rematch} data-testid="rematch-panel" data-state={state}>
    {line ? <p className={s.rematchLine} role="status" data-testid="rematch-status">{line}</p> : null}
    {state === "starting" ? null : <div className={s.rematchActions}>
      {lobby
        ? <button type="button" className={resultStyles.btn} data-kind="primary" data-autofocus disabled={busy} onClick={() => onJoin(next!)} data-testid="rematch-join-lobby">Join lobby</button>
        : <>
          {answering ? <button type="button" className={resultStyles.btn} data-kind="primary" disabled={busy} onClick={() => onAnswer("accept")} data-testid="rematch-accept">Accept rematch</button>
            : !open && !declined && canRematch ? <button type="button" className={resultStyles.btn} data-kind="primary" data-autofocus disabled={busy} onClick={() => onAnswer("request")} data-testid="rematch-button">Rematch</button> : null}
          <button type="button" className={resultStyles.btn} data-kind={canRematch ? "secondary" : "primary"} data-autofocus={canRematch ? undefined : true} disabled={busy} onClick={onLobby} data-testid="rematch-lobby">Return to lobby</button>
          {answering ? <button type="button" className={resultStyles.btn} data-kind="quiet" disabled={busy} onClick={() => onAnswer("decline")} data-testid="rematch-decline">Decline</button> : null}
        </>}
    </div>}
  </div>;
}

/** The other players are asked to agree to a result that one player declared. */
export function DeclareConfirm({ match, mySeat, name, busy, onAnswer }: {
  match: Match; mySeat: number; name: (seat: number) => string; busy: boolean; onAnswer: (declarationId: string, accept: boolean) => void;
}) {
  const pending = match.pendingResult;
  const rootRef = useRef<HTMLDivElement>(null);
  // An LP 0 declaration (tournament) is answered by the seat whose LP was set to 0, and by nobody else.
  const open = !!pending && mySeat >= 0 && !pending.confirmed.includes(mySeat) && (pending.lpSeat === undefined || pending.lpSeat === mySeat);
  useDialogFocus(rootRef, open, false);
  if (!pending || !open) return null;
  if (pending.lpSeat !== undefined) return <div ref={rootRef} className={s.declare} role="alertdialog" aria-labelledby="declare-q" tabIndex={-1} data-testid="declare-confirm" data-lp="true">
    <p id="declare-q">Your opponent set your LP to 0. Accept the game loss?</p>
    <div className={s.declareBtns}>
      <button type="button" className={s.agree} disabled={busy} onClick={() => onAnswer(pending.id, true)} data-autofocus data-testid="declare-agree">Accept</button>
      <button type="button" className={s.disagree} disabled={busy} onClick={() => onAnswer(pending.id, false)} data-testid="declare-reject">Reject</button>
    </div>
  </div>;
  const by = pending.confirmed[0];
  const claim = pending.winnerSeat === null ? "the game was a draw" : pending.winnerSeat === mySeat ? "you won" : `${name(pending.winnerSeat)} won`;
  return <div ref={rootRef} className={s.declare} role="alertdialog" aria-labelledby="declare-q" tabIndex={-1} data-testid="declare-confirm">
    <p id="declare-q"><b>{by !== undefined ? name(by) : "A player"}</b> says {claim}. Do you agree?</p>
    <div className={s.declareBtns}>
      <button type="button" className={s.agree} disabled={busy} onClick={() => onAnswer(pending.id, true)} data-autofocus data-testid="declare-agree">Agree</button>
      <button type="button" className={s.disagree} disabled={busy} onClick={() => onAnswer(pending.id, false)} data-testid="declare-reject">Disagree</button>
    </div>
  </div>;
}

/** The player who declared a result sees who has not agreed yet. */
export function DeclarePending({ match, mySeat, seats, name }: { match: Match; mySeat: number; seats: number[]; name: (seat: number) => string }) {
  const pending = match.pendingResult;
  if (!pending || mySeat < 0 || !pending.confirmed.includes(mySeat)) return null;
  const waiting = seats.filter(seat => !pending.confirmed.includes(seat) && (pending.lpSeat === undefined || seat === pending.lpSeat)).map(name);
  if (pending.lpSeat !== undefined) return <div className={s.pending} role="status" data-testid="declare-pending">
    <span className={s.pendingDot} aria-hidden="true" />Waiting for {waiting.length ? waiting.join(", ") : "your opponent"} to accept the game loss.
  </div>;
  return <div className={s.pending} role="status" data-testid="declare-pending">
    <span className={s.pendingDot} aria-hidden="true" />Waiting for {waiting.length ? waiting.join(", ") : "the other players"} to agree to the result.
  </div>;
}

/** The choices of "Declare result": who won, or a draw. A player who is out of the game cannot win it. */
export function declareChoices(seats: { seat: number; name: string; out?: boolean }[], mySeat: number): { seat: number | null; label: string }[] {
  const mine = seats.find(item => item.seat === mySeat);
  return [
    ...(mine && !mine.out ? [{ seat: mine.seat, label: "I won" }] : []),
    ...seats.filter(item => item.seat !== mySeat && !item.out).map(item => ({ seat: item.seat, label: `${item.name} won` })),
    { seat: null, label: "Draw" },
  ];
}

/**
 * Between two games. The siding clock (3:00), Ready and the Ready state of the other players; the match timer is paused. With a deck list
 * the player can also swap cards between Main, Extra and Side like the simulator. When every player is Ready or the clock ends, the
 * next game starts. The loser of the last game chooses who goes first.
 */
export function SidingScreen({ room, match, mySeat, name, now, act, error: outsideError, readOnly, onLeave, matchTimeControl, onQuit }: {
  room: RemoteRoom; match: Match; mySeat: number; name: (seat: number) => string; now: () => number; act: Act;
  /** A spectator: the clock, the ready rows and the score, with no deck and no way to act. */ readOnly?: boolean;
  /** A spectator's only button: stop watching. The screen covers the table, so it must offer a way out. */ onLeave?: () => void;
  /** The last action was refused (the table passes the server's reason). */ error?: string | null;
  matchTimeControl?: ReactNode;
  /** Quit the whole match (asks first). Absent for a spectator or a seat that cannot quit. */ onQuit?: (opener: HTMLElement) => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  useDialogFocus(rootRef);
  const siding = match.siding;
  const deck = attachedDeck(room, mySeat);
  const clockNow = useNow(now, !!siding);
  const [busy, setBusy] = useState(false);
  const [localError, setError] = useState<string | null>(null);
  const error = localError ?? outsideError ?? null;
  const seatNo = mySeat >= 0 ? mySeat : 0;
  const imReady = !!siding?.ready.includes(mySeat);
  // A spectator has no seat: the clock shows the latest end of all seats.
  const myEnd = siding ? (readOnly ? Math.max(...room.seats.map(item => seatDeadline(siding, item.seat)), siding.deadline) : seatDeadline(siding, seatNo)) : 0;
  const left = siding ? myEnd - clockNow : 0;
  const total = siding ? sidingTotalMs(siding, seatNo) : SIDE_MS;
  const expired = !!siding && left <= 0;
  // A room with a mix of physical and deck seats: a seat can be out of time while the next game still waits for the others.
  const finalLeft = siding ? siding.deadline - clockNow : 0;
  const mixed = !!siding && sidingHasSeatDeadlines(siding) && siding.extendedFor.length < room.seats.length;
  const waitsForOthers = expired && finalLeft > 0;
  // Everyone is Ready and the first-player choice is open: the server runs a short choice clock.
  const choiceEnd = siding?.firstChoiceDeadline;
  const choiceLeft = choiceEnd !== undefined ? choiceEnd - clockNow : null;
  const locked = busy || imReady || expired || mySeat < 0;
  // Everyone is Ready: the server starts the next game when this countdown ends. Not ready cancels it.
  const startAt = siding?.startAt;
  const startLeft = startAt !== undefined ? Math.max(0, Math.ceil((startAt - clockNow) / 1000)) : null;

  // A clock check at the end: never a game loss, and the server sweeps the room too.
  const timeoutSent = useRef<number | null>(null);
  useEffect(() => {
    if (!siding || timeoutSent.current === siding.deadline) return undefined;
    const wait = Math.max(0, siding.deadline - now()) + 1500;
    const timer = window.setTimeout(() => { timeoutSent.current = siding.deadline; void act({ type: "side.timeout", actorSeat: seatNo }); }, wait);
    return () => window.clearTimeout(timer);
  }, [siding, now, act, seatNo]);
  // The start countdown: a check right after it ends makes the server start the game even if the sweep is late.
  const startSent = useRef<number | null>(null);
  useEffect(() => {
    if (startAt === undefined || startSent.current === startAt) return undefined;
    const timer = window.setTimeout(() => { startSent.current = startAt; void act({ type: "side.timeout", actorSeat: seatNo }); }, Math.max(0, startAt - now()) + 1500);
    return () => window.clearTimeout(timer);
  }, [startAt, now, act, seatNo]);
  // The choice clock and each seat's own clock end earlier than the final deadline: the server applies them, a check just asks sooner.
  const choiceSent = useRef<number | null>(null);
  const choiceAt = siding?.firstChoiceDeadline;
  useEffect(() => {
    if (choiceAt === undefined || choiceSent.current === choiceAt) return undefined;
    const timer = window.setTimeout(() => { choiceSent.current = choiceAt; void act({ type: "side.timeout", actorSeat: seatNo }); }, Math.max(0, choiceAt - now()) + 1500);
    return () => window.clearTimeout(timer);
  }, [choiceAt, now, act, seatNo]);

  // `act` never throws: a refused action comes back as null and the table shows the reason through `error`.
  const run = useCallback(async (job: () => Promise<unknown>) => {
    setBusy(true); setError(null);
    try { return await job(); } catch (cause) { setError(cause instanceof Error ? cause.message : "Something went wrong. Try again."); return null; } finally { setBusy(false); }
  }, []);

  // ---- deck editing (only with a deck list) ----
  const current: DuelDeck = deck ?? { main: [], extra: [], side: [] };
  const meta = useDeckCardMeta(current, { enabled: !!deck });
  const types = useMemo(() => new Map([...meta].map(([code, info]) => [code, info.type] as const)), [meta]);
  const nameOf = (code: number) => meta.get(code)?.name ?? `Card ${code}`;
  const [marks, setMarks] = useState<SideMarks>(NO_MARKS);
  const [hovered, setHovered] = useState<number | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const plan = useMemo(() => planSideDeck(current, marks, types, current), [current, marks, types]);
  const changed = hasMarks(marks);
  const deckKey = JSON.stringify(current);
  useEffect(() => { setMarks(NO_MARKS); }, [deckKey]);
  const saving = useRef(false);
  const save = useCallback(async () => {
    if (saving.current || plan.reason || !changed) return true;
    saving.current = true;
    try { return (await act({ type: "side.swap", actorSeat: seatNo, deckChanges: { main: plan.deck.main, extra: plan.deck.extra, side: plan.deck.side } })) !== null; } finally { saving.current = false; }
  }, [plan, changed, act, seatNo]);
  // A complete swap is saved on its own, so the clock ending never loses it.
  useEffect(() => {
    if (!deck || locked || !changed || plan.reason) return undefined;
    const timer = window.setTimeout(() => { void save(); }, 700);
    return () => window.clearTimeout(timer);
  }, [deck, locked, changed, plan.reason, save]);

  const ready = () => run(async () => {
    // A swap that the server refused must not be followed by Ready: the deck would start the game unchanged.
    if (changed) { if (plan.reason) return null; if (!(await save())) return null; }
    return act({ type: "side.ready", actorSeat: seatNo, seat: seatNo });
  });
  const unready = () => run(() => act({ type: "side.unready", actorSeat: seatNo, seat: seatNo }));
  const first = (seat: number) => run(() => act({ type: "match.first", actorSeat: chooseAs, seatGoesFirst: seat }));

  const chooser = match.firstChooser ?? null;
  const iChoose = chooser !== null && (chooser === mySeat || room.solo) && mySeat >= 0;
  // On a solo test table the player also acts for the seat that chooses.
  const chooseAs = room.solo && chooser !== null ? chooser : seatNo;
  const seats = room.seats.map(item => item.seat);
  const gameNo = match.games.length + 1;
  const wins = winsBySeat(match, room.seatCount);
  // A spectator has no side: the score names both players.
  const score = readOnly ? (match.bestOf >= 3 && room.seatCount === 2 ? `${name(0)} ${wins[0]}–${wins[1]} ${name(1)}` : null) : matchScore(match, room.seatCount, mySeat);
  const lastGame = match.games[match.games.length - 1];
  const chooserWhy = room.seatCount === 2 && lastGame?.winnerSeat !== null && lastGame?.winnerSeat !== undefined ? "You lost, so you choose who goes first" : "You choose who goes first";
  const fallbackNote = room.seatCount === 2 && lastGame?.winnerSeat !== null ? "If nobody chooses, the loser goes first." : "If nobody chooses, the table picks a player.";
  const everyoneReady = !!siding && room.seats.every(item => siding.ready.includes(item.seat));
  const firstLine = match.firstSeat !== undefined ? `${name(match.firstSeat)} goes first.` : chooser !== null ? `${name(chooser)} chooses who goes first.` : "";
  const clockText = clock(Math.max(0, left));
  const danger = left <= 30_000;

  const readyRows = <ul className={cx(seriesStyles.readyRows, s.readyRows)} aria-label="Players" data-testid="siding-players">
    {seats.map(seat => {
      const isReady = !!siding?.ready.includes(seat);
      return <li key={seat} className={seriesStyles.readyRow} data-ready={isReady ? "true" : "false"} data-testid={`siding-ready-${seat}`}>
        <span className={seriesStyles.readyName}>{name(seat)}{seat === mySeat && !room.solo ? " (you)" : ""}</span>
        {room.seatCount > 2 && match.games.length ? <span className={s.readyWins}>{winsBySeat(match, room.seatCount)[seat]} {winsBySeat(match, room.seatCount)[seat] === 1 ? "win" : "wins"}</span> : null}
        <span className={seriesStyles.readyState}><i aria-hidden />{isReady ? "Ready" : "Siding"}</span>
      </li>;
    })}
  </ul>;

  const firstChoice = chooser !== null && match.firstSeat === undefined || iChoose
    ? <div className={seriesStyles.first} role="group" aria-label="Who goes first in the next game" data-testid="first-choice">
      <p className={seriesStyles.firstHead}>{iChoose ? chooserWhy : `${name(chooser as number)} chooses who goes first`}</p>
      {iChoose ? <div className={seriesStyles.firstRow}>
        {seats.map(seat => <button key={seat} type="button" className={seriesStyles.firstBtn} aria-pressed={match.firstSeat === seat} disabled={busy || finalLeft <= 0 || startLeft === 0 || (choiceLeft !== null && choiceLeft <= 0)}
          data-testid={`first-choice-${seat === mySeat ? "me" : seat}`} onClick={() => void first(seat)}>{seat === mySeat ? "I go first" : `${name(seat)} first`}</button>)}
      </div> : null}
      <p className={seriesStyles.firstNote}>{match.firstSeat !== undefined ? `${name(match.firstSeat)} goes first.` : fallbackNote}</p>
    </div> : (firstLine ? <p className={s.firstLine} data-testid="first-line">{firstLine}</p> : null);

  const buttons = readOnly ? (onLeave ? <div className={s.buttons}>
    <SheetButton kind="secondary" size="lg" data-autofocus onClick={onLeave} data-testid="siding-stop-watching">Stop watching</SheetButton>
  </div> : null) : <div className={s.buttons}>
    {imReady
      ? <SheetButton kind="secondary" size="lg" disabled={busy || expired || startLeft === 0 || (choiceLeft !== null && choiceLeft <= 0)} onClick={() => void unready()} data-testid="siding-unready">Not ready</SheetButton>
      : <SheetButton kind="primary" size="lg" loading={busy} disabled={busy || expired || mySeat < 0 || (changed && plan.reason != null)} onClick={() => void ready()} data-testid="siding-ready">Ready</SheetButton>}
  </div>;
  const quitButton = onQuit ? <SheetButton kind="danger" onClick={event => onQuit(event.currentTarget)} data-testid="siding-quit">Quit match</SheetButton> : null;
  const waitingFirst = everyoneReady && match.firstSeat === undefined && chooser !== null;
  const firstLeft = Math.max(0, Math.ceil((choiceLeft ?? finalLeft) / 1000));
  const status = readOnly ? (startLeft !== null ? `Everyone is ready. The next game starts in ${startLeft} s.` : "The players are side decking. The next game starts when everyone is ready or the clock ends.")
    : startLeft !== null ? `Everyone is ready. The next game starts in ${startLeft} s. Press Not ready to wait.`
    : waitingFirst ? (iChoose ? `Everyone is ready. Choose who goes first: ${firstLeft} s left, then the default player goes first.` : `Everyone is ready. Waiting for ${name(chooser as number)} to choose who goes first (${firstLeft} s).`)
    : waitsForOthers ? `Your time is up. The next game starts in ${clock(finalLeft)}.`
    : expired ? "Time is up. The next game starts now."
    : imReady ? "You are ready. Waiting for the other players."
      : changed && plan.reason ? plan.reason
        : deck ? "Swap cards if you want. When you are ready, press Ready, or wait for the clock."
          : "Take your time with your physical cards. Press Ready when your deck is set.";

  const countdown = startLeft !== null
    ? <div className={s.startCount} role="timer" aria-label="Next game starts in" data-testid="siding-countdown"><span>Next game starts in</span><b>{startLeft}</b></div> : null;
  const timer = <div className={s.timer} data-danger={danger ? "true" : undefined} role="timer" aria-label="Time left to side deck" data-testid="siding-timer">
    <span className={s.timerCap}>{waitsForOthers ? "Game starts in" : "Side decking time"}</span>
    <b className={s.timerNum}>{waitsForOthers ? clock(Math.max(0, finalLeft)) : clockText}</b>
    {mixed ? <span className={s.timerNote} data-testid="siding-mixed">{deck ? "Players without a deck list have 2 minutes less." : "Players with a deck list have 2 more minutes."}</span> : null}
    <span className={s.timerBar} aria-hidden="true"><i style={{ width: `${Math.max(0, Math.min(100, (left / total) * 100))}%` }} /></span>
  </div>;
  const matchTimer = match.clock || matchTimeControl
    ? <div className={s.matchTimer} data-testid="siding-match-timer"><span>Match timer</span><MatchTimer match={match} turn={room.state.turn} />{matchTimeControl}</div> : null;

  if (!deck) {
    return <div ref={rootRef} className={cx(deckSheetRoot, s.sidingRoot, s.plainRoot)} role="dialog" aria-modal="true" aria-label="Side decking" tabIndex={-1} data-testid="siding" data-deck="false" data-readonly={readOnly ? "true" : undefined}>
      <div className={s.plain}>
        <p className={betweenStyles.eyebrow}>Between games{score ? ` · Score ${score}` : ""}</p>
        <h1 className={s.plainTitle}>Game {gameNo}{match.bestOf === 3 ? " of 3" : ""} is next</h1>
        {timer}
        {matchTimer}
        {readyRows}
        <div className={s.sticky}>
          {firstChoice}
          {countdown}
          <p className={betweenStyles.reason} role="status" data-testid="siding-status">{status}</p>
          {error ? <p className={betweenStyles.error} role="alert" data-testid="siding-error">{error}</p> : null}
          {buttons}
          {quitButton}
        </div>
      </div>
    </div>;
  }

  const flag = (code: number, section: string, tag?: Tag, extra?: boolean) => `${nameOf(code)}, ${section} Deck${tag === "out" ? ", marked out" : tag === "in" ? ", marked in" : extra ? ", goes to the Extra Deck" : ""}`;
  const edit = (next: SideMarks) => { if (!locked) setMarks(next); };
  const mainCards = current.main.map((code, i) => { const tag: Tag | undefined = isMarkedOut(marks, "main", i) ? "out" : undefined;
    return <Tile key={`m${i}`} code={code} name={nameOf(code)} label={flag(code, "Main", tag)} tag={tag} locked={locked} onClick={() => edit(toggleOut(marks, "main", i))} onHover={setHovered} onSelect={setSelected} />; });
  const extraCards = current.extra.map((code, i) => { const tag: Tag | undefined = isMarkedOut(marks, "extra", i) ? "out" : undefined;
    return <Tile key={`e${i}`} code={code} name={nameOf(code)} label={flag(code, "Extra", tag)} tag={tag} locked={locked} onClick={() => edit(toggleOut(marks, "extra", i))} onHover={setHovered} onSelect={setSelected} />; });
  const incoming = (section: SwapSection) => [...plan.destination].filter(([, to]) => to === section).map(([sideIndex]) => {
    const code = current.side[sideIndex];
    return <Tile key={`in${section}${sideIndex}`} code={code} name={nameOf(code)} label={flag(code, section === "main" ? "Main" : "Extra", "in")} tag="in" locked={locked} onClick={() => edit(toggleIn(marks, sideIndex))} onHover={setHovered} onSelect={setSelected} />;
  });
  const sideCards = current.side.map((code, i) => { const tag: Tag | undefined = isMarkedIn(marks, i) ? "in" : undefined; const type = types.get(code); const extra = type != null && isExtraDeckType(type);
    return <Tile key={`s${i}`} code={code} name={nameOf(code)} label={flag(code, "Side", tag, extra)} tag={tag} extra={extra} locked={locked} onClick={() => edit(toggleIn(marks, i))} onHover={setHovered} onSelect={setSelected} />; });
  const counterState = !changed ? "none" : !plan.typesReady ? "loading" : plan.balanced ? "even" : "uneven";
  const counterNote = !changed ? "No changes" : !plan.typesReady ? "Loading card types…" : plan.balanced ? "Even" : plan.out === plan.inn ? "Section sizes changed" : "Not even";
  const sideShown = plan.counts.side;

  return <div ref={rootRef} className={cx(deckSheetRoot, betweenStyles.screen, s.sidingRoot)} role="dialog" aria-modal="true" aria-label="Side decking" tabIndex={-1} data-testid="siding" data-deck="true">
    <header className={betweenStyles.head}>
      <div className={betweenStyles.headMain}>
        <p className={betweenStyles.eyebrow}>Between games</p>
        <h1 className={betweenStyles.title}>Game {gameNo}{match.bestOf === 3 ? " of 3" : ""} is next</h1>
      </div>
      <div className={betweenStyles.chips}>
        {score ? <span className={betweenStyles.chip}>Score <b>{score}</b></span> : null}
        <span className={betweenStyles.chip} data-tone="gold">Side decking <b>{clockText}</b></span>
        {matchTimer}
      </div>
    </header>
    <div className={cx(betweenStyles.body, s.sidingBody)}>
      <div className={betweenStyles.deck}>
        <Section title="Main" count={plan.counts.main} target={`keep ${current.main.length} cards`} tone={plan.counts.main === current.main.length ? undefined : "bad"} empty="No Main Deck cards.">{[...mainCards, ...incoming("main")]}</Section>
        <Section title="Extra" count={plan.counts.extra} target={`keep ${current.extra.length} cards`} tone={plan.counts.extra === current.extra.length ? undefined : "bad"} hint="Only Extra Deck monsters come into the Extra Deck." empty="No Extra Deck cards.">{[...extraCards, ...incoming("extra")]}</Section>
        <Section title="Side" count={sideShown} target={sideShown === current.side.length ? "stays the same" : `was ${current.side.length}`} tone={sideShown === current.side.length ? undefined : "bad"} empty="No Side Deck. You play the same deck again.">{sideCards}</Section>
      </div>
      <aside className={cx(betweenStyles.panel, s.panel)} aria-label="Siding">
        <div className={betweenStyles.preview}><DeckCardPreview code={hovered ?? selected} compact /></div>
        {timer}
        <div className={betweenStyles.counter} data-state={counterState} role="status" aria-live="polite" data-testid="swap-counter">
          <span className={ui.num}>{plan.out} out · {plan.inn} in</span><span className={betweenStyles.counterNote}>{counterNote}</span>
        </div>
        {readyRows}
        <div className={s.sticky}>
          {firstChoice}
          <div className={betweenStyles.actions}>
            {countdown}
            <p className={betweenStyles.reason} role="status" data-testid="siding-status">{status}</p>
            {error ? <p className={betweenStyles.error} role="alert" data-testid="siding-error">{error}</p> : null}
            {buttons}
            <div className={s.leaveRow}>
              <SheetButton kind="quiet" disabled={locked || !changed} onClick={() => setMarks(NO_MARKS)}>Undo swaps</SheetButton>
              {quitButton}
            </div>
          </div>
        </div>
      </aside>
    </div>
  </div>;
}

/**
 * A spectator has no vote. When the players start a rematch or return to the lobby, the end screen says so and goes to the new
 * table if it can be watched.
 */
function useSpectatorFollow(room: RemoteRoom, name: (seat: number) => string): string | null {
  const router = useRouter();
  const next = room.rematch?.slug;
  const watched = room.slug;
  const [refused, setRefused] = useState(false);
  useEffect(() => {
    if (!next) return undefined;
    setRefused(false);
    let stopped = false, tries = 0, timer = 0;
    // An admin who watches this table goes on with the admin view: a private table refuses anyone else.
    const admin = watchesAsAdmin(watched);
    const follow = async () => {
      try {
        await spectate(next, admin);
        if (!stopped) router.push(remotePath(`/duels/remote/${encodeURIComponent(next)}${admin ? "?watch=1" : ""}`));
      } catch {
        if (stopped) return;
        // A voice-channel table opens to the channel a moment after its people check in: try a few times.
        if (++tries < 4) timer = window.setTimeout(() => void follow(), 2500); else setRefused(true);
      }
    };
    timer = window.setTimeout(() => void follow(), 1500);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [next, watched, router]);
  if (!next || !room.rematch) return null;
  const what = room.rematch.lobby ? `${name(room.rematch.requestedBy)} returned to the lobby.` : "The players started a rematch.";
  return `${what} ${refused ? "You cannot watch the new table." : "Taking you there…"}`;
}

/**
 * A table that ended, for a spectator: the result, the winner and the final score. Nothing behind it can be used and it
 * cannot be dismissed; Leave is the only action.
 */
export function SpectatorEndScreen({ room, match, name, onLeave }: { room: RemoteRoom; match: Match; name: (seat: number) => string; onLeave: () => void }) {
  const rootRef = useRef<HTMLDivElement>(null);
  useDialogFocus(rootRef);
  const following = useSpectatorFollow(room, name);
  const winner = match.winnerSeat !== undefined ? match.winnerSeat : room.state.winnerSeat;
  const seats = room.seats.map(seat => seat.seat);
  const wins = winsBySeat(match, room.seatCount);
  const series = match.bestOf >= 3 || match.games.length > 1;
  const titleId = "spectator-end-title";
  const reason = matchTimeReason(match, name, lpOf(room)) ?? (winner !== null ? `${name(winner)} won${match.bestOf >= 3 ? " the match" : ""}.` : "Nobody won.");
  return <div ref={rootRef} className={cx(duelFontClasses, resultStyles.root, s.resultRoot, deckSheetClass)} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}
    data-testid="spectator-end" data-phase="settled" data-reduced="true" data-title="calm" data-outcome="ended">
    <div className={cx(resultStyles.backdrop, s.resultScrim)} aria-hidden="true" />
    <div className={resultStyles.scroll}><div className={resultStyles.col}>
      <div className={resultStyles.hero}>
        <div className={resultStyles.light} aria-hidden="true" />
        <p className={s.kicker}>{series ? "Match over" : "Duel over"}</p>
        <ResultTitle id={titleId} text={HEADLINE.spectator} outcome="ended" />
        <p className={resultStyles.reason} data-testid="spectator-end-reason">{reason}</p>
      </div>
      {series && room.seatCount === 2 ? <p className={s.matchScore} data-testid="spectator-end-score"><span>Final score</span><b>{wins[0]}–{wins[1]}</b><span>{name(0)} · {name(1)}</span></p> : null}
      <ul className={resultStyles.scoreboard} aria-label="Result" data-layout={seats.length === 2 ? "duo" : "rows"}>
        {seats.map(seat => {
          const lp = room.state.seats[seat]?.resources.lp ?? 0;
          return <li key={seat} className={resultStyles.score} data-winner={winner === seat ? "true" : "false"} data-out={lp <= 0 ? "true" : "false"} data-seat={seat}>
            <div className={resultStyles.scoreText}>
              <span className={resultStyles.scoreName}><span className={resultStyles.name}>{name(seat)}</span>{winner === seat ? <span className={resultStyles.tag} data-tag="winner">{series ? "Match winner" : "Winner"}</span> : null}</span>
              <span className={resultStyles.scoreLp}>
                {series ? <><b>{wins[seat]}</b><i className={resultStyles.lpUnit}>{wins[seat] === 1 ? "win" : "wins"}</i></>
                  : <><b>{formatLp(lp)}</b><i className={resultStyles.lpUnit} aria-hidden="true">LP</i></>}
              </span>
            </div>
          </li>;
        })}
      </ul>
      {following ? <p className={s.rematchLine} role="status" data-testid="spectator-end-next">{following}</p> : null}
      <div className={resultStyles.actions} data-count={1}>
        <button type="button" className={resultStyles.btn} data-kind="primary" data-autofocus onClick={onLeave} data-testid="spectator-end-leave">Leave</button>
      </div>
    </div></div>
  </div>;
}
