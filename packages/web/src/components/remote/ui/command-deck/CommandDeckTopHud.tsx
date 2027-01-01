"use client";

import { DuelcamThemesButton } from "../duelcam-themes-button";
import { Fragment, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useActivityTableSlot, type ActivityLeave } from "@/lib/activity/table-slot";
import { DuelTimer } from "../chrome";
import { Icon } from "../icons";
import { LpPopover, type LpUndo, type OnLp } from "../lp-popover";
import { ThinkingChip } from "../think";
import type { PipLayout } from "./pip-state";
import s from "../remote-ui.module.css";
import cd from "./command-deck.module.css";

export type HudLpSeat = {
  seat: number;
  name: string;
  color: string;
  you: boolean;
  turn: boolean;
  lp: number;
  canLp: boolean;
  /** A spectator reads the total: no button. */
  readOnly?: { startingLp: number };
  direct?: { atk?: number };
  pickPlate?: boolean;
  onPlate?: () => void;
  onLp: OnLp;
  lpUndo?: LpUndo;
  /** Server time this player started Thinking (the T key). The counter stays beside the total until OK. */
  thinkingSince?: number;
};

export type CommandDeckTopHudProps = {
  chip: string;
  startedAt: number | null;
  endedAt?: number | null;
  matchTimer?: ReactNode;
  adminWatchers?: string[];
  /** A tournament table: its name and page. */
  tournament?: { name: string; href: string };
  /** Website, after the duel: the way back to Duels. During a duel it is in the dock More menu. */
  exit?: { href: string; label: string };
  health: { q: "good" | "warn" | "bad" | "off"; text: string };
  healthOpen: boolean;
  onHealth?: (el: HTMLElement) => void;
  logOpen: boolean;
  logDot: boolean;
  noticeCount?: number;
  onLog: (el: HTMLElement) => void;
  settingsOpen: boolean;
  onSettings?: (el: HTMLElement) => void;
  detection?: { autoDetect: boolean; set(on: boolean): void };
  zones?: { on: boolean; onToggle: () => void; testId?: string };
  give?: { active: boolean; onGive: () => void };
  /** 1v1 Virtual Field toggle (W); absent in practice and multi-seat tables. */
  field?: { open: boolean; onToggle: () => void };
  /** 1v1 only: Focus vs 50/50 Split toggle. */
  layout1v1?: { value: PipLayout; onChange: (next: PipLayout) => void };
  /** A spectator's HUD: the chip and LP are read only, there is no Settings, and these two places take the watcher line and "Stop watching". */
  viewer?: { chipTestId: string; meta: ReactNode; end: ReactNode };
  /** 1v1 only: compact LP pill cluster in top-left HUD. */
  lpSeats?: readonly HudLpSeat[];
  leave?: ActivityLeave;
};

function HudLpPill({ seat }: { seat: HudLpSeat }) {
  const [prefill, setPrefill] = useState<string | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const directive = !!seat.direct || !!seat.pickPlate;

  const onClick = () => {
    if (seat.pickPlate && seat.onPlate) {
      seat.onPlate();
      return;
    }
    if (!seat.canLp) return;
    if (prefill !== null) setPrefill(null);
    else setPrefill(seat.direct?.atk ? `-${seat.direct.atk}` : "");
  };

  if (seat.readOnly) return (
    <span className={cd.lpPill} data-testid={`lp-pill-${seat.seat}`} data-lp-seat={seat.seat} data-turn={seat.turn ? "true" : undefined}>
      <span className={cd.lpPipDot} style={{ "--c": seat.color } as CSSProperties} />
      <span className={cd.lpText}>
        <span className={cd.lpName}>{seat.name}</span>
        <span className={cd.lpValue} data-testid={`lp-value-${seat.seat}`} data-low={seat.lp < 2500 ? "true" : undefined} aria-label={`${seat.name}: ${seat.lp} of ${seat.readOnly.startingLp} life points`}>
          {seat.lp.toLocaleString()}
        </span>
      </span>
      {seat.turn ? <span className={cd.lpTurn} data-testid={`lp-turn-${seat.seat}`}>Turn</span> : null}
    </span>
  );

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={cd.lpPill}
        data-testid={`lp-pill-${seat.seat}`}
        data-lp-seat={seat.seat}
        data-turn={seat.turn ? "true" : undefined}
        aria-current={seat.turn ? "true" : undefined}
        data-direct={directive ? "true" : undefined}
        disabled={!seat.canLp && !seat.pickPlate}
        aria-haspopup={seat.pickPlate ? undefined : "dialog"}
        aria-expanded={seat.pickPlate ? undefined : prefill !== null}
        aria-label={`${seat.name}, ${seat.lp} life points${directive ? ". Attack directly" : ". Change LP"}`}
        title={directive ? "Attack directly" : `Change ${seat.you ? "your" : `${seat.name}'s`} LP`}
        onClick={onClick}
      >
        <span className={cd.lpPipDot} style={{ "--c": seat.color } as CSSProperties} />
        <span className={cd.lpText}>
          <span className={cd.lpName}>{seat.name}</span>
          <span className={cd.lpValue} data-testid={`lp-value-${seat.seat}`} data-low={seat.lp < 2500 ? "true" : undefined}>
            {seat.lp.toLocaleString()}
          </span>
        </span>
        {seat.turn ? <span className={cd.lpTurn} data-testid={`lp-turn-${seat.seat}`}>Turn</span> : null}
      </button>
      {prefill !== null && seat.canLp ? (
        <LpPopover
          anchor={btnRef}
          placement="below"
          seat={seat.seat}
          name={seat.name}
          you={seat.you}
          lp={seat.lp}
          prefill={prefill}
          onLp={seat.onLp}
          undo={seat.lpUndo}
          onClose={() => setPrefill(null)}
        />
      ) : null}
    </>
  );
}

