"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { RemoteRoom } from "@yugidraft/shared/remote";
import { ThemedSelect } from "@/components/ui/themed-select";
import { VisionFeedbackSetting } from "@/components/settings/vision-feedback-setting";
import { saveFieldClip, uploadFieldClip, useFieldClipReady } from "@/lib/remote/clip-capture";
import { setFieldDebugEnabled, useCardDetection, useFieldClipOwner, useFieldDebugEnabled, useFieldDeveloper, useFieldWatcherError, useGridPreference, useHoverFreeze, useZoneGrid, writeHoverFreeze } from "@/lib/remote/zone-grid";
import { saveAutoPiles, useAutoPiles } from "@/lib/remote/auto-piles";
import type { useCameraLock } from "@/lib/remote/use-camera-lock";
import { SET_GUARD_SETTINGS, useSetGuards } from "@/lib/remote/set-card-settings";
import { stateMode } from "@/lib/remote/tournament-detection";
import { FieldOrientationSettings } from "../field-orientation";
import { PhonePairing } from "../phone/pairing";
import { companionCameraMode, useCompanionCamera } from "./companion-camera";
import { clearDevice } from "@/lib/remote/camera-device-client";
import { adminWatchHref, useAdminWatchTables } from "./admin-watch-list";
import { createPracticeTable, remoteFormatName, remoteTableHref } from "./create";
import { resetDuelcamSetup } from "@/lib/remote/duelcam-setup";
import { CARD_READERS, RECOGNITION_MODES, retryRecognitionGpu, setCardReader, setRecognitionMode } from "./recognition-backend";
import { REMOTE_RECORDING_NOTICE } from "./retention-notice";
import { RecognitionBadge, RecordingBadge, useRecognitionGpuStatus } from "./recognition-setting";
import type { CameraMenuSetup } from "./camera-tools-menu";
import { useVideoHub } from "./video-hub";
import { Icon } from "./icons";
import { useActivityTableSlot } from "@/lib/activity/table-slot";
import { inActivity, remoteNavigate } from "@/lib/activity/runtime";
import { MatOverlayControls } from "./mat-overlay-controls";
import { useMatOverlayOwner } from "@/lib/remote/mat-overlay-skins";
import { DuelcamThemePicker } from "./duelcam-theme";
import d from "./table-drawer.module.css";

/** A row with a label (and a small note) on the left and the control on the right. `keys` shows the hotkey. Search hides a row by its text (`data-row`). */
function Row({ label, note, children, stack = false, testId, keys, keys2 }: { label: ReactNode; note?: ReactNode; children?: ReactNode; stack?: boolean; testId?: string; keys?: string; keys2?: string }) {
  return <div className={`${d.row} ${stack ? d.stack : ""}`} data-row="" data-testid={testId}><span>{label}{keys ? <kbd className={d.key} aria-hidden="true">{keys}</kbd> : null}{keys2 ? <kbd className={d.key} aria-hidden="true">{keys2}</kbd> : null}{note ? <small>{note}</small> : null}</span>{children ? <div className={d.ctl}>{children}</div> : null}</div>;
}

/**
 * "Remember this PC" control for the website settings too: the player's remembered camera PCs (DuelCam webcam companion)
 * and one Forget button. Nothing shows when none are remembered or the Activity is off (the API answers 404).
 */
function RememberedPcsRow({ compact = false }: { compact?: boolean }) {
  const [devices, setDevices] = useState<{ id: string; label: string }[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void fetch("/api/remote/camera-devices", { cache: "no-store" }).then(r => r.ok ? r.json() : { devices: [] }).then(data => { if (live) setDevices(data.devices ?? []); }, () => undefined);
    return () => { live = false; };
  }, []);
  if (!devices.length) return null;
  const forget = async () => {
    setBusy(true);
    try { const response = await fetch("/api/remote/camera-devices", { method: "DELETE" }); if (response.ok) { clearDevice(); setDevices([]); } }
    finally { setBusy(false); }
  };
  // DuelCam Camera Source card: one quiet footer line.
  if (compact) return <p className={d.bentoFoot} data-row="" data-testid="remembered-pcs-row">
    {devices.length === 1 ? <>Remembered PC: <b>{devices[0].label}</b></> : <>Remembered PCs: <b>{devices.length}</b></>}{" · "}
    <button type="button" className={d.linkBtn} disabled={busy} data-testid="remembered-pcs-forget" onClick={() => void forget()}>{devices.length > 1 ? "Forget all" : "Forget"}</button></p>;
  return <Row label="Remembered PCs" testId="remembered-pcs-row" note={devices.length === 1 ? `${devices[0].label} starts your DuelCam camera by itself.` : `${devices.length} PCs start your DuelCam camera by themselves.`}>
    <button type="button" className={d.mini} disabled={busy} data-testid="remembered-pcs-forget" onClick={() => void forget()}>{devices.length > 1 ? "Forget all PCs" : "Forget this PC"}</button></Row>;
}

function Switch({ on, onChange, label, disabled, testId }: { on: boolean; onChange: (on: boolean) => void; label: string; disabled?: boolean; testId?: string }) {
  return <button type="button" role="switch" aria-checked={on} aria-label={label} className={d.tog} disabled={disabled} data-testid={testId} onClick={() => onChange(!on)} />;
}

