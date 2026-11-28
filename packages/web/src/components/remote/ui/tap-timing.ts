"use client";

import { useLayoutEffect } from "react";

export const TAP_READ_LIMIT_MS = 950;
export type TapTiming = { at: number; named?: boolean; details?: boolean };

export function markTapStart(pressedAt?: number): TapTiming {
  return { at: performance.mark("remote-tap-start", { startTime: pressedAt }).startTime };
}

/** Measure the first React commit that shows each part of this tap's result. */
export function useTapTiming(timing: TapTiming | undefined, named: boolean, hasDetails: boolean) {
  useLayoutEffect(() => {
    if (!timing || !named) return;
    if (!timing.named) {
      performance.measure("remote-tap-to-name", { start: timing.at });
      timing.named = true;
    }
    if (hasDetails && !timing.details) {
      performance.measure("remote-tap-to-card-data", { start: timing.at });
      timing.details = true;
    }
  }, [timing, named, hasDetails]);
}
