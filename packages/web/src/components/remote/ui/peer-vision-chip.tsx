"use client";

import { peerVisionLabel, peerVisionTitle, type PeerVision } from "@/lib/remote/peer-vision";
import { HealthPill } from "./health-pill";
import s from "./remote-ui.module.css";

/**
 * What another player's card reader does, on their feed: the same health pill as on my own feed. The numbers ("GPU · 82 ms · 24 fps") are in its tooltip.
 * Nothing shows until they send a summary, or while their reader has not started.
 */
export function PeerVisionChip({ stats, name }: { stats: PeerVision | undefined; name: string }) {
  const numbers = stats ? peerVisionLabel(stats) : null;
  if (!stats || !numbers) return null;
  const tap = stats.detect === "tap";
  return <HealthPill className={s.peerBadge} label={tap ? "Tap mode" : "Watching field"} tone={tap ? "off" : stats.backend === "gpu" ? "good" : "warning"} testId="peer-vision" tipTestId="peer-vision-details"
    data={{ "data-backend": stats.backend, "data-detect": stats.detect }} details={<><p>{numbers}</p><p>{peerVisionTitle(stats, name)}</p></>} />;
}
