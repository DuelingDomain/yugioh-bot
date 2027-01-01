"use client";

import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cardArt, isMonsterInfo, useCardStatus, type CardInfo } from "./catalog";
import { Icon } from "./icons";
import { DoubtName } from "./card-identity";
import { markTapStage, type TapTiming } from "./tap-timing";
import s from "./remote-ui.module.css";
import pop from "./card-pop.module.css";

/** A box in viewport pixels. */
export type Rect = { left: number; top: number; right: number; bottom: number };
/** Where a card popup points: the clicked card, and the feed that shows it (the popup stays inside the feed when it fits). */
export type PopAt = { anchor: Rect | null; feed: Rect | null; /** Boxes the popup must not cover: my phases, my LP and the bottom bar. */ avoid?: Rect[] };
export type Tier = "sure" | "not sure" | "low match";

const MARGIN = 8; const GAP = 14;
type Placed = { left: number; top: number; side: "left" | "right" | "none"; arrow: number };

/** Puts a popup of size w x h beside the card, inside the feed when it fits there, otherwise inside the window. */
export function placePopup(at: PopAt, w: number, h: number, vw: number, vh: number, inset = 0): Placed {
  const view: Rect = { left: MARGIN, top: MARGIN + inset, right: vw - MARGIN, bottom: vh - MARGIN };
  const card = at.anchor;
  if (!card) return { left: Math.max(MARGIN, (vw - w) / 2), top: Math.max(view.top, (vh + inset - h) / 2), side: "none", arrow: 0 };
  const inside = (box: Rect) => ({ x: box.right - box.left >= w + MARGIN, y: box.bottom - box.top >= h + MARGIN });
  const tryBox = (box: Rect): Placed | null => {
    if (!inside(box).x) return null;
    const right = card.right + GAP; const left = card.left - GAP - w;
    const sides = [right + w <= box.right ? "right" : null, left >= box.left ? "left" : null].filter((side): side is "right" | "left" => side !== null);
    for (const side of sides) {
      const x = side === "right" ? right : left;
      const mid = (card.top + card.bottom) / 2;
      const lo = inside(box).y ? box.top + MARGIN : view.top; const hi = (inside(box).y ? box.bottom - MARGIN : view.bottom) - h;
      let top = Math.max(lo, Math.min(mid - h / 2, Math.max(lo, hi)));
      // Never cover my phases, my LP or the bottom bar: slide up above them, or try the other side.
      // Sliding above one box can land on another one (the phases sit above my LP), so the boxes are checked again until none is covered.
      let ok = true;
      for (let pass = 0, moved = true; moved && ok && pass <= (at.avoid?.length ?? 0); pass++) {
        moved = false;
        for (const keep of at.avoid ?? []) {
          if (x >= keep.right || x + w <= keep.left || top >= keep.bottom || top + h <= keep.top) continue;
          top = keep.top - MARGIN - h; moved = true;
          if (top < lo) { ok = false; break; }
        }
      }
      if (ok) return { left: x, top, side: side === "right" ? "left" : "right", arrow: Math.max(22, Math.min(h - 22, mid - top)) };
    }
    return null;
  };
  const clipped: Rect | null = at.feed ? { left: Math.max(at.feed.left, view.left), top: Math.max(at.feed.top, view.top), right: Math.min(at.feed.right, view.right), bottom: Math.min(at.feed.bottom, view.bottom) } : null;
  const placed = (clipped && tryBox(clipped)) ?? tryBox(view);
  if (placed) return placed;
  // No room beside the card: cover the lower part of the window and keep the card visible above it. A popup taller than the room starts at the top edge, never above it.
  const floor = Math.min(vh - MARGIN, ...(at.avoid ?? []).filter(box => box.top > vh * 0.85).map(box => box.top - MARGIN));
  return { left: Math.max(MARGIN, Math.min(vw - w - MARGIN, (card.left + card.right) / 2 - w / 2)), top: Math.max(view.top, floor - h), side: "none", arrow: 0 };
}

/**
 * The frame of the card popups (tray and identified card): fixed beside the clicked card with a small pointer.
 * On a phone or a narrow window the CSS turns it into a bottom sheet and the position is ignored.
 */
