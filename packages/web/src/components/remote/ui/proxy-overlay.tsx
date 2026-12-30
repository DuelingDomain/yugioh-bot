"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type SyntheticEvent } from "react";
import { hasExtraMonsterZones, type FieldCalibration, type FieldFormat, type FieldZone } from "@yugidraft/vision";
import { REMOTE_PROXY_SCALE, remoteProxyLayoutOf, remoteProxyOnField, type RemoteProxyLayout } from "@yugidraft/shared/remote";
import { fieldZoneLabel } from "@/lib/remote/field-legality";
import { fieldGridCells, projectCell } from "@/lib/remote/zone-grid";
import { cardArt, type CardInfo } from "./catalog";
import { cardMarks, MarkList } from "./card-marks";
import { statsOf, statsText } from "./card-stats";
import { isFresh, markLabel, useLiveMarks, type ChainMark } from "./chain-marks";
import { Icon, type IconName } from "./icons";
import { cardCode, cardName, cellsFor, type TwinCard, type ZoneKey } from "./model";
import type { Rect } from "./popup";
import type { QuickMove } from "./quick-moves";
import c from "./proxy-overlay.module.css";

/** What the table does for a proxy. Without it (the spectator screen) the proxies show at their synced places, read-only. */
export type ProxyActions = {
  /** This player may move, resize and use the toolbar of this proxy (its controller or its owner). */
  can: (seat: number, card: TwinCard) => boolean;
  open: (seat: number, card: TwinCard, anchor: Rect) => void;
  menu: (seat: number, card: TwinCard, anchor: Rect) => void;
  /** The pointer is over this proxy (null: it left). */
  hover?: (seat: number, card: TwinCard | null) => void;
  /** Saves where the proxy is drawn. Resolves to a falsy value when it was not saved. */
  layout: (seat: number, card: TwinCard, layout: RemoteProxyLayout | null) => Promise<unknown>;
  /** The shared card moves; the toolbar shows position, return and remove. */
  moves: (seat: number, card: TwinCard) => QuickMove[];
  canDrop: (seat: number, card: TwinCard, key: ZoneKey) => boolean;
  /** A real move to another zone, which also puts the proxy back on its zone. Resolves to false when it did not happen. */
  drop: (seat: number, card: TwinCard, key: ZoneKey) => Promise<boolean>;
};
export type ProxySource = {
  seats: readonly { twin: readonly TwinCard[] }[]; info: (id: number | undefined) => CardInfo | undefined;
  ownerName?: (seat: number) => string; marks?: readonly ChainMark[];
  proxyLayouts?: Readonly<Record<string, RemoteProxyLayout>>; proxy?: ProxyActions;
};

type Point = { x: number; y: number };
/** The centre of a proxy as this viewer sees it (0..1 of the picture), and its size. `free`: not on its zone. */
type View = Point & { scale: number; free: boolean };
type Draft = { ref: string; view: View; over?: ZoneKey; targets?: Target[] };
type Held = { token: number; view: View; layout: RemoteProxyLayout | null; key?: ZoneKey };
type Target = { key: ZoneKey; quad: Point[]; own: boolean };
type Gesture = { id: number; kind: "move" | "size"; card: TwinCard; key?: ZoneKey; x: number; y: number; box: { left: number; top: number; width: number; height: number }; from: View; moved: boolean; draft?: Draft };

/** The board cells and their names on the mat, in reading order. */
export const ZONE_OF: Partial<Record<ZoneKey, FieldZone>> = { m1: "M1", m2: "M2", m3: "M3", m4: "M4", m5: "M5", e1: "EMZ1", e2: "EMZ2", s1: "S1", s2: "S2", s3: "S3", s4: "S4", s5: "S5", f: "FIELD" };
const KEYS = Object.keys(ZONE_OF) as ZoneKey[];
/** A card fills this share of its cell's width. */
export const CARD_FILL = .84;
/** Card height over card width. */
const TALL = 86 / 59;
/** Card width without a zone grid, as a share of the picture; the smallest readable width in pixels. */
const LOOSE = .085, MIN_PX = 40;
const DRAG_PX = 6, KEY_MS = 400, SETTLE_MS = 1500;
/** Used until the picture is measured. */
const NOMINAL = { width: 960, height: 540 };

