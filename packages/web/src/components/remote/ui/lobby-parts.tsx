"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { RemoteRoom } from "@yugidraft/shared/remote";
import { CheckCircle2, Eye, Swords } from "lucide-react";
import { cx, SheetButton } from "@/components/duel/sheet-ui";
import ui from "@/components/duel/sheet-ui.module.css";
import { isTypingTarget } from "@/lib/typing-target";
import type { RoomController } from "./use-remote-room";
import { NO_CAMERA_ENABLED, PHONE_CAMERA_ENABLED } from "./hidden-controls";
import { waitingForCameras } from "@/lib/remote/camera-wait";
import LobbyCameraPreview, { type CameraMode } from "./lobby-camera-preview";
import { useVideoHub } from "./video-hub";
import type { LobbySetup } from "./lobby-checklist";
import r from "./lobby-room.module.css";

/** The camera step. It mounts only after the room's saved camera choice has loaded, so no camera starts by mistake. */
export function CameraStep({ room, voiceRecognition, onSetup, greenroom = false, stepOf }: { room: RemoteRoom; voiceRecognition: boolean; onSetup: (setup: LobbySetup) => void; greenroom?: boolean; /** DuelCam stage: the step each other seat is on. */ stepOf?: (seat: number) => number | undefined }) {
  const hub = useVideoHub();
  if (!hub.rosterReady) return <p className={ui.hint} role="status" data-testid="lobby-camera-loading">Loading camera choice…</p>;
  return <ReadyCameraStep room={room} voiceRecognition={voiceRecognition} onSetup={onSetup} greenroom={greenroom} stepOf={stepOf} />;
}

function ReadyCameraStep({ room, voiceRecognition, onSetup, greenroom, stepOf }: { room: RemoteRoom; voiceRecognition: boolean; onSetup: (setup: LobbySetup) => void; greenroom: boolean; stepOf?: (seat: number) => number | undefined }) {
  const hub = useVideoHub();
  const [mode, setMode] = useState<CameraMode>(() => NO_CAMERA_ENABLED && hub.manual(room.mySeat) ? "manual" : PHONE_CAMERA_ENABLED && hub.phones.some(item => item.seat === room.mySeat && item.kind !== "desktop" && item.paired) ? "phone" : "webcam");
  return <LobbyCameraPreview room={room} mode={mode} onModeChange={setMode} voiceRecognition={voiceRecognition} onSetup={onSetup} greenroom={greenroom} stepOf={stepOf} />;
}

/**
 * A seated player gives up the seat and keeps watching (the website lobby and DuelCam). The voice channel's table has it for
 * every seated player; another table for a guest only (a host who leaves closes it), disabled when the table is private.
 * The server does both in one step, so a full spectator list keeps the seat. S presses it for a guest; for the host, who hands the table on, S only moves focus to it.
 */
function SpectateButton({ ctl, room, host, closed }: { ctl: RoomController; room: RemoteRoom; host: boolean; /** The table takes no spectators. */ closed: boolean }) {
  const { operation, busy } = ctl;
  const hint = useId();
  const box = useRef<HTMLDivElement>(null);
  const heir = host ? room.seats.filter(seat => !seat.bot && seat.userId !== null && seat.seat !== room.mySeat).sort((a, b) => a.seat - b.seat)[0] : undefined;
  const alone = host && !heir;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.ctrlKey || event.metaKey || event.altKey || event.key.toLowerCase() !== "s" || isTypingTarget(event.target)) return;
      if (document.querySelector('[role="alertdialog"],[role="dialog"][aria-modal="true"]')) return;
      const button = box.current?.querySelector("button");
      if (!button || button.disabled) return;
      event.preventDefault();
      if (host) button.focus(); else button.click();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [host]);
  return <div className={r.spectate} ref={box}>
    <SheetButton kind="secondary" size="lg" block disabled={busy || alone || closed} data-testid="spectate" aria-describedby={hint} aria-keyshortcuts="s" onClick={() => void operation("leave", {}, { watch: true })}>
      <Eye size={17} strokeWidth={1.6} aria-hidden />Spectate<kbd className={r.kbd} aria-hidden>S</kbd>
    </SheetButton>
    <p id={hint} className={r.startHint} data-testid="spectate-hint">
      {closed ? "Private table: no spectators." : alone ? "You are the only player. You can spectate when another player joins." : heir ? `Give up your seat and watch. ${heir.displayName} becomes the host.` : "Give up your seat and watch."}
    </p>
  </div>;
}

