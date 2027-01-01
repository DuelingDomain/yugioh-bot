"use client";

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { Player } from "../chrome";
import { SelfCamPip } from "./SelfCamPip";
import { StageHintSlot } from "./stage-hint-slot";
import type { PipPrefs } from "./pip-state";
import s from "../remote-ui.module.css";
import cd from "./command-deck.module.css";

export type CommandDeckStageProps = {
  seatIds: readonly number[];
  mySeat: number;
  turnSeat: number;
  players: readonly Player[];
  practice: boolean;
  pipPrefs: PipPrefs;
  onPipPrefsChange: (next: PipPrefs) => void;
  onSplit: () => void;
  rotated180: boolean;
  onRotate180: () => void;
  renderSeat: (seat: number) => ReactNode;
  stageOverlays?: ReactNode;
  guidedOverlay?: ReactNode;
  fieldOpen?: boolean;
  fieldMounted?: boolean;
  stageRef?: React.RefObject<HTMLElement | null>;
  /** A person who watches: no own camera, so both cameras carry a name and nothing rotates. */
  viewer?: boolean;
  /** Which camera fills a 1v1 stage, when the page keeps the choice itself. */
  swapped?: boolean;
  onSwap?: () => void;
  /** Name, LP and marks on one tile of a 3 or 4 player table. */
  tileTag?: (seat: number) => ReactNode;
  /** Notices that stay while their cause lasts, such as the recording notice. */
  notices?: ReactNode;
  /** Extra lines for the hint place of the stage. */
  hints?: ReactNode;
};

