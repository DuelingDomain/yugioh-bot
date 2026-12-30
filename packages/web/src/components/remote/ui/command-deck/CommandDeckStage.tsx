"use client";

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { Player } from "../chrome";
import { SelfCamPip } from "./SelfCamPip";
import type { PipPrefs } from "./pip-state";
import cd from "./command-deck.module.css";

export type CommandDeckStageProps = {
  seatIds: readonly number[];
  mySeat: number;
  turnSeat: number;
  players: readonly Player[];
  practice: boolean;
  drawerOpen: boolean;
  pipPrefs: PipPrefs;
  onPipPrefsChange: (next: PipPrefs) => void;
  onSplit: () => void;
  rotated180: boolean;
  onRotate180: () => void;
  renderSeat: (seat: number) => ReactNode;
  stageOverlays?: ReactNode;
  guidedOverlay?: ReactNode;
  /** Optional underneath horizontal HoloField tray (only rendered when opt-in is enabled and open). */
  underneathField?: ReactNode;
  onCloseUnderneathField?: () => void;
  stageRef?: React.RefObject<HTMLElement | null>;
};

export function CommandDeckStage({
  seatIds,
  mySeat,
  turnSeat,
  players,
  practice,
  drawerOpen,
  pipPrefs,
  onPipPrefsChange,
  onSplit,
  rotated180,
  onRotate180,
  renderSeat,
  stageOverlays,
  guidedOverlay,
  underneathField,
  onCloseUnderneathField,
  stageRef: externalStageRef,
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
  const [swapped, setSwapped] = useState(false);
  const [spotlightSeat, setSpotlightSeat] = useState<number | null>(null);

  const seatCount = seatIds.length;
  const is1v1 = seatCount === 2 && !practice;
  const is3Way = seatCount === 3;
  const is4Way = seatCount >= 4;

  // Exit spotlight on Escape or if seat count drops to <= 2.
  useEffect(() => {
    if (spotlightSeat === null && !compact) return;
    if (!is3Way && !is4Way) {
      setSpotlightSeat(null);
      return;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setSpotlightSeat(-1);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [spotlightSeat, is3Way, is4Way, compact]);

  const layoutMode = practice || seatCount === 1
    ? "practice"
    : is1v1
      ? (pipPrefs.layout === "split" ? "1v1-split" : "1v1-pip")
      : is3Way
        ? "3-way"
        : "4-way";

  const activeSpotlight = (is3Way || is4Way) && spotlightSeat !== null && seatIds.includes(spotlightSeat)
    ? spotlightSeat
    : (is3Way || is4Way) && compact && spotlightSeat === null ? (seatIds.includes(mySeat) ? mySeat : seatIds[0]) : null;

  const nameOf = (seat: number) => players.find(p => p.seat === seat)?.name ?? `Seat ${seat + 1}`;

  // 1v1 hero vs pip seat selection (opponent is hero by default; self is PiP; Swap flips them).
  const ownSeatIn1v1 = seatIds.includes(mySeat) ? mySeat : seatIds[0] ?? 0;
  const oppSeatIn1v1 = seatIds.find(s => s !== ownSeatIn1v1) ?? seatIds[1] ?? 1;
  const heroSeat1v1 = swapped ? ownSeatIn1v1 : oppSeatIn1v1;
  const pipSeat1v1 = swapped ? oppSeatIn1v1 : ownSeatIn1v1;

  // 3-way ordering: put my seat at bottom center, other two in top row.
  const bottomSeat3 = seatIds.includes(mySeat) ? mySeat : seatIds[2] ?? seatIds[0];
  const topSeats3 = seatIds.filter(s => s !== bottomSeat3);

  const renderTileWithSpotlight = (seat: number) => {
    const focused = activeSpotlight === seat;
    return (
      <div key={seat} className={cd.seatTile} data-cd-tile={seat}>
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
        {renderSeat(seat)}
      </div>
    );
  };

  return (
    <>
      <main
        ref={stageRef}
        className={cd.stage}
        id="stage"
        tabIndex={-1}
        aria-label="Duel table"
        data-testid="cd-stage"
        data-cd-layout={layoutMode}
        data-cd-spotlight={activeSpotlight !== null ? "true" : undefined}
      >
        {guidedOverlay ? (
          <div className={cd.guidedSlot} data-testid="cd-guided-overlay">
            {guidedOverlay}
          </div>
        ) : null}

        {stageOverlays}

        {layoutMode === "practice" ? (
          <div className={cd.heroSlot} data-cd-hero={seatIds[0]}>
            {seatIds.map(seat => renderSeat(seat))}
          </div>
        ) : layoutMode === "1v1-pip" ? (
          <>
            <div className={cd.heroSlot} data-cd-hero={heroSeat1v1}>
              {renderSeat(heroSeat1v1)}
            </div>
            <SelfCamPip
              stageRef={stageRef}
              drawerOpen={drawerOpen}
              prefs={pipPrefs}
              onPrefsChange={onPipPrefsChange}
              onSplit={onSplit}
              swapped={swapped}
              onSwap={() => setSwapped(prev => !prev)}
              rotated180={rotated180}
              onRotate180={onRotate180}
              isTurn={pipSeat1v1 === turnSeat}
              seat={pipSeat1v1}
              label={nameOf(pipSeat1v1)}
            >
              {renderSeat(pipSeat1v1)}
            </SelfCamPip>
          </>
        ) : layoutMode === "1v1-split" ? (
          seatIds.map(seat => (
            <div key={seat} className={cd.seatTile} data-cd-split-seat={seat}>
              {renderSeat(seat)}
            </div>
          ))
        ) : activeSpotlight !== null ? (
          <>
            {renderTileWithSpotlight(activeSpotlight)}
            <div className={cd.spotlightFilmstrip} data-testid="cd-spotlight-strip">
              {seatIds.filter(s => s !== activeSpotlight).map(seat => renderTileWithSpotlight(seat))}
            </div>
          </>
        ) : layoutMode === "3-way" ? (
          <>
            <div className={cd.threeTopRow} data-testid="cd-3way-top">
              {topSeats3.map(seat => renderTileWithSpotlight(seat))}
            </div>
            <div className={cd.threeBottomRow} data-testid="cd-3way-bottom">
              <aside className={cd.threeWing} aria-label="Turn order" data-testid="cd-3way-wing-left">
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
              {renderTileWithSpotlight(bottomSeat3)}
              <aside className={cd.threeWing} aria-label="Table wing" data-testid="cd-3way-wing-right">
                <span className={cd.wingTitle}>3-Way View</span>
                <span className={cd.hudMeta}>Click Spotlight on any seat to enlarge.</span>
              </aside>
            </div>
          </>
        ) : (
          seatIds.map(seat => renderTileWithSpotlight(seat))
        )}
      </main>

      {underneathField ? (
        <section className={cd.holoTray} data-testid="cd-holofield-tray" aria-label="Virtual field">
          <div className={cd.holoTrayHead}>
            <span className={cd.holoTrayTitle}>Virtual Field</span>
            {onCloseUnderneathField ? (
              <button
                type="button"
                className={cd.pipCtrlBtn}
                data-testid="cd-holofield-close"
                onClick={onCloseUnderneathField}
              >
                Hide field
              </button>
            ) : null}
          </div>
          <div className={cd.holoTrayGrid}>{underneathField}</div>
        </section>
      ) : null}
    </>
  );
}
