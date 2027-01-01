"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Icon } from "./icons";
import s from "./remote-ui.module.css";

type Offset = { dx: number; dy: number };
/** The portals stay mounted in History, including while the drawer is closed.
 * Only an unanswered decision supplies a prompt. Never copy actions out of their owner. */
type Summary = { count: number; waiting: number; prompt?: string; action?: string; dismiss?: HTMLButtonElement | null };
export function useNoticeHistory() {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const [summary, setSummary] = useState<Summary>({ count: 0, waiting: 0 });
  useLayoutEffect(() => {
    if (!slot) return;
    const read = () => {
      let count = 0, waiting = 0;
      let first: HTMLElement | undefined;
      for (const node of slot.children) {
        if (!(node instanceof HTMLElement)) continue;
        const size = node.classList.contains(s.toastsDocked) ? node.childElementCount : Number(node.dataset.noticeSize ?? 1);
        count += size;
        if (node.dataset.noticePrompt) {
          first ??= node;
          waiting += size;
        }
      }
      setSummary({ count, waiting, prompt: first?.dataset.noticePrompt, action: first?.dataset.noticeAction,
        dismiss: first?.querySelector<HTMLButtonElement>("button[data-notice-dismiss]:enabled") });
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(slot, { childList: true, subtree: true, attributeFilter: ["data-notice-prompt", "data-notice-action", "data-notice-size", "disabled"] });
    return () => observer.disconnect();
  }, [slot]);
  return { slot, setSlot, ...summary };
}

/** Stay mounted and initially empty so arrivals in the hidden drawer are announced once. */
export function NoticePrompt({ summary, onOpen, failure }: { summary: Summary; onOpen: (from: HTMLElement) => void; failure?: ReactNode }) {
  return <div className={s.noticeBar} data-notice-bar="" role="status" aria-live="polite" aria-atomic="true" aria-label="Card detection updates">
    {summary.prompt ? <div className={s.noticePrompt} data-testid="notice-prompt" data-notice-review="" data-layer-opener>
      <span className={s.ndCount}>{summary.waiting}</span>
      <span title={summary.prompt}>{summary.prompt}</span>
      <button type="button" className={`${s.btn} ${s.sm}`} onClick={event => onOpen(event.currentTarget)}>{summary.action ?? "Review"}</button>
      {summary.dismiss ? <button type="button" className={`${s.btn} ${s.sm}`} onClick={() => summary.dismiss?.click()}>{summary.dismiss.dataset.noticeDismiss || "Dismiss"}</button> : null}
    </div> : null}
    {failure ? <div className={s.noticeFailure} data-testid="notice-failure">{failure}</div> : null}
  </div>;
}
/** With less room than this, a card choice shrinks and its text scrolls. */
const TIGHT_ROOM = 250;
// One saved offset per anchor: an offset from the top of the seat means nothing from its bottom. The CSS names the anchor in --dock-anchor.
const KEY = (seat: number, anchor: string) => `dd-remote-notify-pos2:${seat}:${anchor}`;
const anchorOf = (node: HTMLElement) => getComputedStyle(node).getPropertyValue("--dock-anchor").trim() || "top";
/** Life points, with the revealed-hand tray above them (webcam only) and the phase row when it sits right above: one block the stack must clear. */
const lpBlock = (area: HTMLElement, seat: number): DOMRect | undefined => {
  const lp = area.querySelector(`[data-testid="lp-${seat}"]`)?.getBoundingClientRect();
  if (!lp?.width) return lp;
  const parts = [lp];
  const tray = area.querySelector(`[data-tray="${seat}"]`)?.getBoundingClientRect();
  if (tray?.width) parts.push(tray);
  const phase = area.querySelector(`[data-testid="phase-track-${seat}"]`)?.getBoundingClientRect();
  if (phase?.width && Math.abs(phase.bottom - Math.min(...parts.map(r => r.top))) <= 24) parts.push(phase);
  if (parts.length === 1) return lp;
  const left = Math.min(...parts.map(r => r.left)), top = Math.min(...parts.map(r => r.top));
  return new DOMRect(left, top, Math.max(...parts.map(r => r.right)) - left, Math.max(...parts.map(r => r.bottom)) - top);
};
/** The page header and the Surrender row stay above a scrolled field on a phone. */
const HEAD_ROOM = 112;
const scrollParent = (node: HTMLElement): HTMLElement | Window => {
  for (let at = node.parentElement; at; at = at.parentElement) { const y = getComputedStyle(at).overflowY; if ((y === "auto" || y === "scroll") && at.scrollHeight > at.clientHeight) return at; }
  return window;
};
const readOffset = (seat: number, anchor: string): Offset => {
  try { const value = JSON.parse(localStorage.getItem(KEY(seat, anchor)) ?? "null"); if (value && Number.isFinite(value.dx) && Number.isFinite(value.dy)) return { dx: value.dx, dy: value.dy }; } catch { /* no storage */ }
  return { dx: 0, dy: 0 };
};

/** The movable reader for an explicit tap or search. Passive notices never open it. */
export function NotifyDock({ seat, onSlot, view, lp, who }: { seat: number; onSlot: (seat: number, node: HTMLElement | null) => void; /** Changes when the seat layout changes, so the stack is placed again. */ view: string; /** The seat's life points. A phone shows them in the header: the fixed panel can sit over the LP in the page. */ lp?: number; /** Whose LP the header shows. */ who?: string }) {
  const root = useRef<HTMLDivElement>(null); const slot = useRef<HTMLDivElement | null>(null);
  const [count, setCount] = useState(0); const [open, setOpen] = useState(true); const [offset, setOffset] = useState<Offset>({ dx: 0, dy: 0 });
  const drag = useRef<{ x: number; y: number; from: Offset } | null>(null);
  const setSlot = useCallback((node: HTMLDivElement | null) => { slot.current = node; onSlot(seat, node); }, [onSlot, seat]);
  // The position the person chose, and the position shown. The second is the first kept inside the seat.
  const wanted = useRef<Offset>({ dx: 0, dy: 0 }); const shown = useRef(offset); shown.current = offset; const anchor = useRef<string | null>(null); const shownCount = useRef(0);
  useEffect(() => {
    const node = slot.current; if (!node) return;
    const read = () => {
      const next = node.childElementCount;
      if (next > shownCount.current) setOpen(true);
      shownCount.current = next;
      setCount(next);
    };
    read();
    const observer = new MutationObserver(() => flushSync(read));
    observer.observe(node, { childList: true });
    return () => observer.disconnect();
  }, []);
  const save = (next: Offset) => { wanted.current = next; setOffset(next); const node = root.current; try { localStorage.setItem(KEY(seat, node ? anchorOf(node) : "top"), JSON.stringify(next)); } catch { /* no storage */ } };
  // Keep the whole stack inside the seat panel.
  const clamp = (next: Offset, base: Offset): Offset => {
    const node = root.current; const area = node?.parentElement; if (!node || !area) return next;
    const box = node.getBoundingClientRect(); const bounds = area.getBoundingClientRect();
    const mx = next.dx - base.dx; const my = next.dy - base.dy;
    const dx = Math.min(Math.max(mx, bounds.left + 4 - box.left), bounds.right - 4 - box.right) + base.dx;
    const dy = Math.min(Math.max(my, bounds.top + 4 - box.top), bounds.bottom - 4 - box.bottom) + base.dy;
    return { dx, dy };
  };
  // The Rescan and Camera buttons of the feed sit at its top right. A stack that shares their columns starts below them (never over them).
  const toolsFloor = (area: HTMLElement) => {
    const node = root.current; const bar = area.querySelector<HTMLElement>(`.${s.toolsBar}`)?.getBoundingClientRect();
    if (!node || !bar?.width || getComputedStyle(node).position === "fixed") return 0;
    const box = node.getBoundingClientRect(); const left = box.left - shown.current.dx, right = box.right - shown.current.dx;
    return left < bar.right && right > bar.left ? bar.bottom + 8 : 0;
  };
  // The yellow Auto-detect banner sits under the feed. A stack that shares its columns ends 8 px above it: it moves up, or else its list scrolls inside.
  const bannerCeiling = (area: HTMLElement) => {
    const node = root.current; const banner = area.querySelector<HTMLElement>('[data-testid="tap-off-banner"]')?.getBoundingClientRect();
    if (!node || !banner?.width || getComputedStyle(node).position === "fixed") return Infinity;
    const box = node.getBoundingClientRect(); const left = box.left - shown.current.dx, right = box.right - shown.current.dx;
    return left < banner.right && right > banner.left ? banner.top - 8 : Infinity;
  };
  const headBottom = (area: HTMLElement) => Math.max(area.querySelector("header")?.getBoundingClientRect().bottom ?? area.getBoundingClientRect().top, toolsFloor(area));
  // The tallest the stack can be with the seat header and the LP buttons clear. It depends only on the seat and the stack width, so a resize cannot make it flip.
  const fitRoom = (node: HTMLElement, area: HTMLElement) => {
    const lp = lpBlock(area, seat);
    if (!lp?.width) { node.style.removeProperty("--dock-room"); node.removeAttribute("data-tight"); return; }
    const bounds = area.getBoundingClientRect(); const head = headBottom(area);
    const beside = lp.left - bounds.left - 8 >= node.getBoundingClientRect().width;
    const room = Math.floor(beside ? bounds.bottom - 8 - head - 4 : lp.top - head - 8);
    node.style.setProperty("--dock-room", `${Math.max(120, room)}px`); node.toggleAttribute("data-tight", room < TIGHT_ROOM);
  };
  // The stack must not cover the LP buttons or the seat header. It moves above the buttons, or else beside them. The position the person chose stays saved.
  const clearLp = (next: Offset, base: Offset): Offset => {
    const node = root.current; const area = node?.parentElement; if (!node || !area) return next;
    const lp = lpBlock(area, seat); if (!lp?.width) return next;
    const box = node.getBoundingClientRect(); const bounds = area.getBoundingClientRect();
    const left = box.left + next.dx - base.dx, right = box.right + next.dx - base.dx, top = box.top + next.dy - base.dy, bottom = box.bottom + next.dy - base.dy;
    if (left >= lp.right || right <= lp.left || top >= lp.bottom || bottom <= lp.top) return next;
    const up = bottom - lp.top + 4; if (top - up >= headBottom(area) + 2) return { dx: next.dx, dy: next.dy - up };
    const aside = right - lp.left + 4; if (left - aside >= bounds.left + 4) return { dx: next.dx - aside, dy: next.dy };
    return next;
  };
  // Runs before paint when the content, the view or the seat size changes: a new anchor loads its own offset, and the header never leaves the seat.
  const place = useRef(() => {}); place.current = () => {
    const node = root.current; if (!node || drag.current) return;
    const now = anchorOf(node); if (anchor.current !== now) { anchor.current = now; wanted.current = readOffset(seat, now); }
    if (getComputedStyle(node).display === "none") { setOffset(old => old.dx === wanted.current.dx && old.dy === wanted.current.dy ? old : wanted.current); return; }
    if (node.parentElement) fitRoom(node, node.parentElement);
    let next = clamp(wanted.current, shown.current);
    const floor = toolsFloor(node.parentElement!);
    if (floor) { const top = node.getBoundingClientRect().top + next.dy - shown.current.dy; if (top < floor) next = { dx: next.dx, dy: next.dy + floor - top }; }
    next = clearLp(next, shown.current);
    const ceiling = bannerCeiling(node.parentElement!);
    if (ceiling < Infinity) {
      const box = node.getBoundingClientRect(); const head = headBottom(node.parentElement!) + 2;
      let top = box.top + next.dy - shown.current.dy; const bottom = box.bottom + next.dy - shown.current.dy;
      if (bottom > ceiling && anchorOf(node) === "bottom") { const up = Math.min(bottom - ceiling, Math.max(0, top - head)); next = { dx: next.dx, dy: next.dy - up }; top -= up; }
      node.style.setProperty("--dock-cap", `${Math.max(96, Math.floor(ceiling - top))}px`); node.setAttribute("data-capped", "");
    } else { node.style.removeProperty("--dock-cap"); node.removeAttribute("data-capped"); }
    setOffset(old => Math.abs(old.dx - next.dx) < .5 && Math.abs(old.dy - next.dy) < .5 ? old : next);
  };
  useLayoutEffect(() => { place.current(); }, [count, open, view, seat]);
  // Phone: the panel is fixed over the page. Its real height becomes scroll room under the table (--noticeh-N), and when notices arrive the seat's field is scrolled up out from under it.
  const lift = useRef(false);
  useLayoutEffect(() => {
    const node = root.current; const app = node?.closest<HTMLElement>('[data-testid="remote-table"]'); if (!node || !app || typeof ResizeObserver === "undefined") return;
    const name = `--noticeh-${seat}`;
    const measure = () => {
      const fixed = count > 0 && getComputedStyle(node).position === "fixed" && getComputedStyle(node).display !== "none";
      if (!fixed) { app.style.removeProperty(name); lift.current = false; return; }
      const box = node.getBoundingClientRect(); app.style.setProperty(name, `${Math.ceil(box.height)}px`);
      // Once per time the panel appears, and only for my own seat: another player's notice never moves my page, and a new toast never pulls me back.
      if (lift.current || !node.closest(`.${s.mine}`)) return; lift.current = true;
      const field = app.querySelector<HTMLElement>(`[data-testid="field-${seat}"]`); const rect = field?.getBoundingClientRect(); if (!field || !rect?.height) return;
      const scroller = scrollParent(field);
      requestAnimationFrame(() => {
        const r = field.getBoundingClientRect(); const over = r.bottom - (node.getBoundingClientRect().top - 8); const free = r.top - HEAD_ROOM;
        if (over > 0 && free > 0) scroller.scrollBy({ top: Math.min(over, free), behavior: "auto" });
      });
    };
    measure(); const observer = new ResizeObserver(measure); observer.observe(node);
    return () => { observer.disconnect(); app.style.removeProperty(name); };
  }, [count, seat]);
  useLayoutEffect(() => {
    const node = root.current; const area = node?.parentElement; if (!node || !area || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => place.current()); observer.observe(node); observer.observe(area);
    const banner = area.querySelector('[data-testid="tap-off-banner"]'); if (banner) observer.observe(banner);
    // The tray grows when the first revealed card arrives; the stack steps clear of it.
    const tray = area.querySelector(`[data-tray="${seat}"]`); if (tray) observer.observe(tray);
    const tools = area.querySelector(`.${s.toolsBar}`); if (tools) observer.observe(tools);
    return () => observer.disconnect();
  }, [seat]);
  const down = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0) return; event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, y: event.clientY, from: offset };
  };
  const move = (event: PointerEvent<HTMLButtonElement>) => {
    const d = drag.current; if (!d) return;
    setOffset(clamp({ dx: d.from.dx + event.clientX - d.x, dy: d.from.dy + event.clientY - d.y }, offset));
  };
  const up = (event: PointerEvent<HTMLButtonElement>) => { if (!drag.current) return; drag.current = null; event.currentTarget.releasePointerCapture(event.pointerId); save(offset); };
  const key = (event: KeyboardEvent<HTMLButtonElement>) => {
    const step = event.shiftKey ? 48 : 16; const move = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[event.key];
    if (!move) return; event.preventDefault(); event.stopPropagation(); save(clamp({ dx: offset.dx + move[0], dy: offset.dy + move[1] }, offset));
  };
  const reset = () => save({ dx: 0, dy: 0 });
  return <div ref={root} className={s.seatDock} data-seat-dock={seat} data-count={count} data-open={open ? "1" : "0"} role="region" aria-label="Card detection notifications" data-testid={`notify-dock-${seat}`}
    style={{ transform: `translate(${offset.dx}px, ${offset.dy}px)` }}>
    {count > 0 ? <div className={s.ndHead} onDoubleClick={reset}>
      <button type="button" className={s.ndGrip} aria-label="Move notifications. Drag, or use the arrow keys. Double click to reset." title="Drag to move. Double click to reset." onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onKeyDown={key}>
        <Icon name="grip" /></button>
      <b className={s.ndTitle}>Card reader</b>
      <span className={s.ndCount} data-testid={`notify-count-${seat}`}>{count}</span>
      {lp === undefined ? null : <span className={s.ndLp} data-testid={`notify-lp-${seat}`} aria-label={`${who ? `${who}, ` : ""}life points ${lp}`}>{who ? <i>{who}</i> : null}LP <b>{lp.toLocaleString("en-US")}</b></span>}
      <button type="button" className={s.ndBtn} onClick={reset} aria-label="Reset notification position" title="Reset position">Reset</button>
      <button type="button" className={s.ndBtn} aria-expanded={open} onClick={() => setOpen(value => !value)} data-testid={`notify-toggle-${seat}`}>{open ? "Hide" : `Show ${count}`}</button>
    </div> : null}
    <div ref={setSlot} className={s.ndSlot} hidden={!open} data-notify-slot={seat} />
  </div>;
}
