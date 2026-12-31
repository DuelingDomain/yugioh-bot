"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { RemoteUndoEntry } from "@yugidraft/shared/remote";
import { useTableRoot } from "./coin-die";
import { sg } from "./model";
import type { Rect } from "./popup";
import s from "./lp-popover.module.css";

export const LP_MAX = 999999;
export const LP_STEPS = [-1000, -500, -100, 100, 500] as const;

export type LpInput = { kind: "change"; delta: number } | { kind: "exact"; lp: number } | { kind: "half" };
/** Gives the delta from the LP that is true when the change is sent (earlier taps can still be on their way). */
export type LpFrom = (lp: number) => number;
/** `from` is set when the wanted total depends on the current LP (an exact value or half). `delta` is the change from the LP on screen. */
export type OnLp = (delta: number, from?: LpFrom) => void | Promise<unknown>;
export type LpUndo = { enabled: boolean; title: string; onUndo: () => void | Promise<unknown> };

/** Undo LP takes back my newest action only, and only when it changed the LP of this seat. The title says why it is off. */
export function lpUndoState(newest: RemoteUndoEntry | undefined, seat: number, name: (seat: number) => string): Omit<LpUndo, "onUndo"> {
  if (!newest) return { enabled: false, title: "You have no action to undo" };
  const { action } = newest;
  if (action.type !== "lp.change") return { enabled: false, title: "Your last action was not an LP change" };
  if (action.seat !== seat) return { enabled: false, title: `Your last LP change was on ${name(action.seat)}'s LP` };
  if (newest.reason) return { enabled: false, title: newest.reason };
  return { enabled: true, title: "Take back your last LP change" };
}

/**
 * Reads the LP box:
 * - `-2800` and `+1000` change the total
 * - `=2800` and `2800` set it
 * - `/2` (`÷2`, `half`) halves it
 * - Signed single-operator battle math: `-3000+2500`, `+1000+500`, `-(3000-2500)`, `+(1800+2400)`, `=3000-2500`, `=8000/2`
 * Returns null for anything else.
 */
export function parseLpInput(raw: string): LpInput | null {
  const text = raw.replace(/[\s,]/g, "").replace(/[−–]/g, "-").replace(/÷/g, "/").toLowerCase();
  if (text === "/2" || text === "half") return { kind: "half" };
  const simple = /^([-+=]?)(\d+)$/.exec(text);
  if (simple) {
    const amount = Number(simple[2]); if (amount > LP_MAX) return null;
    if (simple[1] === "" || simple[1] === "=") return { kind: "exact", lp: amount };
    return amount ? { kind: "change", delta: simple[1] === "-" ? -amount : amount } : null;
  }
  // Parenthesized signed expression: -(3000-2500), +(1800+2400), =(3000-2500)
  const paren = /^([-+=])\((\d+)([+-])(\d+)\)$/.exec(text);
  if (paren) {
    const a = Number(paren[2]), b = Number(paren[4]);
    if (a > LP_MAX || b > LP_MAX) return null;
    const inner = paren[3] === "+" ? a + b : a - b;
    if (paren[1] === "=") return inner >= 0 && inner <= LP_MAX ? { kind: "exact", lp: inner } : null;
    const delta = paren[1] === "-" ? -inner : inner;
    return delta !== 0 && Math.abs(delta) <= LP_MAX ? { kind: "change", delta } : null;
  }
  // Signed single-operator expression: -3000+2500, +1000+500, =3000-2500, =8000/2
  const expr = /^([-+=])(\d+)([+\-/])(\d+)$/.exec(text);
  if (!expr) return null;
  const lead = expr[1], a = Number(expr[2]), op = expr[3], b = Number(expr[4]);
  if (a > LP_MAX || b > LP_MAX) return null;
  if (op === "/") {
    if (lead !== "=" || b === 0) return null;
    const value = Math.ceil(a / b);
    return value >= 0 && value <= LP_MAX ? { kind: "exact", lp: value } : null;
  }
  if (lead === "=") {
    const value = op === "+" ? a + b : a - b;
    return value >= 0 && value <= LP_MAX ? { kind: "exact", lp: value } : null;
  }
  const first = lead === "-" ? -a : a;
  const delta = op === "+" ? first + b : first - b;
  return delta !== 0 && Math.abs(delta) <= LP_MAX ? { kind: "change", delta } : null;
}

/** The change one input makes to this LP. Half rounds the new total up (3725 becomes 1863). */
export const lpDelta = (input: LpInput, lp: number) => input.kind === "change" ? input.delta : (input.kind === "exact" ? input.lp : Math.ceil(lp / 2)) - lp;
/** The table never goes below 0 LP. */
const totalAfter = (lp: number, delta: number) => Math.max(0, lp + delta);

