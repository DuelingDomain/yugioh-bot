"use client";

import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { isTypingTarget } from "@/lib/typing-target";
import { CameraSafetyControls, SAFETY_SEAT_ATTR } from "../camera-safety";
import { Icon } from "../icons";
import { PHASES, PHASE_LONG, PHASE_SHORT, phaseIndex } from "../model";
import type { PileZone } from "../pile-viewer";
import { ThinkingChip } from "../think";
import { Disclosure } from "./disclosure";
import { KnownCardsButton, KnownCardsStrip, uniqueCards, type DeckCard } from "./known-cards";
import s from "../remote-ui.module.css";
import d from "./spectator-deck.module.css";

export type { DeckCard };
export type DeckSeat = {
  seat: number; name: string; color: string; lp: number; turn: boolean; next: boolean; out: boolean;
  /** Undefined when the table does not count this hand. */ hand: number | undefined; gy: number; banished: number; faceDown: number;
  /** Public cards only. The caller filters them. */ cards: DeckCard[]; thinkingSince: number | undefined;
  /** A person sits here: Hide and Report are offered. */ reportable: boolean; feed: ReactNode;
};

export type SpectatorDeckProps = {
  inert: boolean; /** A drawer, card reader or pile viewer is open: it has the keys. */ layerOpen: boolean; seats: DeckSeat[]; startingLp: number; turn: number; turnSeat: number; phase: string;
  crumb: string; format: string; badge: ReactNode; timer: ReactNode; watching: number;
  /** Invite and More in DuelCam; nothing on the website. */ actions: ReactNode;
  video: "good" | "warn" | "bad";
  leaveHref: string; onLeave: () => void; logOpen: boolean; onLog: (opener: HTMLElement) => void;
  notice: { text: string; retry?: () => void } | null;
  /** The shape of every camera frame (width / height), so the panels line up. */ ratio: number;
  gridOn: boolean; onGrid: () => void;
  /** Only while the virtual field is enabled. */ onShowField?: () => void;
  onPile: (seat: number, zone: PileZone, opener: HTMLElement) => void;
  onCard: (seat: number, card: DeckCard, anchor: DOMRect) => void;
};

/** Goes on the .app root: the drawers start under the floating top bar. */
export const deckAppClass = d.app;
/** Wraps the camera safety provider, whose note is drawn outside the table, so the deck can place it. */
export const SpectatorDeckScope = ({ children }: { children: ReactNode }) => <div className={d.root}>{children}</div>;

const FocusIcon = ({ on }: { on: boolean }) => <svg className={s.ic} viewBox="0 0 24 24" aria-hidden="true">
  <path d={on ? "M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" : "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"} />
</svg>;

/**
 * The spectator page with no virtual field (the Command Deck look): the cameras take the stage, the status and actions float
 * on top, the turn and phases float at the bottom. Read only; every card it shows was public before it reached here.
 */
