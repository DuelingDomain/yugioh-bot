"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import d from "./spectator-deck.module.css";

/** A button that opens a small panel (camera menu, card list). Escape and a press outside close it. */
export function Disclosure({ label, title, testid, className, panelClassName, up = false, button, children }: {
  label: string; title?: string; testid: string; className?: string; panelClassName?: string; /** The panel opens above the button. */ up?: boolean; button: ReactNode; children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null), opener = useRef<HTMLButtonElement>(null), id = useId();
  useEffect(() => {
    if (!open) return;
    // The report dialog belongs to a button of the panel: a press in it keeps the panel, so focus can come back.
    const down = (event: PointerEvent) => { const target = event.target as Element; if (!box.current?.contains(target) && !target.closest('[data-testid="camera-report-scrim"]')) setOpen(false); };
    document.addEventListener("pointerdown", down, true); return () => document.removeEventListener("pointerdown", down, true);
  }, [open]);
  // Focus goes back to the button, so a popup opened from the panel returns it here.
  const close = () => { setOpen(false); opener.current?.focus(); };
  return <div ref={box} className={d.disclosure} data-open={open || undefined}
    onKeyDown={event => { if (open && event.key === "Escape") { event.stopPropagation(); close(); } }}>
    <button ref={opener} type="button" className={className} aria-expanded={open} aria-controls={open ? id : undefined} aria-label={label} title={title ?? label} data-testid={testid} onClick={() => setOpen(value => !value)}>{button}</button>
    {open ? <div id={id} className={`${d.panel} ${panelClassName ?? ""}`} data-up={up || undefined} role="group" aria-label={label}>{children(close)}</div> : null}
  </div>;
}