const clamp = (n: number, low: number, high: number) => low > high ? .5 : Math.min(high, Math.max(low, n));
const clampScale = (n: number) => Math.round(clamp(n, REMOTE_PROXY_SCALE.min, REMOTE_PROXY_SCALE.max) * 100) / 100;
const round = (n: number) => Math.round(n * 10000) / 10000;
const sameLayout = (a: RemoteProxyLayout | null | undefined, b: RemoteProxyLayout | null | undefined) => a?.x === b?.x && a?.y === b?.y && (a?.scale ?? 1) === (b?.scale ?? 1);
const inside = (p: Point, quad: readonly Point[]) => quad.reduce((odd, a, i) => {
  const b = quad[(i + 3) % 4];
  return (a.y > p.y) !== (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x ? !odd : odd;
}, false);
const stop = (event: SyntheticEvent) => event.stopPropagation();
const rectOf = (el: Element): Rect => { const { left, top, right, bottom } = el.getBoundingClientRect(); return { left, top, right, bottom }; };

/** The cells of the same row as `key`: Main and Extra Monster Zones together, the Spell & Trap row, or the Field Zone alone. */
export function sameRow(key: ZoneKey, extraZones: boolean): ZoneKey[] {
  const monster = /^[me]\d/.test(key);
  return KEYS.filter(k => monster ? k[0] === "m" || extraZones && k[0] === "e" : k[0] === key[0]);
}

const TOOLS: { id: QuickMove["id"]; icon: IconName; label?: string }[] = [{ id: "position", icon: "turn", label: "Rotate 90° (ATK/DEF)" }, { id: "return", icon: "swap" }, { id: "remove", icon: "trash" }];

/**
 * The proxies on one camera picture: cards this seat controls for another player. No paper card shows them, so they are drawn
 * as upright cards over the picture. The controller and the owner drag, resize and use them; both players see the same place.
 * Only a drop on another free zone of the same row is a game move. Everything else changes the drawing alone (`twin.layout`).
 */
export function ProxyOverlay({ seat, frame, calibration, format, rotated = false, source, onEnter }: {
  seat: number; /** The box of the picture in the feed; null: the whole feed area. */ frame: CSSProperties | null;
  calibration: FieldCalibration | undefined; format: FieldFormat; /** The picture is shown turned half a way round. The cards stay upright. */ rotated?: boolean;
  source: ProxySource; /** The pointer moved from the picture onto a proxy. */ onEnter?: () => void;
}) {
  const { seats, info, proxyLayouts, proxy } = source;
  const twin = seats[seat]?.twin;
  const emz = hasExtraMonsterZones(format);
  const [layer, setLayer] = useState<HTMLDivElement | null>(null);
  const [size, setSize] = useState(NOMINAL);
  useLayoutEffect(() => {
    if (!layer) return;
    const measure = () => { const { width, height } = layer.getBoundingClientRect(); if (width && height) setSize(old => old.width === width && old.height === height ? old : { width, height }); };
    measure(); if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(measure); watch.observe(layer); return () => watch.disconnect();
  }, [layer]);

  const [draft, setDraft] = useState<Draft | null>(null);
  const [held, setHeld] = useState<Record<string, Held>>({});
  const [broken, setBroken] = useState<ReadonlySet<number>>(() => new Set());
  const gesture = useRef<Gesture | null>(null), dragged = useRef(false), token = useRef(0);
  const keys = useRef<{ card: TwinCard; view: View; timer: ReturnType<typeof setTimeout> } | null>(null);
  const { live: chain, now } = useLiveMarks(source.marks);

  const cards = useMemo(() => {
    const proxies = (twin ?? []).filter(card => remoteProxyOnField(card, seat)); if (!proxies.length) return [];
    const placed = cellsFor(twin!, emz);
    return proxies.map(card => ({ card, key: KEYS.find(key => placed[key].card?.ref === card.ref) }))
      .sort((a, b) => (a.key ? KEYS.indexOf(a.key) : 99) - (b.key ? KEYS.indexOf(b.key) : 99));
  }, [twin, seat, emz]);
  /** Every zone cell on the picture as this viewer sees it, with the width of a card in it. */
  const zones = useMemo(() => {
    const map = new Map<ZoneKey, { quad: Point[]; center: Point; width: number }>();
    if (!calibration?.orientation) return map;
    const cells = fieldGridCells(format, calibration);
    const view = (p: Point) => rotated ? { x: 1 - p.x, y: 1 - p.y } : p;
    for (const key of KEYS) {
      const cell = cells.find(item => item.zone === ZONE_OF[key]); if (!cell) continue;
      const { corners, center } = projectCell(cell, calibration); if (![...corners, center].every(p => Number.isFinite(p.x) && Number.isFinite(p.y))) continue;
      // The cell's own width: the middle of its left edge to the middle of its right edge, in picture widths. A sideways camera shows it upright.
      const [a, b, d, e] = corners, dx = (b.x + d.x - a.x - e.x) / 2, dy = (b.y + d.y - a.y - e.y) / 2 * size.height / size.width;
      map.set(key, { quad: corners.map(view), center: view(center), width: Math.hypot(dx, dy) * CARD_FILL });
    }
    return map;
  }, [calibration, format, rotated, size]);

  /** The proxy's box in shares of the picture. In Defense the card lies on its side. */
  const extent = (card: TwinCard, key: ZoneKey | undefined, scale: number) => {
    const w = Math.max(MIN_PX / size.width, (key && zones.get(key)?.width || LOOSE) * scale), tall = w * TALL, share = size.width / size.height;
    return card.position === "defense" ? { w: tall, h: w * share } : { w, h: tall * share };
  };
  const keep = (card: TwinCard, key: ZoneKey | undefined, view: View): View => {
    const { w, h } = extent(card, key, view.scale);
    return { ...view, x: clamp(view.x, w / 2, 1 - w / 2), y: clamp(view.y, h / 2, 1 - h / 2) };
  };
  const syncedOf = (card: TwinCard) => remoteProxyLayoutOf({ proxyLayouts: proxyLayouts as Record<string, RemoteProxyLayout> | undefined }, seat, card.ref);
  /** Where a proxy sits with this layout: its free place, its zone, or a row in the lower part of the picture (clear of the feed's bars). */
  const viewOf = (card: TwinCard, key: ZoneKey | undefined, layout: RemoteProxyLayout | null | undefined): View => {
    const scale = layout?.scale ?? 1;
    if (layout?.x !== undefined && layout.y !== undefined) return { x: rotated ? 1 - layout.x : layout.x, y: rotated ? 1 - layout.y : layout.y, scale, free: true };
    const at = key && zones.get(key)?.center; if (at) return { ...at, scale, free: false };
    const loose = cards.filter(item => !(item.key && zones.has(item.key))), index = loose.findIndex(item => item.card.ref === card.ref);
    const step = Math.min(Math.max(LOOSE, MIN_PX / size.width) * TALL * 1.08, .94 / loose.length);
    return { x: .5 + (index - (loose.length - 1) / 2) * step, y: .7, scale, free: false };
  };
  const matches = (hold: Held, card: TwinCard, key: ZoneKey | undefined) => hold.key ? key === hold.key && syncedOf(card)?.x === undefined : sameLayout(hold.layout, syncedOf(card));
  const shown = (card: TwinCard, key: ZoneKey | undefined): View => {
    const hold = held[card.ref];
    return keep(card, key, draft?.ref === card.ref ? draft.view : hold && !matches(hold, card, key) ? hold.view : viewOf(card, key, syncedOf(card)));
  };

  // A held place ends when the room shows it, so a later change by the other player is seen.
  useEffect(() => {
    const done = Object.keys(held).filter(ref => { const item = cards.find(entry => entry.card.ref === ref); return !item || matches(held[ref], item.card, item.key); });
    if (done.length) setHeld(old => Object.fromEntries(Object.entries(old).filter(([ref]) => !done.includes(ref))));
  });

  /** Keep the new place on this screen until the room has it; a failed send lets go at once. */
  const hold = (card: TwinCard, view: View, layout: RemoteProxyLayout | null, send: () => Promise<unknown>, key?: ZoneKey) => {
    const mine = ++token.current;
    setHeld(old => ({ ...old, [card.ref]: { token: mine, view, layout, key } }));
    const release = () => setHeld(old => { if (old[card.ref]?.token !== mine) return old; const { [card.ref]: _, ...rest } = old; return rest; });
    void send().then(ok => { if (ok) setTimeout(release, SETTLE_MS); else release(); }, release);
  };
  const save = (card: TwinCard, view: View) => {
    if (!proxy) return;
    const scale = view.scale === 1 ? {} : { scale: view.scale };
    const layout: RemoteProxyLayout | null = view.free ? { x: round(rotated ? 1 - view.x : view.x), y: round(rotated ? 1 - view.y : view.y), ...scale } : view.scale === 1 ? null : scale;
    // The place may equal the saved one while an older send is still on its way: then it must be sent as well.
    if (sameLayout(layout, syncedOf(card)) && !held[card.ref]) return;
    hold(card, view, layout, () => proxy.layout(seat, card, layout));
  };

  // ---- Keyboard: one save after the last key ----
  const flush = useRef<() => void>(() => undefined);
  flush.current = () => {
    const last = keys.current; if (!last) return;
    clearTimeout(last.timer); keys.current = null; setDraft(null);
    if (cards.some(item => item.card.ref === last.card.ref)) save(last.card, last.view);
  };
  useEffect(() => () => { if (keys.current) clearTimeout(keys.current.timer); }, []);
  const onKey = (event: ReactKeyboardEvent<HTMLElement>, card: TwinCard, key: ZoneKey | undefined, can: boolean) => {
    // The feed uses Tab to go through the cards of a frozen frame. Here it goes to the toolbar.
    if (event.key === "Tab") { event.stopPropagation(); return; }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); event.stopPropagation(); proxy?.open(seat, card, rectOf(event.currentTarget)); return; }
    if (event.key === "Escape" && gesture.current) { event.preventDefault(); event.stopPropagation(); dragged.current = true; endGesture(); return; }
    if (!can || gesture.current) return;
    const step = event.shiftKey ? .05 : .01;
    const move = ({ ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] } as Record<string, [number, number]>)[event.key];
    const grow = event.key === "+" || event.key === "=" ? .05 : event.key === "-" || event.key === "_" ? -.05 : 0;
    if (!move && !grow) return;
    event.preventDefault(); event.stopPropagation();
    if (keys.current && keys.current.card.ref !== card.ref) flush.current();
    const from = keys.current?.view ?? shown(card, key);
    const view = keep(card, key, move ? { ...from, x: from.x + move[0], y: from.y + move[1], free: true } : { ...from, scale: clampScale(from.scale + grow) });
    if (keys.current) clearTimeout(keys.current.timer);
    keys.current = { card, view, timer: setTimeout(() => flush.current(), KEY_MS) };
    setDraft({ ref: card.ref, view });
  };

  // ---- Pointer ----
  const endGesture = () => { gesture.current = null; setDraft(null); };
  const onDown = (event: ReactPointerEvent<HTMLElement>, kind: Gesture["kind"], card: TwinCard, key: ZoneKey | undefined, can: boolean) => {
    event.stopPropagation();
    if (event.button !== 0 || !event.isPrimary || gesture.current) return;
    dragged.current = false;
    if (!can || !layer) return;
    flush.current();
    try { event.currentTarget.setPointerCapture?.(event.pointerId); } catch { /* the pointer is already up */ }
    const rect = layer.getBoundingClientRect();
    gesture.current = { id: event.pointerId, kind, card, key, x: event.clientX, y: event.clientY, from: shown(card, key), moved: false, box: { left: rect.left, top: rect.top, width: rect.width || size.width, height: rect.height || size.height } };
  };
  const targetsOf = (card: TwinCard, key: ZoneKey | undefined): Target[] => key && proxy ? sameRow(key, emz).flatMap(target => {
    const quad = zones.get(target)?.quad;
    return quad && (target === key || proxy.canDrop(seat, card, target)) ? [{ key: target, quad, own: target === key }] : [];
  }) : [];
  const onMove = (event: ReactPointerEvent<HTMLElement>) => {
    event.stopPropagation();
    const g = gesture.current; if (!g || g.id !== event.pointerId) return;
    const dx = event.clientX - g.x, dy = event.clientY - g.y;
    if (!g.moved && Math.hypot(dx, dy) < DRAG_PX) return;
    const first = !g.moved; g.moved = true; dragged.current = true;
    if (g.kind === "size") {
      // The centre stays in place: the size follows the pointer's distance from it.
      const cx = g.box.left + g.from.x * g.box.width, cy = g.box.top + g.from.y * g.box.height;
      const ratio = Math.hypot(event.clientX - cx, event.clientY - cy) / Math.max(1, Math.hypot(g.x - cx, g.y - cy));
      g.draft = { ref: g.card.ref, view: keep(g.card, g.key, { ...g.from, scale: clampScale(g.from.scale * ratio) }) };
    } else {
      const at = { x: g.from.x + dx / g.box.width, y: g.from.y + dy / g.box.height };
      const targets = first ? targetsOf(g.card, g.key) : g.draft?.targets ?? [];
      g.draft = { ref: g.card.ref, targets, over: targets.find(target => inside(at, target.quad))?.key, view: keep(g.card, g.key, { ...at, scale: g.from.scale, free: true }) };
    }
    setDraft(g.draft);
  };
  const onUp = (event: ReactPointerEvent<HTMLElement>) => {
    event.stopPropagation();
    const g = gesture.current; if (!g || g.id !== event.pointerId) return;
    endGesture(); if (!g.moved || !g.draft || !proxy) return;
    const { over, view } = g.draft, { card, key } = g;
    if (!over) { save(card, view); return; }
    const home = { ...zones.get(over)!.center, scale: view.scale, free: false };
    if (over === key) save(card, home);
    else hold(card, home, null, () => proxy.drop(seat, card, over), over);
  };
  const onCancel = (event: ReactPointerEvent<HTMLElement>) => { if (gesture.current?.id === event.pointerId) endGesture(); };
  /** After a drag the browser still sends a click. A click with no pointer (a screen reader) has detail 0. */
  const onClick = (event: React.MouseEvent<HTMLElement>, card: TwinCard) => {
    event.stopPropagation();
    if (dragged.current && event.detail > 0) { dragged.current = false; return; }
    proxy?.open(seat, card, rectOf(event.currentTarget));
  };

  if (!cards.length) return null;
  const controlLabel = (card: TwinCard) => card.ownerSeat === undefined ? card.proxy ? "Proxy" : "Controlled" :`Controlled (owned by ${source.ownerName?.(card.ownerSeat) ?? `Seat ${card.ownerSeat + 1}`})`;
  return <div ref={setLayer} className={c.layer} style={frame ?? undefined} data-testid={`proxy-overlay-${seat}`}>
    {draft?.targets?.some(target => !target.own) ? <svg className={c.targets} viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">
      {draft.targets.filter(target => !target.own).map(target => <polygon key={target.key} points={target.quad.map(p => `${p.x},${p.y}`).join(" ")} data-testid="proxy-target" data-target={target.key} data-over={draft.over === target.key ? "1" : undefined} />)}
    </svg> : null}
    {cards.map(({ card, key }) => {
      const code = card.faceUp ? cardCode(card) : undefined, facts = info(cardCode(card)), zone = key ? ZONE_OF[key] : undefined;
      const view = shown(card, key), { w, h } = extent(card, key, view.scale), can = !!proxy?.can(seat, card), layout = syncedOf(card);
      const name = card.faceUp ? cardName(card, facts) : "Face-down card", defense = card.position === "defense", stats = statsOf(card, facts);
      const target = card.equippedTo ? seats[card.equippedTo.seat]?.twin.find(other => other.ref === card.equippedTo!.ref) : undefined;
      const marks = cardMarks(card, facts, { equipTo: target ? cardName(target, info(cardCode(target))) : undefined, materials: true });
      const active = chain.find(mark => mark.ref === card.ref);
      const moves = can ? proxy!.moves(seat, card) : [];
      const tool = ({ id, icon, label }: (typeof TOOLS)[number]) => { const move = moves.find(item => item.id === id); return move ? [{ id: id as string, icon, label: label ?? move.label, run: move.run }] : []; };
      const reset = can && layout ? [{ id: "reset", icon: "grid" as IconName, label: "Reset position", run: () => save(card, viewOf(card, key, null)) }] : [];
      const tools = [...tool(TOOLS[0]), ...reset, ...TOOLS.slice(1).flatMap(tool)];
      const top = (view.y - h / 2) * size.height, below = (1 - view.y - h / 2) * size.height;
      return <div key={card.ref} className={c.proxy} role="group" aria-label={`${name}, ${controlLabel(card)}`} data-testid="feed-proxy" data-proxy={card.ref} data-zone={zone}
        data-position={defense ? "defense" : "attack"} data-face={card.faceUp ? "up" : "down"} data-can={can ? "1" : undefined} data-live={proxy ? "1" : undefined} data-drag={draft?.ref === card.ref && draft.targets ? "1" : undefined}
        data-side={view.x < .25 ? "left" : view.x > .75 ? "right" : undefined} data-tag={top < 20 ? "in" : undefined} data-tools={below < 52 ? top < 52 ? "in" : "up" : undefined}
        style={{ left: `${view.x * 100}%`, top: `${view.y * 100}%`, width: `${w * 100}%`, aspectRatio: defense ? "86 / 59" : "59 / 86" }}
        onPointerEnter={() => { onEnter?.(); proxy?.hover?.(seat, card); }} onPointerLeave={() => proxy?.hover?.(seat, null)} onPointerDown={stop} onPointerMove={stop} onPointerUp={stop} onClick={stop}
        onContextMenu={event => { event.preventDefault(); event.stopPropagation(); if (!gesture.current?.moved) { endGesture(); proxy?.menu(seat, card, rectOf(event.currentTarget)); } }}>
        <div className={c.hit} role={proxy ? "button" : undefined} tabIndex={proxy ? 0 : undefined} data-testid="proxy-card" title={can ? "Drag to move. Arrow keys move, + and − resize, Enter opens." : undefined}
          aria-label={`${name}${zone ? `, ${fieldZoneLabel(zone)}` : ""}${defense ? ", Defense Position" : ""}${stats ? `, ${statsText(stats)}` : ""}. ${controlLabel(card)}.`}
          onPointerDown={event => onDown(event, "move", card, key, can)} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onCancel} onLostPointerCapture={onCancel}
          onClick={event => onClick(event, card)} onKeyDown={event => onKey(event, card, key, can)} onBlur={() => { if (keys.current?.card.ref === card.ref) flush.current(); }}>
          <span className={c.card} data-turned={defense ? "1" : undefined}>
            {!card.faceUp ? <span className={c.back} data-testid="proxy-back" /> : code && !broken.has(code)
              ? <img src={cardArt(code)} alt="" draggable={false} onError={() => setBroken(old => new Set(old).add(code))} />
              : <span className={c.name} data-testid="proxy-name">{name}</span>}
          </span>
        </div>
        <span className={c.tag} data-testid="feed-proxy-tag" title={controlLabel(card)}>{controlLabel(card)}</span>
        {marks.length ? <span className={c.marks}><MarkList marks={marks} big /></span> : null}
        {card.counters ? <span key={card.counters} className={c.counters} data-testid="card-counters" data-count={card.counters}>{card.counters}</span> : null}
        {stats ? <span className={c.stats} data-testid="feed-stats">{stats.atk}{stats.def !== undefined ? `/${stats.def}` : ""}{stats.rating ? <em> {stats.rating}</em> : null}</span> : null}
        {active ? <span className={c.chain} data-testid="feed-chain-mark" data-fresh={isFresh(active, now) ? "1" : "0"}>{markLabel(active, now)}</span> : null}
        {can ? <span className={c.handle} aria-hidden="true" title="Drag to resize" data-testid="proxy-resize" onPointerDown={event => onDown(event, "size", card, key, can)} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onCancel} onLostPointerCapture={onCancel} /> : null}
        {tools.length ? <div className={c.tools} role="toolbar" aria-label={`Actions for ${name}`} data-testid="proxy-tools" onKeyDown={event => { if (["Tab", "Enter", " "].includes(event.key)) event.stopPropagation(); }}>
          {tools.map(item => <button key={item.id} type="button" aria-label={item.label} title={item.label} data-testid={`proxy-${item.id}`} onClick={event => { event.stopPropagation(); flush.current(); item.run(); }}><Icon name={item.icon} /></button>)}
        </div> : null}
      </div>;
    })}
  </div>;
}