/** Ready, Start, the hint under them, and Spectate / Leave table / Close table. The website lobby and DuelCam share it. */
export function LobbyActions({ ctl, room, host, voice, blocked, cameraMissing = false, waitingFor = [], canStart, canClose, guests, confirmClose, setConfirmClose, className, greenroom = false, after }: {
  ctl: RoomController; room: RemoteRoom; host: boolean; voice: boolean; blocked: boolean; cameraMissing?: boolean; /** Players whose camera Start waits for. */ waitingFor?: string[]; canStart: boolean; canClose: boolean; guests: number;
  confirmClose: boolean; setConfirmClose: (on: boolean) => void; className?: string; /** DuelCam: short hints. */ greenroom?: boolean;
  /** DuelCam: a secondary action right under Ready and Start. */ after?: React.ReactNode;
}) {
  const { operation, busy } = ctl;
  const me = room.seats.find(seat => seat.seat === room.mySeat);
  // A player who is ready can always take it back, also without a camera.
  const readyDisabled = busy || blocked || (cameraMissing && !me?.ready);
  const cameraWait = room.seats.length === room.seatCount && waitingFor.length ? waitingForCameras(waitingFor) : "";
  // A voice channel's table: every seated player. Elsewhere a guest (the host leaving closes the table), on the website too.
  const spectate = !room.solo && !room.tournamentMatchId && !!me && (voice || !host);
  // A private table has no spectators: the button says so.
  const noSpectators = !voice && room.visibility !== "public";
  return <div className={cx(r.actions, className)}>
    <div className={r.primary}>
      <SheetButton kind={me?.ready ? "secondary" : "primary"} size="lg" disabled={readyDisabled} data-testid="ready" onClick={() => void operation("ready", { ready: !me?.ready })}>
        {me?.ready ? "Not ready" : <>Ready<CheckCircle2 size={17} strokeWidth={1.6} aria-hidden /></>}
      </SheetButton>
      {host ? <SheetButton kind={canStart ? "primary" : "secondary"} size="lg" disabled={busy || !canStart} data-testid="start" title={cameraWait || undefined} onClick={() => void operation("start")}>
        Start table<Swords size={17} strokeWidth={1.6} aria-hidden />
      </SheetButton> : null}
    </div>
    {after}
    {blocked ? <p className={r.startHint}>Fix the deck problems, or choose No deck, to get ready.</p>
      : cameraMissing ? <p className={r.startHint}>{me?.ready ? "Your camera stopped. Reconnect it to stay ready." : PHONE_CAMERA_ENABLED ? "Connect a webcam or phone camera to get ready." : "Connect a webcam to get ready."}</p>
      : !host ? <p className={r.startHint}>Waiting for the host to start the table.</p>
      : !canStart ? <p className={r.startHint} data-testid="start-hint">{cameraWait ? cameraWait : greenroom
        ? room.seats.length < room.seatCount ? "Waiting for every seat to fill and get ready." : "Waiting for every seat to get ready."
        : room.seats.length < room.seatCount ? "Start unlocks when every seat is filled and ready." : "Start unlocks when every seat is ready."}</p> : null}
    {spectate ? <SpectateButton ctl={ctl} room={room} host={host} closed={noSpectators} /> : null}
    <div className={r.leaveZone}>
      {canClose && confirmClose
        // The host of any table (voice channel too) can close it, after a confirmation.
        ? <div ref={node => node?.scrollIntoView?.({ block: "nearest" })} className={r.closeConfirm} role="alertdialog" aria-labelledby="close-table-title" data-testid="close-confirm">
          <p id="close-table-title" className={r.closeTitle}>Close this table?</p>
          <p className={ui.hint}>{guests > 0 ? `${guests === 1 ? "The player" : "The players"} seated here will be sent back to the tables list.` : "The table is removed from the tables list."} You can open a new one right after.</p>
          <div className={r.closeRow}>
            <SheetButton kind="danger" size="lg" block disabled={busy} data-testid="close-confirm-yes" onClick={() => void operation("close")}>Close table</SheetButton>
            <SheetButton kind="secondary" size="lg" block disabled={busy} onClick={() => setConfirmClose(false)}>Keep table</SheetButton>
          </div>
        </div>
        // The voice channel's table has Spectate above in place of a leave button. A host there hands the table on through it.
        : voice || canClose ? null
        : <SheetButton kind="quiet" size="lg" block disabled={busy} data-testid="leave-table" onClick={() => void operation("leave")}>Leave table</SheetButton>}
    </div>
  </div>;
}
