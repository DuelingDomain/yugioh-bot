"use client";

import { createContext, useContext, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { fieldMatPoint, hasExtraMonsterZones, type FieldCalibration, type FieldFormat } from "@yugidraft/vision";
import { remoteProxyOnField } from "@yugidraft/shared/remote";
import { fieldGridCells, useZoneGrid } from "@/lib/remote/zone-grid";
import { turnCalibration, turnPoint } from "@/lib/remote/feed-rotation";
import type { TapSpot } from "@/lib/remote/tap-memory";
import { CARD_FILL, ProxyOverlay, ZONE_OF, type ProxySource } from "./proxy-overlay";
import { cardCode, cardName, cellsFor, type TwinCard } from "./model";
import { statsOf, type CardStats } from "./card-stats";
import { DoubtMark, identityDoubt, unsureClass } from "./card-identity";
import { useVideoHub } from "./video-hub";
import { isFresh, markLabel, useLiveMarks } from "./chain-marks";
import { cardMarks, MarkList, type CardMark } from "./card-marks";
import t from "./stats-tokens.module.css";

/** The cards of every seat and the card facts, for the labels drawn on camera feeds. The table and the spectator screen provide it. */
type Source = ProxySource & { /** Where this browser tapped a card on a camera (Tap to identify). */ tapSpot?: (seat: number, ref: string) => TapSpot | undefined };
const Ctx = createContext<Source | null>(null);
export function FeedCardsProvider({ seats, info, ownerName, marks, tapSpot, proxyLayouts, proxy, children }: Source & { children: ReactNode }) {
  const value = useMemo(() => ({ seats, info, ownerName, marks, tapSpot, proxyLayouts, proxy }), [seats, info, ownerName, marks, tapSpot, proxyLayouts, proxy]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

type Point = { x: number; y: number };
type FeedProps = { seat: number; frame: CSSProperties | null; format: FieldFormat; read: () => FieldCalibration | undefined; tap?: boolean; rotated?: boolean };
type ProxyProps = { /** The picture stands still: only the proxies show, since no paper card can. */ frozen?: boolean; /** The picture is shown turned half a way round. */ rotated?: boolean; /** The pointer moved from the picture onto a proxy. */ onProxyEnter?: () => void };
/** A card is 59 by 86; the cell holds one card. Local units: the cell is 1 wide and CARD_RATIO tall. */
const CARD_RATIO = 86 / 59;
/** The card fills this share of the cell width (Attack). In Defense it lies on its side and fits the width of the cell. */
const FILL = CARD_FILL, FIT = .92;

/**
 * Corners of a card lying in a cell, in cell fractions (0..1). Attack: upright. Defense: turned a quarter turn
 * counter-clockwise as the virtual field draws it, so the card's top edge is on the left. `front` is that top edge.
 */
export function cardInCell(defense: boolean): { corners: Point[]; front: [Point, Point] } {
  const hw = FILL / 2, hh = hw * CARD_RATIO;
  const local: Point[] = [{ x: -hw, y: -hh }, { x: hw, y: -hh }, { x: hw, y: hh }, { x: -hw, y: hh }];
  // CSS rotate(-90deg) in screen coordinates (y down): (x, y) -> (y, -x). Then fit the card's long side into the cell width.
  const scale = defense ? Math.min(1, (FIT / 2) / hh) : 1;
  const place = (p: Point): Point => { const q = defense ? { x: p.y, y: -p.x } : p; return { x: .5 + q.x * scale, y: .5 + (q.y * scale) / CARD_RATIO }; };
  const corners = local.map(place);
  return { corners, front: [corners[0], corners[1]] };
}

/** A point of a cell (fractions 0..1) on the picture (0..1), through the calibration's homography. */
const through = (calibration: FieldCalibration, cell: { x: number; y: number; w: number; h: number }, p: Point): Point => fieldMatPoint({ x: cell.x + p.x * cell.w, y: cell.y + p.y * cell.h }, calibration);
const inView = (p: Point) => p.x > .01 && p.x < .99 && p.y > .01 && p.y < .99;

/** The saved calibration of a feed, read again twice a second (a calibration someone else shares arrives over the data channel). */
function useCalibration(read: () => FieldCalibration | undefined, visible: boolean): FieldCalibration | undefined {
  const latest = useRef(read); latest.current = read;
  const [value, setValue] = useState<FieldCalibration | undefined>(() => read());
  useEffect(() => {
    if (!visible) return;
    const refresh = () => { const next = latest.current(); setValue(old => JSON.stringify(old) === JSON.stringify(next) ? old : next); };
    refresh(); const timer = setInterval(refresh, 500); return () => clearInterval(timer);
  }, [visible]);
  return value;
}

type Cell = { x: number; y: number; w: number; h: number };
type Item = { key: string; card: TwinCard; stats: CardStats; cell: Cell };
type Counted = { key: string; card: TwinCard; cell: Cell };
type Marked = { key: string; card: TwinCard; marks: CardMark[]; cell: Cell };

/**
 * Over one camera feed: the ATK / DEF of each face-up monster and each token as a card drawn in its zone. They are placed
 * through the calibration, so they follow the mat's perspective. A token lies turned in Defense. The text is plain HTML,
 * so it reads upright for whoever looks at the feed. The cards the seat controls for another player are in `ProxyOverlay`.
 *
 * `tap`: the seat is in Tap to identify. The camera follows no zones, so the board zone of a card is only a default, not
 * its place on the mat. No label is placed on a zone cell: it goes where this browser tapped the card, or in a list.
 */
export function FeedCards({ frozen, rotated, onProxyEnter, ...props }: FeedProps & ProxyProps) {
  const data = useContext(Ctx), { seat, frame, format, read } = props;
  // Read also without a picture: the grid can arrive while the camera restarts.
  const calibration = useCalibration(read, true);
  return <>{frozen ? null : <><FeedStats {...props} rotated={rotated} /><FeedChain {...props} rotated={rotated} /></>}
    {data ? <ProxyOverlay seat={seat} frame={frame} calibration={calibration} format={format} rotated={rotated} source={data} onEnter={onProxyEnter} /> : null}</>;
}

/**
 * The chain mark on a feed: a short glow and the label "Effect activated · Chain N" where the activated card lies on the
 * mat, then a small "Chain N" badge while the chain is open. A card with no field cell (in hand, or no calibration) shows
 * the label at the top of the feed instead. Plain HTML, so it reads upright for everyone.
 */
function FeedChain({ seat, frame, format, read, tap, rotated }: FeedProps) {
  const data = useContext(Ctx);
  const { live, now } = useLiveMarks(data?.marks);
  const rawCalibration = useCalibration(read, !!frame);
  const calibration = useMemo(() => rawCalibration && rotated ? turnCalibration(rawCalibration) : rawCalibration, [rawCalibration, rotated]);
  const emz = hasExtraMonsterZones(format);
  const cells = useMemo(() => fieldGridCells(format, calibration?.zoneSpacing, calibration?.zones), [format, calibration?.zoneSpacing, calibration?.zones]);
  const twin = data?.seats[seat]?.twin;
  const known = (ref: string) => !!ref && !!data?.seats.some(item => item.twin.some(card => card.ref === ref));
  // A proxy carries its own chain mark, wherever a player put it.
  const mine = live.filter(mark => twin?.some(card => card.ref === mark.ref && !remoteProxyOnField(card, seat)) || (mark.seat === seat && !known(mark.ref)));
  if (!frame || !mine.length || !twin) return null;
  const placed = cellsFor(twin, emz);
  return <div className={t.feedLayer} style={frame} aria-hidden="true" data-testid={`feed-chain-${seat}`}>
    {mine.map(mark => {
      const key = tap ? undefined : (Object.keys(ZONE_OF) as (keyof typeof ZONE_OF)[]).find(zone => placed[zone as keyof typeof placed]?.card?.ref === mark.ref);
      const cell = key ? cells.find(item => item.zone === ZONE_OF[key]) : undefined;
      const defense = key ? placed[key as keyof typeof placed]?.card?.position === "defense" : false;
      const rawTap = tap ? data?.tapSpot?.(seat, mark.ref) : undefined;
      const at = tap ? (rawTap && rotated ? turnPoint(rawTap) : rawTap) : calibration?.orientation && cell ? through(calibration, cell, { x: .5, y: .02 }) : null;
      const fresh = isFresh(mark, now);
      if (at && inView(at)) {
        const corners = cell ? cardInCell(defense).corners.map(p => through(calibration!, cell, p)) : null;
        return <span key={`${mark.ref}:${mark.n}`} data-testid="feed-chain-mark" data-fresh={fresh ? "1" : "0"}>
          {fresh && corners ? <svg viewBox="0 0 1 1" preserveAspectRatio="none"><polygon className={t.chainGlow} points={corners.map(p => `${p.x},${p.y}`).join(" ")} /></svg> : null}
          <span className={`${t.label} ${t.chainTag}`} style={{ left: `${at.x * 100}%`, top: `${at.y * 100}%` }}>{markLabel(mark, now)}</span>
        </span>;
      }
      return <span key={`${mark.ref}:${mark.n}`} className={`${t.label} ${t.chainTag} ${t.chainTop}`} data-testid="feed-chain-mark" data-fresh={fresh ? "1" : "0"}>{markLabel(mark, now)}</span>;
    })}
  </div>;
}

function FeedStats({ seat, frame, format, read, tap, rotated }: FeedProps) {
  const data = useContext(Ctx);
  const rawCalibration = useCalibration(read, !!frame);
  const calibration = useMemo(() => rawCalibration && rotated ? turnCalibration(rawCalibration) : rawCalibration, [rawCalibration, rotated]);
  const emz = hasExtraMonsterZones(format);
  const cells = useMemo(() => fieldGridCells(format, calibration?.zoneSpacing, calibration?.zones), [format, calibration?.zoneSpacing, calibration?.zones]);
  const twin = data?.seats[seat]?.twin;
  const { items, counted, marked } = useMemo<{ items: Item[]; counted: Counted[]; marked: Marked[] }>(() => {
    if (!twin || !data) return { items: [], counted: [], marked: [] };
    const placed = cellsFor(twin, emz);
    const items: Item[] = [], counted: Counted[] = [], marked: Marked[] = [];
    for (const key of Object.keys(ZONE_OF) as (keyof typeof ZONE_OF)[]) {
      const card = placed[key as keyof typeof placed]?.card; const cell = cells.find(item => item.zone === ZONE_OF[key]);
      if (!card || !cell || remoteProxyOnField(card, seat)) continue;
      if (card.counters) counted.push({ key: card.ref, card, cell });
      const target = card.equippedTo ? data.seats[card.equippedTo.seat]?.twin.find(other => other.ref === card.equippedTo!.ref) : undefined;
      const marks = cardMarks(card, data.info(cardCode(card)), { equipTo: target ? cardName(target, data.info(cardCode(target))) : undefined, materials: true });
      if (marks.length) marked.push({ key: card.ref, card, marks, cell });
      const stats = key[0] === "m" || key[0] === "e" ? statsOf(card, data.info(cardCode(card))) : null; if (stats) items.push({ key: card.ref, card, stats, cell });
    }
    return { items, counted, marked };
  }, [twin, data, emz, cells, seat]);
  const counterBadge = (card: TwinCard) => card.counters ? <span key={card.counters} className={t.counterBadge} data-testid="card-counters" data-count={card.counters}>{card.counters}</span> : null;
  if (tap) {
    const tapped: ReactNode[] = [], unplaced: ReactNode[] = [];
    for (const [key, card] of new Map([...counted, ...marked, ...items].map(item => [item.key, item.card]))) {
      const stats = items.find(item => item.key === key)?.stats, marks = marked.find(item => item.key === key)?.marks;
      const values = stats ? `${stats.atk}${stats.def !== undefined ? `/${stats.def}` : ""}` : "";
      const doubt = identityDoubt(card), rawSpot = frame ? data?.tapSpot?.(seat, key) : undefined, spot = rawSpot && rotated ? turnPoint(rawSpot) : rawSpot;
      if (spot) tapped.push(<span key={key} className={t.tapped} style={{ left: `${spot.x * 100}%`, top: `${spot.y * 100}%` }} data-testid="feed-tapped">
        {counterBadge(card)}
        {marks ? <MarkList marks={marks} big /> : null}
        {stats ? <span className={t.label} data-testid="feed-stats"><b className={doubt ? unsureClass : undefined}>{values}{stats.rating ? <em> {stats.rating}</em> : null}</b>{doubt ? <DoubtMark reason={doubt} corner /> : null}</span> : null}
      </span>);
      // Printed ATK / DEF alone is not listed: the card itself shows it.
      else if (card.counters || card.token) unplaced.push(<li key={key}>
        {!card.faceUp ? "Face-down card" : doubt ? <><span className={unsureClass}>{cardName(card, data?.info(cardCode(card)))}</span><DoubtMark reason={doubt} /></> : cardName(card, data?.info(cardCode(card)))}
        {card.token && values ? ` · ${values}` : ""}
        {counterBadge(card)}
      </li>);
    }
    return <>
      {tapped.length ? <div className={t.feedLayer} style={frame!} aria-hidden="true" data-testid={`feed-cards-${seat}`}>{tapped}</div> : null}
      {unplaced.length ? <ul className={t.proxyFallback} aria-label="Cards with no place on this camera" data-testid="feed-unplaced">{unplaced}</ul> : null}
    </>;
  }
  if (!frame || !calibration?.orientation || !(items.length || counted.length || marked.length)) return null;
  const tokens = items.filter(item => item.card.token);
  return <div className={t.feedLayer} style={frame} aria-hidden="true" data-testid={`feed-cards-${seat}`}>
    <svg viewBox="0 0 1 1" preserveAspectRatio="none">
      {tokens.map(({ key, card, cell }) => {
        const shape = cardInCell(card.position === "defense");
        const pts = shape.corners.map(p => through(calibration, cell, p));
        const [a, b] = shape.front.map(p => through(calibration, cell, p));
        return <g key={key} data-testid="feed-token" data-position={card.position === "defense" ? "defense" : "attack"}>
          <polygon className={t.tokenFill} points={pts.map(p => `${p.x},${p.y}`).join(" ")} />
          <line className={t.tokenFront} x1={a.x} y1={a.y} x2={b.x} y2={b.y} />
        </g>;
      })}
    </svg>
    {counted.map(({ key, card, cell }) => {
      const at = through(calibration, cell, { x: .88, y: .14 });
      if (!inView(at)) return null;
      return <span key={`${key}-counters-${card.counters}`} className={`${t.label} ${t.counterBadge}`} style={{ left: `${at.x * 100}%`, top: `${at.y * 100}%` }} data-testid="card-counters" data-count={card.counters}>{card.counters}</span>;
    })}
    {marked.map(({ key, marks, cell }) => {
      // Top-left of the card, clear of the counter badge (top right) and of the ATK / DEF label (bottom).
      const at = through(calibration, cell, { x: .3, y: .14 });
      if (!inView(at)) return null;
      return <span key={`${key}-marks`} className={t.markAt} style={{ left: `${at.x * 100}%`, top: `${at.y * 100}%` }}><MarkList marks={marks} big /></span>;
    })}
    {items.map(({ key, card, stats, cell }) => {
      // A token's label sits at the middle of its card; a real card keeps its picture clear, so its label goes near the lower edge.
      const at = through(calibration, cell, card.token ? { x: .5, y: .5 } : { x: .5, y: .86 });
      if (!inView(at)) return null;
      const doubt = identityDoubt(card);
      return <span key={key} className={t.label} style={{ left: `${at.x * 100}%`, top: `${at.y * 100}%` }} data-testid={card.token ? "feed-token-label" : "feed-stats"}>
        {card.token ? <small>{cardName(card)}</small> : null}
        <b className={doubt ? unsureClass : undefined}>{stats.atk}{stats.def !== undefined ? `/${stats.def}` : ""}{stats.rating ? <em> {stats.rating}</em> : null}</b>{doubt ? <DoubtMark reason={doubt} corner /> : null}
      </span>;
    })}
  </div>;
}

/** The overlay of a player's own table feed or another player's feed: the calibration is the shared one or the one the owner sends. */
export function HubFeedCards({ seat, frame, tap, ...proxy }: { seat: number; frame: CSSProperties | null; tap?: boolean } & ProxyProps) {
  const grid = useZoneGrid(), hub = useVideoHub();
  const own = grid.ownSeat === seat;
  const read = () => own ? (grid.placed ? grid.calibration : undefined) : hub.trackedCalibration?.(seat);
  return <FeedCards seat={seat} frame={frame} format={grid.format} read={read} tap={tap} {...proxy} />;
}