const GAP = 8, EDGE = 8;
const overlaps = (a: Rect, b: Rect) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/** Above the LP total when that is free, else above or beside the boxes that must stay visible, else under it. Always inside `view`. */
export function placeLpPopover(anchor: Rect, seat: Rect, avoid: readonly Rect[], w: number, h: number, view: Rect): { left: number; top: number } {
  const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(value, high));
  const inView = (x: number) => clamp(x, view.left, view.right - w);
  const home = inView(clamp(anchor.left, seat.left, Math.max(seat.left, seat.right - w)));
  const lefts = [home, ...avoid.flatMap(box => [box.right + GAP, box.left - GAP - w]), anchor.right + GAP, anchor.left - GAP - w];
  const tops = [anchor.top - GAP - h, ...avoid.map(box => box.top - GAP - h).sort((a, b) => b - a), anchor.bottom + GAP, anchor.bottom - h];
  for (const left of lefts) for (const top of tops) {
    if (left < view.left || left + w > view.right || top < view.top || top + h > view.bottom) continue;
    const box = { left, top, right: left + w, bottom: top + h };
    if (![anchor, ...avoid].some(keep => overlaps(box, keep))) return { left, top };
  }
  return { left: home, top: clamp(anchor.top - GAP - h, view.top, Math.max(view.top, view.bottom - h)) };
}

/** What the popover must not cover: the phases, the bottom bar and an open card inspector or card popup. */
const KEEP_VISIBLE = '[data-testid^="phase-track"],[data-testid="rail"],[data-layer="insp"],[data-layer="card"]';

type Props = { placement?: "auto" | "below"; /** The LP total that opened it. */ anchor: RefObject<HTMLButtonElement | null>; seat: number; name: string; you: boolean; lp: number;
  /** Text already in the box, such as the attacker's ATK of a direct attack. */ prefill?: string; onLp: OnLp; undo?: LpUndo; onClose: () => void };

/** One popover at a time: a new one closes the one before. */
let closeCurrent: (() => void) | null = null;

/** Quick LP: type a change or a total, halve, step or undo. It draws in the table root, because a seat clips what leaves it. */
export function LpPopover(props: Props) {
  const [root, marker] = useTableRoot();
  return <><span ref={marker} hidden />{root ? createPortal(<LpPanel {...props} floating={root === document.body} />, root) : null}</>;
}

