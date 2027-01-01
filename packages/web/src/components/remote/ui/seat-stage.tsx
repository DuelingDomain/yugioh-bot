"use client";

/**
 * The camera stage of a lobby: one tile per seat. The players' lobby (DuelCam) and the spectator lobby both use it, so
 * everyone at the table sees the same room. In a desktop frame the tiles take the largest size that fits without scrolling.
 */
import type { RemoteSeat } from "@yugidraft/shared/remote";
import { Bot, Camera, CameraOff, CheckCircle2, CircleDashed, Crown, LoaderCircle, UserPlus } from "lucide-react";
import { cx, SheetButton } from "@/components/duel/sheet-ui";
import room_ from "@/components/duel/room-lobby.module.css";
import { CameraSafetyControls, SAFETY_SEAT_ATTR } from "./camera-safety";
import { COLORS } from "./model";
import v from "./seat-stage.module.css";
import g from "./activity-greenroom.module.css";

export const SEAT_NAMES = ["Seat 1", "Seat 2", "Seat 3", "Seat 4"];
/** A Discord Activity without WebRTC gets the relay only. For a seat that sends nothing there (its page is old, or its relay link failed). */
export const NOT_IN_DISCORD = "It does not show in Discord.";

/** Shown to everybody on a seat whose camera stopped in the lobby. */
export function CameraOffChip({ seat }: { seat: number }) {
  return <span className={cx(room_.status, g.status, v.off)} data-testid={`camera-off-${seat}`}><CameraOff size={13} strokeWidth={1.7} aria-hidden />Camera off</span>;
}

/** `focus`: the seat whose tile is larger while that player sets up the camera. */
export function SeatStage({ count, focus, testId, children }: { count: number; focus?: number; testId: string; children: React.ReactNode }) {
  return <div className={v.box}><div className={v.grid} data-count={count} data-focus={focus} data-testid={testId}>{children}</div></div>;
}

/** One seat: the picture (or a placeholder) with the name, Hide and Report, and the Ready state under it. */
export function SeatTile({ index, seat, host, mine = false, live, cameraOff = false, testId, stageClassName, children }: {
  index: number; seat: RemoteSeat | undefined; host: boolean; mine?: boolean; live: boolean; cameraOff?: boolean; testId: string; stageClassName?: string; children: React.ReactNode;
}) {
  const reportable = !mine && !!seat && !seat.bot && seat.userId != null;
  const name = seat?.displayName ?? "Open seat";
  const ReadyIcon = seat?.ready ? CheckCircle2 : CircleDashed;
  return <div className={cx(v.tile, !seat && v.empty)} data-dc="card" data-testid={testId} data-live={live ? "true" : undefined} data-mine={mine ? "true" : undefined}
    {...(reportable ? { [SAFETY_SEAT_ATTR]: index } : {})}>
    <div className={cx(v.stage, stageClassName)}>{children}</div>
    <div className={v.bar}>
      <span className={v.who}>
        <i className={v.dot} style={{ background: `rgb(${COLORS[index]})` }} aria-hidden />
        <span className={v.name}>{name}</span>
        {mine ? <span className={v.you}>You</span> : null}
        {host ? <Crown size={13} strokeWidth={1.9} className={v.crown} aria-label="Host" /> : null}
      </span>
      <span className={v.meta}>
        {reportable && live ? <CameraSafetyControls seat={index} name={name} compact /> : null}
        {seat && cameraOff ? <CameraOffChip seat={index} /> : seat
          ? <span className={cx(room_.status, seat.ready && room_.statusReady, g.status)}><ReadyIcon size={13} strokeWidth={1.7} aria-hidden />{seat.ready ? "Ready" : "Not ready"}</span>
          : <span className={cx(room_.status, g.status)}>{SEAT_NAMES[index]}</span>}
      </span>
    </div>
  </div>;
}

/** What a seat without a picture shows. */
export function SeatWaiting({ index, seat, manual, cameraReady, connecting, off = false, told = false, unshown = "", problem = "", onRetry, retryTestId }: {
  index: number; seat: RemoteSeat | undefined; manual: boolean; cameraReady: boolean; connecting: boolean; off?: boolean;
  /** This player's setup status is on screen: the tile says only that there is no picture, so the two never disagree. */ told?: boolean;
  /** Why this screen cannot show a camera that works. */ unshown?: string;
  /** Why the picture will not come by itself (spectators), with a Try again button. */
  problem?: string; onRetry?: () => void; retryTestId?: string;
}) {
  const icon = !seat ? <UserPlus size={22} strokeWidth={1.5} /> : seat.bot ? <Bot size={22} strokeWidth={1.5} /> : manual || off ? <CameraOff size={22} strokeWidth={1.5} />
    : cameraReady && connecting && !problem ? <LoaderCircle size={22} strokeWidth={1.6} className={v.spin} /> : <Camera size={22} strokeWidth={1.5} />;
  // The camera works but this screen cannot show it: say so, and never "no camera" or an endless "connecting".
  const onElsewhere = !!unshown && !!seat && !seat.bot && !manual && !off && !problem && cameraReady;
  return <div className={v.waiting}>
    <span className={v.icon} aria-hidden>{icon}</span>
    <p className={v.title}>{!seat ? "Open seat" : seat.bot ? "Test opponent" : manual ? "No camera" : onElsewhere ? "Camera is on" : problem ? "No video yet" : off ? "Camera off" : told ? "No picture yet" : cameraReady ? "Connecting to camera…" : "Setting up camera…"}</p>
    {told && seat && !problem && !onElsewhere ? null : <p className={cx(v.sub, onElsewhere && v.keep)}>{onElsewhere ? unshown : !seat ? `${SEAT_NAMES[index]} is open.` : seat.bot ? "No camera for test opponent." : manual ? "Playing without a camera." : problem ? problem : off ? `${seat.displayName}'s camera is off.` : cameraReady ? "Camera is live — waiting for video." : `${seat.displayName} hasn't turned on their camera yet.`}</p>}
    {problem ? <SheetButton size="sm" kind="secondary" data-testid={retryTestId} onClick={onRetry}>Try again</SheetButton> : null}
  </div>;
}
