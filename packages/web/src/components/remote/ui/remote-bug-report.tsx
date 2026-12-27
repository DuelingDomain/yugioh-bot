"use client";

import { useEffect, useId, useRef, useState } from "react";
import { remoteApi } from "./api";
import { Icon } from "./icons";
import s from "./remote-ui.module.css";
import c from "./camera-safety.module.css";

const BUG_CATEGORIES = [
  { value: "card_reading", label: "Card reading" },
  { value: "video_lag", label: "Video / lag" },
  { value: "ui_controls", label: "UI / controls" },
  { value: "other", label: "Other" },
] as const;

type BugCategory = (typeof BUG_CATEGORIES)[number]["value"];

const SUMMARY_MAX = 200;
const DETAILS_MAX = 2000;

export function RemoteBugReportDialog({
  slug,
  getDiagnostics,
  onClose,
}: {
  slug: string;
  getDiagnostics?: () => unknown;
  onClose: () => void;
}) {
  const id = useId();
  const [category, setCategory] = useState<BugCategory>("card_reading");
  const [summary, setSummary] = useState("");
  const [details, setDetails] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sentId, setSentId] = useState<number | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const formRef = useRef<HTMLFormElement>(null);

  // Move focus into the dialog and restore it to the opener on close.
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    return () => {
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    if (sentId !== null) closeBtnRef.current?.focus();
  }, [sentId]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) {
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key !== "Tab" || !formRef.current) return;
      const items = [...formRef.current.querySelectorAll<HTMLElement>("input,textarea,button:not(:disabled)")].filter(
        (el) => !(el instanceof HTMLInputElement && el.type === "radio") || el.checked,
      );
      if (!items.length) return;
      const head = items[0]!;
      const tail = items[items.length - 1]!;
      const at = document.activeElement;
      if (!formRef.current.contains(at)) {
        event.preventDefault();
        head.focus();
      } else if (event.shiftKey && at === head) {
        event.preventDefault();
        tail.focus();
      } else if (!event.shiftKey && at === tail) {
        event.preventDefault();
        head.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [busy, onClose]);

  const trimmedSummary = summary.trim();

  const send = async () => {
    if (!trimmedSummary || busy) return;
    setBusy(true);
    setError("");
    try {
      const trimmedDetails = details.trim();
      const diagnostics = getDiagnostics?.();
      const res = await remoteApi<{ ok: true; id: number }>(`/${encodeURIComponent(slug)}/report-bug`, {
        category,
        summary: trimmedSummary,
        ...(trimmedDetails ? { details: trimmedDetails } : {}),
        ...(diagnostics ? { diagnostics } : {}),
      });
      setSentId(res.id);
      setBusy(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not send the bug report. Try again.");
      setBusy(false);
    }
  };

  return (
    <div
      className={c.scrim}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
      data-testid="bug-report-scrim"
    >
      <form
        ref={formRef}
        className={c.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-t`}
        aria-describedby={`${id}-d`}
        data-layer="bug-report"
        data-testid="bug-report-dialog"
        onSubmit={(event) => {
          event.preventDefault();
          if (sentId !== null) onClose();
          else void send();
        }}
      >
        {sentId !== null ? (
          <>
            <h2 id={`${id}-t`} className={c.title}>Bug report sent</h2>
            <p id={`${id}-d`} className={c.sentRow} role="status" data-testid="bug-report-confirmation">
              <Icon name="check" />
              <span>Thanks! Your report (#{sentId}) has been saved for the team.</span>
            </p>
            <div className={c.actions}>
              <button ref={closeBtnRef} type="button" className={c.primary} onClick={onClose} data-testid="bug-report-done">
                Close
              </button>
            </div>
          </>
        ) : (
          <>
            <h2 id={`${id}-t`} className={c.title}>Report a bug</h2>
            <p id={`${id}-d`} className={c.body}>Tell us what went wrong at this table.</p>

            <fieldset className={c.chips}>
              <legend className={s.sr}>Category</legend>
              {BUG_CATEGORIES.map((item) => (
                <label key={item.value} className={c.chip} data-on={category === item.value || undefined}>
                  <input
                    type="radio"
                    name={`${id}-cat`}
                    value={item.value}
                    checked={category === item.value}
                    onChange={() => setCategory(item.value)}
                    data-testid={`bug-report-cat-${item.value}`}
                  />
                  {item.label}
                </label>
              ))}
            </fieldset>

            <label htmlFor={`${id}-sum`} className={s.sr}>Summary</label>
            <input
              ref={inputRef}
              id={`${id}-sum`}
              type="text"
              className={c.input}
              value={summary}
              maxLength={SUMMARY_MAX}
              required
              onChange={(event) => setSummary(event.target.value)}
              placeholder="Wrong card read or lag when…"
              data-testid="bug-report-summary"
            />

            <label htmlFor={`${id}-det`} className={s.sr}>Details (optional)</label>
            <textarea
              id={`${id}-det`}
              className={c.details}
              value={details}
              maxLength={DETAILS_MAX}
              onChange={(event) => setDetails(event.target.value)}
              placeholder="What happened or how to reproduce (optional)"
              data-testid="bug-report-details"
            />

            <p className={c.mutedNote}>Includes a small table &amp; card-reader diagnostic log (no video is recorded).</p>
            {error ? <p className={c.error} role="alert">{error}</p> : null}
            <div className={c.actions}>
              <button type="button" onClick={onClose} disabled={busy}>Cancel</button>
              <button
                type="submit"
                className={c.primary}
                disabled={!trimmedSummary || busy}
                data-testid="bug-report-send"
              >
                {busy ? "Sending…" : "Send report"}
              </button>
            </div>
          </>
        )}
      </form>
    </div>
  );
}