export function SpectatorDeck(props: SpectatorDeckProps) {
  const { seats, turnSeat, phase, inert, layerOpen } = props;
  const [wanted, setFocus] = useState<number | null>(null);
  const focus = seats.length > 1 && seats.some(item => item.seat === wanted) ? wanted : null;
  const toggleFocus = (seat: number) => setFocus(old => old === seat ? null : seat);
  // 1 to 4 focus a camera, Escape shows all of them again. An open layer, a dialog or a text field keeps its own keys.
  const count = seats.length;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (inert || layerOpen || event.defaultPrevented || event.repeat || event.ctrlKey || event.metaKey || event.altKey || isTypingTarget(event.target)) return;
      if (document.querySelector('[role="alertdialog"],[role="dialog"][aria-modal="true"]')) return;
      if (event.key === "Escape") { setFocus(null); return; }
      const index = Number(event.key) - 1;
      if (count > 1 && Number.isInteger(index) && index >= 0 && index < count) setFocus(old => old === seats[index]!.seat ? null : seats[index]!.seat);
    };
    window.addEventListener("keydown", onKey); return () => window.removeEventListener("keydown", onKey);
  }, [inert, layerOpen, count, seats]);

  const current = seats.find(item => item.seat === turnSeat), next = seats.find(item => item.next);
  const at = phaseIndex(phase);
  const duel = count === 2;

  return <div className={d.deck} inert={inert ? true : undefined} style={{ "--r": props.ratio } as CSSProperties}>
    <header className={d.hud}>
      <div className={d.cluster}>
        <a className={d.logo} href={props.leaveHref} aria-label="Stop watching and return to the Duels page" onClick={props.onLeave}><span className={s.gem} /><b>Dueling Domain</b></a>
        <span className={d.badge} data-testid="spectator-badge"><i data-q={props.video} aria-hidden="true" />{props.badge}</span>
        <span className={d.meta}><b>{props.format}</b><span className={d.crumb}>{props.crumb}</span></span>
        {props.timer}
        <span className={d.watching} data-testid="spectator-count">{props.watching} watching</span>
      </div>
      <div className={`${d.cluster} ${d.actions}`}>
        {props.actions}
        <button type="button" className={d.hudBtn} aria-haspopup="dialog" aria-expanded={props.logOpen} data-layer-opener data-testid="log-button" onClick={event => props.onLog(event.currentTarget)}><Icon name="log" /><span>Log</span></button>
        <a className={d.hudBtn} href={props.leaveHref} data-testid="spectator-leave" onClick={props.onLeave}>Stop watching</a>
      </div>
    </header>

    <main className={d.stage} id="stage" tabIndex={-1} aria-label="Duel table" data-seats={count} data-focus={focus ?? undefined} style={{ "--others": Math.max(1, count - 1) } as CSSProperties}>
      {seats.map((item, index) => {
        const focused = focus === item.seat, key = index + 1;
        const focusLabel = focused ? "Show all cameras" : `Focus ${item.name}'s camera`;
        const pile = (zone: PileZone, label: string, total: number, title: string) => <button type="button" className={d.pile} data-empty={total ? undefined : ""} aria-label={`${item.name} ${title}: ${total} cards. Open`}
          onClick={event => props.onPile(item.seat, zone, event.currentTarget)}>{label} <b className={s.num}>{total}</b></button>;
        return <div key={item.seat} className={d.cell} data-focused={focused || undefined}>
          <section className={d.tile} aria-label={`${item.name}'s seat`} data-testid={`seat-${item.seat}`} data-turn={item.turn || undefined} data-out={item.out || undefined} data-view="camera" data-wc="1"
            style={{ "--c": item.color } as CSSProperties} {...(item.reportable ? { [SAFETY_SEAT_ATTR]: item.seat } : {})}>
            <header className={d.plate}>
              <div className={d.facts}>
                <span className={s.pip} />
                <h2 className={d.name}>{item.name}</h2>
                {item.out ? <span className={d.tag}>Out</span> : item.turn ? <span className={`${d.tag} ${d.turnTag}`}>Turn</span> : item.next && count > 2 ? <span className={d.tag}>Next</span> : null}
                <span className={d.lp} data-testid={`lp-${item.seat}`} data-lp-seat={item.seat}><small>LP</small> <b className={s.num} data-testid={`lp-value-${item.seat}`} aria-label={`${item.name}: ${item.lp} of ${props.startingLp} life points`}>{item.lp}</b></span>
                <span className={d.counts}>
                  {item.hand === undefined ? null : <span className={d.hand} data-testid={`hand-count-${item.seat}`} title={`${item.name}: ${item.hand} cards in hand`}><Icon name="palm" /><span>Hand</span> <b className={s.num}>{item.hand}</b></span>}
                  <span className={d.piles} role="group" aria-label="Piles" data-testid={`wc-piles-${item.seat}`}>{pile("graveyard", "GY", item.gy, "Graveyard")}{pile("banished", "BAN", item.banished, "Banished")}</span>
                </span>
                {item.thinkingSince === undefined ? null : <ThinkingChip since={item.thinkingSince} seat={item.seat} who={item.name} />}
              </div>
              <div className={d.tools}>
                {duel ? null : <KnownCardsButton seat={item.seat} name={item.name} cards={uniqueCards(item.cards)} faceDown={item.faceDown} onOpen={(card, anchor) => props.onCard(item.seat, card, anchor)} />}
                {count > 1 ? <button type="button" className={`${d.tool} ${d.focusBtn}`} aria-pressed={focused} aria-label={focusLabel} aria-keyshortcuts={String(key)} title={`${focusLabel} (${focused ? "Esc" : key})`}
                  data-testid={`focus-${item.seat}`} onClick={() => toggleFocus(item.seat)}><FocusIcon on={focused} /><kbd>{focused ? "Esc" : key}</kbd></button> : null}
                <Disclosure label={`${item.name}'s camera options`} title="Camera options" testid={`camera-menu-${item.seat}`} className={d.tool} button={<Icon name="dots" />}>
                  {close => // Hide and Report end the menu too. Focus goes to its button, so the report dialog returns it there.
                    <div className={d.menu} onClick={event => { if ((event.target as Element).closest('[data-testid^="camera-hide-"],[data-testid^="camera-report-"]')) close(); }}>
                    {count > 1 ? <button type="button" className={`${d.item} ${d.focusItem}`} onClick={() => { close(); toggleFocus(item.seat); }}><FocusIcon on={focused} />{focused ? "Show all cameras" : "Focus this camera"}<kbd>{focused ? "Esc" : key}</kbd></button> : null}
                    <button type="button" className={d.item} aria-pressed={props.gridOn} data-testid={`zone-grid-toggle-${item.seat}`} title="Draw the zone outlines over the cameras" onClick={props.onGrid}><Icon name="grid" />Zone grid<span className={d.state}>{props.gridOn ? "On" : "Off"}</span></button>
                    {props.onShowField ? <button type="button" className={d.item} data-testid={`field-toggle-${item.seat}`} aria-keyshortcuts="W" onClick={props.onShowField}><Icon name="layers" />Show virtual field<kbd>W</kbd></button> : null}
                    {item.reportable ? <CameraSafetyControls seat={item.seat} name={item.name} /> : null}
                  </div>}
                </Disclosure>
              </div>
            </header>
            <div className={d.frame}>{item.feed}</div>
            {duel ? <div className={d.under}><KnownCardsStrip seat={item.seat} name={item.name} cards={uniqueCards(item.cards)} faceDown={item.faceDown} onOpen={(card, anchor) => props.onCard(item.seat, card, anchor)} /></div> : null}
          </section>
        </div>;
      })}
    </main>

    <footer className={d.bottom}>
      {/* The one place for notices: it never lies over a camera, a name, LP or a button. */}
      <div className={d.slot} role="status" aria-live="polite">
        {props.notice ? <p className={d.note} data-testid="spectator-note"><span>{props.notice.text}</span>{props.notice.retry
          ? <button type="button" className={d.hudBtn} data-testid="spectator-video-retry" onClick={props.notice.retry}>Try again</button> : null}</p>
          : <p className={d.hint}>Click a card to read it</p>}
      </div>
      <div className={d.dock} data-testid="rail" role="group" aria-label="Turn and phase">
        <span className={s.sr} role="status" aria-live="polite" data-testid="rail-live">{current?.name ?? "Table"}&apos;s turn, turn {props.turn}, {PHASE_LONG[phase] ?? phase}.</span>
        <div className={d.turnBox} style={{ "--c": current?.color } as CSSProperties}><span className={s.pip} />
          <span className={d.turnText}><small>Turn {props.turn}{count > 2 && next ? ` · next ${next.name}` : ""}</small><b data-testid="turn-name">{current?.name ?? "Table"}&apos;s turn</b></span></div>
        <ol className={d.phases} aria-label="Phases">
          {PHASES.map((item, i) => <li key={item.id} data-phase={item.id} data-testid={`phase-${item.id}`} data-done={i < at || undefined} aria-current={i === at ? "step" : undefined} title={PHASE_LONG[item.id] ?? item.id}>{PHASE_SHORT[item.id] ?? item.id}</li>)}
        </ol>
      </div>
    </footer>
  </div>;
}
