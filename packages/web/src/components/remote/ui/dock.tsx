"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Icon } from "./icons";
import type { MicState } from "./use-voice";
import s from "./remote-ui.module.css";

export type Transcript = { text: string; live: boolean; result: string; ignored: boolean };
export type Proposal = { id: number; title: string; sub: string; confirmLabel: string | null };

const BARS = 9;

export function VoxSection({ recognition = true, transcript, proposal, samples, onConfirm, onCancel, onSample, children }: {
  recognition?: boolean; transcript: Transcript; proposal: Proposal | null; samples: string[]; onConfirm: () => void; onCancel: () => void; onSample: (text: string) => void; children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLElement>(null);
  const suggest = samples.length > 0 && transcript.ignored && transcript.result === "Not understood";
  const expanded = samples.length > 0 && (open || suggest);
  // The list floats over the field on small screens. Any press or key outside it closes it, and the press still reaches the field.
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", away, true); document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", away, true); document.removeEventListener("keydown", key); };
  }, [open]);
  return <section ref={root} className={`${s.dk} ${s.vox} ${proposal ? s.has : ""} ${expanded ? s.sopen : ""}`} aria-label={recognition ? "Voice commands" : "Attack"}>
    {!recognition ? null
    : <div className={`${s.chip} ${s.tr}`} data-testid="transcript" aria-live="polite">
      <span className={s.who}><Icon name="mic" />Heard</span>
      <q className={transcript.live ? s.live : ""}>{transcript.text || "Say a phase or end turn."}</q>
      {transcript.result ? <span className={`${s.res} ${transcript.ignored ? s.ig : ""}`}>{transcript.result}</span> : null}
    </div>}
    {children}
    {proposal ? <div className={`${s.chip} ${s.prop}`} role="group" aria-label={recognition ? "Confirm voice command" : "Resolve attack"} data-testid="proposal">
      <Icon name="check" className={s.pi} />
      <div className={s.pm}><div className={s.pt}>{proposal.title}</div><div className={s.ps}>{proposal.sub}</div></div>
      <div className={s.pb}>
        {proposal.confirmLabel ? <button type="button" className={`${s.btn} ${s.go}`} onClick={onConfirm} data-testid="proposal-confirm">{proposal.confirmLabel} <kbd>Enter</kbd></button> : null}
        <button type="button" className={`${s.btn} ${s.q}`} onClick={onCancel}>Cancel <kbd>Esc</kbd></button>
      </div>
    </div> : null}
    {proposal || !samples.length ? null : <button type="button" className={`${s.btn} ${s.sm} ${s.q} ${s.trybtn}`} aria-expanded={expanded} onClick={() => setOpen(v => !v)}>{suggest ? "Did you mean…?" : "Try saying…"}</button>}
    {proposal || !samples.length ? null : <div className={`${s.samples} ${expanded ? s.open : ""} ${suggest ? s.suggest : ""}`} data-testid={suggest ? "voice-suggestions" : undefined} role={suggest ? "group" : undefined} aria-label={suggest ? "Did you mean" : undefined}><span>{suggest ? "Did you mean…?" : "Try saying…"}</span>
      {samples.map(text => <button type="button" key={text} onClick={() => { setOpen(false); onSample(text); }}>{text}</button>)}</div>}
  </section>;
}

/**
 * Undo and the history button, one block of a fixed width: the label is always "Undo" and the action it takes back is in the tooltip and the accessible name.
 * `reason` is why the newest action cannot be undone now: the button then looks blocked, and a click still calls `onUndo`, which says why.
 */
export function UndoSection({ label, enabled, reason, flash, histOpen, onUndo, onHist }: {
  /** What the newest action was. */ label: string; /** False: there is nothing to undo. */ enabled: boolean; reason?: string; /** Counts the undos that worked; each one flashes the button. */ flash: number; histOpen: boolean; onUndo: () => void; onHist: (el: HTMLElement) => void;
}) {
  const why = useId(), blocked = enabled && !!reason;
  return <section className={`${s.dk} ${s.undo}`} aria-label="Undo">
    <button type="button" className={s.ubtn} disabled={!enabled} aria-disabled={blocked || undefined} data-blocked={blocked || undefined} aria-describedby={blocked ? why : undefined} onClick={onUndo} data-testid="undo"
      title={!enabled ? "Nothing to undo" : blocked ? `Cannot undo "${label}": ${reason}` : `Undo: ${label} (Ctrl+Z)`} aria-label={enabled ? `Undo: ${label}` : "Undo: nothing to undo"}>
      {flash ? <i className={s.uring} key={flash} aria-hidden="true" /> : null}
      <Icon name="undo" /><span className={s.ul} data-testid="undo-label">Undo</span><kbd aria-hidden="true">Ctrl+Z</kbd>
    </button>
    {blocked ? <span className={s.sr} id={why}>{reason}</span> : null}
    <button type="button" className={s.hbtn} aria-haspopup="dialog" aria-expanded={histOpen} aria-label="Show recent actions" title="Recent actions" data-layer-opener data-testid="history-button"
      onClick={event => onHist(event.currentTarget)}><Icon name="hist" /></button>
  </section>;
}