export function PopupFrame({ at, layer, label, busy, testid, className, dock, modal, timing, children }: {
  timing?: TapTiming;
  /** A modal popup sits on a dimmed backdrop and closes only through its own Cancel button (no Esc, no click outside). */
  modal?: boolean;
  /** With `dock`, the popup sits in the notification stack beside the field instead of beside the clicked card. */
  dock?: HTMLElement | null; at: PopAt; layer: string; label: string; busy?: boolean; testid: string; className?: string; children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [placed, setPlaced] = useState<Placed | null>(null);
  const key = `${at.anchor ? `${Math.round(at.anchor.left)},${Math.round(at.anchor.top)},${Math.round(at.anchor.right)},${Math.round(at.anchor.bottom)}` : "-"}|${at.feed ? `${Math.round(at.feed.left)},${Math.round(at.feed.top)},${Math.round(at.feed.right)},${Math.round(at.feed.bottom)}` : "-"}`;
  useLayoutEffect(() => {
    const node = box.current; if (!node || dock) return;
    const notices = node.closest('[data-testid="remote-table"]')?.querySelector<HTMLElement>("[data-notice-bar]");
    const place = () => setPlaced(old => {
      // The zone menu and the card popup stay above the bottom bar, so it never covers Undo and the turn buttons.
      const rail = document.querySelector('[data-testid="rail"]')?.getBoundingClientRect();
      const avoid = [...(at.avoid ?? []), ...Array.from(document.querySelectorAll('[data-mine] [data-testid^="phase-track-"], [data-mine] [data-testid^="lp-"]'), el => el.getBoundingClientRect())];
      if (rail) avoid.push(rail);
      const keepAboveRail = layer === "zone" || layer === "card";
      const floor = keepAboveRail && rail && rail.top > window.innerHeight / 2 ? Math.round(rail.top) - 4 : window.innerHeight;
      const limit = Math.min(window.innerHeight, floor), inset = notices?.offsetHeight ?? 0;
      // A popup that is too tall for the room above the bottom bar scrolls inside itself (read by `.cardPop`) instead of covering the bar.
      if (keepAboveRail) node.style.setProperty("--popmax", `${limit - inset - 2 * MARGIN}px`);
      const next = placePopup({ ...at, avoid }, node.offsetWidth, node.offsetHeight, window.innerWidth, limit, inset);
      return old && old.left === next.left && old.top === next.top && old.side === next.side && old.arrow === next.arrow ? old : next;
    });
    place();
    const observer = new ResizeObserver(place); observer.observe(node); if (notices) observer.observe(notices);
    window.addEventListener("resize", place);
    return () => { observer.disconnect(); window.removeEventListener("resize", place); };
    // `key` stands for the two boxes in `at`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, dock, layer]);
  useLayoutEffect(() => {
    if (placed || dock) markTapStage(timing, "frame");
  }, [placed, dock, timing]);
  const style: CSSProperties = placed ? { left: placed.left, top: placed.top, ["--arrow" as string]: `${placed.arrow}px` } : { left: 8, top: 8, visibility: "hidden" };
  const frame = <div ref={box} className={`${s.pop} ${s.big} ${s.show} ${dock ? s.docked : ""} ${className ?? ""}`} data-layer={layer} data-camera-click={timing ? "" : undefined} data-modal={modal ? "true" : undefined} data-side={dock ? "none" : placed?.side ?? "none"} role="dialog" aria-label={label} aria-busy={busy} style={dock ? undefined : style} data-testid={testid}>
    {children}
  </div>;
  if (dock) return createPortal(frame, dock);
  return modal ? <><div className={s.modalBackdrop} aria-hidden="true" data-testid="modal-backdrop" />{frame}</> : frame;
}

/** The large card picture. `id` null shows the empty frame. */
export function BigArt({ id, label, timing }: { id: number | null; label?: string; timing?: TapTiming }) {
  const [broken, setBroken] = useState<number | null>(null);
  const picture = useRef<HTMLImageElement>(null);
  const bad = id !== null && broken === id;
  useLayoutEffect(() => {
    if (picture.current?.complete && picture.current.naturalWidth > 0) markTapStage(timing, "image");
  }, [id, timing]);
  return <div className={`${s.bigart} ${id === null ? s.bigartSk : ""}`} aria-hidden={id === null ? true : undefined}>
    {id === null ? <div className={s.skart}><div className={s.skshine} /><span className={s.skread}><Icon name="cam" />{label ?? "No card"}</span></div>
      : bad ? <div className={s.skart}><span className={s.skread}>{label ?? "Art unavailable"}</span></div>
      : <img key={id} ref={picture} src={cardArt(id, "full")} alt={label ?? ""} fetchPriority={timing ? "high" : undefined}
          onLoad={timing ? () => markTapStage(timing, "image") : undefined} onError={() => setBroken(id)} data-testid="big-art" />}
  </div>;
}

/** Slim tier chip: how sure the local reader was. */
export function TierChip({ tier }: { tier: Tier | undefined }) {
  if (!tier) return null;
  return <span className={`${s.tier} ${tier === "sure" ? s.tierSure : tier === "not sure" ? s.tierMaybe : s.tierLow}`} data-testid="tier-chip" data-tier={tier}>
    {tier === "sure" ? "Sure" : tier === "not sure" ? "Not sure" : "Low match"}
  </span>;
}

/** The facts and text lines in the order of the duel card inspector: facts, ATK / DEF, then the card text under a rule. */
export function cardFacts(info: CardInfo | undefined): { facts: string; combat: string | null } {
  if (!info) return { facts: "", combat: null };
  const link = /link/i.test(info.type);
  const monster = isMonsterInfo(info);
  const rank = !monster || link || !info.level ? "" : /xyz/i.test(info.type) ? `Rank ${info.level}` : `Level ${info.level}`;
  const facts = monster ? [rank, info.attribute, info.type.replace(/\s*monster$/i, "")].filter(Boolean).join(" · ") : info.type.replace(/\s*card$/i, "");
  if (!monster) return { facts, combat: null };
  const atk = `ATK ${info.atk ?? "?"}`;
  return { facts, combat: link ? (info.level ? `${atk} / LINK-${info.level}` : atk) : `${atk} / DEF ${info.def ?? "?"}` };
}

/** Card text up to this many characters shows in full; only a longer text scrolls inside its own block. */
const LONG_TEXT = 900;
/** Name, facts, combat line and the full card text. `children` sit between the facts and the text. `art` puts a card image beside the name and facts, with the text full width under both. */
export function CardText({ id, info: given, name, fallbackName, art, split, doubt, children }: { /** Why the name is not certain (`split` only). */ doubt?: string; id?: number; info?: CardInfo | undefined; name?: string; fallbackName: string; art?: ReactNode;
  /** The name on top, then the picture beside the facts and the full card text (the tile card popup). `children` sit under the name. */ split?: boolean; children?: ReactNode }) {
  const status = useCardStatus(id); const info = given ?? status.info;
  const { facts, combat } = cardFacts(info);
  const head = <>
    <h2 className={s.bname} data-testid="popover-name">{info?.name ?? name ?? fallbackName}</h2>
    {children}
    {facts || combat ? <div className={s.bfacts}>{facts ? <p className={s.bdetails}>{facts}</p> : null}{combat ? <p className={s.bcombat}>{combat}</p> : null}</div>
      : status.failed ? <div className={s.bfacts} role="alert" data-testid="card-load-error"><p className={s.bdetails}>Could not load this card.</p>
        <button type="button" className={`${s.btn} ${s.sm}`} onClick={status.retry} data-testid="card-load-retry">Try again</button></div>
      : <div className={s.bfacts}><p className={s.bdetails}>Loading card…</p></div>}
  </>;
  if (split) {
    const title = <h2 className={s.bname} data-testid="popover-name"><DoubtName name={info?.name ?? name ?? fallbackName} doubt={doubt} /></h2>;
    const facing = facts || combat ? <div className={s.bfacts}>{facts ? <p className={s.bdetails}>{facts}</p> : null}{combat ? <p className={s.bcombat}>{combat}</p> : null}</div>
      : status.failed ? <div className={s.bfacts} role="alert" data-testid="card-load-error"><p className={s.bdetails}>Could not load this card.</p>
        <button type="button" className={`${s.btn} ${s.sm}`} onClick={status.retry} data-testid="card-load-retry">Try again</button></div>
      : <div className={s.bfacts}><p className={s.bdetails}>Loading card…</p></div>;
    return <>
      <div className={pop.head}>{title}{children}</div>
      <div className={pop.split}>{art}<div className={pop.text}>{facing}{info?.effectText ? <p className={s.btext} tabIndex={0} aria-label="Card text" data-long={info.effectText.length > LONG_TEXT ? "" : undefined}>{info.effectText}</p> : null}</div></div>
    </>;
  }
  return <>
    {art ? <div className={s.bhead}>{art}<div className={s.bheadText}>{head}</div></div> : head}
    {info?.effectText ? <p className={s.btext} tabIndex={0} aria-label="Card text" data-long={info.effectText.length > LONG_TEXT ? "" : undefined}>{info.effectText}</p> : null}
  </>;
}
