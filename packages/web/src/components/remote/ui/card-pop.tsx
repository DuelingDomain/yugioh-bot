"use client";

import { useEffect, useId, useRef, type ButtonHTMLAttributes, type MouseEvent, type ReactNode } from "react";
import { isTypingTarget } from "@/lib/typing-target";
import { Icon, type IconName } from "./icons";
import s from "./card-pop.module.css";

/** One equal tile of the card popup. The tile keeps its slot even when its neighbour is missing, so the grid never reflows. */
export function Tile({ icon, label, hotkey, tone, wide, inline, onClick, testid, autoFocus, ...rest }: {
  icon: IconName; label: string; hotkey?: string; tone?: "primary" | "danger"; wide?: boolean; /** Laid out sideways, for a row of actions (the pile viewer). */ inline?: boolean; onClick: (event: MouseEvent<HTMLButtonElement>) => void; testid: string; autoFocus?: boolean;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className" | "onClick" | "children" | "type" | "autoFocus">) {
  return <button type="button" className={`${s.tile} ${tone === "primary" ? s.primary : tone === "danger" ? s.danger : ""} ${wide ? s.wide : ""} ${inline ? s.inline : ""}`} onClick={onClick}
    data-testid={testid} aria-keyshortcuts={hotkey === "Del" ? "Delete" : hotkey} data-autofocus={autoFocus ? "" : undefined} {...rest}>
    <Icon name={icon} />
    <span className={s.lab}>{label}</span>
    {hotkey ? <kbd className={s.kbd} aria-hidden="true">{hotkey}</kbd> : null}
  </button>;
}

/** A wrapping row of inline tiles. */
export const TileRow = ({ children, testid, label }: { children: ReactNode; testid?: string; label?: string }) => <div className={s.row} role="group" aria-label={label} data-testid={testid}>{children}</div>;

/** An empty fixed slot. It keeps the other tiles of the row where the player's hand learned them. */
export const Slot = () => <i className={s.slot} aria-hidden="true" />;

/** A labelled block of tiles. `row` gives a row of four, `free` lets the tiles wrap. */
export function TileBlock({ label, testid, children }: { label?: string; testid?: string; children: ReactNode }) {
  return <section className={s.block} aria-label={label} data-testid={testid}>
    {label ? <h3 className={s.blab} aria-hidden="true">{label}</h3> : null}
    <div className={s.grid}>{children}</div>
  </section>;
}

/** Counters on the card: the same controls and test ids as the counters row, in a wide tile. */
export function CounterTile({ count, onChange }: { count: number; onChange(delta: 1 | -1): void }) {
  const labelId = useId();
  return <div className={`${s.tile} ${s.wide} ${s.cnt}`} role="group" aria-labelledby={labelId} data-testid="counters-row">
    <span id={labelId} className={s.lab}>Counters</span>
    <span className={s.stepper}>
      <button type="button" disabled={count <= 0} onClick={() => onChange(-1)} aria-label="Remove one counter" data-testid="counters-minus">{"−"}</button>
      <output aria-live="polite" data-testid="counters-count">{count}</output>
      <button type="button" disabled={count >= 99} onClick={() => onChange(1)} aria-label="Add one counter" data-testid="counters-plus">+</button>
    </span>
  </div>;
}

/**
 * Hotkeys of the open card popup. The table keys are off while a popup is open (the popup layer blocks them), so the
 * popup owns its own keys. Only a letter with no modifier fires, never inside a field, and never above a modal dialog. A drawer that stays mounted passes `enabled` so its keys work only while it is open.
 */
export function useTileKeys(keys: Record<string, (() => void) | undefined>, enabled = true) {
  const latest = useRef(keys); latest.current = keys;
  useEffect(() => {
    if (!enabled) return;
    const down = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || isTypingTarget(event.target)) return;
      if (document.querySelector('[role="alertdialog"],[role="dialog"][aria-modal="true"]')) return;
      const run = latest.current[event.key.length === 1 ? event.key.toLowerCase() : event.key];
      if (!run) return;
      event.preventDefault(); run();
    };
    document.addEventListener("keydown", down);
    return () => document.removeEventListener("keydown", down);
  }, [enabled]);
}