/** Off by default: in paper play the piles are fanned on the mat and read with a click. */
function AutoPilesRow() {
  const on = useAutoPiles();
  return <Row label="Track GY and banished cards automatically" note={on ? "With Auto-detect on, the camera also moves cards to the Graveyard and Banished." : "Off: open a pile or click it on the camera."} testId="auto-piles-row">
    <Switch on={on} onChange={saveAutoPiles} label="Track GY and banished cards automatically" testId="auto-piles-toggle" /></Row>;
}

/** A section. `id` is the jump target of the chips and the camera menu's Settings button; `title` and the rows are what the search reads. */
const Group = ({ id, title, children, testId }: { id: string; title: string; children: ReactNode; testId?: string }) =>
  <section className={d.sec} data-sec={id} data-title={title} data-testid={testId ?? `drawer-${id}`}><h3>{title}</h3>{children}</section>;
const Hint = ({ children, ...rest }: { children: ReactNode; role?: string }) => <p className={d.hint} data-row="" {...rest}>{children}</p>;

const SET_CHECK_NOTES: Record<string, string> = {
  positiveBack: "A face-down card needs a clear look at its back.", prompt: "Ask you when a Set card is not sure.",
  ignore: "Do not ask again about something you marked Not a card.", startup: "Skip objects on the mat when the duel starts.", handRelease: "Wait until a hand lets go of a card.",
};

/** The five Set card checks as switches, folded away by default: the header says how many are on. */
function SetChecks() {
  const { guards, set } = useSetGuards();
  const on = SET_GUARD_SETTINGS.filter(({ key }) => guards[key]).length;
  return <div data-testid="drawer-set-checks">
    <details className={d.det}>
      <summary><Icon name="chev" />Set card checks<em>{on} on</em></summary>
      {SET_GUARD_SETTINGS.map(({ key, label }) => <Row key={key} label={label} note={SET_CHECK_NOTES[key]}><Switch on={guards[key]} onChange={on => set(key, on)} label={label} testId={`set-check-${key}`} /></Row>)}
    </details>
  </div>;
}

/** Card recognition and the reader as rows: the label on the left, the control on the right. */
function RecognitionRows({ phone }: { phone: boolean }) {
  const { recognition, reason, canRetry } = useRecognitionGpuStatus();
  const { mode, reader, hybridEnabled, readerSwitchAllowed } = recognition;
  const readers = hybridEnabled ? CARD_READERS : CARD_READERS.filter(item => item.value === "current");
  const hint = RECOGNITION_MODES.find(item => item.value === mode)?.hint;
  return <>
    <Row label="Card recognition" note={hint}>
      <ThemedSelect variant="menu" label="Card recognition" hideLabel testId="recognition-mode" value={mode}
        choices={RECOGNITION_MODES.map(item => ({ value: item.value, label: item.label, description: item.hint }))} onChange={setRecognitionMode} />
    </Row>
    {readerSwitchAllowed ? <Row label="Reading model"><ThemedSelect variant="menu" label="Reading model" hideLabel testId="card-reader" value={reader} choices={readers} onChange={setCardReader} /></Row> : null}
    <Row label="Reading on" note={reason ? <span role="status" data-testid="recognition-reason">{reason}</span> : "Where cards are read."}>
      <RecognitionBadge phoneCamera={phone} bare />
      {canRetry ? <button type="button" className={d.mini} onClick={retryRecognitionGpu}>Try GPU again</button> : null}
    </Row>
  </>;
}

/** True while any other seat is in Auto-detect (so it can show a zone grid): the same signals as the camera menu had. */
function useOpponentAuto(room: RemoteRoom): boolean {
  const { peerVision, subscribePeerVision, tapMode, subscribeFieldBacks } = useVideoHub();
  const subscribe = useCallback((notify: () => void) => { const a = subscribePeerVision(notify), b = subscribeFieldBacks(notify); return () => { a(); b(); }; }, [subscribePeerVision, subscribeFieldBacks]);
  return useSyncExternalStore(subscribe, () => room.seats.some(item => {
    if (item.seat === room.mySeat) return false;
    const announced = stateMode(room.state, item.seat), seen = peerVision(item.seat)?.detect;
    return !tapMode(item.seat) && announced !== "tap" && seen !== "tap" && (announced === "auto" || seen === "auto");
  }), () => false);
}

/** Closes the drawer on a phone-width screen (where it covers the table), so the calibration view shows. */
const closeOnPhone = (onClose?: () => void) => { if (onClose && typeof window !== "undefined" && window.matchMedia("(max-width:900px)").matches) onClose(); };

/**
 * Detection. Tap to identify is the default and needs no setup. Advanced holds the switch to Auto-detect, the card reader,
 * and, only while Auto-detect is on, the zone grid options and the Set card checks.
 */
