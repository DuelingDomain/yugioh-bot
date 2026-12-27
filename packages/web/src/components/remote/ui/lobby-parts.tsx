"use client";

import { useState } from "react";
import type { RemoteRoom } from "@yugidraft/shared/remote";
import { CheckCircle2, Swords } from "lucide-react";
import { cx, SheetButton } from "@/components/duel/sheet-ui";
import ui from "@/components/duel/sheet-ui.module.css";
import type { RoomController } from "./use-remote-room";
import { PHONE_CAMERA_ENABLED } from "./hidden-controls";
import LobbyCameraPreview, { type CameraMode } from "./lobby-camera-preview";
import { useVideoHub } from "./video-hub";
import type { LobbySetup } from "./lobby-checklist";
import r from "./lobby-room.module.css";

/** The camera step. It mounts only after the room's saved camera choice has loaded, so no camera starts by mistake. */
export function CameraStep({ room, voiceRecognition, onSetup, greenroom = false }: { room: RemoteRoom; voiceRecognition: boolean; onSetup: (setup: LobbySetup) => void; greenroom?: boolean }) {
  const hub = useVideoHub();
  if (!hub.rosterReady) return <p className={ui.hint} role="status" data-testid="lobby-camera-loading">Loading camera choice…</p>;
  return <ReadyCameraStep room={room} voiceRecognition={voiceRecognition} onSetup={onSetup} greenroom={greenroom} />;
}

function ReadyCameraStep({ room, voiceRecognition, onSetup, greenroom }: { room: RemoteRoom; voiceRecognition: boolean; onSetup: (setup: LobbySetup) => void; greenroom: boolean }) {
  const hub = useVideoHub();
  const [mode, setMode] = useState<CameraMode>(() => hub.manual(room.mySeat) ? "manual" : PHONE_CAMERA_ENABLED && hub.phones.some(item => item.seat === room.mySeat && item.kind !== "desktop" && item.paired) ? "phone" : "webcam");
  return <LobbyCameraPreview room={room} mode={mode} onModeChange={setMode} voiceRecognition={voiceRecognition} onSetup={onSetup} greenroom={greenroom} />;
}

/** Ready, Start, the hint under them, and Leave seat / Leave table / Close table. The website lobby and DuelCam share it. */
export function LobbyActions({ ctl, room, host, voice, blocked, cameraMissing = false, canStart, canClose, guests, confirmClose, setConfirmClose, className, greenroom = false, after }: {
  ctl: RoomController; room: RemoteRoom; host: boolean; voice: boolean; blocked: boolean; cameraMissing?: boolean; canStart: boolean; canClose: boolean; guests: number;
  confirmClose: boolean; setConfirmClose: (on: boolean) => void; className?: string; /** DuelCam: short hints. */ greenroom?: boolean;
  /** DuelCam: a secondary action right under Ready and Start. */ after?: React.ReactNode;
}) {
  const { operation, busy } = ctl;
  const me = room.seats.find(seat => seat.seat === room.mySeat);
  const readyDisabled = busy || blocked || cameraMissing;
  return <div className={cx(r.actions, className)}>
    <div className={r.primary}>
      <SheetButton kind={me?.ready ? "secondary" : "primary"} size="lg" disabled={readyDisabled} data-testid="ready" onClick={() => void operation("ready", { ready: !me?.ready })}>
        {me?.ready ? "Not ready" : <>Ready<CheckCircle2 size={17} strokeWidth={1.6} aria-hidden /></>}
      </SheetButton>
      {host ? <SheetButton kind={canStart ? "primary" : "secondary"} size="lg" disabled={busy || !canStart} data-testid="start" onClick={() => void operation("start")}>
        Start table<Swords size={17} strokeWidth={1.6} aria-hidden />
      </SheetButton> : null}
    </div>
    {after}
    {blocked ? <p className={r.startHint}>Fix the deck problems, or choose No deck, to get ready.</p>
      : cameraMissing ? <p className={r.startHint}>{PHONE_CAMERA_ENABLED ? "Connect a webcam or phone camera to get ready." : "Connect a webcam to get ready."}</p>
      : !host ? <p className={r.startHint}>Waiting for the host to start the table.</p>
      : !canStart ? <p className={r.startHint}>{greenroom
        ? room.seats.length < room.seatCount ? "Waiting for every seat to fill and get ready." : "Waiting for every seat to get ready."
        : room.seats.length < room.seatCount ? "Start unlocks when every seat is filled and ready." : "Start unlocks when every seat is ready."}</p> : null}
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
        : voice
        // The voice channel's table: a player leaves the seat and keeps watching; a host with players hands the table on. A host alone has nothing to leave.
        ? (!host || guests > 0 ? <SheetButton kind="quiet" size="lg" block disabled={busy} data-testid="leave-seat" title={host ? "The next player becomes the host." : undefined} onClick={() => void operation("leave")}>Leave seat</SheetButton> : null)
        : canClose ? null
        : <SheetButton kind="quiet" size="lg" block disabled={busy} data-testid="leave-table" onClick={() => void operation("leave")}>Leave table</SheetButton>}
    </div>
  </div>;
}
