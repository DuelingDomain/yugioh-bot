"use client";

import { useEffect, useRef } from "react";
import { Grid3x3 } from "lucide-react";
import { useGridPreference } from "@/lib/remote/zone-grid";
import s from "./rotate-feed-button.module.css";

/** A key press that belongs to a field or an open dialog is not a hotkey. */
const busy = (target: EventTarget | null) => (target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || !!target.closest("[role=listbox]")))
  || !!document.querySelector('[role="alertdialog"],[role="dialog"]');

/** Shows or hides the zone marks on my camera (G). The same saved choice as the duel's Zones button. Only the drawing changes. */
export function ZonesToggle({ playerId }: { playerId: number | undefined }) {
  const [on, setOn] = useGridPreference(playerId, true);
  const toggle = useRef(() => undefined as void);
  toggle.current = () => setOn(!on);
  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== "g" || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.repeat || event.defaultPrevented || busy(event.target)) return;
      event.preventDefault(); toggle.current();
    };
    document.addEventListener("keydown", down);
    return () => document.removeEventListener("keydown", down);
  }, []);
  return <button type="button" className={s.rotate} aria-pressed={on} aria-keyshortcuts="G" title={on ? "Hide the zone marks on my camera (G)" : "Show the zone marks on my camera (G)"} data-testid="lobby-zones-toggle"
    onClick={event => { event.stopPropagation(); toggle.current(); }}><Grid3x3 size={14} strokeWidth={1.8} aria-hidden /> Zones <kbd className={s.key}>G</kbd><i className={s.state} aria-hidden /></button>;
}
