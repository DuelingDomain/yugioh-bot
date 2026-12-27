"use client";

import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { isTypingTarget } from "@/lib/typing-target";
import { CAMERA_REPORT_NOTE_MAX, CAMERA_REPORT_REASONS, CAMERA_REPORT_REASON_LABEL, readCameraSafety, writeCameraSafety, type CameraReportReason, type CameraSafetyState } from "@/lib/remote/camera-safety";
import { remoteApi } from "./api";
import { Icon } from "./icons";
import s from "./remote-ui.module.css";
import c from "./camera-safety.module.css";

/**
 * Safety controls for every remote camera (Discord App Verification asks for them on each video tile, web and Activity alike):
 * Hide (local, per room for this tab session) and Report (stores a report for the admins and hides the feed at once).
 * There is no Mute: camera tracks carry no sound, and table talk (REMOTE_TABLE_TALK) is off, so no other player's audio plays here.
 */
type Safety = {
  hidden(seat: number): boolean;
  setHidden(seat: number, hidden: boolean): void;
  report(seat: number, name: string): void;
};
const CameraSafetyContext = createContext<Safety | null>(null);
export const useCameraSafety = () => useContext(CameraSafetyContext);
/** The tile attribute the X key looks for (the tile under the pointer, else the one with focus). */
export const SAFETY_SEAT_ATTR = "data-camera-safety-seat";

export function CameraSafetyProvider({ slug, mySeat, getDiagnostics, children }: { slug: string; /** -1 or undefined for a spectator: every seat is remote. */ mySeat?: number; getDiagnostics?: () => unknown; children: ReactNode }) {
  // Read at once (the provider mounts on the client after the room loads), so a hidden camera never shows one frame after a reload.
  const [state, setState] = useState<CameraSafetyState>(() => readCameraSafety(slug));
  const [dialog, setDialog] = useState<{ seat: number; name: string } | null>(null);
  const [note, setNote] = useState("");
  const loaded = useRef(slug);
  useEffect(() => { if (loaded.current !== slug) { loaded.current = slug; setState(readCameraSafety(slug)); } }, [slug]);
  useEffect(() => { if (!note) return; const timer = setTimeout(() => setNote(""), 4000); return () => clearTimeout(timer); }, [note]);
  const setHidden = useCallback((seat: number, hidden: boolean) => setState(prev => {
    const next = { ...prev, hidden: hidden ? [...new Set([...prev.hidden, seat])].sort() : prev.hidden.filter(value => value !== seat) };
    writeCameraSafety(slug, next); return next;
  }), [slug]);
  const value = useMemo<Safety>(() => ({
    hidden: seat => state.hidden.includes(seat), setHidden,
    report: (seat, name) => { if (seat !== mySeat) setDialog({ seat, name }); },
  }), [state.hidden, setHidden, mySeat]);
  // X hides or shows the remote camera under the pointer, else the one that has focus. Never while typing, never with a modifier.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.repeat || event.ctrlKey || event.metaKey || event.altKey || event.key.toLowerCase() !== "x" || isTypingTarget(event.target) || dialog) return;
      // The same test as the table keys: a modal dialog keeps its keys.
      if (document.querySelector('[role="alertdialog"],[role="dialog"][aria-modal="true"]')) return;
      const tile = document.querySelector<HTMLElement>(`[${SAFETY_SEAT_ATTR}]:hover`) ?? (document.activeElement as HTMLElement | null)?.closest<HTMLElement>(`[${SAFETY_SEAT_ATTR}]`);
      const seat = Number(tile?.getAttribute(SAFETY_SEAT_ATTR));
      if (!tile || !Number.isInteger(seat) || seat === mySeat) return;
      event.preventDefault();
      const hide = !state.hidden.includes(seat);
      setHidden(seat, hide); setNote(hide ? "Camera hidden. Press X to show it again." : "Camera shown.");
    };
    window.addEventListener("keydown", onKey); return () => window.removeEventListener("keydown", onKey);
  }, [state.hidden, setHidden, mySeat, dialog]);
  return <CameraSafetyContext.Provider value={value}>
    {children}
    {dialog ? <ReportDialog slug={slug} seat={dialog.seat} name={dialog.name} getDiagnostics={getDiagnostics} onClose={() => setDialog(null)}
      onSent={outcome => { setHidden(dialog.seat, true); setDialog(null); setNote(outcome === "already" ? "Already reported. Feed hidden." : outcome === "limit" ? "Feed hidden. Report limit reached." : "Reported. Feed hidden."); }} /> : null}
    {note ? <div className={c.note} role="status" data-testid="camera-safety-note"><Icon name="check" />{note}</div> : null}
  </CameraSafetyContext.Provider>;
}