function DetectionSection({ room, phone, onClose, grouped = false }: { room: RemoteRoom; phone: boolean; onClose?: () => void; /** DuelCam 1v1/solo cards: the mode and the zone rows are in my seat header and the Playmat card. */ grouped?: boolean }) {
  const activity = !!useActivityTableSlot() || inActivity();
  const detection = useCardDetection(), grid = useZoneGrid();
  const watcherError = useFieldWatcherError();
  const auto = !!detection?.autoDetect;
  const [advanced, setAdvanced] = useState(auto);
  useEffect(() => { if (auto) setAdvanced(true); }, [auto]);
  const playerId = room.seats.find(seat => seat.seat === room.mySeat)?.userId ?? undefined;
  const [zonesOn, setZonesOn] = useGridPreference(playerId, true);
  const [opponentsOn, setOpponentsOn] = useGridPreference(playerId, false);
  const overlayOwner = useMatOverlayOwner();
  const hub = useVideoHub();
  const hasCamera = grid.ownSeat !== null && !!hub.sourceFor(grid.ownSeat);
  const opponentAuto = useOpponentAuto(room);
  const canZones = grid.ownSeat !== null && hasCamera && !!grid.calibrate;
  const calibrate = () => { grid.calibrate?.(); closeOnPhone(onClose); };
  const detectionRow = detection ? <Row label="Card detection" note={auto ? "Auto-detect is on." : "Auto-detect watches the field by itself."}>
    <ThemedSelect variant="menu" label="Card detection" hideLabel testId="card-detection" value={auto ? "auto" : "tap"}
      choices={[{ value: "tap", label: "Tap to identify" }, { value: "auto", label: "Auto-detect" }]} onChange={value => detection.set(value === "auto")} />
  </Row> : null;
  // DuelCam Activity: the zone rows show in Tap mode too, so zones can always be turned on, set up and styled.
  const zoneRows = auto || activity ? <>
    <Row label={activity ? "Overlay" : "Show zone grid"} keys="G" note={zonesOn ? activity ? "The zone grid shows on your camera." : "Shows where your zones are." : "Hidden on my webcam."} testId="zone-grid-row">
      <Switch on={zonesOn} onChange={setZonesOn} label={activity ? "Overlay" : "Show zone grid"} testId="zone-grid-toggle" /></Row>
    {/* The alignment tools take space only while the overlay is on. */}
    {/* DuelCam: Fit and Adjust opened the same screen, so one row opens it. */}
    {!zonesOn ? null : activity ? <><Row label="Playmat zones" note={canZones ? "Auto-fit, flip, or drag zones over your mat." : "Needs your camera video."} testId="zone-grid-setup-row">
      <button type="button" className={d.mini} disabled={!canZones} data-testid="zone-grid-adjust" onClick={calibrate}>Set up zones</button></Row>
    {/* Playmat overlay look: opacity and style. Browser-local. */}
    <div className={d.row} data-row="" data-testid="mat-overlay-row"><MatOverlayControls /></div></> : <>
    <Row label="Fit to my mat" note={canZones ? "Fit the zone grid to your mat." : "Needs your camera video."}>
      <button type="button" className={d.mini} disabled={!canZones} data-testid="zone-grid-fit" onClick={calibrate}>Fit</button></Row>
    <Row label="Adjust zones" note="Move, resize or turn the grid.">
      <button type="button" className={d.mini} disabled={!canZones} data-testid="zone-grid-adjust" onClick={calibrate}>Adjust</button></Row></>}
  </> : null;
  // DuelCam Activity: the everyday choices (detection mode, then the zone grid tools while Auto-detect is on) show at once.
  // Advanced keeps only the technical rows (model, GPU, Set card checks) and stays closed until the player opens it.
  if (activity) return <Group id="detection" title="Detection">
    {grouped ? null : detectionRow ?? <Row label={auto ? "Auto-detect" : "Tap to identify"} note={auto ? "Watches the field and keeps the board up to date." : "Click a card in any camera to read it. This is the default."} />}
    {grouped ? null : zoneRows}
    <AutoPilesRow />
    {opponentAuto ? <Row label="Zone grid on opponent webcams" note="Shown on a webcam that uses Auto-detect." testId="zone-grid-opponent-row">
      <Switch on={opponentsOn} onChange={setOpponentsOn} label="Show zone grid on opponent webcams" testId="zone-grid-toggle-opponent" /></Row> : null}
    <details className={d.det} data-testid="drawer-detection-advanced">
      <summary><Icon name="chev" />Advanced</summary>
      <RecognitionRows phone={phone} />
      {auto ? <SetChecks /> : null}
    </details>
    {watcherError ? <Hint role="status">{watcherError}</Hint> : null}
  </Group>;
  return <Group id="detection" title="Detection">
    <Row label={auto ? "Auto-detect" : "Tap to identify"} note={auto ? "Watches the field and keeps the board up to date." : "Click a card in any camera to read it. This is the default."} />
    {/* The website's duel draws a chosen style too, and only the owner can choose one. */}
    {overlayOwner && zonesOn ? <div className={d.row} data-row="" data-testid="mat-overlay-row"><MatOverlayControls /></div> : null}
    <AutoPilesRow />
    {opponentAuto ? <Row label="Zone grid on opponent webcams" note="Shown on a webcam that uses Auto-detect." testId="zone-grid-opponent-row">
      <Switch on={opponentsOn} onChange={setOpponentsOn} label="Show zone grid on opponent webcams" testId="zone-grid-toggle-opponent" /></Row> : null}
    <details className={d.det} open={advanced} onToggle={event => setAdvanced(event.currentTarget.open)} data-testid="drawer-detection-advanced">
      <summary><Icon name="chev" />Advanced</summary>
      {detectionRow}
      {zoneRows}
      <RecognitionRows phone={phone} />
      {auto ? <SetChecks /> : null}
    </details>
    {watcherError ? <Hint role="status">{watcherError}</Hint> : null}
  </Group>;
}

