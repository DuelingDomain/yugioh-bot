"use client";

import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Player } from "../chrome";
import { SAFETY_SEAT_ATTR } from "../camera-safety";
import { Icon } from "../icons";
import { PHASE_LONG } from "../model";
import { PhaseTrack } from "../phase-track";
import { CommandDeckShell } from "../command-deck/CommandDeckShell";
import type { HudLpSeat } from "../command-deck/CommandDeckTopHud";
import { TileTag } from "../command-deck/TileTag";
import s from "../remote-ui.module.css";
import cd from "../command-deck/command-deck.module.css";

const SWAP_KEY = "dd-remote-spectator-swap";
const noop = () => undefined;
const noLp = async () => null;

export type DeckSeat = {
  seat: number; name: string; color: string; lp: number; turn: boolean; out: boolean;
  /** A person sits here: Hide and Report are offered. */ reportable: boolean; feed: ReactNode;
  /** Server time this player started Thinking. */ thinkingSince: number | undefined;
  /** The hand, piles and known cards of this player. It shows under "Players". */ details: ReactNode;
};

export type SpectatorDeckProps = {
  inert: boolean; seats: DeckSeat[]; startingLp: number; turn: number; turnSeat: number; phase: string;
  /** The player after the turn player, on a 3 or 4 player table. */ nextName: string | null;
  chip: string; who: ReactNode; watching: number; startedAt: number | null; endedAt: number | null; timer: ReactNode;
  video: "good" | "warn" | "bad";
  leaveHref: string; onLeave: () => void; logOpen: boolean; onLog: (opener: HTMLElement) => void;
  notice: { text: string; retry?: () => void } | null;
  gridOn: boolean; onGrid: () => void;
  /** Only while the virtual field is enabled. */ onShowField?: () => void;
};

/** One camera tile of the deck stage. The player's hand and piles go to the "Players" panel of the top bar, as on the players' table. */
function Seat({ item, tagged }: { item: DeckSeat; /** A 3 or 4 player table: the tile says whose camera it is. */ tagged: boolean }) {
  const [panel, setPanel] = useState<Element | null>(null);
  useEffect(() => { setPanel(document.querySelector("[data-cd-seat-actions]")); }, []);
  return <section className={s.seat} aria-label={`${item.name}'s seat`} data-testid={`seat-${item.seat}`} data-turn={item.turn || undefined} data-view="camera" data-wc="1"
    style={{ "--c": item.color } as CSSProperties} {...(item.reportable ? { [SAFETY_SEAT_ATTR]: item.seat } : {})}>
    <div className={s.sbody}>{item.feed}</div>
    {tagged ? <TileTag seat={item.seat} name={item.name} color={item.color} lp={item.lp} turn={item.turn} out={item.out} /> : null}
    {panel ? createPortal(<section className={s.seatActions} data-testid={`seat-actions-${item.seat}`}><h3>{item.name}{item.out ? " · Out" : ""}</h3>{item.details}</section>, panel) : null}
  </section>;
}

/**
 * The spectator page with no virtual field. It is the players' Command Deck with nothing to play: the same top bar, camera
 * stage and dock. Read only; every card it shows was public before it reached here.
 */
export function SpectatorDeck(props: SpectatorDeckProps) {
  const { seats, turnSeat, phase } = props;
  // Which camera fills the stage is the viewer's choice, kept in this browser. A new turn never changes it.
  const [swapped, setSwapped] = useState(false);
  useEffect(() => { try { setSwapped(localStorage.getItem(SWAP_KEY) === "1"); } catch { /* storage blocked */ } }, []);
  const swap = () => setSwapped(old => { try { localStorage.setItem(SWAP_KEY, old ? "0" : "1"); } catch { /* not remembered */ } return !old; });

  const current = seats.find(item => item.seat === turnSeat);
  const players: Player[] = seats.map(item => ({ seat: item.seat, name: item.name, color: item.color, eliminated: item.out }));
  const lpSeats: HudLpSeat[] = seats.map(item => ({ seat: item.seat, name: item.name, color: item.color, you: false, turn: item.turn, lp: item.lp, canLp: false, readOnly: { startingLp: props.startingLp }, onLp: noLp, thinkingSince: item.thinkingSince }));

  const dock = <div className={s.bar} data-testid="rail" role="group" aria-label="Turn and phase">
    <span className={s.sr} role="status" aria-live="polite" data-testid="rail-live">{current?.name ?? "Table"}&apos;s turn, turn {props.turn}, {PHASE_LONG[phase] ?? phase}.</span>
    <div className={s.bturn}><span className={s.pip} style={{ "--c": current?.color } as CSSProperties} />
      <div className={s.tn}><span className={s.tcap}><span className={s.tm}>Turn {props.turn}{props.nextName ? ` · next ${props.nextName}` : ""}</span></span><b data-testid="turn-name">{current?.name ?? "Table"}&apos;s turn</b></div></div>
    <div className={s.bphase} data-testid="dock-phases"><PhaseTrack shared readOnly seat={turnSeat} name={current?.name ?? "Table"} turn={turnSeat >= 0} phase={phase} canAct={false} onPick={noop} /></div>
  </div>;

  return <div style={{ display: "contents" }} inert={props.inert ? true : undefined}>
    <CommandDeckShell
      topHud={{
        chip: props.chip,
        startedAt: props.startedAt,
        endedAt: props.endedAt,
        matchTimer: props.timer,
        health: { q: props.video, text: props.video === "good" ? "Table video is on" : props.video === "bad" ? "Table video is off" : "Connecting to table video" },
        healthOpen: false,
        logOpen: props.logOpen,
        logDot: false,
        onLog: props.onLog,
        settingsOpen: false,
        zones: { on: props.gridOn, onToggle: props.onGrid, testId: "zone-grid-toggle" },
        field: props.onShowField ? { open: false, onToggle: props.onShowField } : undefined,
        lpSeats,
        viewer: {
          chipTestId: "spectator-badge",
          meta: <span className={cd.hudCount}>{props.who} · <span data-testid="spectator-count">{props.watching} watching</span></span>,
          end: <a className={cd.hudBtn} href={props.leaveHref} data-testid="spectator-leave" aria-label="Stop watching and return to the Duels page" onClick={props.onLeave}><Icon name="x" /><span>Stop watching</span></a>,
        },
      }}
      stage={{
        seatIds: seats.map(item => item.seat),
        mySeat: -1,
        turnSeat,
        players,
        practice: false,
        rotated180: false,
        onRotate180: noop,
        viewer: true,
        swapped,
        onSwap: swap,
        renderSeat: seat => <Seat key={seat} item={seats.find(item => item.seat === seat)!} tagged={seats.length > 2} />,
        hints: props.notice ? <div role="status" aria-live="polite"><p className={cd.viewerNote} data-testid="spectator-note"><span>{props.notice.text}</span>{props.notice.retry
          ? <button type="button" className={`${s.btn} ${s.sm}`} data-testid="spectator-video-retry" onClick={props.notice.retry}>Try again</button> : null}</p></div> : undefined,
      }}
      bottomBar={dock}
    />
  </div>;
}
