"use client";

import { createPortal } from "react-dom";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { RemoteRoom } from "@yugidraft/shared/remote";
import type { FeedbackPreference } from "@/components/settings/vision-feedback-setting";
import { useTapToIdentify, useZoneGrid, type FieldScanState } from "@/lib/remote/zone-grid";
import { inActivity } from "@/lib/activity/runtime";
import { useActivityTableSlot } from "@/lib/activity/table-slot";
import { rescanField } from "./rescan-field";
import { useTapRescanState, useTapRescanAvailable } from "./tap-preread";
import type { ScanAdvice } from "@/lib/remote/scan-advice";
import { feedTool } from "./feed";
import { Icon } from "./icons";
import type { FeedRotation } from "@/lib/remote/feed-rotation";
import type { useCompanionCamera } from "./companion-camera";
import { useVideoHub } from "./video-hub";
import { Row } from "./zone-actions";
import s from "./remote-ui.module.css";

/** What my own camera needs from the table: the room (my seat and the recording flag), the admin gate and the camera-off action. Used by the camera menu and the Settings drawer. */
export type CameraMenuSetup = {
  room: RemoteRoom; isAdmin: boolean; /** The admin has the training-set collection on: field diagnostics are being saved. */ collecting: boolean;
  rotation?: FeedRotation;
  companion?: ReturnType<typeof useCompanionCamera>;
  onFeedbackPref: (pref: FeedbackPreference) => void; onCameraOff: () => void;
};

const Group = ({ label, children }: { label: string; children: React.ReactNode }) => <div className={s.toolsGroup} role="group" aria-label={label}><span className={s.toolsLabel} aria-hidden="true">{label}</span>{children}</div>;

/** My camera in the menu: turn it on or off, and retry a failed video. Which camera, my side of the image and the rest are in the Settings drawer. */
function MyCameraGroup({ setup, close }: { setup: CameraMenuSetup; close: () => void }) {
  const hub = useVideoHub(), grid = useZoneGrid();
  const phone = hub.phones.some(item => item.seat === setup.room.mySeat && item.kind !== "desktop");
  const phoneSends = hub.phones.some(item => item.seat === setup.room.mySeat && item.kind !== "desktop" && item.paired);
  const { rotation, room } = setup;
  const browser = phone && hub.cameraOn ? undefined : setup.companion;
  const mine = grid.ownSeat === room.mySeat || room.mySeat >= 0;
  const busy = browser ? browser.busy : hub.starting;
  return <Group label="Camera">
    {mine && !(browser ? browser.live : hub.cameraOn) ? <Row icon="cam" primary disabled={busy} data-testid="camera-on-menu" sub={busy ? "Starting the camera..." : undefined}
      onClick={() => { close(); void (browser ? browser.open() : hub.manual(room.mySeat) ? hub.useWebcam() : hub.enableCamera()); }}>
      {browser?.pair || browser?.opened ? "Open camera again" : "Turn camera on"}
    </Row> : null}
    {!browser && hub.sendFailed ? <Row icon="refresh" data-testid="retry-video" onClick={() => { hub.retryVideo(); }}>Retry video</Row> : null}
    {phoneSends || (browser ? browser.pair : hub.cameraOn) ? <Row icon="camoff" disabled={!phoneSends && browser?.busy} data-testid="camera-off"
      onClick={() => { close(); if (browser && !phoneSends) void browser.stop(); else setup.onCameraOff(); }}>{phone ? "Disconnect phone" : "Camera off"}</Row> : null}
    {rotation ? <Row icon="turn" aria-pressed={rotation.rotated} data-testid="camera-rotate" onClick={() => { close(); rotation.toggle(); }}>Rotate 180°</Row> : null}
  </Group>;
}

/**
 * The "Camera" button on a webcam: the quick actions, short.
 * Camera: turn it on or off, retry video. Cards: Scan field now, Read board, Freeze picture, Token (an opponent's menu: Token, Ask them to scan again, Freeze).
 * The last row opens the Settings drawer (at Camera for my own seat). Every setting lives there: camera choice, side, board, zones, detection, admin.
 */