/** My camera: on or off, which camera, my side of the image. The quick on/off button is also in the webcam's Camera menu. */
/** What my paired phone does now. A redeemed code says nothing about the picture. */
function phoneStatus(hub: ReturnType<typeof useVideoHub>, seat: number, phone: { paired: boolean; mode: string }): "Connected" | "Waiting for your phone" | "Reconnecting" | "Camera stopped" {
  if (!phone.paired) return "Waiting for your phone";
  if (phone.mode === "scan") return "Connected";
  const label = hub.health(seat).label;
  return label === "Reconnecting" ? "Reconnecting" : !hub.sourceFor(seat) || label === "Frozen" ? "Camera stopped" : "Connected";
}

function CameraRows({ room, setup }: { room: RemoteRoom; setup: CameraMenuSetup }) {
  const hub = useVideoHub(), grid = useZoneGrid();
  const hasCamera = grid.ownSeat !== null && !!hub.sourceFor(grid.ownSeat);
  const pair = hub.phones.find(item => item.seat === room.mySeat && item.kind !== "desktop"), phone = !!pair;
  const phoneNow = pair ? phoneStatus(hub, room.mySeat, pair) : null;
  const choose = (hub.cameraOn || hub.captureLost) && hub.devices.length > 1, side = !!grid.setCalibration && hasCamera;
  const inActivity = !!useActivityTableSlot();
  // DuelCam Activity: the switch opens or stops the browser companion; the in-frame camera is blocked by Discord.
  const [companion] = useState(companionCameraMode);
  const browser = useCompanionCamera(room);
  if (companion) return <>
    <Row label="Camera" note={browser.live ? "Your browser sends the table video. Keep its window open." : browser.pair ? (browser.pair.paired ? "Camera lost. Turn it on to open the camera page again." : "Waiting for your browser…") : "Off. Turn it on: the camera page opens in your browser."}>
      <Switch on={!!browser.pair} disabled={browser.busy} label="Camera" testId="camera-switch" onChange={on => void (on ? browser.open() : browser.stop())} />
    </Row>
    {side && grid.setCalibration ? <Row label="Playmat direction" stack><FieldOrientationSettings compact calibration={grid.calibration} defaultSide={grid.defaultSide} onChange={grid.setCalibration} /></Row> : null}
    <RememberedPcsRow />
  </>;
  return <>
    <Row label="Camera" note={hub.starting ? "Starting the camera..." : phoneNow === "Camera stopped" ? "Your phone camera stopped." : hub.cameraOn ? (phone ? "Your phone sends the table video." : "On. Opponents see your table.") : "Off. Turn it on to show your table."}>
      <Switch on={hub.cameraOn} disabled={hub.starting} label="Camera" testId="camera-switch"
        onChange={on => { if (on) void (hub.manual(room.mySeat) ? hub.useWebcam() : hub.enableCamera()); else setup.onCameraOff(); }} />
    </Row>
    {choose ? <Row label="Which camera"><ThemedSelect variant="menu" label="Which camera" hideLabel testId="camera-choice" value={hub.cameraId}
      choices={hub.devices.map(device => ({ value: device.deviceId, label: device.label || "Camera" }))} onChange={value => void hub.selectCamera(value)} /></Row> : null}
    {side && grid.setCalibration ? <Row label={inActivity ? "Playmat direction" : "My side of the image"} stack><FieldOrientationSettings compact={inActivity} calibration={grid.calibration} defaultSide={grid.defaultSide} onChange={grid.setCalibration} /></Row> : null}
    <RememberedPcsRow />
  </>;
}

/** One DuelCam settings card: navy surface, a small title. `id` is the jump target. */
const Bento = ({ id, title, children }: { id: string; title: string; children: ReactNode }) =>
  <section className={d.bento} data-sec={id} data-title={title} data-testid={`settings-card-${id}`}><h3>{title}</h3>{children}</section>;

/** Camera Source card: status, Webcam | Phone | Manual, Reconnect and Stop, the remembered PC. No on/off switch: the source picker and Stop do it. */
function CameraSourceCard({ room }: { room: RemoteRoom }) {
  const hub = useVideoHub();
  const [companion] = useState(companionCameraMode);
  const browser = useCompanionCamera(room);
  const phone = hub.phones.find(item => item.seat === room.mySeat && item.kind !== "desktop");
  const [source, status, on]: [string, string, boolean] = hub.manual(room.mySeat) ? ["Manual", "No camera", false]
    : phone ? ["Phone", phoneStatus(hub, room.mySeat, phone), phoneStatus(hub, room.mySeat, phone) === "Connected"]
    : companion ? ["Webcam", browser.live ? "Connected" : browser.pair ? (browser.pair.paired ? "Camera lost" : "Waiting for your browser") : "Off", !!browser.live]
    : ["Webcam", hub.starting ? "Starting" : hub.cameraOn ? "Connected" : "Off", hub.cameraOn];
  const choose = !companion && (hub.cameraOn || hub.captureLost) && hub.devices.length > 1;
  return <Bento id="camera" title="Camera Source">
    <p className={d.bentoStatus} role="status" data-testid="camera-source-status"><i data-on={on || undefined} aria-hidden="true" />{source}<small>· {status}</small></p>
    <div data-testid="camera-source"><PhonePairing room={room} short /></div>
    {choose ? <Row label="Which camera"><ThemedSelect variant="menu" label="Which camera" hideLabel testId="camera-choice" value={hub.cameraId}
      choices={hub.devices.map(device => ({ value: device.deviceId, label: device.label || "Camera" }))} onChange={value => void hub.selectCamera(value)} /></Row> : null}
    <VideoRateRow />
    {!companion && hub.cameraLock ? <CameraLockRow lock={hub.cameraLock} /> : null}
    <RememberedPcsRow compact />
  </Bento>;
}

