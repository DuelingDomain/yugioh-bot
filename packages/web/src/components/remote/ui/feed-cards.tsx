"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { fieldMatPoint, hasExtraMonsterZones, type FieldCalibration, type FieldFormat } from "@yugidraft/vision";
import { remoteProxyOnField } from "@yugidraft/shared/remote";
import { fieldGridCells, useZoneGrid } from "@/lib/remote/zone-grid";
import { turnPoint } from "@/lib/remote/feed-rotation";
import type { TapSpot } from "@/lib/remote/tap-memory";
import { CARD_FILL, ProxyOverlay, ZONE_OF, type ProxySource } from "./proxy-overlay";
import { cardCode, cardName, cellsFor, type TwinCard } from "./model";
import { statsOf, type CardStats } from "./card-stats";
import { DoubtMark, identityDoubt, unsureClass } from "./card-identity";
import { useVideoHub } from "./video-hub";
import { isFresh, markLabel, useLiveMarks } from "./chain-marks";
import { cardMarks, MarkList, type CardMark } from "./card-marks";
import { cardAnchors } from "./card-anchor";
import t from "./stats-tokens.module.css";

/** The cards of every seat and the card facts, for the labels drawn on camera feeds. The table and the spectator screen provide it. */
type Source = ProxySource & { /** Where this browser tapped a card on a camera (Tap to identify). */ tapSpot?: (seat: number, ref: string) => TapSpot | undefined };
const Ctx = createContext<Source | null>(null);
export function FeedCardsProvider({ seats, info, ownerName, marks, tapSpot, proxyLayouts, proxy, children }: Source & { children: ReactNode }) {
  const value = useMemo(() => ({ seats, info, ownerName, marks, tapSpot, proxyLayouts, proxy }), [seats, info, ownerName, marks, tapSpot, proxyLayouts, proxy]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

type Point = { x: number; y: number };
type Outline = { ref: string; quad: readonly Point[] };
type FeedProps = {
  seat: number; frame: CSSProperties | null; format: FieldFormat; tap?: boolean; rotated?: boolean;
  read: () => FieldCalibration | undefined;
  /** Local outlines already update via useZoneGrid. Peer outlines come from the field track cache. */
  tracks?: readonly Outline[];
  readTracks?: () => readonly Outline[];
  subscribe?: (refresh: () => void) => () => void;
};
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

/** Watch peer snapshots immediately and check for silent cache expiry on the calibration timer. */
function usePicture({ read, readTracks, subscribe }: FeedProps) {
  const latest = useRef({ read, readTracks }); latest.current = { read, readTracks };
  const snapshot = () => ({ calibration: latest.current.read(), tracks: latest.current.readTracks?.() ?? [] });
  const [picture, setPicture] = useState(snapshot);
  useEffect(() => {
    const refresh = () => {
      const next = snapshot();
      setPicture(old => JSON.stringify(old) === JSON.stringify(next) ? old : next);
    };
    refresh();
    const unsubscribe = subscribe?.(refresh);
    const timer = setInterval(refresh, 500);
    return () => { clearInterval(timer); unsubscribe?.(); };
  }, [subscribe]);
  return picture;
}

type Anchor = NonNullable<ReturnType<typeof cardAnchors>> & { corners: readonly Point[] };
type LabelProps = Pick<FeedProps, "seat" | "frame" | "tap" | "rotated"> & { anchors: Map<string, Anchor>; cards: TwinCard[] };
const position = ({ x, y }: Point) => ({ left: `${x * 100}%`, top: `${y * 100}%` });

/** Measure the actual badges in this picture, including compact PiP. Keep the opposite edge free as a fallback. */
function fitLabels(layer: HTMLElement, anchors: Map<string, Anchor>) {
  const w = layer.clientWidth, h = layer.clientHeight;
  if (!w || !h) return;
  const labels = Array.from(layer.querySelectorAll<HTMLElement>(":scope > span"), node => ({
    node, x: node.offsetLeft, y: node.offsetTop, width: node.offsetWidth, height: node.offsetHeight,
  }));
  const occupied: { x: number; y: number; width: number; height: number }[] = [];
  for (const { node, x, y, width, height } of labels) {
    const anchor = anchors.get(node.dataset.statsRef ?? "");
    const fit = (point: Point) => ({
      x: Math.max(width / 2, Math.min(w - width / 2, point.x)),
      y: Math.max(height / 2, Math.min(h - height / 2, point.y)),
    });
    const overlaps = (p: Point) => occupied.some(b => Math.abs(b.x - p.x) < (width + b.width) / 2 + 1 && Math.abs(b.y - p.y) < (height + b.height) / 2 + 1);
    let at = fit({ x, y });
    if (anchor && (y + height / 2 > h || overlaps(at))) {
      const above = fit({ x: anchor.top.x * w, y: anchor.top.y * h });
      if (!overlaps(above)) at = above;
    }
    occupied.push({ ...at, width, height });
    node.style.translate = `${Math.round(at.x - x)}px ${Math.round(at.y - y)}px`;
  }
}

/**
 * Paper cards follow the live outline for that seat and ref. Tokens and untracked board cards use the
 * projected card corners in their calibrated cell. A token lies turned in Defense. The text is plain HTML,
 * so it reads upright for whoever looks at the feed. The cards the seat controls for another player are in `ProxyOverlay`.
 *
 * `tap`: the seat is in Tap to identify. The camera follows no zones, so the board zone of a card is only a default, not
 * its place on the mat. No label is placed on a zone cell: it goes where this browser tapped the card, or in a list.
 */
export function FeedCards({ frozen, rotated, onProxyEnter, ...props }: FeedProps & ProxyProps) {
  const data = useContext(Ctx), { seat, frame, format, tap } = props;
  const picture = usePicture(props);
  const { calibration } = picture;
  const tracks = props.tracks ?? picture.tracks;
  const twin = data?.seats[seat]?.twin;
  const seen = useRef(new Set<string>());
  // Once a paper card was tracked, losing it must not leave a phantom label at its board slot.
  useEffect(() => {
    const active = new Set(twin?.map(card => card.ref));
    for (const ref of seen.current) if (!active.has(ref)) seen.current.delete(ref);
    for (const track of tracks) if (active.has(track.ref)) seen.current.add(track.ref);
  }, [tracks, twin]);
  const anchors = new Map<string, Anchor>();
  const cards: TwinCard[] = [];
  if (twin && !frozen) {
    const cells = fieldGridCells(format, calibration?.zoneSpacing, calibration?.zones);
    const placed = cellsFor(twin, hasExtraMonsterZones(format));
    for (const key of Object.keys(ZONE_OF) as (keyof typeof ZONE_OF)[]) {
      const card = placed[key].card;
      if (!card || remoteProxyOnField(card, seat)) continue;
      cards.push(card);
      if (tap || !frame) continue;
      const cell = cells.find(item => item.zone === ZONE_OF[key]);
      let raw = card.token ? undefined : tracks.find(track => track.ref === card.ref)?.quad;
      if (!raw && calibration?.orientation && cell && (card.token || !seen.current.has(card.ref))) {
        raw = cardInCell(card.position === "defense").corners.map(p => through(calibration, cell, p));
      }
      if (!raw) continue;
      const corners = rotated ? raw.map(turnPoint) : raw;
      const anchor = cardAnchors(corners);
      if (anchor) anchors.set(card.ref, { ...anchor, corners });
    }
  }
  const labels = { seat, frame, tap, rotated, anchors, cards };
  return <>{frozen ? null : <><FeedStats {...labels} /><FeedChain {...labels} /></>}
    {data ? <ProxyOverlay seat={seat} frame={frame} calibration={calibration} format={format} rotated={rotated} source={data} onEnter={onProxyEnter} /> : null}</>;
}

/**
 * The chain mark on a feed: a short glow and the label "Effect activated · Chain N" where the activated card lies on the
 * mat, then a small "Chain N" badge while the chain is open. A card with no field cell (in hand, or no calibration) shows
 * the label at the top of the feed instead. Plain HTML, so it reads upright for everyone.
 */
function FeedChain({ seat, frame, anchors, tap, rotated }: LabelProps) {
  const data = useContext(Ctx);
  const { live, now } = useLiveMarks(data?.marks);
  const twin = data?.seats[seat]?.twin;
  const known = (ref: string) => !!ref && !!data?.seats.some(item => item.twin.some(card => card.ref === ref));
  // A proxy carries its own chain mark, wherever a player put it.
  const mine = live.filter(mark => twin?.some(card => card.ref === mark.ref && !remoteProxyOnField(card, seat)) || (mark.seat === seat && !known(mark.ref)));
  if (!frame || !mine.length || !twin) return null;
  return <div className={t.feedLayer} style={frame} aria-hidden="true" data-testid={`feed-chain-${seat}`}>
    {mine.map(mark => {
      const anchor = anchors.get(mark.ref), corners = anchor?.corners;
      const rawTap = tap ? data?.tapSpot?.(seat, mark.ref) : undefined;
      const at = rawTap ? (rotated ? turnPoint(rawTap) : rawTap) : anchor?.top;
      const fresh = isFresh(mark, now);
      if (at) {
        return <span key={`${mark.ref}:${mark.n}`} data-testid="feed-chain-mark" data-fresh={fresh ? "1" : "0"}>
          {fresh && corners ? <svg viewBox="0 0 1 1" preserveAspectRatio="none"><polygon className={t.chainGlow} points={corners.map(p => `${p.x},${p.y}`).join(" ")} /></svg> : null}
          <span className={`${t.label} ${t.chainTag}`} style={{ ...position(at),
            transform: `translate(clamp(${-at.x * 100}cqw, -50%, calc(${(1 - at.x) * 100}cqw - 100%)), max(${-at.y * 100}cqh, -100%))`,
          }}>{markLabel(mark, now)}</span>
        </span>;
      }
      return <span key={`${mark.ref}:${mark.n}`} className={`${t.label} ${t.chainTag} ${t.chainTop}`} data-testid="feed-chain-mark" data-fresh={fresh ? "1" : "0"}>{markLabel(mark, now)}</span>;
    })}
  </div>;
}

function FeedStats({ seat, frame, cards, anchors, tap, rotated }: LabelProps) {
  const data = useContext(Ctx);
  const layer = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (layer.current) fitLabels(layer.current, anchors); }, [anchors]);
  if (!data) return null;
  const items: { key: string; card: TwinCard; stats: CardStats }[] = [];
  const counted: { key: string; card: TwinCard }[] = [];
  const marked: { key: string; card: TwinCard; marks: CardMark[] }[] = [];
  for (const card of cards) {
    const key = card.ref, info = data.info(cardCode(card));
    if (card.counters) counted.push({ key, card });
    const target = card.equippedTo ? data.seats[card.equippedTo.seat]?.twin.find(other => other.ref === card.equippedTo!.ref) : undefined;
    const marks = cardMarks(card, info, { equipTo: target ? cardName(target, data.info(cardCode(target))) : undefined, materials: true });
    if (marks.length) marked.push({ key, card, marks });
    const stats = statsOf(card, info);
    if (stats) items.push({ key, card, stats });
  }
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
  if (!frame || !anchors.size || !(items.length || counted.length || marked.length)) return null;
  const tokens = items.filter(item => item.card.token);
  return <div ref={layer} className={t.feedLayer} style={frame} aria-hidden="true" data-testid={`feed-cards-${seat}`}>
    <svg viewBox="0 0 1 1" preserveAspectRatio="none">
      {tokens.map(({ key, card }) => {
        const pts = anchors.get(key)?.corners;
        if (!pts) return null;
        const [a, b] = pts;
        return <g key={key} data-testid="feed-token" data-position={card.position === "defense" ? "defense" : "attack"}>
          <polygon className={t.tokenFill} points={pts.map(p => `${p.x},${p.y}`).join(" ")} />
          <line className={t.tokenFront} x1={a.x} y1={a.y} x2={b.x} y2={b.y} />
        </g>;
      })}
    </svg>
    {counted.map(({ key, card }) => {
      const at = anchors.get(key)?.counter;
      return at && <span key={`${key}-counters-${card.counters}`} className={`${t.label} ${t.counterBadge}`} style={position(at)} data-testid="card-counters" data-count={card.counters}>{card.counters}</span>;
    })}
    {marked.map(({ key, marks }) => {
      const at = anchors.get(key)?.marks;
      return at && <span key={`${key}-marks`} className={t.markAt} style={position(at)}><MarkList marks={marks} big /></span>;
    })}
    {items.map(({ key, card, stats }) => {
      const anchor = anchors.get(key);
      if (!anchor) return null;
      const doubt = identityDoubt(card);
      return <span key={key} className={t.label} style={{ ...position(anchor.bottom), fontSize: `clamp(8px, ${anchor.width * 15}cqw, 10.5px)` }} data-stats-ref={key} data-testid={card.token ? "feed-token-label" : "feed-stats"}>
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
  const tracks = own ? grid.tracks.map(({ id, quad }) => ({ ref: id, quad })) : undefined;
  const readTracks = own ? undefined : () => [...(hub.trackedCards?.(seat) ?? []), ...(hub.trackedBacks?.(seat) ?? [])];
  return <FeedCards seat={seat} frame={frame} format={grid.format} read={read} tap={tap} tracks={tracks}
    readTracks={readTracks} subscribe={own ? undefined : hub.subscribeFieldBacks} {...proxy} />;
}
