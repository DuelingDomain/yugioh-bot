"use client";

import { useCallback, useEffect, useState } from "react";

// Keep in sync with the seat geometry and board reveal in the Command Deck CSS.
export const FIELD_TRANSITION_MS = 320;

/** Mount on demand, retain through the exit, and cancel a pending exit when reopened. */
export function useFieldTransition(available: boolean) {
  const [requested, setRequested] = useState(false);
  const [retained, setRetained] = useState(false);
  const open = available && requested;
  useEffect(() => {
    if (!available) { setRequested(false); setRetained(false); return; }
    if (open) { setRetained(true); return; }
    const motion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const finish = () => setRetained(false);
    if (motion?.matches) { finish(); return; }
    const timer = window.setTimeout(finish, FIELD_TRANSITION_MS);
    const onMotion = () => { if (motion?.matches) finish(); };
    motion?.addEventListener("change", onMotion);
    return () => { window.clearTimeout(timer); motion?.removeEventListener("change", onMotion); };
  }, [available, open]);
  const toggle = useCallback(() => { if (available) setRequested(value => !value); }, [available]);
  return { open, mounted: available && (open || retained), toggle };
}
