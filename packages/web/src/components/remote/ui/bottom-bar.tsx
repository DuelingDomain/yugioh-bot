"use client";

import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Icon } from "./icons";
import { PHASE_LONG } from "./model";
import { PhaseConfirm, PhaseTrack } from "./phase-track";
import type { Player } from "./chrome";
import { UndoSection } from "./dock";
import type { MicState } from "./use-voice";
import s from "./remote-ui.module.css";

export type BarVoice = {
  state: MicState; muted: boolean; onMute: () => void; level: number; recognition: boolean;
  /** Open the drawer on its Settings tab (the voice settings live there). The popover then shows only a voice command that waits for Enter. */ onOpenSettings?: () => void;
};

/**
 * The one bottom bar of the table. Left: whose turn it is and Undo. Centre: the Think and OK signals. Right: the mic with its voice popover, Back and Pass turn.
 * The phases are not here: each player has their own phase boxes between their camera and their virtual field.
 *
 * DuelCam (`activity`, Green Room Match): one floating dock in three fixed regions, so the phase track never moves. Left: Undo,
 * History, Back and whose turn it is. Centre: only the ONE shared phase track (the turn player's). Right: the signals, More,
 * the mic and the violet Pass turn. Surrender and Quit match are in More, never beside OK.
 */
export function BottomBar({ players, turnSeat, turn, phase, canAct, canPass = canAct, nextSeat, passHot, mine, turnIn, backTo, ask, onAsk, onAskYes, onAskNo, onPass, dockRef, undo, center, voice, commands, onSurrender, onQuit, exit, menuLabel, practice = false, activity }: {
  players: Player[]; turnSeat: number; turn: number; phase: string; canAct: boolean; canPass?: boolean; nextSeat: number; passHot: boolean;
  /** The turn is mine (never true on a solo test table, where one person plays every seat). */ mine: boolean; turnIn: boolean;
  /** The phase before this one in this turn (`previousYgoPhase`), or null on the first phase. */ backTo: string | null;
  /** The phase the player is about to go back to (asks first). */ ask: string | null; onAsk: (id: string) => void; onAskYes: (id: string) => void; onAskNo: () => void;
  onPass: () => void; /** The table measures this bar (--dockh on a phone). */ dockRef?: React.Ref<HTMLDivElement>; undo: ComponentProps<typeof UndoSection>; center?: ReactNode;
  /** Pending actions (including attacks) stay visible independently of microphone access. */
  commands?: { pending: boolean; content: ReactNode };
  /** Null when there is no mic control (a spectator, or voice is not available at this table). */ voice: BarVoice | null;
  /** Surrender and Quit match (the existing confirm flow, same gates). Each is undefined when the player may not use it. */ onSurrender?: (el: HTMLElement) => void; onQuit?: (el: HTMLElement) => void;
  /** The Command Deck names this menu ("Duel"), so it is not taken for the top bar's menu. Without it: the plain dots. */ menuLabel?: string;
  /** Website Command Deck: the way back to Duels (or to the tournament). A plain link: the seat stays, the same as the Classic logo. */ exit?: { href: string; label: string };
  /** Solo practice: one seat. Pass turn leads to the player's own next turn, and the Surrender button ends the practice. */ practice?: boolean;
  /** DuelCam: the shared phase track in the dock. `canPhase` gates its clicks; `onPhase` goes forward or asks before going back. */
  activity?: { canPhase: boolean; onPhase: (id: string) => void };
}) {
  const current = players.find(p => p.seat === turnSeat); const next = players.find(p => p.seat === nextSeat);
  const [open, setOpen] = useState(false);
  // Website, phone only: Undo, Think, OK, Surrender, Quit and Back sit in this "..." panel (on wider screens the wrapper is invisible).
  // DuelCam, every width: More holds Surrender and Quit match, and the signals when the right region is too narrow for them.
  const [more, setMore] = useState(false);
  const voiceRef = useRef<HTMLDivElement>(null), commandsRef = useRef<HTMLDivElement>(null), moreRef = useRef<HTMLDivElement>(null), leftRef = useRef<HTMLDivElement>(null), moreBtn = useRef<HTMLButtonElement>(null);
  const shown = !more && (open || !!commands?.pending);
  // The popover closes on a press outside it or on Escape. A press that closes it still reaches what was pressed.
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => { if (!voiceRef.current?.contains(event.target as Node) && !commandsRef.current?.contains(event.target as Node)) setOpen(false); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); event.preventDefault(); setOpen(false); } };
    document.addEventListener("pointerdown", away, true); document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", away, true); document.removeEventListener("keydown", key); };
  }, [open]);
  useEffect(() => {
    if (!more) return;
    // DuelCam on a phone: More also shows the left region, so a press there must reach its button before More closes.
    const away = (event: PointerEvent) => { if (!moreRef.current?.contains(event.target as Node) && !leftRef.current?.contains(event.target as Node)) setMore(false); };
    // Capture before the table can cancel or confirm a hidden attack.
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.stopPropagation(); event.preventDefault(); setMore(false); }
      if (event.key === "Enter" && (event.target === document.body || (event.target as HTMLElement)?.id === "stage")) event.preventDefault();
    };
    document.addEventListener("pointerdown", away, true); document.addEventListener("keydown", key, true);
    return () => { document.removeEventListener("pointerdown", away, true); document.removeEventListener("keydown", key, true); };
  }, [more]);
  const micLabel = voice ? (voice.muted ? "Unmute microphone" : "Mute microphone") : "";
  const turnBox = <div className={s.bturn}>
      <span className={s.pip} style={{ "--c": current?.color } as React.CSSProperties} />
      <div className={s.tn}>
        <span className={s.tcap}>{mine ? <span className={s.you} data-testid="your-turn">Your turn</span> : null}<span className={s.tm}>Turn {turn}</span></span>
        <b data-testid="turn-name">{current?.name ?? "Table"}&apos;s turn</b></div>
    </div>;
  const closeMoreOnButton = (event: React.MouseEvent) => { if ((event.target as HTMLElement).closest("button:not(:disabled)")) setMore(false); };
  // In DuelCam the Surrender button leaves with the More popup, so the confirm dialog returns the focus to the More button.
  const opener = (event: React.MouseEvent<HTMLElement>) => activity ? moreBtn.current ?? event.currentTarget : event.currentTarget;
  const leaveButtons = <>
    {onSurrender ? <button type="button" className={`${s.bmbtn} ${s.bleave}`} aria-haspopup="dialog" data-layer-opener data-testid="surrender-button" onClick={event => onSurrender(opener(event))}><Icon name="flag" /><span>{practice ? "End practice" : "Surrender"}</span></button> : null}
    {onQuit ? <button type="button" className={`${s.bmbtn} ${s.bleave}`} aria-haspopup="dialog" aria-label="Quit match" data-layer-opener data-testid="quit-button" onClick={event => onQuit(opener(event))}><Icon name="x" /><span>Quit<span className={s.bmore}> match</span></span></button> : null}
  </>;
  const backButton = <button type="button" className={s.pback} disabled={!canAct || !backTo} data-testid="phase-back" onClick={() => backTo && onAsk(backTo)}
    aria-label={backTo ? `Back to ${PHASE_LONG[backTo] ?? backTo}` : "No earlier phase"} title={backTo ? `Back to ${PHASE_LONG[backTo] ?? backTo}` : "No earlier phase"}>
    <span aria-hidden="true">◀</span> Back</button>;
  const moreLabel = practice ? "More: end practice and table actions" : activity ? "More: surrender and table actions" : "More: undo, signals, surrender";
  const menuName = menuLabel ? moreLabel.replace(/^More/, `${menuLabel} actions`) : moreLabel;
  const moreButton = <button type="button" ref={moreBtn} className={`${s.bmoreBtn} ${menuLabel ? s.bmoreNamed : ""} ${more ? s.on : ""}`} aria-haspopup="true" aria-expanded={more} aria-controls="bar-more-panel" aria-label={menuName} title={activity ? menuName : undefined} data-testid="bar-more"
    onClick={() => setMore(v => !v)}>{menuLabel ? <><Icon name="flag" /><span>{menuLabel}</span></> : <Icon name="dots" />}</button>;
  const nextName = practice ? `Your turn ${turn + 1}` : next?.name ?? "";
  const skipping = canPass && current?.eliminated;
  const passTitle = skipping ? `${current.name} is out. Pass their turn to ${nextName} (P)`
    : canPass && practice ? `Pass turn: your turn ${turn + 1} starts` : canPass ? `Pass turn to ${next?.name ?? "the next player"}` : turnSeat < 0 ? "No player has the turn yet" : mine ? "You cannot pass the turn now" : `It is ${current?.name ?? "another player"}'s turn`;
  const voiceControl = <>
    {voice ? <div className={s.bvoice} ref={voiceRef} data-testid="mic" data-mic={voice.state}>
      <button type="button" className={`${s.bmic} ${s[voice.state] ?? ""}`} aria-pressed={voice.muted} aria-label={micLabel} title={micLabel} data-testid="mic-button" onClick={voice.onMute}>
        <Icon name={voice.state === "muted" ? "micoff" : "mic"} /></button>
      {voice.recognition
        ? <button type="button" className={`${s.bvbtn} ${shown ? s.on : ""}`} aria-haspopup="dialog" aria-expanded={shown} data-layer-opener data-testid="voice-open" onClick={() => voice.onOpenSettings ? voice.onOpenSettings() : setOpen(v => !v)}>
          <span className={s.bvl}>{voice.state === "muted" ? "Muted" : voice.state === "listen" ? "Listening" : "Voice"}</span>
          <span className={s.meter} aria-hidden="true">{Array.from({ length: 5 }, (_, i) => <i key={i} style={{ height: voice.state === "muted" || voice.state === "off" ? 3 : Math.max(3, Math.round(voice.level * 14 * (0.45 + 0.55 * Math.sin((i + 1) * 1.7) ** 2))) }} />)}</span></button>
        : null}
    </div> : null}
  </>;
  // The accent and the End Phase pulse are only for a player who may pass now; anyone else gets the quiet disabled outline.
  const passButton = <button type="button" className={`${s.pass} ${passHot && canPass ? s.hot : ""}`} disabled={!canPass} title={passTitle} aria-label={skipping ? passTitle : undefined} aria-keyshortcuts="P" data-primary={canPass || undefined} data-testid="pass-turn" onClick={onPass} data-turn-in={turnIn || undefined}>
    <span>{skipping ? `Pass for P${turnSeat + 1}` : "Pass turn"}</span><Icon name="next" /><span className={s.pip} style={{ "--c": next?.color } as React.CSSProperties} /><span>{nextName}</span></button>;
  return <div ref={dockRef} className={`${s.bar} ${mine ? s.mine : ""}`} data-dc="hud" data-activity={activity ? "" : undefined} data-testid="rail" data-mine={mine || undefined} data-more={activity && more ? "" : undefined} role="group" aria-label="Turn, undo and voice">
    <span className={s.sr} role="status" aria-live="polite" data-testid="rail-live">{mine ? "Your turn. " : ""}{current?.name ?? "Table"}&apos;s turn, turn {turn}, {PHASE_LONG[phase] ?? phase}.</span>
    {activity ? <>
      <div ref={leftRef} className={s.dleft} data-testid="dock-left" onClick={closeMoreOnButton}>
        <UndoSection {...undo} />
        {backButton}
        {turnBox}
      </div>
      <div className={s.bphase} data-testid="dock-phases">
        <PhaseTrack shared seat={turnSeat} name={current?.name ?? "Table"} turn={turnSeat >= 0} phase={phase} canAct={activity.canPhase} onPick={activity.onPhase} />
      </div>
      <div className={s.dright} data-testid="dock-right">
        <div ref={moreRef} className={s.dmore} data-empty={!onSurrender && !onQuit && !exit ? "" : undefined}>
          <div className={s.dpanel} id="bar-more-panel" data-open={more || undefined} onClick={closeMoreOnButton}>
            <div className={s.bsig} data-testid="dock-signals">{center}</div>
            {more && (onSurrender || onQuit || exit) ? <div className={s.dleave} role="group" aria-label="Table menu">{exit ? <a className={s.bmbtn} href={exit.href} data-testid="more-duels-link"><Icon name="back" /><span>{exit.label}</span></a> : null}{leaveButtons}</div> : null}
          </div>
          {moreButton}
        </div>
        {voiceControl}
        {passButton}
      </div>
    </> : <>
      {turnBox}
      <div ref={moreRef} className={s.bover} id="bar-more-panel" data-open={more || undefined} onClick={closeMoreOnButton}>
        <UndoSection {...undo} />
        <div className={s.bsig}>{center}</div>
        <div className={s.bmenu} role="group" aria-label="Table menu">{leaveButtons}</div>
        {backButton}
      </div>
      {moreButton}
      {voiceControl}
      {passButton}
    </>}
    {shown && commands ? <div ref={commandsRef} className={s.vpop} role="dialog" aria-label={commands.pending ? "Confirm action" : "Voice"} data-testid="voice-popover">{commands.content}</div> : null}
    {ask ? <PhaseConfirm ask={ask} onYes={onAskYes} onNo={onAskNo} /> : null}
  </div>;
}