export function CommandDeckTopHud({
  chip,
  startedAt,
  endedAt = null,
  matchTimer,
  adminWatchers = [],
  tournament,
  exit,
  health,
  healthOpen,
  onHealth,
  logOpen,
  logDot,
  noticeCount,
  onLog,
  settingsOpen,
  onSettings,
  detection,
  zones,
  give,
  field,
  layout1v1,
  lpSeats,
  leave,
  viewer,
}: CommandDeckTopHudProps) {
  const activity = useActivityTableSlot();
  const players = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const menu = players.current;
    if (!menu) return;
    const away = (event: Event) => {
      if (menu.open && !menu.contains(event.target as Node)) menu.open = false;
    };
    const escape = (event: KeyboardEvent) => {
      if (!menu.open || event.key !== "Escape") return;
      // A nested camera popover gets the first Escape. Keep it away from the attack shortcut.
      event.stopPropagation();
      if (typeof menu.showPopover === "function" && menu.querySelector("[popover]:popover-open")) return;
      event.preventDefault();
      menu.open = false;
      menu.querySelector("summary")?.focus();
    };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("click", away, true);
    document.addEventListener("focusin", away);
    window.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("click", away, true);
      document.removeEventListener("focusin", away);
      window.removeEventListener("keydown", escape, true);
    };
  }, []);

  return (
    <header className={cd.topHud} data-testid="cd-top-hud" data-viewer={viewer ? "" : undefined}>
      {/* Top-Left Glass Cluster: Status + Timer + 1v1 LP Pills */}
      <div className={cd.hudCluster} data-dc="hud" data-testid="cd-hud-left">
        {viewer ? <span className={cd.hudBtn} data-testid={viewer.chipTestId} title={health.text}>
          <span className={cd.hudDot} data-q={health.q} />
          <span className={cd.hudMeta}>{chip}</span>
        </span> : <button
          type="button"
          className={cd.hudBtn}
          aria-haspopup="dialog"
          aria-expanded={healthOpen}
          aria-label={`Feeds: ${health.text}`}
          title={health.text}
          data-layer-opener
          data-testid="health-chip"
          onClick={event => onHealth?.(event.currentTarget)}
        >
          <span className={cd.hudDot} data-q={health.q} />
          <span className={cd.hudMeta}>{chip}</span>
        </button>}

        {tournament ? <a className={`${cd.hudBtn} ${cd.hudTournament}`} href={tournament.href} data-testid="table-tournament-link" title={`Leave the table and return to ${tournament.name}`}><Icon name="back" /><span>{tournament.name}</span></a> : null}

        {exit && !tournament ? <a className={`${cd.hudBtn} ${cd.hudTournament}`} href={exit.href} title={exit.label} data-testid="table-duels-link"><Icon name="back" /><span>{exit.label}</span></a> : null}

        {matchTimer !== undefined ? matchTimer : <DuelTimer startedAt={startedAt} endedAt={endedAt} />}
        {viewer?.meta}

        {adminWatchers.length ? (
          <span
            className={cd.hudAdmin}
            role="status"
            data-testid="admin-watching-badge"
            title="An admin can see this table as a spectator. Hidden cards stay hidden."
          >
            Admin · {adminWatchers.join(", ")}
          </span>
        ) : null}

        {lpSeats && lpSeats.length > 0 ? (
          <>
            <span className={cd.hudDivider} aria-hidden="true" />
            <div className={cd.lpCluster} role="group" aria-label="Life points" data-testid="cd-lp-cluster">
              {lpSeats.map(seat => (
                <Fragment key={seat.seat}>
                  <HudLpPill seat={seat} />
                  {seat.thinkingSince === undefined ? null : <ThinkingChip since={seat.thinkingSince} seat={seat.seat} who={seat.name} />}
                </Fragment>
              ))}
            </div>
          </>
        ) : null}
      </div>

      {/* Top-Right Glass Cluster: [Focus | Split] (1v1 only) + History + Give Card + Zones + Field? + Activity + Themes + Settings */}
      <div className={cd.hudCluster} data-dc="hud" data-testid="cd-hud-right">
        <details ref={players} className={cd.seatActions}><summary className={cd.hudBtn} aria-label="Player camera, hand and piles" title="Player camera, hand and piles">Players<Icon name="chev" className={cd.chevDown} /></summary><div className={cd.seatActionsPanel} data-dc="card" data-cd-seat-actions="" /></details>
        {layout1v1 ? (
          <div className={cd.layoutSeg} role="group" aria-label="Camera layout" data-testid="cd-layout-toggle">
            <button
              type="button"
              className={cd.layoutSegBtn}
              aria-pressed={layout1v1.value === "pip"}
              data-testid="cd-layout-pip"
              title="Focus view"
              onClick={() => layout1v1.onChange("pip")}
            >
              Focus
            </button>
            <button
              type="button"
              className={cd.layoutSegBtn}
              aria-pressed={layout1v1.value === "split"}
              data-testid="cd-layout-split"
              onClick={() => layout1v1.onChange("split")}
            >
              Split
            </button>
          </div>
        ) : null}

        <button
          type="button"
          className={cd.hudBtn}
          aria-haspopup="dialog"
          aria-expanded={logOpen}
          aria-label="History"
          title="History, notices and recent actions"
          aria-description={noticeCount ? `${noticeCount} notices` : undefined}
          data-layer-opener
          data-testid="log-button"
          onClick={event => onLog(event.currentTarget)}
        >
          <Icon name="log" />
          <span className={cd.actionLabel}>History</span>
          {noticeCount ? <span className={s.noticeBadge}>{noticeCount}</span> : logDot ? <span className={cd.hudUnread} aria-hidden="true" /> : null}
        </button>

        {give ? (
          <button
            type="button"
            className={`${cd.hudBtn} ${cd.cdHideCompact}`}
            aria-pressed={give.active}
            data-testid="cd-give-card"
            title="Give a card to an opponent's field"
            onClick={give.onGive}
          >
            <Icon name="swap" />
            <span className={cd.actionLabel}>Give Card</span>
          </button>
        ) : null}

        {detection && !viewer ? (
          <button type="button" className={cd.hudBtn} aria-label="Auto-detect" aria-pressed={detection.autoDetect}
            data-testid="cd-auto-detect" title={detection.autoDetect ? "Reading face-up cards on your camera. Turn off to tap instead." : "Turn on automatic card reading for your camera."}
            onClick={() => detection.set(!detection.autoDetect)}>
            <Icon name="scan" />
            <span className={cd.actionLabel}>Auto-detect</span>
            <span>{detection.autoDetect ? "On" : "Off"}</span>
          </button>
        ) : null}

        {zones ? (
          <button
            type="button"
            className={`${cd.hudBtn} ${cd.cdHideCompact}`}
            aria-pressed={zones.on}
            aria-label="Zones"
            aria-keyshortcuts="G"
            data-testid={zones.testId ?? "top-zones-toggle"}
            title={zones.on ? "Hide the zone overlay on your camera (G)" : "Show the zone overlay on your camera (G)"}
            onClick={zones.onToggle}
          >
            <Icon name="grid" />
            <span className={cd.actionLabel}>Zones</span>
            <kbd>G</kbd>
            <span className={cd.hudZoneDot} aria-hidden="true" />
          </button>
        ) : null}

        {field ? (
          <button
            type="button"
            className={cd.hudBtn}
            aria-pressed={field.open}
            aria-label="Field"
            aria-keyshortcuts="W"
            data-testid="cd-field-toggle"
            title={field.open ? "Hide the virtual field (W)" : "Show the virtual field (W)"}
            onClick={field.onToggle}
          >
            <Icon name="layers" />
            <span>Field</span>
            <kbd>W</kbd>
          </button>
        ) : null}

        {give || zones ? (
          <details className={cd.moreActions} onKeyDown={event => {
            if (event.key === "Escape") {
              event.currentTarget.open = false;
              event.currentTarget.querySelector("summary")?.focus();
              event.stopPropagation();
            }
          }}>
            <summary className={cd.hudBtn} aria-label="More table actions" title="Give Card and Zones"><Icon name="sliders" /></summary>
            <div className={cd.morePanel}>
              {give ? <button type="button" className={cd.hudBtn} aria-pressed={give.active} onClick={give.onGive}>Give Card</button> : null}
              {zones ? <button type="button" className={cd.hudBtn} aria-pressed={zones.on} onClick={zones.onToggle}>Zones</button> : null}
            </div>
          </details>
        ) : null}

        {activity ? <activity.Actions variant={leave ? "duel" : "bar"} leave={leave} hud={{ row: cd.hudActions, button: cd.hudBtn, label: cd.actionLabel }} /> : null}

        <div className={cd.themeActions}>
          <DuelcamThemesButton className={cd.hudBtn} labelClassName={cd.actionLabel} />
          {viewer ? viewer.end : <button
            type="button"
            className={cd.hudBtn}
            aria-haspopup="dialog"
            aria-expanded={settingsOpen}
            aria-label="Settings"
            aria-keyshortcuts=","
            title="Settings (press ,)"
            data-layer-opener
            data-testid="settings-button"
            onClick={event => onSettings?.(event.currentTarget)}
          >
            <Icon name="gear" />
            <span className={cd.actionLabel}>Settings</span>
          </button>}
        </div>
      </div>
    </header>
  );
}