export function CommandDeckStage({
  seatIds,
  mySeat,
  turnSeat,
  players,
  practice,
  pipPrefs,
  onPipPrefsChange,
  onSplit,
  rotated180,
  onRotate180,
  renderSeat,
  stageOverlays,
  guidedOverlay,
  fieldOpen = false,
  fieldMounted = false,
  stageRef: externalStageRef,
  viewer = false,
  swapped: controlledSwap,
  onSwap,
  notices,
  hints,
  tileTag,
}: CommandDeckStageProps) {
  const internalStageRef = useRef<HTMLElement>(null);
  const stageRef = externalStageRef ?? internalStageRef;
  const [compact, setCompact] = useState(false);
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const width = stage.getBoundingClientRect().width;
      setCompact(width > 0 && width < 760);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [stageRef]);
  const [ownSwap, setSwapped] = useState(false);
  const swapped = controlledSwap ?? ownSwap;
  const [hintSlot, setHintSlot] = useState<HTMLDivElement | null>(null);
  const [spotlightSeat, setSpotlightSeat] = useState<number | null>(null);
  // 3 and 4 players: the cameras end above the hints, however tall those are.
  const [hints3, setHintsBox] = useState<HTMLDivElement | null>(null);
  const [hintsHeight, setHintsHeight] = useState(0);
  useEffect(() => {
    if (!hints3 || typeof ResizeObserver === "undefined") return;
    const measure = () => setHintsHeight(Math.ceil(hints3.getBoundingClientRect().height));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(hints3);
    return () => observer.disconnect();
  }, [hints3]);

  const seatCount = seatIds.length;
  const is1v1 = seatCount === 2 && !practice;
  const is3Way = seatCount === 3;
  const is4Way = seatCount >= 4;

  const activeSpotlight = (is3Way || is4Way) && spotlightSeat !== null && seatIds.includes(spotlightSeat)
    ? spotlightSeat
    : (is3Way || is4Way) && compact && spotlightSeat === null ? (seatIds.includes(mySeat) ? mySeat : seatIds[0]) : null;

  // Exit spotlight on Escape or if seat count drops to <= 2.
  useEffect(() => {
    if (!is3Way && !is4Way) {
      setSpotlightSeat(null);
      return;
    }
    if (activeSpotlight === null) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        setSpotlightSeat(-1);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [activeSpotlight, is3Way, is4Way]);

  const layoutMode = practice || seatCount === 1
    ? "practice"
    : is1v1
      ? (fieldOpen || pipPrefs.layout === "split" ? "1v1-split" : "1v1-pip")
      : is3Way
        ? "3-way"
        : "4-way";

  const nameOf = (seat: number) => players.find(p => p.seat === seat)?.name ?? `Seat ${seat + 1}`;

  // 1v1 hero vs pip seat selection (opponent is hero by default; self floats in Focus view; Swap flips them).
  const ownSeatIn1v1 = seatIds.includes(mySeat) ? mySeat : seatIds[0] ?? 0;
  const oppSeatIn1v1 = seatIds.find(s => s !== ownSeatIn1v1) ?? seatIds[1] ?? 1;
  const heroSeat1v1 = swapped ? ownSeatIn1v1 : oppSeatIn1v1;

  // 3-way ordering: put my seat at bottom center, other two in top row.
  const bottomSeat3 = seatIds.includes(mySeat) ? mySeat : seatIds[2] ?? seatIds[0];
  const topSeats3 = seatIds.filter(s => s !== bottomSeat3);

  // Every tile is a direct child of the stage, in seat order: Spotlight and the grid only move it with CSS, so a feed (its
  // frozen picture, its reader and its video) never remounts.
  const renderTileWithSpotlight = (seat: number) => {
    const focused = activeSpotlight === seat;
    const slot = !is3Way || activeSpotlight !== null ? undefined : seat === bottomSeat3 ? "bottom" : seat === topSeats3[0] ? "top-a" : "top-b";
    return (
      <div key={seat} className={cd.seatTile} data-cd-tile={seat} data-cd-slot={slot} data-cd-focus={focused ? "true" : undefined}>
        <button
          type="button"
          className={cd.spotlightBtn}
          aria-pressed={focused}
          aria-label={focused ? "Return to grid view" : `Spotlight ${nameOf(seat)}`}
          data-testid={`cd-spotlight-${seat}`}
          title={focused ? "Return to grid view (Esc)" : `Spotlight ${nameOf(seat)}`}
          onClick={() => setSpotlightSeat(focused ? -1 : seat)}
        >
          {focused ? "Grid" : "⤢"}
        </button>
        {seat === mySeat && !viewer ? <button type="button" className={cd.tileRotate} aria-pressed={rotated180} aria-label="Rotate my camera picture 180°" title="Rotate my camera picture 180°" data-testid="cd-tile-rotate" onClick={onRotate180}>180°</button> : null}
        {/* My own hints go to the strip under the cameras, so they never cover my camera. The provider always stays: no remount. */}
        <StageHintSlot.Provider value={seat === mySeat && !viewer ? hintSlot : null}>{renderSeat(seat)}</StageHintSlot.Provider>
        {tileTag?.(seat)}
      </div>
    );
  };

  return (
    <>
      <main
        ref={stageRef}
        className={fieldOpen ? s.stage : cd.stage}
        id="stage"
        tabIndex={-1}
        aria-label="Duel table"
        data-testid="cd-stage"
        data-cd-layout={fieldOpen ? undefined : layoutMode}
        data-classic-field={fieldOpen || undefined}
        data-field-open={is1v1 && fieldOpen ? "true" : "false"}
        data-field-mounted={is1v1 && fieldMounted ? "true" : undefined}
        data-cd-spotlight={activeSpotlight !== null ? "true" : undefined}
        style={is3Way || is4Way ? { "--cd-others": seatCount - 1, "--cd-hints-h": `${hintsHeight}px` } as CSSProperties : undefined}
      >
        {guidedOverlay ? (
          <div className={cd.guidedSlot} data-testid="cd-guided-overlay">
            {guidedOverlay}
          </div>
        ) : null}

        {stageOverlays}
        {!fieldOpen || hints ? <div ref={setHintsBox} className={cd.stageHints} data-cd-hints="" data-corner={pipPrefs.corner} data-testid="cd-stage-hints">{notices}<div className={cd.watcherSlot} data-cd-watcher-status="" />{/* Hints and prompts can step aside; the notices and the status above them never do. */}<div ref={setHintSlot} className={cd.hintSlot} data-testid="cd-hint-slot">{hints}</div></div> : null}

        {layoutMode === "practice" ? (
          <div className={cd.heroSlot} data-cd-hero={seatIds[0]}>
            <StageHintSlot.Provider value={hintSlot}>{seatIds.map(seat => renderSeat(seat))}</StageHintSlot.Provider>
          </div>
        ) : is1v1 ? (
          // Stable keyed wrappers keep each SeatPanel and live video attached across every layout.
          seatIds.map((seat, index) => { const mode = fieldOpen ? "classic" : layoutMode === "1v1-split" ? "split" : seat === heroSeat1v1 ? "hero" : "pip"; return (
            <StageHintSlot.Provider key={seat} value={mode === "pip" || mode === "hero" ? hintSlot : null}><SelfCamPip
              mode={mode}
              splitIndex={index}
              stageRef={stageRef}
              prefs={pipPrefs}
              onPrefsChange={onPipPrefsChange}
              onSplit={onSplit}
              swapped={swapped}
              onSwap={onSwap ?? (() => setSwapped(prev => !prev))}
              rotated180={rotated180}
              onRotate180={onRotate180}
              isTurn={seat === turnSeat}
              seat={seat}
              label={nameOf(seat)}
              viewer={viewer}
              color={players.find(p => p.seat === seat)?.color}
            >
              {renderSeat(seat)}
            </SelfCamPip></StageHintSlot.Provider>
          ); })
        ) : (
          <>
            {seatIds.map(seat => renderTileWithSpotlight(seat))}
            {is3Way && activeSpotlight === null ? <>
              <aside key="wing-left" className={cd.threeWing} data-cd-slot="wing-left" aria-label="Turn order" data-testid="cd-3way-wing-left">
                <span className={cd.wingTitle}>Turn Order</span>
                <div className={cd.wingTurnList}>
                  {players.map(player => (
                    <div
                      key={player.seat}
                      className={cd.wingTurnRow}
                      data-turn={player.seat === turnSeat ? "true" : undefined}
                    >
                      <span className={cd.lpPipDot} style={{ "--c": player.color } as CSSProperties} />
                      <span>{player.name}</span>
                    </div>
                  ))}
                </div>
              </aside>
              <aside key="wing-right" className={cd.threeWing} data-cd-slot="wing-right" aria-label="Table wing" data-testid="cd-3way-wing-right">
                <span className={cd.wingTitle}>3-Way View</span>
                <span className={cd.wingHelp}>Use ⤢ on a camera to enlarge it.</span>
              </aside>
            </> : null}
          </>
        )}
      </main>

    </>
  );
}