function LpPanel({ anchor, seat, name, you, lp, prefill = "", onLp, undo, onClose, floating, placement = "auto" }: Props & { floating: boolean }) {
  const [text, setText] = useState(prefill); const [refused, setRefused] = useState(false);
  // Changes on their way to the server. The newest undo entry is not known until they arrive.
  const [sending, setSending] = useState(0);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const box = useRef<HTMLDivElement>(null), field = useRef<HTMLInputElement>(null);
  const hint = useId();
  const input = parseLpInput(text); const delta = input ? lpDelta(input, lp) : 0;
  const tooHigh = !!input && lp + delta > LP_MAX;
  const whose = you ? "Your LP" : `${name}'s LP`;

  const close = () => { if (box.current?.contains(document.activeElement)) anchor.current?.focus({ preventScroll: true }); onClose(); };
  const latest = useRef({ close, onClose }); latest.current = { close, onClose };
  const track = (sent: void | Promise<unknown>) => { if (!sent) return; setSending(n => n + 1); const done = () => setSending(n => n - 1); sent.then(done, done); };
  const send = (change: number, from?: LpFrom) => track(onLp(change, from));
  const apply = (wanted: LpInput) => {
    const change = lpDelta(wanted, lp);
    if (wanted.kind === "change") send(change);
    else if (change || sending) send(change, now => lpDelta(wanted, now));
  };

  // No dependency list: the LP total can move with any change of the seat. An equal position keeps the state.
  useLayoutEffect(() => {
    const place = () => {
      const button = anchor.current, node = box.current; if (!button || !node) return;
      const own = button.getBoundingClientRect(), area = button.closest('[data-testid^="seat-"]')?.getBoundingClientRect() ?? own;
      // The visual viewport is what the on-screen keyboard leaves free.
      const visual = window.visualViewport, x = visual?.offsetLeft ?? 0, y = visual?.offsetTop ?? 0;
      const view = { left: x + EDGE, top: y + EDGE, right: x + (visual?.width ?? window.innerWidth) - EDGE, bottom: y + (visual?.height ?? window.innerHeight) - EDGE };
      const avoid = Array.from(document.querySelectorAll(KEEP_VISIBLE), el => el.getBoundingClientRect()).filter(rect => rect.width && rect.height && overlaps(rect, view));
      const next = placement === "below"
        ? { left: Math.max(view.left, Math.min(own.left, view.right - node.offsetWidth)), top: Math.min(own.bottom + GAP, Math.max(view.top, view.bottom - node.offsetHeight)) }
        : placeLpPopover(own, area, avoid, node.offsetWidth, node.offsetHeight, view);
      setAt(old => old && old.left === next.left && old.top === next.top ? old : next);
    };
    place();
    const visual = window.visualViewport;
    window.addEventListener("resize", place); document.addEventListener("scroll", place, true); visual?.addEventListener("resize", place);
    return () => { window.removeEventListener("resize", place); document.removeEventListener("scroll", place, true); visual?.removeEventListener("resize", place); };
  });
  const placed = !!at;
  // A hidden box takes no focus, so the focus waits for the first position. The caret goes after a filled-in amount.
  useEffect(() => { const node = field.current; if (!placed || !node) return; node.focus({ preventScroll: true }); node.setSelectionRange(node.value.length, node.value.length); }, [placed]);
  useEffect(() => {
    const mine = () => latest.current.onClose();
    closeCurrent?.(); closeCurrent = mine;
    const away = (event: PointerEvent) => { const node = event.target as Node; if (!box.current?.contains(node) && !anchor.current?.contains(node)) latest.current.close(); };
    const escape = (event: KeyboardEvent) => { if (event.key !== "Escape") return; event.preventDefault(); event.stopPropagation(); latest.current.close(); };
    document.addEventListener("pointerdown", away, true); document.addEventListener("keydown", escape, true);
    return () => { if (closeCurrent === mine) closeCurrent = null; document.removeEventListener("pointerdown", away, true); document.removeEventListener("keydown", escape, true); };
  }, [anchor]);

  const onKey = (event: ReactKeyboardEvent) => {
    // The table hotkeys (T, E, W, Space...) stay quiet in here. Ctrl+Z still reaches the table.
    if (!event.ctrlKey && !event.metaKey) event.stopPropagation();
    if (event.key !== "Enter" || event.target !== field.current) return;
    // Without this the same press also clicks the LP total, which has the focus after the close.
    event.preventDefault(); if (event.repeat) return;
    if (!input || tooHigh) { setRefused(true); return; }
    apply(input); close();
  };
  const step = (change: number) => <button key={change} type="button" className={`${s.step} ${change < 0 ? s.minus : s.plus}`} disabled={change < 0 ? lp === 0 : lp + change > LP_MAX}
    aria-label={`${name} ${change < 0 ? "minus" : "plus"} ${Math.abs(change)}`} onClick={() => send(change)}>{sg(change)}</button>;

  return <div ref={box} className={s.pop} role="dialog" aria-label={whose} data-testid="lp-popover" data-seat={seat} data-floating={floating || undefined} onKeyDown={onKey}
    style={at ? { left: at.left, top: at.top } : { left: EDGE, top: EDGE, visibility: "hidden" }}>
    <div className={s.head}><h3>{whose}</h3><b data-testid="lp-popover-total">{lp}</b></div>
    <div className={s.entry}><input ref={field} className={s.field} type="text" autoComplete="off" spellCheck={false} enterKeyHint="done" placeholder="−2800, +1000 or =2800" aria-label={`Change ${you ? "your" : `${name}'s`} LP`}
      aria-describedby={hint} aria-invalid={refused || undefined} value={text} onChange={event => { setText(event.target.value); setRefused(false); }} /><button type="button" className={s.apply} disabled={!input || tooHigh} onClick={() => { if (input && !tooHigh) { apply(input); close(); } }}>Apply</button></div>
    <p id={hint} className={s.preview} role="status" data-bad={refused || undefined} data-testid="lp-preview">
      {tooHigh ? `LP cannot go above ${LP_MAX}` : input ? `${lp} → ${totalAfter(lp, delta)} (${delta ? sg(delta) : "no change"})`
        : refused ? "Not an amount. Use −2800, +1000, =2800 or /2" : "A number alone sets the total. Enter applies."}</p>
    <div className={s.steps} role="group" aria-label="Quick changes">
      {LP_STEPS.slice(0, 3).map(step)}
      <button type="button" className={s.step} disabled={lp < 2} aria-label={`Halve ${you ? "your" : `${name}'s`} LP`} title="Half of the LP, rounded up" onClick={() => apply({ kind: "half" })}>÷2</button>
      {LP_STEPS.slice(3).map(step)}
    </div>
    {undo ? <button type="button" className={`${s.step} ${s.undo}`} aria-disabled={!undo.enabled || sending > 0} title={sending ? "Wait: your last change is still being sent" : undo.title}
      onClick={() => { if (undo.enabled && !sending) track(undo.onUndo()); }} data-testid="lp-undo">Undo LP</button> : null}
  </div>;
}
