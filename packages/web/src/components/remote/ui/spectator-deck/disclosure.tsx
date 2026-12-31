"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import d from "./spectator-deck.module.css";

const EDGE = 8;

/**
 * Puts the panel where it has room: below the button, or above it when the space below is too small. Its height is limited
 * to that space, and it scrolls inside. On a narrow screen the camera stage scrolls, so the stage is the limit there.
 */
function place(box: HTMLElement, button: HTMLElement, panel: HTMLElement) {
  const stage = box.closest("main");
  const clip = stage && getComputedStyle(stage).overflowY !== "visible" ? stage.getBoundingClientRect() : undefined;
  const at = button.getBoundingClientRect();
  const below = Math.min(clip?.bottom ?? window.innerHeight, window.innerHeight) - at.bottom - 2 * EDGE;
  const above = at.top - Math.max(clip?.top ?? 0, 0) - 2 * EDGE;
  panel.style.maxHeight = ""; panel.style.right = "";
  const up = panel.scrollHeight > below && above > below;
  panel.toggleAttribute("data-up", up);
  panel.style.maxHeight = `${Math.max(0, up ? above : below)}px`;
  const left = panel.getBoundingClientRect().left;
  if (left < EDGE) panel.style.right = `${left - EDGE}px`;
}

/** A button that opens a small panel (camera menu, card list). Escape and a press outside close it. */
export function Disclosure({ label, title, testid, className, button, children }: {
  label: string; title?: string; testid: string; className?: string; button: ReactNode; children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null), opener = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null), id = useId();
  useLayoutEffect(() => {
    if (!open) return;
    const fit = () => { if (box.current && opener.current && panel.current) place(box.current, opener.current, panel.current); };
    fit(); window.addEventListener("resize", fit); return () => window.removeEventListener("resize", fit);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const down = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener("pointerdown", down, true); return () => document.removeEventListener("pointerdown", down, true);
  }, [open]);
  // Focus goes back to the button, so a popup opened from the panel returns it here.
  const close = () => { setOpen(false); opener.current?.focus(); };
  return <div ref={box} className={d.disclosure} data-open={open || undefined}
    onKeyDown={event => { if (open && event.key === "Escape") { event.stopPropagation(); close(); } }}>
    <button ref={opener} type="button" className={className} aria-expanded={open} aria-controls={open ? id : undefined} aria-label={label} title={title ?? label} data-testid={testid} onClick={() => setOpen(value => !value)}>{button}</button>
    {open ? <div ref={panel} id={id} className={d.panel} role="group" aria-label={label}>{children(close)}</div> : null}
  </div>;
}
