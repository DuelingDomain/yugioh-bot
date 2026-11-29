"use client";

import { useLayoutEffect } from "react";

/** A tap read, from the press, including its automatic retries. */
export const TAP_READ_LIMIT_MS = 1500;
type Stage = "frame" | "name" | "image" | "card-data";
export type TapTiming = { at: number; stages: Set<Stage> };

export function markTapStart(pressedAt?: number): TapTiming {
  return { at: performance.mark("remote-tap-start", { startTime: pressedAt }).startTime, stages: new Set() };
}

export function markTapStage(timing: TapTiming | undefined, stage: Stage) {
  if (!timing || timing.stages.has(stage)) return;
  timing.stages.add(stage);
  const { duration } = performance.measure(`remote-tap-to-${stage}`, { start: timing.at });
  console.debug(`[tap] click→${stage} ${Math.round(duration)}ms`, { clickAt: Math.round(performance.timeOrigin + timing.at) });
}

/** Measure the first React commit that shows each part of this tap's result. */
export function useTapTiming(timing: TapTiming | undefined, named: boolean, hasDetails: boolean) {
  useLayoutEffect(() => {
    if (named) markTapStage(timing, "name");
    if (hasDetails) markTapStage(timing, "card-data");
  }, [timing, named, hasDetails]);
}