/** Playmat Setup card: direction (facing you or overhead), flip, a sideways mat, and Set up zones (the zone studio). */
function PlaymatCard({ playerId, onClose, onRunGuidedSetup, guidedBusy }: { playerId: number | undefined; onClose?: () => void; onRunGuidedSetup?: () => void; guidedBusy?: boolean }) {
  const hub = useVideoHub(), grid = useZoneGrid();
  const hasCamera = grid.ownSeat !== null && !!hub.sourceFor(grid.ownSeat);
  const canZones = hasCamera && !!grid.calibrate;
  const [zonesOn] = useGridPreference(playerId, true);
  return <Bento id="playmat" title="Playmat Setup">
    {!zonesOn ? <p className={d.bentoNote}>Optional. Turn on the zone overlay (G) to line it up with your mat.</p> : hasCamera && grid.setCalibration ? <FieldOrientationSettings compact calibration={grid.calibration} defaultSide={grid.defaultSide} onChange={grid.setCalibration} />
      : <p className={d.bentoNote}>Turn your camera on to set the playmat direction and zones.</p>}
    <div className={d.btns}>
      {zonesOn ? <button type="button" className={d.bentoBtn} disabled={!canZones} data-testid="zone-grid-adjust" onClick={() => { grid.calibrate?.(); closeOnPhone(onClose); }}>
        <Icon name="grid" />Set up zones</button> : null}
      {onRunGuidedSetup ? <button type="button" className={d.bentoBtn} disabled={guidedBusy} data-testid="run-guided-setup" onClick={onRunGuidedSetup}>
        {guidedBusy ? "Opening…" : "Run Guided Setup again"}</button> : null}
    </div>
  </Bento>;
}

/** Admin and developer tools, last. Each tool keeps the gate it had before: developer list, admin, recording users. */
function AdminSection({ setup }: { setup: CameraMenuSetup }) {
  const { room, isAdmin } = setup;
  const you = room.mySeat >= 0 && !room.spectator;
  const activity = !!useActivityTableSlot() || inActivity();
  // Debug and the clip need my own seat (`you`) as well as the developer (or, for the clip alone, the clip owner) flag.
  const developer = useFieldDeveloper() && you, clipOwner = useFieldClipOwner() && you, debugOn = useFieldDebugEnabled(), clipReady = useFieldClipReady();
  const [sending, setSending] = useState(false);
  const [clip, setClip] = useState<{ text: string; saved: boolean; detail: string } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const saveClip = () => {
    const result = saveFieldClip(); if (timer.current) clearTimeout(timer.current);
    setClip({
      saved: !!result?.saved,
      text: !result ? "No clip yet: the card reader is not running." : result.saved ? "Saved to your computer. Contains your camera view of the mat." : "Nothing recorded yet: the card reader has not read the camera since it last started.",
      detail: result?.saved ? `${result.stats.frames} frames, ${(result.stats.bytes / 1e6).toFixed(1)} MB, ${result.stats.events} events` : "",
    });
    timer.current = setTimeout(() => setClip(null), 6000);
  };
  const sendClip = async () => {
    if (timer.current) clearTimeout(timer.current);
    setSending(true); setClip(null);
    const result = await uploadFieldClip(room.slug);
    setSending(false);
    // The note with the clip id stays until the next press, so the id can be copied.
    setClip({
      saved: !!result?.saved,
      text: !result ? "No clip yet: the card reader is not running." : result.saved ? `Sent: ${result.id}` : result.error ?? "Nothing recorded yet: the card reader has not read the camera since it last started.",
      detail: result?.saved ? `${result.stats.frames} frames, ${((result.bytes ?? result.stats.bytes) / 1e6).toFixed(1)} MB, ${result.stats.events} events` : "",
    });
  };
  // DuelCam: no test recording in the Activity (Discord refuses it there).
  const recording = room.recordingEnabled && you && !activity;
  if (!developer && !clipOwner && !recording && !isAdmin) return null;
  return <Group id="admin" title="Admin">
    {developer ? <Row label="Debug overlay" note="Shows what the field watcher sees: boxes, scores, tracks and reasons."><Switch on={debugOn} onChange={setFieldDebugEnabled} label="Debug overlay" testId="field-debug-toggle" /></Row> : null}
    {developer ? <Row label="Detector"><RecognitionBadge /></Row> : null}
    {clipOwner && clipReady ? <Row label="Save last 30 s" note="The last 30 s of your mat camera and watcher events. Save keeps it on this computer. Send clip uploads it for diagnosis.">
      <button type="button" className={d.mini} data-testid="field-clip-save" onClick={saveClip}>Save</button>
      <button type="button" className={d.mini} data-testid="field-clip-upload" disabled={sending} onClick={() => void sendClip()}>{sending ? "Sending…" : "Send clip"}</button></Row> : null}
    {clip ? <Hint role="status"><span data-testid="field-clip-note" title={clip.detail}>{clip.text}{clip.detail ? ` ${clip.detail}` : ""}</span></Hint> : null}
    {recording ? <Row label="Test recording" note={REMOTE_RECORDING_NOTICE}><RecordingBadge /></Row> : null}
    {isAdmin && !activity ? <div className={d.pad} data-row=""><VisionFeedbackSetting onChange={setup.onFeedbackPref} /></div> : null}
    {isAdmin ? <Row label="Field diagnostics"><b className={d.ro} data-testid="field-diagnostics">{setup.collecting ? "collecting" : "off"}</b></Row> : null}
  </Group>;
}

