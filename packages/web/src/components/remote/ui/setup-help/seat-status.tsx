"use client";

import { Clock, TriangleAlert } from "lucide-react";
import { fixText, phaseText, phaseTitle, setupTone, statusText, type SetupStatus } from "@/lib/remote/setup-help";
import { useVideoHub } from "../video-hub";
import { CameraOffChip } from "../seat-stage";
import { useSetupHelp } from "./setup-help";
import c from "./setup-help.module.css";

/**
 * One player's setup as everybody else reads it: the step, what is wrong and what that player must do. A fault or a long
 * wait stands out by itself; nobody presses anything.
 */
export function SetupStatusCard({ item }: { item: SetupStatus }) {
  const phone = !!useVideoHub().phones?.some(pair => pair.seat === item.seat && pair.kind === "phone");
  const tone = setupTone(item);
  const stuck = item.minutes >= 1 ? `No change for ${item.minutes} min` : "No change for a while";
  return <div className={c.status} data-testid={`setup-status-${item.seat}`} data-step={item.step} data-problem={item.problem ?? undefined} data-tone={tone}>
    {tone === "bad" ? <TriangleAlert size={16} strokeWidth={1.9} aria-hidden /> : tone === "wait" ? <Clock size={16} strokeWidth={1.9} aria-hidden /> : <i className={c.dot} aria-hidden />}
    <div role="status">
      <p className={c.statusStep}>{phaseText(item.step)}: {phaseTitle(item.step)}</p>
      <p className={c.statusNow}>{statusText(item, phone)}</p>
      {tone !== "ok" ? <p className={c.statusFix}>{fixText(item, phone)}</p> : null}
    </div>
    {item.long ? <p className={c.statusWait}>{stuck}</p> : null}
  </div>;
}

/** A status as this screen knows it: a picture that is on my screen has arrived, even if that lobby has not said so yet. */
export function seenStatus(item: SetupStatus, hasPicture: boolean): SetupStatus {
  return item.problem === "no-picture" && hasPicture ? { ...item, step: "aim", problem: null, long: false } : item;
}

/** Another seated player's setup on their seat card. */
export function SeatSetupStatus({ seat }: { seat: number }) {
  const help = useSetupHelp();
  const hub = useVideoHub();
  const view = help?.views.find(item => item.seat === seat);
  return view ? <SetupStatusCard item={seenStatus(view, !!hub.sourceFor(seat))} /> : null;
}

/** "Camera off" on a seat whose status does not already say why. */
export function SeatCameraOff({ seat, ready }: { seat: number; ready: boolean }) {
  const help = useSetupHelp();
  return !ready && help?.views.some(item => item.seat === seat) ? null : <CameraOffChip seat={seat} />;
}