function ReportDialog({ slug, seat, name, getDiagnostics, onClose, onSent }: { slug: string; seat: number; name: string; getDiagnostics?: () => unknown; onClose: () => void; onSent: (outcome: "sent" | "already" | "limit") => void }) {
  const id = useId();
  const [reason, setReason] = useState<CameraReportReason | null>(null);
  const [details, setDetails] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const first = useRef<HTMLInputElement>(null), form = useRef<HTMLFormElement>(null);
  // Focus goes into the dialog and comes back to the button that opened it.
  useEffect(() => { const opener = document.activeElement as HTMLElement | null; first.current?.focus(); return () => { if (opener?.isConnected) opener.focus({ preventScroll: true }); }; }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) { event.stopPropagation(); onClose(); return; }
      if (event.key !== "Tab" || !form.current) return;
      // Tab stays inside the dialog. A radio group is one stop: only the checked radio (or the first one) is tabbable.
      const items = [...form.current.querySelectorAll<HTMLElement>("input,textarea,button:not(:disabled)")].filter(el => !(el instanceof HTMLInputElement && el.type === "radio") || el.checked || (!reason && el === first.current));
      if (!items.length) return;
      const head = items[0]!, tail = items[items.length - 1]!, at = document.activeElement;
      if (!form.current.contains(at)) { event.preventDefault(); head.focus(); }
      else if (event.shiftKey && at === head) { event.preventDefault(); tail.focus(); }
      else if (!event.shiftKey && at === tail) { event.preventDefault(); head.focus(); }
    };
    window.addEventListener("keydown", onKey, true); return () => window.removeEventListener("keydown", onKey, true);
  }, [busy, onClose, reason]);
  const send = async () => {
    if (!reason || busy) return;
    setBusy(true); setError("");
    try {
      const diagnostics = getDiagnostics?.();
      await remoteApi(`/${encodeURIComponent(slug)}/report-camera`, {
        seat,
        reason,
        ...(details.trim() ? { details: details.trim() } : {}),
        ...(diagnostics ? { diagnostics } : {}),
      });
      onSent("sent");
    }
    catch (failure) {
      const code = (failure as { code?: string }).code;
      if (code === "CAMERA_REPORT_RECENT") { onSent("already"); return; }
      // Over the hourly cap the report is not stored, but the feed is still hidden for this viewer.
      if (code === "CAMERA_REPORT_LIMIT") { onSent("limit"); return; }
      setError(failure instanceof Error ? failure.message : "The report was not sent. Try again."); setBusy(false);
    }
  };
  return <div className={c.scrim} onPointerDown={event => { if (event.target === event.currentTarget && !busy) onClose(); }} data-testid="camera-report-scrim">
    <form ref={form} className={c.dialog} role="dialog" aria-modal="true" aria-labelledby={`${id}-t`} aria-describedby={`${id}-d`} data-layer="camera-report" data-testid="camera-report"
      onSubmit={event => { event.preventDefault(); void send(); }}>
      <h2 id={`${id}-t`} className={c.title}>Report {name}&apos;s camera</h2>
      <p id={`${id}-d`} className={c.body}>The camera is hidden for you when you send. An admin checks the report.</p>
      <fieldset className={c.reasons}><legend className={s.sr}>Reason</legend>
        {CAMERA_REPORT_REASONS.map((value, index) => <label key={value} className={c.reason} data-on={reason === value || undefined}>
          <input ref={index === 0 ? first : undefined} type="radio" name={`${id}-r`} value={value} checked={reason === value} onChange={() => setReason(value)} data-testid={`camera-report-${value}`} />
          {CAMERA_REPORT_REASON_LABEL[value]}
        </label>)}
      </fieldset>
      <textarea className={c.details} value={details} maxLength={CAMERA_REPORT_NOTE_MAX} onChange={event => setDetails(event.target.value)}
        placeholder="Add a note (optional)" aria-label="Note for the admins (optional)" data-testid="camera-report-note" />
      {error ? <p className={c.error} role="alert">{error}</p> : null}
      <div className={c.actions}>
        <button type="button" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="submit" className={c.send} disabled={!reason || busy} data-testid="camera-report-send">{busy ? "Sending…" : "Send report"}</button>
      </div>
    </form>
  </div>;
}

/** What a hidden remote camera shows instead of the video. */
export function HiddenFeed({ seat, name }: { seat: number; name: string }) {
  const safety = useCameraSafety();
  return <div className={c.hidden} data-testid={`camera-hidden-${seat}`}>
    <Icon name="eyeoff" /><span>You hid {name}&apos;s camera.</span>
    <button type="button" className={`${s.btn} ${s.sm}`} onClick={() => safety?.setHidden(seat, false)} data-testid={`camera-show-${seat}`} aria-keyshortcuts="X">Show again <kbd className={c.kbd}>X</kbd></button>
  </div>;
}

/**
 * The row under each remote camera (owner pick, option C): Hide on the left, Report apart on the right so it is not pressed by mistake. Outside the video, so it never covers cards.
 * `compact` (DuelCam): two small pills in the seat header, so the seat has no extra row under the camera.
 */
export function CameraSafetyControls({ seat, name, compact = false }: { seat: number; name: string; compact?: boolean }) {
  const safety = useCameraSafety();
  if (!safety) return null;
  const hidden = safety.hidden(seat);
  return <div className={compact ? c.inline : c.strip} data-safety-row={compact ? undefined : ""} role="group" aria-label={`${name}'s camera`} data-testid={`camera-safety-${seat}`}>
    <button type="button" className={c.btn} aria-pressed={hidden} aria-keyshortcuts="X" title={`${hidden ? "Show" : "Hide"} ${name}'s camera (X)`} aria-label={`${hidden ? "Show" : "Hide"} ${name}'s camera`}
      onClick={() => safety.setHidden(seat, !hidden)} data-testid={`camera-hide-${seat}`}>
      <Icon name={hidden ? "eye" : "eyeoff"} /><span className={c.lbl}>{hidden ? "Show" : "Hide"}<span className={c.long}> camera</span></span><kbd className={c.kbd}>X</kbd>
    </button>
    {compact ? null : <span className={c.gap} />}
    <button type="button" className={`${c.btn} ${c.rep}`} title={`Report ${name}'s camera`} aria-label={`Report ${name}'s camera`} aria-haspopup="dialog"
      onClick={() => safety.report(seat, name)} data-testid={`camera-report-${seat}`}>
      <Icon name="flag" /><span className={c.lbl}>Report<span className={c.long}> camera</span></span>
    </button>
  </div>;
}
