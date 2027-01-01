"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/** A guessed grid or an orientation alone isn't a saved playmat. */
export function useZoneNotices(scope: string, overlay: boolean, placed: boolean, suspect: boolean) {
  const enabled = overlay && placed;
  const active = useRef(enabled);
  active.current = enabled;
  const fixes = useRef(new Map<string, number>());
  const hinted = useRef(false);
  const [shifted, setShifted] = useState(false);
  const [offFrame, setOffFrame] = useState("");
  useEffect(() => { hinted.current = false; }, [scope]);
  useEffect(() => {
    fixes.current.clear();
    setShifted(false);
    setOffFrame("");
  }, [scope, enabled]);
  const warn = useCallback(() => {
    if (!active.current || hinted.current) return;
    hinted.current = true;
    setShifted(true);
  }, []);
  // Only a fresh camera signal can raise a hint after turning the overlay back on.
  useEffect(() => { if (suspect) warn(); }, [scope, suspect, warn]);
  const noteRowFix = useCallback((ref: string) => {
    if (!active.current) return;
    const now = performance.now();
    fixes.current.set(ref, now);
    for (const [id, at] of fixes.current) if (now - at > 120_000) fixes.current.delete(id);
    if (fixes.current.size >= 2) warn();
  }, [warn]);
  const reportOffFrame = useCallback((message: string) => {
    if (active.current) setOffFrame(message);
  }, []);
  useEffect(() => {
    if (!offFrame) return;
    const timer = setTimeout(() => setOffFrame(""), 30_000);
    return () => clearTimeout(timer);
  }, [offFrame]);
  return { enabled, noteRowFix, shiftHint: enabled && shifted, setShiftHint: setShifted, reportOffFrame, offFrame: enabled && offFrame };
}
