"use client";

import { useId, useRef, useState } from "react";
import { Palette, X } from "lucide-react";
import { DuelcamThemePicker } from "./duelcam-theme";
import { MatOverlayControls } from "./mat-overlay-controls";
import s from "./duelcam-themes-button.module.css";

function showDialog(dialog: HTMLDialogElement | null) {
  if (dialog && !dialog.open) dialog.showModal();
}

/** The native dialog keeps the table inert while preserving the current DuelCam colour tokens. */
export function DuelcamThemesButton({ className, labelClassName }: { className: string; labelClassName?: string }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  return <>
    <button ref={trigger} type="button" className={className} title="Themes" aria-label="Themes"
      aria-haspopup="dialog" aria-expanded={open} data-testid="duelcam-themes-button" onClick={() => setOpen(true)}>
      <Palette size={16} aria-hidden />
      <span className={labelClassName}>Themes</span>
    </button>
    {open && <dialog ref={showDialog} role="dialog" aria-modal="true" aria-labelledby={titleId}
      className={s.dialog} data-testid="duelcam-themes-dialog"
      onClose={() => { setOpen(false); trigger.current?.focus({ preventScroll: true }); }}
      onClick={event => { if (event.target === event.currentTarget) event.currentTarget.close(); }}
      onKeyDown={event => event.stopPropagation()}>
      <div className={s.panel}>
        <header className={s.header}>
          <h2 id={titleId} className={s.title}><Palette size={18} aria-hidden />Themes</h2>
          <button type="button" className={s.close} aria-label="Close themes"
            onClick={event => event.currentTarget.closest("dialog")?.close()}>
            <X size={18} aria-hidden />
          </button>
        </header>
        <div className={s.body}>
          <DuelcamThemePicker />
          <MatOverlayControls compact />
        </div>
      </div>
    </dialog>}
  </>;
}