/** Video to the table: 30 or 15 frames per second. It applies to the running camera at once. */
function VideoRateRow() {
  const hub = useVideoHub();
  if (!hub.videoRateAvailable) return null;
  return <Row label="Video to the table" note={hub.videoRate === 30 ? "Opponents see up to 30 frames per second." : "Uses less of this computer and network. Up to 15 frames per second."}>
    <ThemedSelect variant="menu" label="Video to the table" hideLabel testId="video-rate" value={String(hub.videoRate)}
      choices={[{ value: "30", label: "Smooth (30 fps)" }, { value: "15", label: "Lighter (15 fps)" }]} onChange={value => hub.setVideoRate(value === "15" ? 15 : 30)} />
  </Row>;
}

/** Camera lock as a switch row (brightness, colour and focus stay fixed), with Re-lock next to it. */
function CameraLockRow({ lock }: { lock: ReturnType<typeof useCameraLock> }) {
  const status = !lock.available ? "Camera lock works only with a webcam on this computer." : lock.note || (!lock.supported ? "Not supported by this browser or camera" : lock.enabled ? "" : "Camera lock is off.");
  return <div data-testid="camera-lock">
    <Row label="Camera lock" note="Keeps brightness, colour and focus fixed so card reading stays steady.">
      {lock.supported ? <button type="button" className={d.mini} disabled={!lock.available || !lock.enabled || lock.busy} onClick={() => void lock.relock()}>Re-lock</button> : null}
      <Switch on={lock.enabled} disabled={!lock.available || lock.busy} onChange={on => void lock.setEnabled(on)} label="Camera lock" testId="camera-lock-switch" />
    </Row>
    {status ? <Hint role="status">{status}</Hint> : null}
  </div>;
}

/** The voice settings. The live meter, Mute and the Heard chip stay in the bottom bar. */
export type DrawerVoice = {
  /** The microphones this computer has. Labels are empty until the browser gave mic permission. */ mics: MediaDeviceInfo[];
  /** The chosen microphone. Empty is the system default. */ micId: string; onMic: (id: string) => void;
  ptt: boolean; onPtt: (on: boolean) => void;
  /** Voice commands are on: show push-to-talk, the voice method and the example commands. */ recognition: boolean;
  /** The voice method dropdown (and the voice test tools). */ method: ReactNode;
};

export type DrawerSettingsProps = {
  room: RemoteRoom;
  matchTimeControl?: ReactNode;
  /** Null when the table has no voice. */ voice: DrawerVoice | null;
  /** My camera and the admin gate (the same object as the webcam menu gets). */ setup: CameraMenuSetup;
  /** The one virtual board switch for my screen (1v1 only: absent on a 3-way or 4-way table). The W key and the top bar button do the same. */ board?: { on: boolean; onChange: (on: boolean) => void };
  /** DuelCam 1v1 or solo: my seat header has the mat switches (Auto-detect, Overlay, GPU / CPU). */ seatControls?: boolean;
  /** Scroll to this section when it changes (`n` makes a repeat of the same section count). */ jump?: { id: string; n: number } | null; /** Closes the drawer (Fit and Adjust use it on a phone, so the calibration view shows). */ onClose?: () => void; /** The scroll is done: the table forgets the jump, so a later open of the tab starts at the top. */ onJumped?: () => void;
  /** Optional handler when the player chooses "Run Guided Setup again" in Settings. */ onRunGuidedSetup?: () => void;
};

/** The section names in the order of the page. A chip shows only for a section that is on this page. */
const SECTION_LABELS: Record<string, string> = { camera: "Camera", look: "Theme", board: "Board", detection: "Detection", cards: "Cards", timer: "Match timer", voice: "Voice", admin: "Admin" };

/**
 * Settings tab: every setting in one place, in sections: Camera, Board, Detection, Cards, Match timer, Voice, Admin (admins only, last).
 * The search box hides the rows that do not match; the chips jump to a section. Hotkeys show next to the rows that have one.
 * The webcam "Camera" menu keeps only quick actions (camera on/off, scan, read, freeze, token).
 */
