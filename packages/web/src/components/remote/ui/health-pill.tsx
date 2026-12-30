"use client";

import { createContext, useCallback, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { duelFontClasses } from "@/components/duel/fonts";
import s from "./health-pill.module.css";

export type HealthTone = "good" | "warning" | "off";
const TONE_TEXT: Record<HealthTone, string> = { good: "Working", warning: "Working, with limits", off: "Off or waiting" };

/** Lets a part that is rendered beside the pill (the card reader badge) put its details in the tooltip and colour the dot. */
export const HealthDetailContext = createContext<{ slot: HTMLElement | null; onWarn: (warn: boolean) => void } | null>(null);

/**
 * One compact status pill for a camera: a dot and one to three words. The numbers are in its tooltip, on hover, keyboard focus or a tap.
 * The tooltip is in the page body, because the camera clips everything inside it. It is always mounted, so `aria-describedby` works while it is closed.
 * With `onAction` something waits for the player: the pill is loud and a click runs the action.
 */
export function HealthPill({ label, tone, details, slotRef, attention, onAction, live, className, testId, tipTestId, data }: {
  label: string; tone: HealthTone; /** Lines of the tooltip. */ details: ReactNode; slotRef?: (node: HTMLElement | null) => void;
  attention?: boolean; onAction?: () => void; /** Announce label changes. */ live?: boolean; className?: string; testId: string; tipTestId: string; data?: Record<`data-${string}`, string>;
}) {
  const [open, setOpen] = useState(false), [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null), tip = useRef<HTMLDivElement>(null), id = useId();
  const place = useCallback(() => {
    const box = button.current?.getBoundingClientRect(), node = tip.current; if (!box || !node) return;
    const w = node.offsetWidth, h = node.offsetHeight, below = box.bottom + 6;
    setAt({ left: Math.max(8, Math.min(box.left, window.innerWidth - w - 8)), top: below + h <= window.innerHeight - 8 ? below : Math.max(8, box.top - 6 - h) });
  }, []);
  useLayoutEffect(() => {
    if (!open) return;
    place();
    const outside = (event: PointerEvent) => { if (!button.current?.contains(event.target as Node)) setOpen(false); };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place); if (tip.current) observer?.observe(tip.current);
    window.addEventListener("resize", place); window.addEventListener("scroll", place, true); document.addEventListener("pointerdown", outside);
    return () => { observer?.disconnect(); window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); document.removeEventListener("pointerdown", outside); };
  }, [open, place]);
  return <>
    <span className={`${s.wrap} ${className ?? ""}`} role={live ? "status" : undefined}>
      <button ref={button} type="button" className={s.pill} data-tone={tone} data-attention={attention ? "" : undefined} data-testid={testId} aria-describedby={id} {...data}
        onPointerEnter={event => { if (event.pointerType !== "touch") setOpen(true); }} onPointerLeave={event => { if (event.pointerType !== "touch") setOpen(false); }}
        onFocus={event => { if (event.currentTarget.matches(":focus-visible")) setOpen(true); }} onBlur={() => setOpen(false)}
        onPointerDown={event => event.stopPropagation()}
        onKeyDown={event => { if (event.key === "Escape") setOpen(false); else if (event.key === "Enter" || event.key === " ") event.stopPropagation(); }}
        onClick={event => { event.stopPropagation(); if (onAction) { setOpen(false); onAction(); } else setOpen(true); }}>
        <i className={s.dot} aria-hidden="true" /><span className={s.label}>{label}</span>
      </button>
    </span>
    {typeof document === "undefined" ? null : createPortal(<div ref={tip} id={id} role="tooltip" className={`${duelFontClasses} ${s.tip}`} data-open={open ? "" : undefined} data-testid={tipTestId} style={at ?? undefined}>
      {attention ? null : <p className={s.state}><i className={s.dot} data-tone={tone} aria-hidden="true" />{TONE_TEXT[tone]}</p>}
      {details}
      {slotRef ? <div ref={slotRef} className={s.slot} /> : null}
    </div>, document.body)}
  </>;
}