export function CameraToolsMenu({ seat, name, you, scan, advice, warn, onToken, onProxy, onRescan, setup, onSettings }: {
  seat: number; name: string; you: boolean; scan: FieldScanState | null; advice: ScanAdvice; /** A bad or lost feed: the button shows a warning dot. */ warn: boolean;
  onToken?: () => void; /** Solo practice: put a card without a paper copy on my field. */ onProxy?: () => void; onRescan?: () => Promise<string>;
  /** My own seat only: the camera on/off action. */ setup?: CameraMenuSetup;
  /** Opens the Settings drawer at a section ("camera" for my camera, "cards" for another seat). */ onSettings?: (section: string) => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const hub = useVideoHub(), grid = useZoneGrid();
  useEffect(() => { if (!note) return; const timer = setTimeout(() => setNote(""), 4000); return () => clearTimeout(timer); }, [note]);
  // The menu hangs from the button's right edge and scrolls inside when the page is short.
  const place = useCallback(() => {
    const box = trigger.current?.getBoundingClientRect(), node = panel.current;
    if (!box || !node) return;
    // The menu stays above the bottom bar (also on a phone) and scrolls inside when it is taller.
    const floor = Math.min(window.innerHeight, document.querySelector('[data-testid="rail"]')?.getBoundingClientRect().top ?? window.innerHeight) - 8;
    node.style.maxHeight = `${Math.max(160, floor - box.bottom - 6)}px`;
    node.style.left = `${Math.max(8, Math.min(window.innerWidth - node.offsetWidth - 8, box.right - node.offsetWidth))}px`;
    node.style.top = `${Math.max(8, Math.min(floor - node.offsetHeight, box.bottom + 6))}px`;
  }, []);
  useEffect(() => {
    if (!open) return;
    place(); window.addEventListener("resize", place); window.addEventListener("scroll", place, true);
    const frame = requestAnimationFrame(place);
    return () => { cancelAnimationFrame(frame); window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [open, place]);
  const close = () => panel.current?.hidePopover?.();
  const need = scan && scan.ready && !scan.scanning ? advice.reason : null;
  const tapOwn = useTapToIdentify(seat) && you;
  const tapState = useTapRescanState();
  const localScan = tapOwn || (you && grid.ownSeat === seat && !!grid.localRead);
  const tapBusy = localScan && tapState === "scanning", tapFeed = useTapRescanAvailable(seat);
  const canScan = localScan ? tapFeed && !tapBusy : !!scan && scan.ready && !scan.scanning && !!scan.scan;
  const rescanBusy = tapBusy || !!scan?.scanning;
  const rescanLabel = rescanBusy ? "Rescanning…" : localScan && tapState === "ready" ? "Ready" : "Rescan";
  const who = you ? "my" : `${name}'s`;
  const seatLive = !!hub.sourceFor(seat);
  const activityUi = !!useActivityTableSlot() || inActivity();
  // On the Command Deck my camera tools sit in the closed "Players" panel, so the answer to S and Shift+R also shows on the stage.
  const deckSlot = you && (rescanBusy || (localScan && tapState === "ready")) && typeof document !== "undefined" ? document.querySelector("[data-cd-watcher-status]") : null;
  return <>
    {deckSlot ? createPortal(<span role="status" data-cd-rescan="" data-testid="cd-rescan-state">{rescanLabel}</span>, deckSlot) : null}
    <div className={s.toolsBar}>
      {you ? <button type="button" className={`${s.toolsBtn} ${s.rescanBtn}`} data-testid={`rescan-${seat}`} aria-keyshortcuts="S Shift+R" aria-label="Rescan field" aria-busy={rescanBusy || undefined} disabled={!canScan}
        title={canScan ? `Rescan field: ${tapOwn ? "read the cards on the mat again" : "read every card on the mat again"} (S or Shift+R)` : rescanBusy ? "Rescanning the field…" : "Rescan needs the camera on and the duel live (S or Shift+R)"}
        onClick={() => { if (canScan) rescanField(seat); }}><Icon name="scan" /><span className={s.toolsLbl} data-testid={`rescan-label-${seat}`}>{rescanLabel}</span></button> : null}
      <button type="button" ref={trigger} className={s.toolsBtn} popoverTarget={id} aria-haspopup="menu" aria-expanded={open} aria-label={`Camera tools for ${name}`} data-testid={`camera-tools-${seat}`} data-warn={warn || need ? "" : undefined}>
        <Icon name="cam" /><span className={s.toolsLbl}>Camera</span></button>
      {activityUi && you && !tapOwn && grid.ownSeat === seat && !!grid.calibrate && seatLive ? <button type="button" className={s.toolsBtn} data-testid={`adjust-zones-${seat}`} aria-label="Adjust playmat zones" title="Set up or adjust playmat zones" onClick={() => grid.calibrate?.()}>
        <Icon name="grid" /><span className={s.toolsLbl}>Zones</span></button> : null}
    </div>
    <div id={id} ref={panel} popover="auto" role="menu" aria-label={`Camera tools for ${name}`} className={s.toolsMenu} onToggle={event => { setOpen(event.newState === "open"); if (event.newState === "open") place(); }}>
      {setup ? <MyCameraGroup setup={setup} close={close} /> : null}
      <Group label="Cards">
        {scan && !localScan ? <Row icon="scan" hint={scan.ready ? "S" : undefined} aria-disabled={scan.scanning || !scan.ready} aria-keyshortcuts="S Shift+R" data-testid="field-scan" data-need={need ? "" : undefined} data-scan-ms={advice.last?.totalMs} data-scan-sweep-ms={advice.last?.sweepMs}
          sub={scan.scanning ? "Scanning…" : scan.ready ? (need ?? "Use when a card is not read.") : "Turn the camera on to scan the field."}
          onClick={() => { if (scan.ready && !scan.scanning) { scan.scan?.(); close(); } }}>{scan.scanning ? "Scanning field…" : "Scan field now"}</Row> : null}
        {localScan ? <Row icon="scan" hint="S" aria-disabled={!canScan} aria-keyshortcuts="S Shift+R" data-testid="field-scan" sub={tapBusy ? "Rescanning…" : tapFeed ? "Forgets what was read and reads the mat again." : "Needs the camera on and the duel live."}
          onClick={() => { if (canScan) { rescanField(seat); close(); } }}>{tapBusy ? "Rescanning…" : "Rescan field"}</Row> : null}
        {you ? <Row icon="card" hint="R" aria-keyshortcuts="R" disabled={!seatLive} data-testid={`camera-read-${seat}`} sub={seatLive ? "Freezes the picture, then reads every card" : "Turn the camera on to read the board."} onClick={() => { close(); feedTool(seat, "read"); }}>Read board</Row> : null}
        <Row icon="snow" hint="F" aria-keyshortcuts="F" disabled={!seatLive} data-testid={`camera-freeze-${seat}`} sub={seatLive ? undefined : "Turn the camera on to freeze the picture."} onClick={() => { close(); feedTool(seat, "freeze"); }}>Freeze picture</Row>
        {onToken ? <Row icon="coin" data-testid={`camera-token-${seat}`} onClick={() => { close(); onToken(); }}>{`Token on ${who} field`}</Row> : null}
        {onProxy ? <Row icon="plus" data-testid={`camera-proxy-${seat}`} sub="A card you do not have on paper" onClick={() => { close(); onProxy(); }}>Add proxy card</Row> : null}
        {!you && onRescan ? <Row icon="refresh" data-testid={`field-rescan-${seat}`} data-sent={note || undefined} sub={note || undefined} onClick={() => { if (!note) void onRescan().then(setNote); }}>{`Ask ${name} to scan again`}</Row> : null}
      </Group>
      {onSettings ? <div className={s.toolsFoot}>
        <Row icon="sliders" hint="," aria-keyshortcuts="," data-testid={`camera-settings-${seat}`} onClick={() => { close(); onSettings(you ? "camera" : "cards"); }}>{you ? "Camera settings" : "All settings"}</Row>
      </div> : null}
    </div>
  </>;
}