export function SettingsTab({ room, voice, matchTimeControl, setup, board, seatControls, jump, onJumped, onClose, onRunGuidedSetup }: DrawerSettingsProps) {
  const hub = useVideoHub();
  const hoverFreeze = useHoverFreeze();
  const phone = hub.phones.some(item => item.seat === room.mySeat && item.kind !== "desktop");
  const inActivity = !!useActivityTableSlot();
  // DuelCam Activity: the browser companion sends the video, so the in-frame camera lock has nothing to lock.
  const [companion] = useState(companionCameraMode);
  const playing = room.mySeat >= 0;
  const userId = room.seats.find(seat => seat.seat === room.mySeat)?.userId ?? undefined;
  const [overlayShown] = useGridPreference(userId, true);
  const [guidedBusy, setGuidedBusy] = useState(false);
  const [guidedError, setGuidedError] = useState<string | null>(null);
  const runGuidedSetup = useCallback(async () => {
    if (userId === undefined || guidedBusy) return;
    resetDuelcamSetup(userId);
    if (onRunGuidedSetup) {
      onRunGuidedSetup();
      onClose?.();
      return;
    }
    setGuidedError(null);
    setGuidedBusy(true);
    try {
      const practice = await createPracticeTable();
      const returnTo = remoteTableHref(room.slug);
      remoteNavigate(`/duels/remote/${encodeURIComponent(practice.slug)}?guided=1&returnTo=${encodeURIComponent(returnTo)}`);
    } catch (error) {
      setGuidedError(error instanceof Error ? error.message : "Could not open guided setup. Try again.");
    } finally {
      setGuidedBusy(false);
    }
  }, [userId, guidedBusy, onRunGuidedSetup, onClose, room.slug]);
  // DuelCam 1v1 or solo, my own seat: my seat header has Auto-detect, Overlay and GPU/CPU (the board follows Auto-detect),
  // so the page shows three cards (Camera Source, Playmat Setup, Overlay HUD) without those switches.
  const grouped = inActivity && playing && !!seatControls;
  const [query, setQuery] = useState("");
  const [ids, setIds] = useState<string[]>([]);
  const [none, setNone] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const find = useRef<HTMLDivElement>(null);
  const top = useRef<HTMLDivElement>(null);
  // A section title that a chip scrolls to stops just below the sticky part: the whole bar on desktop, only the search box on a phone.
  useEffect(() => {
    const bar = find.current, first = top.current, node = body.current; if (!bar || !first || !node || typeof ResizeObserver === "undefined") return;
    const size = () => node.style.setProperty("--find-h", `${(getComputedStyle(bar).display === "contents" ? first : bar).offsetHeight + 4}px`);
    size(); const watch = new ResizeObserver(size); watch.observe(bar); watch.observe(first);
    return () => watch.disconnect();
  }, []);
  // Search works on the page itself: a row or section that does not match gets `hidden`. A closed group with a match opens.
  useEffect(() => {
    const node = body.current; if (!node) return;
    const apply = () => {
      const q = query.trim().toLowerCase();
      let shown = 0;
      for (const sec of node.querySelectorAll<HTMLElement>("[data-sec]")) {
        const rows = sec.querySelectorAll<HTMLElement>("[data-row]");
        const titleHit = !q || (sec.dataset.title ?? "").toLowerCase().includes(q);
        let any = false;
        rows.forEach(row => { const hit = titleHit || (row.textContent ?? "").toLowerCase().includes(q); row.hidden = !hit; if (hit) any = true; });
        sec.hidden = !(titleHit || any); if (!sec.hidden) shown++;
        if (q && any && !titleHit) sec.querySelectorAll("details").forEach(group => { if (!group.open && group.querySelector("[data-row]:not([hidden])")) group.open = true; });
      }
      setNone(!!q && shown === 0);
      const next = Array.from(node.querySelectorAll<HTMLElement>("[data-sec]")).map(sec => sec.dataset.sec ?? "");
      setIds(cur => cur.join() === next.join() ? cur : next);
    };
    apply();
    const watch = new MutationObserver(apply); watch.observe(node, { childList: true, subtree: true });
    return () => watch.disconnect();
  }, [query]);
  const go = (id: string) => { setQuery(""); requestAnimationFrame(() => body.current?.querySelector<HTMLElement>(`[data-sec="${id}"]`)?.scrollIntoView({ block: "start" })); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (jump) { go(jump.id); onJumped?.(); } }, [jump]);
  // DuelCam Activity: no search bar or jump chips. The page is short, so it opens straight on the controls.
  return <>
    {!inActivity ? <div className={d.find} ref={find} data-testid="settings-find">
      <div className={d.findTop} ref={top}>
        <input type="search" className={d.search} value={query} onChange={event => setQuery(event.target.value)} placeholder="Search settings" aria-label="Search settings" data-testid="settings-search" />
      </div>
      <nav className={d.chips} aria-label="Settings sections">
        {ids.map(id => <button key={id} type="button" className={d.chip} data-testid={`settings-jump-${id}`} onClick={() => go(id)}>{SECTION_LABELS[id] ?? id}</button>)}
      </nav>
    </div> : null}
    {guidedError ? <p role="alert" data-testid="guided-setup-error">{guidedError}</p> : null}
    <div ref={body}>
      {grouped ? <div className={d.bentoGrid} data-testid="settings-cards">
        <CameraSourceCard room={room} />
        <PlaymatCard playerId={userId} onClose={onClose} onRunGuidedSetup={userId !== undefined ? () => void runGuidedSetup() : undefined} guidedBusy={guidedBusy} />
        {overlayShown ? <Bento id="overlay" title="Overlay HUD"><MatOverlayControls /></Bento> : null}
      </div> : <>
      <Group id="camera" title="Camera">
        {playing ? <CameraRows room={room} setup={setup} /> : null}
        <Row label="Camera source" stack testId="camera-source"><PhonePairing room={room} /></Row>
        <VideoRateRow />
        {!companion && hub.cameraLock ? <CameraLockRow lock={hub.cameraLock} /> : null}
        {playing && userId !== undefined ? <Row label="Guided setup" note="Walk through camera, 180° flip, zones, and a quick card test." testId="guided-setup-row">
          <button type="button" className={d.mini} disabled={guidedBusy} data-testid="run-guided-setup" onClick={() => void runGuidedSetup()}>
            {guidedBusy ? "Opening…" : "Run Guided Setup again"}
          </button>
        </Row> : null}
      </Group>
      {board ? <Group id="board" title="Board">
        <Row label={<>Virtual board <span className={d.beta}>BETA</span></>} keys="W" note="Shows or hides the virtual board under both webcams. The board keeps running. Remembered for you." testId="board-row">
          <Switch on={board.on} onChange={board.onChange} label="Virtual board" testId="board-switch" /></Row>
      </Group> : null}</>}
      <Group id="look" title="Theme"><DuelcamThemePicker /></Group>
      <DetectionSection room={room} phone={phone} onClose={onClose} grouped={grouped} />
      <Group id="cards" title="Cards">
        <Row label="Freeze while hovering a card" note="Freezes the frame when the pointer rests on a camera."><Switch on={hoverFreeze} onChange={writeHoverFreeze} label="Freeze while hovering a card" testId="hover-freeze" /></Row>
        {inActivity ? <Hint><kbd className={d.key}>S</kbd> Rescan · <kbd className={d.key}>R</kbd> Read board · <kbd className={d.key}>F</kbd> Freeze picture</Hint> : <>
        <Row label="Rescan field" keys="S" keys2="Shift+R" note="The Rescan button on your webcam. Clears what was read and reads the mat again." />
        <Row label="Read board" keys="R" note="From the Camera menu on your webcam. Freezes the picture, then reads every card." />
        <Row label="Freeze picture" keys="F" note="From the Camera menu on any webcam." /></>}
      </Group>
      {matchTimeControl ? <Group id="timer" title="Match timer" testId="drawer-match-time">{matchTimeControl}</Group> : null}
      {voice ? <Group id="voice" title="Voice">
        <Row label="Microphone" note={voice.mics.length ? undefined : "No microphone found yet. Allow the microphone to see your devices."}>
          <ThemedSelect variant="menu" label="Microphone" hideLabel placeholder="System default" value={voice.micId} testId="mic-choice"
            choices={[{ value: "", label: "System default" }, ...voice.mics.filter(mic => mic.deviceId && mic.deviceId !== "default").map((mic, index) => ({ value: mic.deviceId, label: mic.label || `Microphone ${index + 1}` }))]} onChange={voice.onMic} /></Row>
        {voice.recognition ? <>
          <Row label="Push to talk" keys="V" note="Hold V to speak a command. Off by default."><Switch on={voice.ptt} onChange={voice.onPtt} label="Push to talk" testId="ptt-toggle" /></Row>
          <Row label="Voice method" stack>{voice.method}</Row>
          <Hint>Say &quot;undo&quot;, &quot;pass turn&quot;, &quot;attack directly with Ash&quot;.</Hint></> : null}
      </Group> : null}
      <AdminSection setup={setup} />
    </div>
    {none ? <p className={d.hint} role="status" data-testid="settings-none">No setting matches &quot;{query.trim()}&quot;.</p> : null}
  </>;
}

/** Admin tab: only the table-wide tools. The camera and vision tools are in the webcam "..." menu. */
export function AdminTab({ room, isAdmin }: { room: RemoteRoom; isAdmin: boolean }) {
  const tables = useAdminWatchTables();
  const others = (tables ?? []).filter(table => table.slug !== room.slug && table.status !== "ended");
  if (!isAdmin) return null;
  return <Group id="tables" title="Tables" testId="drawer-tables">
    {others.length ? <div className={d.links}>{others.map(table => <a key={table.slug} href={adminWatchHref(table.slug)} data-testid={`admin-watch-${table.slug}`}>Watch · {remoteFormatName(table.format?.id)} · {table.seats.length}/{table.seatCount} seats{table.visibility === "private" ? " · private" : ""}</a>)}</div>
      : tables ? <p className={d.hint} role="status" data-testid="admin-tables-empty">No other live tables right now. A table that opens shows up here, and you can watch it.</p>
        : <div className={d.skel} role="status" aria-label="Loading tables" data-testid="admin-tables-loading"><i /><i /><i /></div>}
  </Group>;
}
