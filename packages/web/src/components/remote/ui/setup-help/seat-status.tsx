"use client";

import { Clock, TriangleAlert } from "lucide-react";
import { LOBBY_STEPS } from "@/lib/remote/setup-steps";
import { fixText, phaseText, phaseTitle, setupTone, statusText, type SetupStatus } from "@/lib/remote/setup-help";
import { SetupBadge } from "../lobby-checklist";
import { useVideoHub } from "../video-hub";
import { useSetupHelp } from "./setup-help";
import c from "./setup-help.module.css";

/**
 * One player's setup as everybody else reads it: the step, what is wrong and what that player must do. A fault or a long
 * wait stands out by itself; nobody presses anything.
 */
export function SetupStatusCard({ item }: { item: SetupStatus }) {
  const tone = setupTone(item);
  const stuck = item.minutes >= 1 ? `No change for ${item.minutes} min` : "No change for a while";
  return <div className={c.status} data-testid={`setup-status-${item.seat}`} data-step={item.step} data-problem={item.problem ?? undefined} data-tone={tone}>
    {tone === "bad" ? <TriangleAlert size={16} strokeWidth={1.9} aria-hidden /> : tone === "wait" ? <Clock size={16} strokeWidth={1.9} aria-hidden /> : <i className={c.dot} aria-hidden />}
    <div role="status">
      <p className={c.statusStep}>{phaseText(item.step)}: {phaseTitle(item.step)}</p>
      <p className={c.statusNow}>{statusText(item)}</p>
      {tone !== "ok" ? <p className={c.statusFix}>{fixText(item)}</p> : null}
    </div>
    {item.long ? <p className={c.statusWait}>{stuck}</p> : null}
  </div>;
}

/**
 * Another seated player's setup on their seat card. Falls back to the short "Setup 2/3" badge for a player whose lobby
 * sends only that.
 */
export function SeatSetupStatus({ seat, fallbackStep }: { seat: number; fallbackStep?: number }) {
  const help = useSetupHelp();
  const hub = useVideoHub();
  const view = help?.views.find(item => item.seat === seat);
  if (!view) return fallbackStep && fallbackStep <= LOBBY_STEPS.length ? <div className={c.fallback}><SetupBadge seat={seat} step={fallbackStep} /></div> : null;
  // Their picture is on my screen: it arrived, even if their own lobby (perhaps behind the browser) has not said so yet.
  const item: SetupStatus = view.problem === "no-picture" && hub.sourceFor(seat) ? { ...view, step: "aim", problem: null, long: false } : view;
  return <SetupStatusCard item={item} />;
}
