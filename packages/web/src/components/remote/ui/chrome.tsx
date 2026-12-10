"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { serverNow } from "./api";
import { Icon } from "./icons";
import { CARD_BUTTON_UI } from "./hidden-controls";
import { PHASES, PHASE_LONG, PHASE_SHORT, phaseIndex } from "./model";
import { REMOTE_RECORDING_NOTICE } from "./retention-notice";
import s from "./remote-ui.module.css";
import { remotePath } from "@/lib/activity/runtime";
import { useActivityTableSlot, type ActivityLeave } from "@/lib/activity/table-slot";

/** How long the duel has run: m:ss, and h:mm:ss from one hour. */
export function formatDuelTime(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(total / 3600), m = Math.floor(total / 60) % 60, sec = total % 60;
  const two = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${two(m)}:${two(sec)}` : `${two(Math.floor(total / 60))}:${two(sec)}`;
}

/** The duel clock at the top of the table. It counts up from the start and stops when the duel ends. */
export function DuelTimer({ startedAt, endedAt }: { startedAt: number | null; endedAt?: number | null }) {
  const [now, setNow] = useState(() => serverNow());
  const running = startedAt !== null && !endedAt;
  useEffect(() => { if (!running) return; setNow(serverNow()); const id = window.setInterval(() => setNow(serverNow()), 1000); return () => window.clearInterval(id); }, [running]);
  if (startedAt === null) return null;
  const text = formatDuelTime((endedAt ?? now) - startedAt);
  return <span className={s.dtimer} role="timer" aria-label={`Duel time ${text}`} title="How long this duel has been going" data-testid="duel-timer"><Icon name="clock" /><b>{text}</b></span>;
}

export { MatchTimer } from "./match-timer";

export type Player = { seat: number; name: string; color: string; eliminated: boolean };

/** The phone copy of the "Admin watching" badge: the header has no room, so it takes its own row. Hidden on wide screens, where TopBar shows it. */
export function AdminWatchStrip({ names }: { names: string[] }) {
  return names.length ? <div className={s.adminStrip}><span className={s.adminPill} role="status" data-testid="admin-watching-strip">Admin watching · {names.join(", ")}</span></div> : null;
}

/**
 * The recording notice for a seated player, in plain words, on its own row under the header for the whole match (the camera status badge
 * can be hidden in some views, so this strip is the notice that always shows). Nothing is rendered when the table is not recorded.
 */
export function RecordingNotice({ recorded }: { recorded: boolean }) {
  return recorded ? <div className={s.recStrip}><span className={s.recPill} role="status" data-testid="recording-notice">{REMOTE_RECORDING_NOTICE}</span></div> : null;
}

export function TopBar({ crumb, tournament = null, chip, startedAt = null, endedAt = null, matchTimer, adminWatchers = [], health, healthOpen, cardOpen, logOpen, logDot, settingsOpen, onHealth, onCard, onLog, onSettings, webcamOnly, onView, zones, trim = false, leave }: {
  crumb: string; /** When the duel started, in ms. Null before it starts. */ startedAt?: number | null; endedAt?: number | null; /** A tournament table: its name and page. The logo goes there too, so a phone has the way back. */ tournament?: { name: string; href: string } | null; chip: string; /** Names of the admins who watch now. The players see them as "Admin watching". */ adminWatchers?: string[];
  cardOpen: boolean; /** The drawer is open on its Log tab. */ logOpen: boolean; logDot: boolean; /** The drawer is open on its Settings tab. */ settingsOpen: boolean;
  matchTimer?: ReactNode;
  /** Worst feed state in one line; the chip opens the drawer's Info tab. */ health: { q: "good" | "warn" | "bad" | "off"; text: string }; healthOpen: boolean; onHealth: (el: HTMLElement) => void;
  onCard: (el: HTMLElement) => void; onLog: (el: HTMLElement) => void; /** Opens the drawer on its Settings tab, or closes it when it is already there. */ onSettings: (el: HTMLElement) => void;
  /** True when the virtual fields are hidden and the camera feeds take the space. */ webcamOnly: boolean; /** Absent on a 3-way or 4-way table: only the cameras show, so there is no board switch. */ onView?: (webcamOnly: boolean) => void;
  /**
   * DuelCam duel screen (Green Room Match): no logo link (a stray click must not leave a running duel), no "Remote Duel" crumb prefix,
   * and the Feeds chip shrinks to its dot while every feed is good. The website never sets it.
   */
  trim?: boolean;
  /** DuelCam: Surrender and Quit match for the More menu. */ leave?: ActivityLeave;
  /** DuelCam: the playmat zones on my webcam (G). Absent on the website and when I have no seat. */ zones?: { on: boolean; onToggle: () => void };
}) {
  // DuelCam: Invite and More in the table bar. Null on the website.
  const activity = useActivityTableSlot();
  const quietHealth = trim && (health.q === "good" || health.q === "off");
  return <header className={s.top} data-trim={trim || undefined}>
    {trim ? null : <a className={s.logo} href={tournament?.href ?? remotePath("/duels")} aria-label={tournament ? `Leave the table and return to ${tournament.name}` : "Leave the table and return to the Remote Duels lobby"}><span className={s.gem} /><b>Dueling Domain</b></a>}
    <span className={s.crumb}>{tournament ? <><a className={s.crumbLink} href={tournament.href} data-testid="table-tournament-link"><b>{tournament.name}</b></a> · </> : null}{trim ? null : <><b>Remote Duel</b> · </>}{crumb}</span>
    <span className={s.cchip}>{chip}</span>
    {matchTimer === undefined ? <DuelTimer startedAt={startedAt} endedAt={endedAt} /> : matchTimer}
    {adminWatchers.length ? <span className={s.adminBadge} role="status" data-testid="admin-watching-badge" title="An admin can see this table as a spectator. Hidden cards stay hidden.">Admin watching · {adminWatchers.join(", ")}</span> : null}
    <span className={s.sp} />
    {/* DuelCam: two compact Green Room switches, Field and Zones. The website keeps its Virtual board button. */}
    {trim && onView ? <button type="button" className={`${s.tb} ${s.gtog}`} aria-pressed={!webcamOnly} data-testid="view-board" aria-label="Virtual field" aria-keyshortcuts="W" onClick={() => onView(!webcamOnly)}
      title={webcamOnly ? "Show virtual field (W)" : "Hide virtual field (W)"}>
      <Icon name="layers" /><span className={s.lbl}>Field</span><i className={s.gdot} aria-hidden="true" /></button> : null}
    {trim && zones ? <button type="button" className={`${s.tb} ${s.gtog}`} aria-pressed={zones.on} data-testid="top-zones-toggle" aria-label="Playmat zones" aria-keyshortcuts="G" onClick={zones.onToggle}
      title={zones.on ? "Hide playmat zones (G)" : "Show playmat zones (G)"}>
      <Icon name="grid" /><span className={s.lbl}>Zones</span><i className={s.gdot} aria-hidden="true" /></button> : null}
    {!trim && onView ? <button type="button" className={`${s.tb} ${s.boardtog}`} aria-pressed={!webcamOnly} data-testid="view-board" aria-label={`Virtual board, beta: ${webcamOnly ? "off" : "on"}`} onClick={() => onView(!webcamOnly)}
      title={webcamOnly ? "Show the virtual board under each webcam, beta (W)" : "Hide the virtual board. The webcams get the space (W)"}>
      <Icon name="layers" /><span className={s.lbl}>Virtual board</span> <span className={s.vbeta}>Beta</span> <i className={s.swMini} aria-hidden="true" /><b className={`${s.boardst} ${s.srOnly}`}>{webcamOnly ? "OFF" : "ON"}</b></button> : null}
    <button type="button" className={`${s.tb} ${s.tbStatus} ${health.q === "warn" ? s.warnc : health.q === "bad" ? s.badc : ""}${quietHealth ? ` ${s.tbQuiet}` : ""}`} aria-haspopup="dialog" aria-expanded={healthOpen} aria-label={`Feeds: ${health.text}`} title={health.text} data-layer-opener data-testid="health-chip" onClick={e => onHealth(e.currentTarget)}>
      <span className={`${s.hdot} ${health.q === "warn" ? s.warn : health.q === "bad" ? s.bad : health.q === "off" ? s.off : ""}`} /><span className={quietHealth ? s.srOnly : undefined}>{health.text}</span></button>
    {/* Hidden for now (see hidden-controls.ts). */}
    {CARD_BUTTON_UI ? <button type="button" className={s.tb} aria-haspopup="dialog" aria-expanded={cardOpen} data-layer-opener data-testid="card-button" onClick={e => onCard(e.currentTarget)}>
      <Icon name="card" /><span className={s.lbl}>Card</span></button> : null}
    <button type="button" className={s.tb} aria-haspopup="dialog" aria-expanded={logOpen} aria-label="Log" title="Log: what happened at this table" data-layer-opener data-testid="log-button" onClick={e => onLog(e.currentTarget)}>
      <Icon name="log" /><span className={s.lbl}>Log</span><span className={`${s.nb} ${logDot ? s.on : ""}`} /></button>
    {activity ? <activity.Actions variant={leave ? "duel" : "bar"} leave={leave} /> : null}
    {/* The one Settings button: camera, voice, sound and display. The comma key opens it too. */}
    <button type="button" className={s.tb} aria-haspopup="dialog" aria-expanded={settingsOpen} aria-label="Settings" aria-keyshortcuts="," title="Settings (press ,)" data-layer-opener data-testid="settings-button" onClick={e => onSettings(e.currentTarget)}>
      <Icon name="gear" /><span className={s.lbl}>Settings</span></button>
  </header>;
}

/**
 * The turn and the phases, at the bottom of the table right above the voice dock. The turn owner and the active phase
 * are gold; on my own turn the whole bar glows and says YOUR TURN. Left and Right move between the phase buttons.
 */
export function Rail({ players, turnSeat, turn, phase, canAct, nextSeat, passHot, mine, onPhase, onPhaseBack, onPass, turnIn, backTo }: {
  players: Player[]; turnSeat: number; turn: number; phase: string; canAct: boolean; nextSeat: number; passHot: boolean;
  /** The turn is mine (never true on a solo test table, where one person plays every seat). */ mine: boolean;
  onPhase: (id: string) => void; onPhaseBack: (id: string) => void; onPass: () => void; turnIn: boolean;
  /** The phase before this one in this turn (`previousYgoPhase`), or null on the first phase. */ backTo: string | null;
}) {
  const current = players.find(p => p.seat === turnSeat); const next = players.find(p => p.seat === nextSeat);
  const at = phaseIndex(phase);
  // Going to an earlier phase of this turn asks once first. `ask` holds the phase the player is about to return to.
  const [ask, setAsk] = useState<string | null>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { setAsk(null); }, [phase, turn, turnSeat]);
  useEffect(() => { if (ask) confirmRef.current?.focus(); }, [ask]);
  useEffect(() => {
    if (!ask) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); setAsk(null); } };
    document.addEventListener("keydown", onKey, true); return () => document.removeEventListener("keydown", onKey, true);
  }, [ask]);
  const click = (id: string, i: number) => { if (i < at) setAsk(id); else onPhase(id); };
  const onKeys = (event: React.KeyboardEvent<HTMLOListElement>) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : event.key === "Home" ? -99 : event.key === "End" ? 99 : 0;
    if (!step) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")); if (!buttons.length) return;
    const from = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const to = Math.abs(step) > 1 ? (step < 0 ? 0 : buttons.length - 1) : Math.min(buttons.length - 1, Math.max(0, from + step));
    event.preventDefault(); buttons[to]?.focus();
  };
  return <div className={`${s.rail} ${mine ? s.mine : ""}`} data-testid="rail" data-mine={mine || undefined} role="group" aria-label="Turn and phase">
    <span className={s.sr} role="status" aria-live="polite" data-testid="rail-live">{mine ? "Your turn. " : ""}{current?.name ?? "Table"}&apos;s turn, turn {turn}, {PHASE_LONG[phase] ?? phase}.</span>
    <div className={s.tbox}><span className={s.pip} style={{ "--c": current?.color } as React.CSSProperties} />
      <div className={s.tn}>
        <span className={s.tcap}>{mine ? <span className={s.you} data-testid="your-turn">Your turn</span> : null}<span className={s.tm}>Turn {turn}</span></span>
        <b data-testid="turn-name">{current?.name ?? "Table"}&apos;s turn</b></div></div>
    <div className={s.order} aria-label="Turn order">
      {players.map(p => <i key={p.seat} className={`${p.seat === turnSeat ? s.on : p.seat === nextSeat ? s.nx : ""}`}><span className={s.pip} style={{ "--c": p.color } as React.CSSProperties} />{p.name}</i>)}
    </div>
    <ol className={s.phases} aria-label="Phases" onKeyDown={onKeys}>
      {PHASES.map((p, i) => <li key={p.id}>
        <button type="button" className={`${s.ph} ${i < at ? s.done : ""} ${i === at ? s.on : ""}`} aria-current={i === at ? "step" : undefined} data-phase={p.id} data-testid={`phase-${p.id}`}
          aria-disabled={!canAct || undefined} aria-label={`${PHASE_LONG[p.id] ?? p.id}${i === at ? ", current" : i < at ? ", go back to this phase" : ""}${canAct ? "" : ", not your turn"}`} onClick={() => { if (canAct) click(p.id, i); }}>
          <span className={s.dot} />{PHASE_SHORT[p.id] ?? p.id}</button>
      </li>)}
    </ol>
    <button type="button" className={s.pback} disabled={!canAct || !backTo} data-testid="phase-back" onClick={() => backTo && setAsk(backTo)}
      aria-label={backTo ? `Back to ${PHASE_LONG[backTo] ?? backTo}` : "No earlier phase"} title={backTo ? `Back to ${PHASE_LONG[backTo] ?? backTo}` : "No earlier phase"}>
      <span aria-hidden="true">◀</span> Back</button>
    <button type="button" className={`${s.pass} ${passHot ? s.hot : ""}`} disabled={!canAct} data-testid="pass-turn" onClick={onPass} data-turn-in={turnIn || undefined}>
      <span>Pass turn</span><Icon name="next" /><span className={s.pip} style={{ "--c": next?.color } as React.CSSProperties} /><span>{next?.name ?? ""}</span></button>
    {ask ? <div className={s.pconfirm} role="alertdialog" aria-label="Go back a phase" data-testid="phase-confirm">
      <span>Go back to <b>{PHASE_LONG[ask] ?? ask}</b>?</span>
      <button type="button" ref={confirmRef} className={`${s.btn} ${s.sm} ${s.go}`} data-testid="phase-confirm-yes" onClick={() => { const id = ask; setAsk(null); onPhaseBack(id); }}>Go back</button>
      <button type="button" className={`${s.btn} ${s.sm}`} data-testid="phase-confirm-no" onClick={() => setAsk(null)}>Cancel</button>
    </div> : null}
  </div>;
}

/** Mobile strip with every player's life points. A tap scrolls to that seat. */
export function LpStrip({ players, turnSeat, lp, onJump }: { players: Player[]; turnSeat: number; lp: (seat: number) => number; onJump: (seat: number) => void }) {
  return <div className={s.lpstrip} style={{ "--n": players.length } as React.CSSProperties} aria-label="Life points">
    {players.map(p => <button type="button" key={p.seat} className={p.seat === turnSeat ? s.on : ""} onClick={() => onJump(p.seat)} aria-label={`${p.name}, ${lp(p.seat)} life points`}>
      <small><span className={s.pip} style={{ "--c": p.color } as React.CSSProperties} />{p.name}</small><b>{lp(p.seat)}</b></button>)}
  </div>;
}
