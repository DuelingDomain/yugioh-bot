"use client";

import { REMOTE_TABLE_TALK } from "@/lib/remote/table-talk";
import { inActivity, publicOrigin } from "@/lib/activity/runtime";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Camera, Check, ExternalLink, Keyboard, LoaderCircle, Maximize2, Mic, MonitorUp, RefreshCw, ScanLine, Smartphone, TriangleAlert } from "lucide-react";
import useSWR from "swr";
import { ConnectionState } from "livekit-client";
import type { RemoteRoom } from "@yugidraft/shared/remote";
import type { FieldCalibration, FieldFormat } from "@yugidraft/vision";
import { cx, SheetButton, SheetSegmented } from "@/components/duel/sheet-ui";
import { ThemedSelect as SheetSelect } from "@/components/ui/themed-select";
import ui from "@/components/duel/sheet-ui.module.css";
import { DESKTOP_COMPANION_CAMERA_KEY, loadFieldCalibrationRecord, saveFieldCalibration } from "@/lib/remote/use-field-watcher";
import { FieldOrientationControls } from "../field-orientation";
import { LobbyZonesStep } from "./lobby-zones-step";
import { LobbyZonesView } from "./lobby-zones-view";
import { PreviewGrid } from "./lobby-preview-grid";
import { MatOverlayControls } from "./mat-overlay-controls";
import { readGridPref, useFieldDebugEnabled, useFieldDeveloper, writeGridPref } from "@/lib/remote/zone-grid";
import { rememberOverlayBeforeAuto, takeOverlayBeforeAuto } from "./mat-transition";
import { defaultSideFor } from "@/lib/remote/zone-grid";
import { FieldCalibrationControl } from "../field-calibration";
import { FIELD_CAMERA_CONSTRAINTS, markCameraReady, readSavedCamera, saveCamera, savedCameraIfPresent } from "./camera-choice";
import { markDuelcamSetupCompleted, readDuelcamSetup, updateDuelcamSetup, useDuelcamSetup } from "@/lib/remote/duelcam-setup";
import { turnPoint, useFeedRotation } from "@/lib/remote/feed-rotation";
import { ZonesNudge } from "./zones-nudge";
import { RotateFeedButton } from "./rotate-feed-button";
import { cardReaderInstalled, detectCards, prewarmRecognizer } from "./recognizer";
import { readableCards, toFeedCards } from "./quads";
import { useVideoHub } from "./video-hub";
import { companionCameraMode, useCompanionCamera } from "./companion-camera";
import { RecognitionSetting } from "./recognition-setting";
import { SeatStage, SeatTile, SeatWaiting } from "./seat-stage";
import { camerasKey, type LobbyCameras } from "./camera-heartbeat";
import { CameraLockControl } from './camera-lock-control';
import { optimizeRecognitionCapture, releaseCameraLock } from '@/lib/remote/camera-lock';
import { useCameraLock } from '@/lib/remote/use-camera-lock';
import { isTournamentTable, tournamentDetectionDefault } from "@/lib/remote/tournament-detection";
import { tableAutoDetect, saveTapChoice } from "@/lib/remote/tap-offer";
import type { LobbySetup } from "./lobby-checklist";
import s from "./lobby-camera-preview.module.css";
import { CameraSafetyControls, HiddenFeed, SAFETY_SEAT_ATTR, useCameraSafety } from "./camera-safety";
import { CameraDock, DockSlot, GreenroomContext, StageHero, useGreenroom, type GreenroomSlots } from "./lobby-camera-dock";
import { NO_CAMERA_ENABLED, PHONE_CAMERA_ENABLED, VIRTUAL_FIELD_ENABLED } from "./hidden-controls";
import { useSetupHelp } from "./setup-help/setup-help";
import { stageText, type LocalCamera } from "@/lib/remote/setup-help";
import g from "./activity-greenroom.module.css";
import { deckSheetRoot } from "./deck-sheet";

export type CameraMode = "webcam" | "phone" | "manual";
type Point = { x: number; y: number };
type CheckState = "starting" | "none" | "found" | "unavailable";
/** What the webcam panel tells its parent: the camera shows video, the zones sit on the mat, a card was read once. */
type WebcamCheck = { camera: boolean; zones: boolean; cardCheck: boolean; cardSkipped: boolean; /** Why there is no picture, for the table's setup status. */ local?: LocalCamera | null; remembered?: boolean };
type Problem = { kind: "denied" | "none" | "busy" | "insecure" | "other"; message: string };

const MODES: readonly { value: CameraMode; label: string; icon: React.ReactNode }[] = [
  { value: "webcam", label: "Webcam", icon: <Camera size={15} strokeWidth={1.6} aria-hidden /> },
  ...(PHONE_CAMERA_ENABLED ? [{ value: "phone" as const, label: "Phone", icon: <Smartphone size={15} strokeWidth={1.6} aria-hidden /> }] : []),
];
/** A card stays "found" for this long after the last frame that showed one, so a steady hand does not flicker. */
const FOUND_HOLD_MS = 1800;
const CHECK_EVERY_MS = 650;
const CHECK_WIDTH = 960;

/** The key the table watcher saves this seat's calibration under (see AutoFieldWatcher). */
const setupUserOf = (room: RemoteRoom) => room.seats.find(seat => seat.seat === room.mySeat)?.userId ?? undefined;
const seatKeyOf = (room: RemoteRoom) => `${room.guildId}:${room.seats.find(seat => seat.seat === room.mySeat)?.userId ?? "local"}:${room.mySeat}`;
const formatOf = (room: RemoteRoom): FieldFormat => (room.format?.id ?? room.state.deckChecks.format.id) as FieldFormat;
const nameOf = (error: unknown) => (error instanceof DOMException ? error.name : error instanceof Error ? error.name : "");

function problemOf(error: unknown): Problem {
  const name = nameOf(error);
  if (name === "NotAllowedError" || name === "SecurityError") return { kind: "denied", message: "The browser blocked the camera. Allow it for this site in the address bar, then try again." };
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError") return { kind: "none", message: PHONE_CAMERA_ENABLED ? "No camera found. Plug one in, or use your phone as the camera." : "No camera found. Plug in a webcam, then try again." };
  if (name === "NotReadableError" || name === "AbortError") return { kind: "busy", message: "The camera is busy. Close other apps or tabs that use it, then try again." };
  if (error instanceof Error && /HTTPS|localhost/.test(error.message)) return { kind: "insecure", message: error.message };
  return { kind: "other", message: "The camera could not start. Try again." };
}

/** True when the browser already holds this permission, so asking again shows no prompt. Unsupported browsers answer false. */
async function permissionGranted(name: "camera" | "microphone"): Promise<boolean> {
  try { return (await navigator.permissions.query({ name: name as PermissionName })).state === "granted"; } catch { return false; }
}

function useQr(url: string) {
  const [qr, setQr] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!url) { setQr(""); return; }
    let live = true; setFailed(false);
    void import("qrcode").then(q => q.toDataURL(url, { width: 220, margin: 1, errorCorrectionLevel: "L" })).then(value => { if (live) setQr(value); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [url]);
  return { qr, failed };
}

/**
 * One seat's live feed from table video. Click a face-up card to test the reader on that seat's camera.
 * The test ids are the ones the phone e2e uses.
 */
async function calibrationCards(frame:HTMLCanvasElement){
  const result=await detectCards(await createImageBitmap(frame));
  if(result.status!=='ready')throw new Error(result.note);
  return result.cards;
}
function SeatFeed({ seat, name, room, cameraKey, camKind = "phone", autoDetect = false, onRead, remote = false, tile = false, source: sourceName }: { seat: number; name: string; /** Another person's camera: Hide and Report under it. */ remote?: boolean; /** DuelCam: the picture of another seat's stage tile (the tile has the name, Hide and Report). */ tile?: boolean; room?:RemoteRoom; cameraKey?:string;
  /** What films the mat: it sets the first guess of the player's side. The DuelCam webcam companion is a webcam. */ camKind?: "webcam" | "phone"; autoDetect?:boolean; /** Tells the setup checklist whether a test read found a card. */ onRead?: (found: boolean) => void; /** DuelCam stage badge: "Webcam" or "Phone". */ source?: string }) {
  const hub = useVideoHub();
  // DuelCam green room: my own feed fills the stage; its small controls go to the dock.
  const green = !!useGreenroom() && !remote;
  const safety = useCameraSafety();
  const veiled = remote && !!safety?.hidden(seat);
  const source = veiled ? null : hub.sourceFor(seat);
  const video = useRef<HTMLVideoElement>(null);
  const [calibration,setCalibration]=useState<FieldCalibration>();
  const [phonePlaced,setPhonePlaced]=useState(false);
  const setupUser=room?setupUserOf(room):undefined,{setup}=useDuelcamSetup(setupUser);
  const own=!!room&&!remote,rotation=useFeedRotation(setupUser,own?cameraKey:undefined);
  /** A detected grid on the picture that is not saved yet. */
  const [draft,setDraft]=useState<FieldCalibration|null>(null);
  const [calibrating,setCalibrating]=useState(false);
  const seatKey=room?seatKeyOf(room):undefined;
  useEffect(()=>{const record=seatKey?loadFieldCalibrationRecord(seatKey,cameraKey):undefined;setCalibration(record?.calibration);setPhonePlaced(record?.placed??false);setDraft(null);},[seatKey,cameraKey]);
  const saveCalibration=(grid:FieldCalibration,placed?:boolean)=>{if(seatKey){saveFieldCalibration(seatKey,grid,cameraKey,{placed,captureSize:video.current?.videoWidth?{width:video.current.videoWidth,height:video.current.videoHeight}:undefined});setCalibration(grid);if(placed!==undefined)setPhonePlaced(placed);}};
  const confirmZones=(grid:FieldCalibration)=>{saveCalibration(grid,true);setDraft(null);setCalibrating(false);markDuelcamSetupCompleted(setupUser);};
  const goWithoutZones=()=>{setDraft(null);markDuelcamSetupCompleted(setupUser,{withoutZones:true});};
  const inFlight = useRef(false);
  const [note, setNote] = useState("");
  const [reading, setReading] = useState(false);
  const [ratio, setRatio] = useState(16 / 9);
  useEffect(() => { const element = video.current; if (element && source) return source.attach(element); }, [source]);
  async function read(clientX?: number, clientY?: number) {
    if (inFlight.current) return;
    const element = video.current; if (!element?.videoWidth) return;
    const box = element.getBoundingClientRect(), scale = Math.min(box.width / element.videoWidth, box.height / element.videoHeight);
    const width = element.videoWidth * scale, height = element.videoHeight * scale;
    const x = clientX === undefined ? 0.5 : (clientX - box.left - (box.width - width) / 2) / width;
    const y = clientY === undefined ? 0.5 : (clientY - box.top - (box.height - height) / 2) / height;
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    const at = rotation.point({ x, y });
    inFlight.current = true; setReading(true); setNote("Reading on the feed owner's desktop…");
    try { const result = await hub.read(seat, at.x, at.y); setNote(result.guesses[0]?.name || result.note || "No card found. Try more light and move closer."); if (result.guesses[0]?.name) onRead?.(true); }
    catch (e) { setNote(e instanceof Error ? e.message : "Could not read this frame"); }
    finally { inFlight.current = false; setReading(false); }
  }
  if (tile && source) return <div className={g.feed}>
    <div className={cx(s.view, g.view)} style={{ "--ar": ratio.toFixed(4) } as React.CSSProperties}>
      <button type="button" className={s.feedButton} disabled={reading} title="Click a card to test the reader." aria-label={`Test card reader on ${name}'s camera`} data-testid={`lobby-phone-feed-${seat}`}
        onPointerDown={event => { if (event.button === 0 && event.isPrimary) void read(event.clientX, event.clientY); }}
        onClick={event => { if (event.detail === 0) void read(); }}>
        <video ref={video} className={cx(s.video, g.video)} autoPlay playsInline muted aria-label={`${name}'s camera`}
          onLoadedMetadata={event => { const el = event.currentTarget; if (el.videoWidth && el.videoHeight) setRatio(el.videoWidth / el.videoHeight); }} />
      </button>
      <span className={g.liveBadge} title={`${name} · ${hub.health(seat).label}`}><i aria-hidden />Live</span>
    </div>
    <p className={g.tileNote} role="status" data-testid={`lobby-phone-read-${seat}`}>{note}</p>
  </div>;
  if (veiled) return <div className={s.feed} {...{ [SAFETY_SEAT_ATTR]: seat }}><div className={s.view} style={{ "--ar": ratio.toFixed(4) } as React.CSSProperties}><HiddenFeed seat={seat} name={name} /></div><CameraSafetyControls seat={seat} name={name} /></div>;
  if (!source) return null;
  const shownGrid = room && (autoDetect || draft) ? <PreviewGrid calibration={draft ?? calibration} guess={!!draft} format={formatOf(room)} kind={camKind} ratio={ratio} activity={green} rotated={rotation.rotated} /> : null;
  const nudge = own ? <ZonesNudge key={cameraKey} compact={green} video={() => video.current} side={defaultSideFor(camKind)} saved={phonePlaced} skipped={setup.playsWithoutZones} rotation={rotation} draft={draft} onDraft={setDraft}
    onConfirm={confirmZones} onAdjust={() => setCalibrating(true)} onSkip={goWithoutZones} /> : null;
  const editor = own && calibrating ? <FieldCalibrationControl activity={green} rotated={rotation.rotated} defaultSide={defaultSideFor(camKind)} video={video.current} format={formatOf(room)} initialCalibration={draft ?? calibration} placed={phonePlaced || !!draft} detectCalibrationCards={calibrationCards}
    onSave={confirmZones} onCancel={() => setCalibrating(false)} /> : null;
  if (green && room) return <div className={g.feed}>
    <div className={cx(s.view, g.view)} style={{ "--ar": ratio.toFixed(4) } as React.CSSProperties}>
      <button type="button" className={s.feedButton} disabled={reading} aria-label={`Test card reader on ${name}'s camera`} data-testid={`lobby-phone-feed-${seat}`}
        onPointerDown={event => { if (event.button === 0 && event.isPrimary) void read(event.clientX, event.clientY); }}
        onClick={event => { if (event.detail === 0) void read(); }}>
        <video ref={video} className={cx(s.video, g.video)} style={rotation.style} autoPlay playsInline muted data-pip-cam={remote ? undefined : "lobby"}
          onLoadedMetadata={event => { const el = event.currentTarget; if (el.videoWidth && el.videoHeight) setRatio(el.videoWidth / el.videoHeight); }} />
      </button>
      {shownGrid}
      <RotateFeedButton rotation={rotation} className={s.rotateCorner} />
      <span className={g.liveBadge} title={`${name} · ${hub.health(seat).label}`}><i aria-hidden />Live{sourceName ? ` · ${sourceName}` : ""}</span>
    </div>
    <DockSlot name="status"><p className={g.readNote} role="status" data-testid={`lobby-phone-read-${seat}`}>{note || "Click a card on the stage to test the reader."}</p>{nudge}</DockSlot>
    {/* One Playmat zones card in Settings: a status line and one button. Direction, fit and drag all live in the setup screen. */}
    {autoDetect ? <DockSlot name="advanced"><section className={g.zones} aria-label="Playmat zones" data-testid="activity-playmat-zones" data-saved={phonePlaced || undefined}>
      <div className={g.zonesHead}><span className={g.zonesTitle}>Playmat zones</span>
        <span className={g.zonesState} role="status">{phonePlaced ? <><Check size={13} strokeWidth={2.2} aria-hidden /> Zones saved</> : "Using default layout"}</span></div>
      <SheetButton kind="primary" size="sm" block className={g.zonesGo} onClick={()=>setCalibrating(true)} data-testid="activity-setup-zones">Set up playmat zones</SheetButton>
      <MatOverlayControls compact />
    </section></DockSlot> : null}
    {editor}
  </div>;
  return <div className={s.feed} {...(remote ? { [SAFETY_SEAT_ATTR]: seat } : {})}>
    <div className={s.view} style={{ "--ar": ratio.toFixed(4) } as React.CSSProperties}>
      <button type="button" className={s.feedButton} disabled={reading} aria-label={`Test card reader on ${name}'s camera`} data-testid={`lobby-phone-feed-${seat}`}
        onPointerDown={event => { if (event.button === 0 && event.isPrimary) void read(event.clientX, event.clientY); }}
        onClick={event => { if (event.detail === 0) void read(); }}>
        <video ref={video} className={s.video} style={rotation.style} autoPlay playsInline muted data-pip-cam={remote ? undefined : "lobby"}
          onLoadedMetadata={event => { const el = event.currentTarget; if (el.videoWidth && el.videoHeight) setRatio(el.videoWidth / el.videoHeight); }} />
      </button>
      {shownGrid}
      {own ? <RotateFeedButton rotation={rotation} className={s.rotateCorner} /> : null}
      <span className={s.chip}><i aria-hidden /> {name} · {hub.health(seat).label}</span>
    </div>
    {remote ? <CameraSafetyControls seat={seat} name={name} /> : null}
    {nudge}
    {room&&autoDetect?<><FieldOrientationControls calibration={calibration&&rotation.grid(calibration)} defaultSide={rotation.side(defaultSideFor(camKind))} onChange={grid=>saveCalibration(rotation.grid(grid))}/>
      <SheetButton size="sm" onClick={()=>setCalibrating(true)}>Calibrate phone zones</SheetButton></>:null}
    {editor}
    <p className={s.readHint}>Click a face-up card to test the reader.</p>
    <p className={cx(ui.hint, s.readNote)} role="status" data-testid={`lobby-phone-read-${seat}`}>{note}</p>
  </div>;
}

/** Webcam: own preview stream, mic meter and a card check. Everything is released when this unmounts. */
function WebcamPanel({ room, voiceRecognition, autoDetect, onCheck, onUsePhone }: { room: RemoteRoom; voiceRecognition: boolean; autoDetect:boolean; onCheck?: (check: WebcamCheck) => void; /** Switch this seat to the phone / browser camera page. */ onUsePhone?: () => void }) {
  // With no player talk and no voice commands nothing here needs a mic: no test row and no permission check, so the browser never asks.
  const micTest = voiceRecognition || (REMOTE_TABLE_TALK && !room.solo);
  // DuelCam green room (Discord allows the camera in the frame): the preview fills the stage, the settings sit in Advanced.
  const green = !!useGreenroom();
  const video = useRef<HTMLVideoElement>(null);
  const meter = useRef<HTMLSpanElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const run = useRef(0);
  const [live, setLive] = useState(false);
  const [starting, setStarting] = useState(false);
  // The preview starts by itself only when the browser already allows the camera. Otherwise the person turns it on.
  const [asked, setAsked] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [cameraId, setCameraId] = useState("");
  const [size, setSize] = useState({ w: 16, h: 9 });
  const [micWanted, setMicWanted] = useState(false);
  const [mic, setMic] = useState<"starting" | "on" | "heard" | "off">("starting");
  const [check, setCheck] = useState<CheckState>("starting");
  const [seenOnce, setSeenOnce] = useState(false);
  const setupUser = setupUserOf(room), { setup } = useDuelcamSetup(setupUser);
  /** Finished before this lobby opened. A setup finished here still asks for the card check. */
  const [doneBefore] = useState(() => readDuelcamSetup(setupUser).duelcamSetupCompleted);
  /** The open camera is the one the player saved before. */
  const [knownCamera, setKnownCamera] = useState(false);
  const [draft, setDraft] = useState<FieldCalibration | null>(null);
  const [outlines, setOutlines] = useState<Point[][]>([]);
  const [calibrating, setCalibrating] = useState(false);
  // The large check view (live feed + grid), opened by Expand, a click on the picture, or a saved calibration.
  const [checking, setChecking] = useState(false);
  const expandButton = useRef<HTMLButtonElement>(null);
  const seatKey = seatKeyOf(room);
  const [calibration,setCalibration]=useState<FieldCalibration>();
  // "Calibrated" = the saved flag the table reads too (zones placed on the mat, not only a side picked).
  // Before the camera runs there is no camera to match, so no state is shown.
  const [placed,setPlaced]=useState(false),[layoutChanged,setLayoutChanged]=useState(false),[cameraLabel,setCameraLabel]=useState("");
  const [aspectChanged,setAspectChanged]=useState(false);
  const debugAllowed=useFieldDeveloper(),debugEnabled=useFieldDebugEnabled();
  const calibrated=live&&autoDetect&&placed;
  const remembered=live&&doneBefore&&knownCamera&&!layoutChanged&&(placed||setup.playsWithoutZones);
  const rotation=useFeedRotation(setupUser,cameraId||undefined,cameraLabel||undefined);
  const cardSkipped=check==="unavailable";
  // The browser shows its permission question while the camera starts.
  const [prompting, setPrompting] = useState(false);
  const local: LocalCamera | null = problem ? problem.kind === "denied" ? "blocked" : problem.kind === "none" ? "no-camera" : problem.kind === "busy" ? "in-use" : "stopped"
    : starting ? prompting ? "permission" : "starting" : null;
  useEffect(()=>{onCheck?.({camera:live,zones:calibrated,cardCheck:seenOnce,cardSkipped,remembered,local});},[onCheck,live,calibrated,seenOnce,cardSkipped,remembered,local]);
  const cameraLock = useCameraLock(live ? stream.current?.getVideoTracks()[0] : undefined,
    `${room.guildId}:${room.seats.find(seat => seat.seat === room.mySeat)?.userId ?? 'local'}`,
    { video: () => video.current, corners: () => calibrated ? calibration?.corners : undefined });
  const readCalibration=useCallback(()=>{const record=loadFieldCalibrationRecord(seatKey,cameraId||undefined,cameraLabel||undefined,live?{width:size.w,height:size.h}:undefined);setCalibration(record.calibration);setPlaced(record.placed);setLayoutChanged(record.layoutChanged||!!record.aspectChanged);setAspectChanged(!!record.aspectChanged);},[seatKey,cameraId,cameraLabel,live,size.w,size.h]);
  const saveCalibration=(grid:FieldCalibration,placedNow?:boolean)=>{saveFieldCalibration(seatKey,grid,cameraId||undefined,{label:cameraLabel||undefined,placed:placedNow,captureSize:{width:size.w,height:size.h}});readCalibration();};
  useEffect(() => { readCalibration(); }, [readCalibration]);
  // A detected grid belongs to one camera picture.
  useEffect(() => { setDraft(null); }, [cameraId, live]);
  /** The player settled on this camera, also when it only opened because the saved one is gone. */
  const finishSetup=(withoutZones:boolean)=>{setDraft(null);if(!live){updateDuelcamSetup(setupUser,{playsWithoutZones:withoutZones});return;}if(cameraId)saveCamera(cameraId,setupUser,cameraLabel);markDuelcamSetupCompleted(setupUser,{withoutZones});};
  const confirmZones=(grid:FieldCalibration)=>{saveCalibration(grid,true);finishSetup(false);};

  const release = useCallback(async () => {
    const media = stream.current; stream.current = null;
    if (!media) return;
    await Promise.all(media.getVideoTracks().map(releaseCameraLock));
    media.getTracks().forEach(track => track.stop());
  }, []);
  const start = useCallback(async (wanted: string) => {
    const id = ++run.current;
    setAsked(true); setLive(false); setStarting(true); setProblem(null); setOutlines([]); setPrompting(false);
    void permissionGranted("camera").then(granted => { if (id === run.current) setPrompting(!granted); });
    await release();
    if (id !== run.current) return;
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("The camera needs HTTPS or localhost and browser permission.");
      // A remembered camera can be gone. Fall back to the default camera only then, not when the browser blocks it.
      const media = wanted
        ? await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: wanted }, ...FIELD_CAMERA_CONSTRAINTS }, audio: false }).catch(error => {
          if (nameOf(error) !== "NotFoundError" && nameOf(error) !== "OverconstrainedError") throw error;
          return navigator.mediaDevices.getUserMedia({ video: FIELD_CAMERA_CONSTRAINTS, audio: false });
        })
        : await navigator.mediaDevices.getUserMedia({ video: FIELD_CAMERA_CONSTRAINTS, audio: false });
      if (id !== run.current) { media.getTracks().forEach(track => track.stop()); return; }
      stream.current = media;
      const track = media.getVideoTracks()[0];
      await optimizeRecognitionCapture(track);
      if (id !== run.current) { media.getTracks().forEach(track => track.stop()); return; }
      const settings = track?.getSettings() ?? {};
      if (settings.width && settings.height) setSize({ w: settings.width, h: settings.height });
      setCameraId(settings.deviceId ?? wanted); setCameraLabel(track?.label ?? "");
      // The table opens the camera saved here, so it gets the same device (and the same calibration key).
      // A default camera that opened only because the saved one is unplugged does not replace the saved choice.
      const saved = readDuelcamSetup(setupUser).camera, same = !!saved && (saved.deviceId === settings.deviceId || !!saved.label && saved.label === track?.label);
      setKnownCamera(same);
      if (settings.deviceId && (same || !saved || wanted === settings.deviceId)) saveCamera(settings.deviceId, setupUser, track?.label);
      // The camera can be unplugged while the preview runs.
      track?.addEventListener("ended", () => {
        if (id !== run.current) return;
        markCameraReady(room.slug, false);
        setLive(false); setOutlines([]);
        setProblem({ kind: "other", message: "The camera stopped. Plug it in again, or pick another camera." });
      });
      setLive(true);
      try { setDevices((await navigator.mediaDevices.enumerateDevices()).filter(device => device.kind === "videoinput")); } catch { /* the list is optional */ }
    } catch (error) { if (id === run.current) { await release(); setProblem(problemOf(error)); } }
    finally { if (id === run.current) setStarting(false); }
  }, [release, room.slug, setupUser]);
  /** The saved camera, also under a new device id. Before permission the browser hides the ids, so then the saved id is tried as it is. */
  const startSaved = useCallback(async () => start(await savedCameraIfPresent(setupUser) ?? readSavedCamera(setupUser)), [start, setupUser]);
  useEffect(() => {
    let off = false;
    void (async () => {
      const camera = await permissionGranted("camera");
      if (off) return;
      if (camera) void startSaved();
    })();
    return () => { off = true; run.current++; void release(); };
  }, [startSaved, release, micTest]);
  // The table opens its camera by itself after Start, but only if this preview worked.
  useEffect(() => { if (live) markCameraReady(room.slug, true); }, [live, room.slug]);
  useEffect(() => {
    const refresh = () => { void navigator.mediaDevices?.enumerateDevices().then(all => setDevices(all.filter(device => device.kind === "videoinput"))).catch(() => undefined); };
    navigator.mediaDevices?.addEventListener?.("devicechange", refresh);
    return () => navigator.mediaDevices?.removeEventListener?.("devicechange", refresh);
  }, []);

  const attach = useCallback((element: HTMLVideoElement | null) => {
    video.current = element;
    if (element && stream.current && element.srcObject !== stream.current) { element.srcObject = stream.current; void element.play().catch(() => undefined); }
  }, []);
  useEffect(() => {
    const element = video.current;
    if (live && element && stream.current) { element.srcObject = stream.current; void element.play().catch(() => undefined); }
  }, [live]);

  // The mic only feeds a level bar here. Voice commands (and player talk, when on) open their own mic at the table.
  useEffect(() => {
    if (!micWanted) return;
    let off = false; let media: MediaStream | undefined; let context: AudioContext | undefined; let timer = 0; let heard = false;
    setMic("starting");
    void (async () => {
      try {
        media = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
        if (off) { media.getTracks().forEach(track => track.stop()); return; }
        context = new AudioContext();
        const analyser = context.createAnalyser(); analyser.fftSize = 512;
        context.createMediaStreamSource(media).connect(analyser);
        const data = new Uint8Array(analyser.fftSize);
        setMic("on");
        timer = window.setInterval(() => {
          analyser.getByteTimeDomainData(data);
          let sum = 0; for (const value of data) { const v = (value - 128) / 128; sum += v * v; }
          const level = Math.min(1, Math.sqrt(sum / data.length) * 5);
          meter.current?.style.setProperty("--level", level.toFixed(3));
          if (level > 0.18 && !heard) { heard = true; setMic("heard"); }
        }, 80);
      } catch { if (!off) setMic("off"); }
    })();
    return () => { off = true; window.clearInterval(timer); media?.getTracks().forEach(track => track.stop()); void context?.close().catch(() => undefined); meter.current?.style.setProperty("--level", "0"); };
  }, [micWanted]);

  // Card check: run the real card detector on the preview. Paused while the tab is hidden or the calibration is open.
  useEffect(() => {
    if (!live) { setCheck("starting"); return; }
    let off = false; let timer = 0; let lastFound = 0;
    void prewarmRecognizer();
    const tick = async () => {
      let delay = CHECK_EVERY_MS;
      const element = video.current;
      if (!document.hidden && !calibrating && element?.videoWidth) {
        const width = Math.min(CHECK_WIDTH, element.videoWidth), height = Math.round(element.videoHeight * width / element.videoWidth);
        try {
          const bitmap = await createImageBitmap(element, { resizeWidth: width, resizeHeight: height });
          const result = await detectCards(bitmap);
          if (off) return;
          if (result.status === "unavailable") { setCheck("unavailable"); return; }
          // Same test as a click on the table feed: a hand or a shadow is not a card.
          const cards = result.status === "ready" ? readableCards(toFeedCards(result.cards), { w: width, h: height }) : [];
          if (cards.length) { lastFound = Date.now(); setSeenOnce(true); setCheck("found"); setOutlines(cards.map(card => card.quad)); }
          else if (Date.now() - lastFound > FOUND_HOLD_MS) { setCheck("none"); setOutlines([]); }
          if (result.status === "error") delay = 3000;
        } catch { delay = 3000; }
      }
      if (!off) timer = window.setTimeout(() => void tick(), delay);
    };
    timer = window.setTimeout(() => void tick(), 400);
    return () => { off = true; window.clearTimeout(timer); };
  }, [live, calibrating]);

  const problemTitle = problem ? problem.kind === "denied" ? "Camera blocked" : problem.kind === "none" ? "No camera found" : problem.kind === "busy" ? "Camera busy" : "Camera unavailable" : "";
  if (problem && green) return <div className={g.fill} role="alert" data-testid="lobby-cam-problem">
    <StageHero icon={<TriangleAlert size={26} strokeWidth={1.5} />} title={problemTitle}
      actions={<>
        <SheetButton kind="primary" onClick={() => void startSaved()} data-testid="lobby-cam-retry"><RefreshCw size={15} aria-hidden /> Try again</SheetButton>
        {PHONE_CAMERA_ENABLED && inActivity() && onUsePhone ? <SheetButton kind="secondary" onClick={onUsePhone} data-testid="lobby-cam-use-phone"><Smartphone size={15} aria-hidden /> Use phone or browser camera</SheetButton> : null}
      </>}>
      <p>{inActivity() && problem.kind !== "busy"
        ? PHONE_CAMERA_ENABLED
          ? "Discord did not let this Activity use the camera. Use your phone, or open the camera page in your browser."
          : "Discord did not let this Activity use the camera. Open the camera page in your browser."
        : problem.message}</p>
    </StageHero>
  </div>;
  if (problem) return <div className={s.problem} role="alert" data-testid="lobby-cam-problem">
    <TriangleAlert size={20} strokeWidth={1.5} aria-hidden />
    <div><p className={s.problemTitle}>{problemTitle}</p>
      {/* Discord can block the camera in its Activity frame: the companion camera page (phone QR, or this computer's browser) works around it. */}
      <p className={ui.hint}>{inActivity() && problem.kind !== "busy"
        ? PHONE_CAMERA_ENABLED
          ? "Discord did not let this Activity use the camera. Use your phone, or open the camera page in your browser on this computer."
          : "Discord did not let this Activity use the camera. Open the camera page in your browser on this computer."
        : problem.message}</p></div>
    <SheetButton kind="primary" size="sm" onClick={() => void startSaved()} data-testid="lobby-cam-retry"><RefreshCw size={14} aria-hidden /> Try again</SheetButton>
    {PHONE_CAMERA_ENABLED && inActivity() && onUsePhone ? <SheetButton kind="secondary" size="sm" onClick={onUsePhone} data-testid="lobby-cam-use-phone"><Smartphone size={14} aria-hidden /> Use phone or browser camera</SheetButton> : null}
  </div>;

  const checkLine = check === "found" ? <><Check size={15} strokeWidth={2} aria-hidden /> Card found</>
    : check === "unavailable" ? <>Card reader not installed here. The check is skipped.</>
    : !live ? <>Turn on the preview to check a card.</>
    : check === "starting" ? <><LoaderCircle size={14} className={s.spin} aria-hidden /> Getting the card reader ready…</>
    : seenOnce ? <>Card check passed. Hold a card to test again.</> : <>Hold a card under the camera.</>;
  const micLine = !micWanted ? "Not tested yet." : mic === "heard" ? "Hearing you" : mic === "on" ? "Say something. The bar should move." : mic === "off" ? "Microphone blocked or missing. Voice needs it." : "Starting the microphone…";
  const ratio = size.w / size.h;

  const view = <div className={cx(s.view, green && g.view)} style={{ "--ar": ratio.toFixed(4) } as React.CSSProperties} data-found={check === "found" || undefined}
        data-expandable={live || undefined} onClick={live ? () => setChecking(true) : undefined}>
        <video ref={attach} className={cx(s.video, green && g.video)} style={rotation.style} autoPlay muted playsInline data-testid="lobby-cam-video" data-pip-cam={live ? "lobby" : undefined}
          onLoadedMetadata={event => { const el = event.currentTarget; if (el.videoWidth && el.videoHeight) setSize({ w: el.videoWidth, h: el.videoHeight }); }} />
        {live&&(draft||autoDetect&&(calibrated||layoutChanged))?<PreviewGrid calibration={draft??calibration} format={formatOf(room)} kind="webcam" rotated={rotation.rotated} guess={!!draft||!calibrated} ratio={ratio} activity={green}/>:null}
        {outlines.length ? <svg className={s.outlines} viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden>
          {outlines.map((quad, i) => <polygon key={i} points={quad.map(at => { const p = rotation.point(at); return `${p.x},${p.y}`; }).join(" ")} />)}
        </svg> : null}
        {starting ? <div className={s.veil}><LoaderCircle size={22} className={s.spin} aria-hidden /> Starting camera…</div> : null}
        {!asked && !live ? <div className={s.veil}>
          <div className={s.veilBody}>
            <SheetButton kind="primary" onClick={() => void startSaved()} data-testid="lobby-cam-start"><Camera size={16} aria-hidden /> Turn on camera preview</SheetButton>
            <p className={ui.hint}>Your browser asks for permission first.</p>
          </div>
        </div> : null}
        {live ? <div className={s.viewTools}><RotateFeedButton rotation={rotation} /><button type="button" ref={expandButton} className={s.expand} data-testid="lobby-cam-expand" onClick={event => { event.stopPropagation(); setChecking(true); }}><Maximize2 size={13} strokeWidth={1.8} aria-hidden /> Expand</button></div> : null}
        {live ? green ? <span className={g.liveBadge} title={`${size.w}×${size.h}`}><i aria-hidden />Live · Webcam</span> : <span className={s.chip}><i aria-hidden /> Live · {size.w}×{size.h}</span> : null}
        {live && autoDetect && (calibrated || layoutChanged) && !green ? <span className={cx(s.chip, s.zoneChip, calibrated && s.zoneChipOn)} data-testid="lobby-cam-zone-chip" aria-hidden>{calibrated ? <><Check size={12} strokeWidth={2.2} aria-hidden /> Zones calibrated</> : layoutChanged ? "Zones: check them" : "Zones: not calibrated"}</span> : null}
      </div>;
  const checkRow = <div className={s.row}>
        <span className={cx(ui.label, s.rowLabel)}><ScanLine size={13} strokeWidth={1.6} aria-hidden /> Card check</span>
        <p className={cx(s.check, check === "found" && s.checkOn)} role="status" data-testid="lobby-cam-check" data-state={check}>{checkLine}</p>
      </div>;
  const nudge = <ZonesNudge key={cameraId} compact={green} video={() => video.current} side={defaultSideFor("webcam")} saved={placed && !layoutChanged} check={layoutChanged} skipped={setup.playsWithoutZones} rotation={rotation}
    draft={draft} onDraft={setDraft} onConfirm={confirmZones} onAdjust={() => setCalibrating(true)} onSkip={() => finishSetup(true)} />;
  const controls = <>
      {devices.length > 1 ? <SheetSelect label="Camera" placeholder="Choose camera" value={cameraId} compact disabled={starting}
        choices={devices.map((device, i) => ({ value: device.deviceId, label: device.label || `Camera ${i + 1}` }))}
        onChange={id => { saveCamera(id, setupUser, devices.find(device => device.deviceId === id)?.label); void start(id); }} /> : null}
      {/* With Auto-detect, saved zones show in the section below, so they show once. */}
      {live && !green && (draft || !(autoDetect && (calibrated || layoutChanged))) ? nudge : null}
      {autoDetect ? <details className={s.advanced} data-testid="lobby-cam-advanced" open={calibrated || layoutChanged || undefined}>
        <summary>Optional: automatic card zones</summary>
        <LobbyZonesStep live={live} calibrated={calibrated} changed={live&&layoutChanged} onCheck={() => setChecking(true)} rotation={rotation} skipped={setup.playsWithoutZones} calibration={calibration}
          onCalibrate={() => setCalibrating(true)} onSkip={() => finishSetup(true)} onChange={grid => saveCalibration(grid)} />
      </details> : null}
      {micTest ? <div className={s.row}>
        <span className={cx(ui.label, s.rowLabel)}><Mic size={13} strokeWidth={1.6} aria-hidden /> Microphone</span>
        <span className={s.meter} ref={meter} aria-hidden><i /></span>
        <p className={ui.hint} role="status" data-testid="lobby-cam-mic">{micLine}</p>
        {!micWanted ? <SheetButton size="sm" onClick={() => setMicWanted(true)} data-testid="lobby-cam-mic-start">Test microphone</SheetButton> : null}
      </div> : null}
      {green ? null : checkRow}
      {green ? null : <div className={s.row}><RecognitionSetting /></div>}
      <CameraLockControl lock={cameraLock} />
      {autoDetect&&aspectChanged?<p className={ui.hint} role="status">Camera shape changed. Check the zones.</p>:null}
      {debugAllowed&&debugEnabled&&cameraLock.debug?<p className={ui.hint} data-testid="lobby-camera-debug">{cameraLock.debug}</p>:null}
    </>;
  const overlays = <>
    {calibrating ? <FieldCalibrationControl rotated={rotation.rotated} defaultSide={defaultSideFor("webcam")} large video={video.current} format={formatOf(room)} placed={placed || !!draft} initialCalibration={draft ?? calibration} detectCalibrationCards={calibrationCards}
      onSave={(grid: FieldCalibration) => { confirmZones(grid); setCalibrating(false); if (autoDetect) setChecking(true); }} onCancel={() => setCalibrating(false)} /> : null}
    {checking && !calibrating ? <LobbyZonesView rotation={rotation} autoDetect={autoDetect} stream={stream.current} ratio={ratio} format={formatOf(room)} calibration={calibration} calibrated={calibrated} changed={layoutChanged} onConfirm={() => { if (calibration) confirmZones(calibration); }}
      restoreFocus={() => expandButton.current} onChange={grid => saveCalibration(grid)}
      onRedo={() => { setChecking(false); setCalibrating(true); }} onClose={() => setChecking(false)} /> : null}
  </>;
  if (green) return <div className={g.feed} data-testid="lobby-webcam-stage">
    {view}
    <DockSlot name="status"><p className={cx(g.readNote, check === "found" && s.checkOn)} role="status" data-testid="lobby-cam-check" data-state={check}>{checkLine}</p>{live ? nudge : null}</DockSlot>
    <DockSlot name="advanced"><div className={s.controls}>{controls}</div></DockSlot>
    {overlays}
  </div>;
  return <div className={s.stage}>
    <div className={s.viewCol}>{view}</div>
    <div className={s.controls}>{controls}</div>
    {overlays}
  </div>;
}

type RememberedPc = { id: string; label: string; lastSeenAt: number; open: boolean };
const typingIn = (target: EventTarget | null) => target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || !!target.closest("[role=listbox],[role=dialog]"));

/**
 * DuelCam Activity: the seat's webcam runs in the player's browser (the companion page), because Discord blocks the camera
 * here. "Use webcam" makes a one-use 2-minute link and opens it outside Discord; the browser asks for one Start camera click
 * (no code) and this panel shows the feed when it arrives. A remembered PC with its window open needs no click at all.
 */
function CompanionPanel({ room, autoDetect, onCheck, onUsePhone }: { room: RemoteRoom; autoDetect: boolean; onCheck?: (check: WebcamCheck) => void; onUsePhone?: () => void }) {
  const hub = useVideoHub();
  const green = !!useGreenroom();
  const seat = room.mySeat;
  const companion = useCompanionCamera(room);
  const { pair, source, live, opened, setOpened } = companion;
  const [ownBusy, setBusy] = useState(false);
  const [ownError, setError] = useState("");
  const busy = ownBusy || companion.busy, error = ownError || companion.error;
  const openCompanion = companion.open, stop = companion.stop;
  const [now, setNow] = useState(() => Date.now());
  const [read, setRead] = useState(false);
  const [skipped, setSkipped] = useState(false);
  const setupUser = setupUserOf(room), { setup } = useDuelcamSetup(setupUser);
  const [doneBefore] = useState(() => readDuelcamSetup(setupUser).duelcamSetupCompleted);
  // The server says whether an open remembered PC will start the camera at this seat (server time; my seat wants the webcam).
  const remembered = useSWR<{ devices: RememberedPc[]; autoStart: boolean }>(`remote-camera-devices:${room.slug}`, async () => {
    const response = await fetch(`/api/remote/camera-devices?slug=${encodeURIComponent(room.slug)}`, { cache: "no-store" });
    return response.ok ? response.json() : { devices: [], autoStart: false };
  }, { refreshInterval: pair ? 0 : 4000 });
  const devices = remembered.data?.devices ?? [];
  const rememberedOpen = !!remembered.data?.autoStart;
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  useEffect(() => { if (pair?.paired) setOpened(null); }, [pair?.paired, setOpened]);
  useEffect(() => { setRead(false); }, [pair?.id]);
  useEffect(() => {
    if (!source) { setSkipped(false); return; }
    let off = false; void cardReaderInstalled().then(installed => { if (!off) setSkipped(!installed); });
    return () => { off = true; };
  }, [source]);
  const placed = live && !!pair && loadFieldCalibrationRecord(seatKeyOf(room), DESKTOP_COMPANION_CAMERA_KEY).placed;
  const zones = placed && autoDetect, setupKept = live && doneBefore && (placed || setup.playsWithoutZones);
  useEffect(() => { onCheck?.({ camera: live, zones, cardCheck: live && read, cardSkipped: live && skipped, remembered: setupKept }); }, [onCheck, live, zones, read, skipped, setupKept]);

  async function forget() {
    setBusy(true); setError("");
    try { const response = await fetch("/api/remote/camera-devices", { method: "DELETE" }); if (!response.ok) throw new Error((await response.json()).error); await remembered.mutate(); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not forget the PCs"); }
    finally { setBusy(false); }
  }
  // Hotkeys: W opens the webcam page, P switches to the phone. Not while typing, with a dialog open or after the table ends.
  const keys = useRef({ openCompanion, onUsePhone, busy, connected: !!pair?.paired, ended: room.status === "ended" }); keys.current = { openCompanion, onUsePhone, busy, connected: !!pair?.paired, ended: room.status === "ended" };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.repeat || typingIn(event.target) || keys.current.busy || keys.current.ended) return;
      // Not behind an open dialog (Mat tips, Advanced, Match rules, Close table).
      if (document.querySelector('[role="alertdialog"],[role="dialog"]')) return;
      const key = event.key.toLowerCase();
      if (key === "w" && !keys.current.connected) { event.preventDefault(); void keys.current.openCompanion(); }
      else if (key === "p" && PHONE_CAMERA_ENABLED && keys.current.onUsePhone) { event.preventDefault(); keys.current.onUsePhone(); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const me = room.seats.find(item => item.seat === seat);
  const forgetRow = devices.length ? <p className={ui.hint} data-testid="activity-remembered-pcs">
    {devices.length === 1 ? `Remembered PC: ${devices[0].label}.` : `${devices.length} remembered PCs.`}{" "}
    <button type="button" className={s.textButton} disabled={busy} onClick={() => void forget()} data-testid="activity-forget-pcs">Forget</button>
  </p> : null;

  // The browser camera reaches this panel through table video. While table video joins or is down, say so; do not blame the camera page.
  const connecting = hub.connection === ConnectionState.Connecting || hub.connection === ConnectionState.Reconnecting || hub.connection === ConnectionState.SignalReconnecting;
  const videoDown = hub.connection === ConnectionState.Disconnected || hub.connection === "off";
  const liveError = error || (!source ? hub.error : "");
  const lostState = source ? "live" : connecting ? "connecting" : "lost";
  // When the webcam page reported why there is no picture, the stage says that, not a guess.
  const setupMine = useSetupHelp()?.mine;
  const reported = stageText(setupMine?.now);
  const lostTitle = reported ? reported : connecting ? "Connecting to your camera…" : videoDown ? "Table video disconnected" : "No video from your browser";
  const lostBody = reported ? "The steps above say how to fix it." : connecting ? "Joining table video. Your camera will appear in a moment."
    : videoDown ? "Could not reach table video. Press Reconnect to try again."
    : "The camera page is closed or its camera stopped. Press Reconnect.";
  const lostIcon = (size: number) => connecting ? <LoaderCircle size={size} className={s.spin} aria-hidden /> : <TriangleAlert size={size} strokeWidth={1.5} aria-hidden />;
  // Reconnect joins table video again when it is down. With table video up, the camera page itself is gone, so open it again.
  async function reconnect() {
    if (!videoDown && !connecting) { await openCompanion(); return; }
    setBusy(true); setError("");
    try { await hub.receivePhone(); await hub.refreshPhones(); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not reach table video"); }
    finally { setBusy(false); }
  }

  if (pair?.paired && green) return <div className={g.fill} data-testid="activity-webcam-panel" data-state={lostState}>
    {source ? <SeatFeed seat={seat} name={me?.displayName ?? "You"} room={room} cameraKey={DESKTOP_COMPANION_CAMERA_KEY} camKind="webcam" autoDetect={autoDetect && pair.mode !== "scan"} source="Webcam" onRead={found => { if (found) setRead(true); }} />
      : <StageHero icon={lostIcon(26)} title={lostTitle}><p>{lostBody}</p></StageHero>}
    <DockSlot name="live">
      <SheetButton size="sm" kind={source || reported ? "secondary" : "primary"} disabled={busy || connecting} onClick={() => void reconnect()} data-testid="activity-reconnect-webcam"><RefreshCw size={14} aria-hidden /> Reconnect</SheetButton>
      <SheetButton size="sm" kind="quiet" disabled={busy} onClick={() => void stop()} data-testid="activity-stop-webcam">Stop</SheetButton>
    </DockSlot>
    {liveError ? <DockSlot name="status"><p className={s.err} role="alert">{liveError}</p></DockSlot> : null}
    <DockSlot name="device"><p className={ui.hint}>Keep the camera window open. It can stay behind Discord.</p>{forgetRow}</DockSlot>
  </div>;
  if (pair?.paired) return <div className={s.stage} data-testid="activity-webcam-panel" data-state={lostState}>
    <div className={s.viewCol}>
      {source ? <SeatFeed seat={seat} name={me?.displayName ?? "You"} room={room} cameraKey={DESKTOP_COMPANION_CAMERA_KEY} camKind="webcam" autoDetect={autoDetect && pair.mode !== "scan"} onRead={found => { if (found) setRead(true); }} />
        : <div className={s.view} style={{ "--ar": "1.7778" } as React.CSSProperties}><div className={s.veil}><div className={s.veilBody}>
          {lostIcon(20)}<p className={s.lead}>{lostTitle}</p>
          <p className={ui.hint}>{lostBody}</p></div></div></div>}
    </div>
    <div className={s.controls}>
      <div className={s.row}>
        <span className={cx(ui.label, s.rowLabel)}><MonitorUp size={13} strokeWidth={1.6} className={s.inkIcon} aria-hidden /> Webcam in your browser</span>
        <p className={s.phoneStatus} role="status">{source ? hub.health(seat).label : connecting ? "Connecting…" : videoDown ? "Table video disconnected" : "Camera lost"}</p>
        {reported ? null : <p className={ui.hint}>{source ? "Keep the camera window open. It can stay behind Discord." : connecting ? "Your camera will appear in a moment." : videoDown ? "Press Reconnect to join table video again." : "Press Reconnect to open the camera page again."}</p>}
        <div className={s.actions}>
          <SheetButton size="sm" kind={source || reported ? "secondary" : "primary"} disabled={busy || connecting} onClick={() => void reconnect()} data-testid="activity-reconnect-webcam"><RefreshCw size={14} aria-hidden /> Reconnect</SheetButton>
          <SheetButton size="sm" kind="secondary" disabled={busy} onClick={() => void stop()} data-testid="activity-stop-webcam">Stop camera</SheetButton>
        </div>
      </div>
      {forgetRow}
      {liveError ? <p className={s.err} role="alert">{liveError}</p> : null}
    </div>
  </div>;

  const waiting = !!pair || !!opened;
  const seconds = opened ? Math.max(0, Math.ceil((opened.expiresAt - now) / 1000)) : 0;
  if (green) return <div className={g.fill}>
    <StageHero testId="activity-webcam-panel" state={waiting ? "waiting" : rememberedOpen ? "remembered" : "start"}
      icon={reported ? <TriangleAlert size={26} strokeWidth={1.5} /> : waiting || rememberedOpen ? <LoaderCircle size={26} className={s.spin} /> : <Camera size={26} strokeWidth={1.5} />}
      title={reported ? reported : waiting ? "Waiting for your browser…" : rememberedOpen ? "Your remembered PC is starting the camera…" : "Show your field"}
      actions={<>
        <SheetButton kind={waiting || rememberedOpen ? "secondary" : "primary"} disabled={busy || room.status === "ended"} onClick={() => void openCompanion()} data-testid="activity-use-webcam">
          <ExternalLink size={15} aria-hidden /> {waiting ? "Open again" : "Use webcam"} <kbd className={s.kbd}>W</kbd>
        </SheetButton>
        {PHONE_CAMERA_ENABLED && onUsePhone ? <SheetButton kind="secondary" disabled={busy || room.status === "ended"} onClick={onUsePhone} data-testid="activity-use-phone"><Smartphone size={15} aria-hidden /> Use phone <kbd className={s.kbd}>P</kbd></SheetButton> : null}
      </>}>
      {reported ? <p>The steps above say how to fix it.</p> : waiting ? <>
        <p>The camera page opens outside Discord. Click Start camera there, and allow the camera if your browser asks.</p>
        <p>Tip: in Discord&apos;s link window, tick <b>Trust this domain</b> to skip that window next time.</p>
        {opened ? <p aria-hidden>{seconds > 0 ? `The link works for ${seconds} s.` : "The link expired. Open it again."}</p> : null}
      </> : rememberedOpen ? <p>Its camera window is open. The video shows here in a few seconds.</p>
        : <><p>Point a camera at your play mat. Your webcam opens in your browser and shows here.</p>
          {VIRTUAL_FIELD_ENABLED ? <p data-testid="activity-no-camera-hint">No camera? Choose No camera below to explore the virtual board.</p> : null}</>}
      {error ? <p className={s.err} role="alert">{error}</p> : null}
    </StageHero>
    {forgetRow ? <DockSlot name="device">{forgetRow}</DockSlot> : null}
  </div>;
  return <div className={s.companion} data-testid="activity-webcam-panel" data-state={waiting ? "waiting" : rememberedOpen ? "remembered" : "start"}>
    <div className={s.companionIcon} aria-hidden>{waiting || rememberedOpen ? <LoaderCircle size={22} className={s.spin} /> : <Camera size={22} strokeWidth={1.5} />}</div>
    <div className={s.phoneText}>
      {waiting ? <>
        <p className={s.lead}>Waiting for your browser…</p>
        <p className={ui.hint}>The camera page opens outside Discord. Click Start camera there, and allow the camera if your browser asks.</p>
        <p className={ui.hint}>Tip: in Discord&apos;s link window, tick <b>Trust this domain</b> to skip that window next time.</p>
        {opened ? <p className={ui.hint} aria-hidden>{seconds > 0 ? `The link works for ${seconds} s.` : "The link expired. Open it again."}</p> : null}
      </> : rememberedOpen ? <>
        <p className={s.lead}>Your remembered PC is starting the camera…</p>
        <p className={ui.hint}>Its camera window is open. The video shows here in a few seconds.</p>
      </> : <>
        <p className={s.lead}>Use your webcam</p>
        <p className={ui.hint}>Your webcam opens in your browser and shows here. No code to type.</p>
      </>}
      <div className={s.actions}>
        <SheetButton size="sm" kind={waiting || rememberedOpen ? "secondary" : "primary"} disabled={busy || room.status === "ended"} onClick={() => void openCompanion()} data-testid="activity-use-webcam">
          <ExternalLink size={14} aria-hidden /> {waiting ? "Open again" : "Use webcam"} <kbd className={s.kbd}>W</kbd>
        </SheetButton>
        {PHONE_CAMERA_ENABLED && onUsePhone ? <SheetButton size="sm" kind="secondary" disabled={busy || room.status === "ended"} onClick={onUsePhone} data-testid="activity-use-phone"><Smartphone size={14} aria-hidden /> Use phone <kbd className={s.kbd}>P</kbd></SheetButton> : null}
      </div>
      {forgetRow}
      {error ? <p className={s.err} role="alert">{error}</p> : null}
    </div>
  </div>;
}

/** Phone: the pairing QR (compact) and, once paired, the phone's feed. */
function PhonePanel({ room, initialPair, onPairChange, autoDetect, onUnpaired, onRead }: { room: RemoteRoom; /** A cached unexpired code so mode switches do not mint duplicates. */ initialPair?: { code: string; token: string; expiresAt: number } | null; onPairChange?: (next: { code: string; token: string; expiresAt: number } | null) => void; autoDetect:boolean; onUnpaired: () => void; onRead?: (found: boolean) => void }) {
  const hub = useVideoHub();
  const green = !!useGreenroom();
  const seat = room.mySeat;
  const phone = hub.phones.find(item => item.seat === seat);
  const [pair, setPair] = useState<{ code: string; token: string; expiresAt: number } | null>(initialPair ?? null);
  useEffect(() => { if (initialPair && initialPair !== pair) setPair(initialPair); }, [initialPair, pair]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  // Read by screen readers only when a code is made or runs out. The visible countdown is silent.
  const [codeNote, setCodeNote] = useState("");
  const url = pair && typeof location !== "undefined" ? `${publicOrigin()}/duels/remote/${room.slug}/cam?pair=${encodeURIComponent(pair.token)}` : "";
  const { qr, failed } = useQr(url);
  useEffect(() => { if (!pair) return; const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, [pair]);
  // A code is done once its phone pairs. A code made while a phone is paired (to replace it) stays until it is used or dropped.
  const wasPaired = useRef(!!phone?.paired);
  useEffect(() => { if (phone?.paired && !wasPaired.current) { setPair(null); onPairChange?.(null); } wasPaired.current = !!phone?.paired; }, [phone?.paired, onPairChange]);
  const api = `/api/remote/${room.slug}/phone`;
  const issue = useCallback(async () => {
    setBusy(true); setError("");
    try {
      const response = await fetch(api, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      setPair(data); onPairChange?.(data); setNow(Date.now()); setCodeNote("New code ready."); await hub.refreshPhones();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not make a phone code"); }
    finally { setBusy(false); }
  }, [api, hub, onPairChange]);
  // Choosing Phone makes the first code at once only if no code was already supplied/cached.
  const asked = useRef(!!initialPair);
  useEffect(() => { if (!asked.current && !phone?.paired) { asked.current = true; void issue(); } }, [issue, phone?.paired]);
  async function unpair() {
    setBusy(true); setError("");
    try {
      const response = await fetch(api, { method: "DELETE" });
      if (!response.ok) throw new Error((await response.json()).error);
      setPair(null); onPairChange?.(null); hub.clearPhoneScan("Phone pairing revoked"); await hub.refreshPhones(); onUnpaired();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not unpair the phone"); }
    finally { setBusy(false); }
  }
  const seconds = pair ? Math.max(0, Math.ceil((pair.expiresAt - now) / 1000)) : 0;
  const expired = !!pair && seconds === 0;
  useEffect(() => { if (expired) setCodeNote("Code expired. Get a new one."); }, [expired]);

  if (phone?.paired && !pair && green) {
    const me = room.seats.find(item => item.seat === seat);
    return <div className={g.fill} data-testid="activity-phone-stage">
      {hub.sourceFor(seat) ? <SeatFeed seat={seat} name={me?.displayName ?? "You"} room={room} cameraKey={`phone:${phone.id}`} autoDetect={autoDetect&&phone.mode!=="scan"} source="Phone" onRead={onRead} />
        : <StageHero icon={<LoaderCircle size={26} className={s.spin} />} title="Waiting for the phone video…"><p>Keep the camera page open on your phone.</p></StageHero>}
      <DockSlot name="live">
        <SheetButton size="sm" disabled={busy} onClick={() => void issue()} data-testid="pair-phone">Replace phone</SheetButton>
        <SheetButton size="sm" kind="quiet" disabled={busy} onClick={() => void unpair()} data-testid="lobby-phone-unpair">Unpair</SheetButton>
      </DockSlot>
      {error ? <DockSlot name="status"><p className={s.err} role="alert">{error}</p></DockSlot> : null}
    </div>;
  }
  if (phone?.paired && !pair) {
    const me = room.seats.find(item => item.seat === seat);
    return <div className={s.stage}>
      <div className={s.viewCol}>
        {hub.sourceFor(seat) ? <SeatFeed seat={seat} name={me?.displayName ?? "You"} room={room} cameraKey={`phone:${phone.id}`} autoDetect={autoDetect&&phone.mode!=="scan"} onRead={onRead} />
          : <div className={s.view} style={{ "--ar": "1.7778" } as React.CSSProperties}><div className={s.veil}><LoaderCircle size={22} className={s.spin} aria-hidden /> Waiting for the phone video…</div></div>}
      </div>
      <div className={s.controls}>
        <div className={s.row}>
          <span className={cx(ui.label, s.rowLabel)}><Smartphone size={13} strokeWidth={1.6} aria-hidden /> Phone</span>
          <p className={s.phoneStatus} role="status">{hub.health(seat).label}</p>
          <p className={ui.hint}>Your phone is the field camera. Keep the table open on this computer for card recognition.</p>
          <div className={s.actions}>
            <SheetButton size="sm" disabled={busy} onClick={() => void issue()} data-testid="pair-phone">Replace phone</SheetButton>
            <SheetButton size="sm" kind="quiet" disabled={busy} onClick={() => void unpair()} data-testid="lobby-phone-unpair">Unpair phone</SheetButton>
          </div>
        </div>
        {error ? <p className={s.err} role="alert">{error}</p> : null}
      </div>
    </div>;
  }

  if (green) return <div className={cx(g.fill, g.pairView)} data-testid="activity-phone-stage">
    <div className={s.qrBox} data-testid="lobby-phone-qr-box">
      {qr ? <img src={qr} alt="QR code to connect your phone camera" width={148} height={148} data-testid="phone-qr" />
        : <span className={s.qrEmpty}>{failed ? "QR failed" : busy ? <LoaderCircle size={20} className={s.spin} aria-hidden /> : "No code"}</span>}
    </div>
    <div className={g.pairText}>
      <h3 className={g.heroTitle}>Scan with your phone</h3>
      <p className={ui.hint}>Your phone becomes the field camera. Keep this table open here for card recognition.</p>
      {pair ? <>
        <p className={s.code} data-testid="phone-pair-code">{pair.code}</p>
        <p className={ui.hint} aria-hidden>{expired ? "Code expired. Get a new one." : `One use · expires in ${seconds} s`}</p>
      </> : null}
      <p className={ui.srOnly} role="status">{codeNote}</p>
      {phone && !pair ? <p className={ui.hint}>A phone is linked to this seat but not connected. Get a new code to pair it.</p> : null}
      <div className={s.actions}>
        <SheetButton size="sm" kind={pair && !expired ? "secondary" : "primary"} disabled={busy} onClick={() => void issue()} data-testid="pair-phone">{pair ? "New code" : "Show QR code"}</SheetButton>
        {pair && !busy ? <a className={s.linkButton} href={url} target="_blank" rel="noreferrer" data-testid="phone-pair-url">Open camera link</a> : null}
        {phone?.paired ? <SheetButton size="sm" kind="quiet" disabled={busy} onClick={() => setPair(null)}>Keep current phone</SheetButton>
          : phone ? <SheetButton size="sm" kind="quiet" disabled={busy} onClick={() => void unpair()}>Cancel pairing</SheetButton> : null}
      </div>
      {error ? <p className={s.err} role="alert">{error}</p> : null}
    </div>
    {pair ? <DockSlot name="advanced"><p className={ui.hint} data-testid="activity-browser-camera">Cannot scan the code? Open the <a href={`/duels/remote/${room.slug}/cam`} target="_blank" rel="noreferrer">phone camera page</a> and type the code. To use this computer&apos;s webcam, press Open camera link: the camera page opens in your browser, outside Discord.</p></DockSlot> : null}
  </div>;
  return <div className={s.phoneWait}>
    <div className={s.qrBox} data-testid="lobby-phone-qr-box">
      {qr ? <img src={qr} alt="QR code to connect your phone camera" width={148} height={148} data-testid="phone-qr" />
        : <span className={s.qrEmpty}>{failed ? "QR failed" : busy ? <LoaderCircle size={20} className={s.spin} aria-hidden /> : "No code"}</span>}
    </div>
    <div className={s.phoneText}>
      <p className={s.lead}>Scan with your phone</p>
      <p className={ui.hint}>Your phone becomes the field camera. Keep this table open on your computer for card recognition.</p>
      {inActivity() ? <p className={ui.hint} data-testid="activity-browser-camera">To use this computer&apos;s webcam instead, press Open camera link: the camera page opens in your browser, outside Discord.</p> : null}
      {pair ? <>
        <p className={s.code} data-testid="phone-pair-code">{pair.code}</p>
        <p className={ui.hint} aria-hidden>{expired ? "Code expired. Get a new one." : `One use · expires in ${seconds} s`}</p>
        <p className={ui.hint}>Cannot scan the code? Open the <a href={`/duels/remote/${room.slug}/cam`} target="_blank" rel="noreferrer">phone camera page</a> and type the code.</p>
      </> : null}
      <p className={ui.srOnly} role="status">{codeNote}</p>
      {phone && !pair ? <p className={ui.hint}>A phone is linked to this seat but not connected. Get a new code to pair it.</p> : null}
      <div className={s.actions}>
        <SheetButton size="sm" kind={pair && !expired ? "secondary" : "primary"} disabled={busy} onClick={() => void issue()} data-testid="pair-phone">{pair ? "New code" : "Show QR code"}</SheetButton>
        {pair && !busy ? <a className={s.linkButton} href={url} target="_blank" rel="noreferrer" data-testid="phone-pair-url">Open camera link</a> : null}
        {phone?.paired ? <SheetButton size="sm" kind="quiet" disabled={busy} onClick={() => setPair(null)}>Keep current phone</SheetButton>
          : phone ? <SheetButton size="sm" kind="quiet" disabled={busy} onClick={() => void unpair()}>Cancel pairing</SheetButton> : null}
      </div>
      {error ? <p className={s.err} role="alert">{error}</p> : null}
    </div>
  </div>;
}

/** Another seat's tile, with its live camera or that there is no picture. The players' and the spectators' rooms match. */
function OtherSeatTile({ room, index, live: heard, off }: { room: RemoteRoom; index: number; /** The camera gate hears this seat's camera. */ live: boolean; off: boolean }) {
  const hub = useVideoHub();
  const safety = useCameraSafety();
  const help = useSetupHelp();
  const seat = room.seats.find(item => item.seat === index);
  const person = !!seat && !seat.bot && seat.userId != null;
  const veiled = person && !!safety?.hidden(index);
  const live = person && !veiled && !!hub.sourceFor(index);
  const manual = !!seat && hub.manual(index);
  const cameraReady = !manual && !off && (!!seat?.ready || heard);
  const told = !seat?.ready && !!help?.views.some(item => item.seat === index);
  const connecting = hub.connection === ConnectionState.Connecting || hub.connection === ConnectionState.Reconnecting;
  const unshared = hub.connection === "off" || hub.connection === ConnectionState.Disconnected;
  return <SeatTile index={index} seat={seat} host={!!seat && room.createdBy != null && seat.userId === room.createdBy} live={live} cameraOff={off} testId={`lobby-seat-cam-${index}`}>
    {live ? <SeatFeed seat={index} name={seat!.displayName} remote tile />
      : veiled ? <HiddenFeed seat={index} name={seat!.displayName} />
      : <SeatWaiting index={index} seat={seat} manual={manual} cameraReady={cameraReady} connecting={connecting} off={off} told={told} unshared={unshared} />}
  </SeatTile>;
}

/** The website lobby: the other seats' tiles under my camera, so each player sees everybody and can test the card reader on them. */
function OtherSeats({ room, cameras }: { room: RemoteRoom; cameras: LobbyCameras | undefined }) {
  const others = Array.from({ length: room.seatCount }, (_, index) => index).filter(index => index !== room.mySeat);
  return <div className={s.others} data-testid="lobby-table-video">
    <p className={ui.label}>Other seats</p>
    <div className={s.otherGrid}>{others.map(index => <OtherSeatTile key={index} room={room} index={index} live={!!cameras?.live?.includes(index)} off={!!cameras?.off?.includes(index)} />)}</div>
  </div>;
}

/**
 * The body of the lobby's camera step: pick the field camera and check it before the duel.
 * It owns the preview stream, so a webcam is held only while this is on screen and in Webcam mode.
 * The server side of each choice (webcam, phone, manual) is made here; `mode` follows the room.
 * Mount it only after the room's saved choice has loaded (`hub.rosterReady`), so no camera starts by mistake.
 */
/** Two things a tournament match needs for Auto-detect: the camera is on and the zones sit on the mat. */
export function TournamentCheck({ camera, zones, detection = "tap" }: { camera: boolean; zones: boolean; detection?: "auto" | "tap" | "manual" }) {
  const items = detection === "manual" ? [] : [
    {key:"camera",ok:camera,on:"Camera on",off:"Camera off"},
    ...(detection==="auto"?[{key:"zones",ok:zones,on:"Zones calibrated",off:"Zones not calibrated"}]:[]),
  ];
  const note = detection === "manual"
    ? "Auto-detect is off with this camera setup. Your opponent sees Manual."
    : detection === "tap" ? "Tap cards to identify them during the match. Your opponent sees your mode."
    : "Auto-detect starts with the match if the camera is on. This check is advice only; it does not stop Ready. Your opponent sees your mode.";
  return <ul className={s.tcheck} aria-label="Before the match" data-testid="tournament-precheck" data-ready={detection !== "manual" && camera && (detection === "tap" || zones) ? "true" : "false"}>
    {items.map(item => <li key={item.key} data-ok={item.ok ? "true" : "false"} data-testid={`precheck-${item.key}`}>
      {item.ok ? <Check size={14} strokeWidth={2.2} aria-hidden /> : <TriangleAlert size={14} strokeWidth={1.8} aria-hidden />}{item.ok ? item.on : item.off}</li>)}
    <li className={s.tcheckNote} data-testid="precheck-note">{note}</li>
  </ul>;
}

export default function LobbyCameraPreview({ room, mode, onModeChange, voiceRecognition = false, onSetup, greenroom = false }: { voiceRecognition?: boolean; room: RemoteRoom; mode: CameraMode; onModeChange: (mode: CameraMode) => void; /** Reports the camera and card check state to the lobby checklist. */ onSetup?: (setup: LobbySetup) => void;
  /** DuelCam Activity: the camera fills a 16:9 stage with a control dock under it (the green room). */ greenroom?: boolean }) {
  const hub = useVideoHub();
  // Filled by the lobby's camera heartbeat (camera-heartbeat.ts).
  const cameras = useSWR<LobbyCameras>(room.solo ? null : camerasKey(room.slug)).data;
  const cameraOff = cameras?.off;
  const [slots, setSlots] = useState<GreenroomSlots>({ live: null, status: null, advanced: null, device: null });
  const detectId = useId();
  const seat = room.mySeat;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ended = room.status === "ended";
  // Tournament table: a short check before the match. It tells the player; Ready stays their choice.
  const tournament = isTournamentTable(room);
  const detectionDefault = tournamentDetectionDefault(room);
  const fixedDetection = detectionDefault === "auto" || detectionDefault === "tap";
  const playerId = room.seats.find(item => item.seat === seat)?.userId ?? undefined;
  const [autoDetect,setAutoDetect]=useState(detectionDefault === "auto");
  useEffect(()=>setAutoDetect(tableAutoDetect(detectionDefault,playerId)),[room.slug,playerId,detectionDefault]);
  const chooseDetection=(on:boolean)=>{
    setAutoDetect(on);
    saveTapChoice(on?"keep":"switch",playerId);
    // DuelCam: Auto-detect in the lobby does what it does at the table. On remembers the overlay and turns it on; off puts the overlay back as it
    // was before Auto-detect (off when not known). The saved board choice follows too (the DuelCam table opens the board from Auto-detect itself).
    if (greenroom || inActivity()) {
      try { localStorage.setItem(`dd-remote-webcam-only:v1:${playerId ?? "local"}`, on ? "0" : "1"); } catch { /* storage blocked */ }
      if (on) { rememberOverlayBeforeAuto(readGridPref(true, playerId), playerId); writeGridPref(true, true, playerId); }
      else writeGridPref(true, takeOverlayBeforeAuto(playerId), playerId);
    }
  };
  // Cache the active unexpired pairing code across Phone <-> Webcam <-> No camera switches so switching modes
  // does not mint a brand-new code every time. Clear it only once paired, expired, or explicitly unpaired.
  const [issued, setIssued] = useState<{ code: string; token: string; expiresAt: number } | null>(null);
  const [webcamCheck, setWebcamCheck] = useState<WebcamCheck>({ camera: false, zones: false, cardCheck: false, cardSkipped: false });
  // In the DuelCam Activity Discord blocks the camera, so the webcam runs in the browser companion (unless Discord ever allows it).
  // Client-only component (the Activity runtime is set before it renders), so this is known on the first render: no webcam probe in Discord.
  const [companion] = useState(companionCameraMode);
  const [phoneRead, setPhoneRead] = useState(false);

  // The room can change this from elsewhere (a paired phone, a revoked phone, a reload): follow it.
  // Require `item.paired` so an unpaired cached phone code never forces the switcher back to "phone" when switching away.
  const serverMode: CameraMode = NO_CAMERA_ENABLED && hub.manual(seat) ? "manual" : PHONE_CAMERA_ENABLED && hub.phones.some(item => item.seat === seat && item.kind !== "desktop" && item.paired) ? "phone" : "webcam";
  const hidden = (!PHONE_CAMERA_ENABLED && mode === "phone") || (!NO_CAMERA_ENABLED && mode === "manual");
  const effectiveMode: CameraMode = hidden ? "webcam" : mode;
  useEffect(() => {
    if (hidden) onModeChange("webcam");
  }, [hidden, onModeChange]);
  // A "No camera" choice saved before it was hidden: the seat goes back to the webcam.
  const staleManual = !NO_CAMERA_ENABLED && hub.manual(seat);
  useEffect(() => {
    if (!staleManual) return;
    void fetch(`/api/remote/${room.slug}/phone`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: "webcam" }) })
      .then(() => hub.refreshPhones()).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [staleManual, room.slug]);
  const last = useRef(serverMode);
  useEffect(() => {
    if (last.current === serverMode) return;
    last.current = serverMode;
    if (serverMode !== effectiveMode) onModeChange(serverMode);
  }, [serverMode, effectiveMode, onModeChange]);

  async function choose(next: CameraMode) {
    if (next === effectiveMode || busy || (next === "phone" && !PHONE_CAMERA_ENABLED)) return;
    setBusy(true); setError("");
    try {
      const slug = room.slug;
      if (next !== "webcam") markCameraReady(slug, false);
      // Phone: reuse an unexpired cached code when available instead of minting a new code on every switch.
      if (next === "phone") {
        const hasPairedPhone = hub.phones.some(item => item.seat === seat && item.kind !== "desktop" && item.paired);
        const hasValidCached = !!issued && issued.expiresAt > Date.now() + 5000 && hub.phones.some(item => item.seat === seat && item.kind !== "desktop");
        if (!hasPairedPhone && !hasValidCached) {
          const response = await fetch(`/api/remote/${slug}/phone`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
          const data = await response.json(); if (!response.ok) throw new Error(data.error ?? "Could not make a phone code");
          setIssued(data);
        }
      }
      if (next === "webcam") {
        // Only drop an actually paired phone; keep an unpaired cached code intact so switching back to Phone reuses it.
        if (hub.phones.some(item => item.seat === seat && item.paired)) {
          const gone = await fetch(`/api/remote/${slug}/phone`, { method: "DELETE" });
          if (!gone.ok) throw new Error("Could not leave phone mode");
          setIssued(null);
          hub.clearPhoneScan();
        }
        const response = await fetch(`/api/remote/${slug}/phone`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: "webcam" }) });
        if (!response.ok) throw new Error("Could not select webcam mode");
      } else if (next === "manual") {
        const response = await fetch(`/api/remote/${slug}/phone`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: "manual" }) });
        if (!response.ok) throw new Error("Could not select no camera");
        // No camera still joins table video receive-only, so this player sees the opponents.
        if (!room.solo) await hub.receivePhone();
      }
      await hub.refreshPhones();
      last.current = next;
      onModeChange(next);
    } catch (e) { setError(e instanceof Error ? e.message : "Could not change the camera"); }
    finally { setBusy(false); }
  }

  // Phone zones are saved under the phone's own key, not the webcam key. A phone in scan mode does not feed the watcher.
  const pairedPhone = hub.phones.find(item => item.seat === seat && item.paired);
  const detection=autoDetect?"auto" as const:"tap" as const;
  const precheck = effectiveMode === "webcam" ? { ...webcamCheck, detection }
    : effectiveMode === "phone" && PHONE_CAMERA_ENABLED && pairedPhone && pairedPhone.mode !== "scan" ? { camera: true, zones: autoDetect&&loadFieldCalibrationRecord(seatKeyOf(room), `phone:${pairedPhone.id}`).placed, detection }
    : { camera: false, zones: false, detection: "manual" as const };

  // The phone counts as on only when its video has arrived: a phone in scan mode, or one that has not sent video yet, is not a camera.
  const phoneOn = !!pairedPhone && pairedPhone.mode !== "scan" && !!hub.sourceFor(seat);
  const phoneId = pairedPhone?.id ?? null;
  // A test read belongs to one phone: a removed or replaced phone starts over.
  useEffect(() => { setPhoneRead(false); }, [phoneId, effectiveMode]);
  // Without the card reader the phone check cannot run, so it is skipped the way the webcam check is.
  const [phoneSkipped, setPhoneSkipped] = useState(false);
  useEffect(() => {
    if (effectiveMode !== "phone" || !PHONE_CAMERA_ENABLED || !phoneOn) { setPhoneSkipped(false); return; }
    let off = false;
    void cardReaderInstalled().then(installed => { if (!off) setPhoneSkipped(!installed); });
    return () => { off = true; };
  }, [effectiveMode, phoneOn]);
  const { camera: webcamOn, cardCheck: webcamRead, cardSkipped: webcamSkipped, local: webcamLocal, remembered: webcamRemembered = false } = webcamCheck;
  useEffect(() => {
    onSetup?.(effectiveMode === "webcam" ? { kind: "webcam", camera: webcamOn, local: webcamOn ? null : webcamLocal, cardCheck: webcamRead || webcamSkipped || webcamRemembered, cardSkipped: webcamSkipped && !webcamRead, remembered: webcamRemembered && !webcamRead }
      : effectiveMode === "phone" && PHONE_CAMERA_ENABLED ? { kind: "phone", camera: phoneOn, cardCheck: phoneOn && (phoneRead || phoneSkipped), cardSkipped: phoneOn && phoneSkipped && !phoneRead }
      : { kind: "manual", camera: true, cardCheck: true });
  }, [onSetup, effectiveMode, webcamOn, webcamLocal, webcamRead, webcamSkipped, webcamRemembered, phoneOn, phoneRead, phoneSkipped]);

  const onUsePhone = PHONE_CAMERA_ENABLED ? () => void choose("phone") : undefined;
  const modes = MODES.length > 1 ? <SheetSegmented label="Camera source" hideLabel value={effectiveMode} disabled={busy || ended}
    choices={MODES.map(item => ({ value: item.value, label: item.label, icon: item.icon }))} onChange={value => void choose(value)} /> : null;
  if (greenroom) {
    const panel = effectiveMode === "webcam" && companion ? <CompanionPanel room={room} autoDetect={autoDetect} onCheck={setWebcamCheck} onUsePhone={onUsePhone} />
      : effectiveMode === "webcam" ? <WebcamPanel room={room} voiceRecognition={voiceRecognition} autoDetect={autoDetect} onCheck={setWebcamCheck} onUsePhone={onUsePhone} />
      : effectiveMode === "phone" && PHONE_CAMERA_ENABLED ? <PhonePanel room={room} initialPair={issued} onPairChange={setIssued} autoDetect={autoDetect} onRead={() => setPhoneRead(true)} onUnpaired={() => { setIssued(null); last.current = "webcam"; onModeChange("webcam"); }} />
      : <div className={g.fill}><StageHero testId="lobby-manual-note" icon={<Keyboard size={26} strokeWidth={1.5} />} title="No field camera"
          actions={<SheetButton kind="secondary" disabled={busy || ended} onClick={() => void choose("webcam")} data-testid="activity-back-to-webcam"><Camera size={15} aria-hidden /> Use webcam</SheetButton>}>
          <p>You play by tapping and typing on the virtual field.</p></StageHero></div>;
    // Settings: Auto-detect first; the Playmat zones card (the panel's slot) follows it while it is on.
    const detection = effectiveMode !== "manual" && pairedPhone?.mode !== "scan" ? <div className={g.detect} data-testid="lobby-detection-advanced">
      <div className={g.detectText}>
        <label htmlFor={detectId} className={g.detectTitle}>Auto-detect cards</label>
        <p id={`${detectId}-note`} className={g.detectNote}>Tracks cards automatically. Off = click any card to read it.</p>
      </div>
      <input id={detectId} type="checkbox" className={g.switch} aria-describedby={`${detectId}-note`} checked={autoDetect} disabled={ended || fixedDetection} onChange={event => chooseDetection(event.target.checked)} />
      {fixedDetection ? <p className={cx(s.tcheckNote, g.detectFixed)}>The organizer chose the starting detection mode.</p> : null}</div> : null;
    // One tile per seat; a solo test has one player, so one tile. While my camera is not on yet, my tile is the larger one.
    const me = room.seats.find(item => item.seat === seat);
    const count = room.solo ? 1 : room.seatCount;
    const ownLive = effectiveMode === "webcam" ? webcamOn : phoneOn;
    const settingUp = count > 1 && effectiveMode !== "manual" && !me?.ready && !ownLive;
    return <div className={cx(deckSheetRoot, s.root, g.cam)} data-testid="lobby-camera-preview" data-mode={effectiveMode} data-greenroom="">
      <GreenroomContext.Provider value={slots}>
        <SeatStage count={count} focus={settingUp ? seat : undefined} testId="lobby-seat-stage">
          {(room.solo ? [seat] : Array.from({ length: count }, (_, index) => index)).map(index => index === seat
            ? <SeatTile key={index} index={index} seat={me} host={!!me && me.userId === room.createdBy} mine live={ownLive} cameraOff={!ownLive && !!cameraOff?.includes(index)} testId={`lobby-seat-cam-${index}`} stageClassName={g.ownStage}>
              <div className={g.stage} data-mode={effectiveMode}>{panel}</div>
            </SeatTile>
            : <OtherSeatTile key={index} room={room} index={index} live={!!cameras?.live?.includes(index)} off={!!cameraOff?.includes(index)} />)}
        </SeatStage>
        <CameraDock modes={modes} onSlots={setSlots} detection={detection} device={<RecognitionSetting />} />
      </GreenroomContext.Provider>
      {error ? <p className={s.err} role="alert">{error}</p> : null}
      {tournament ? <TournamentCheck {...precheck} /> : null}

    </div>;
  }

  return <div className={cx(deckSheetRoot, s.root)} data-testid="lobby-camera-preview" data-mode={effectiveMode}>
    {MODES.length > 1 ? <SheetSegmented label="Camera source" hideLabel value={effectiveMode} disabled={busy || ended} full
      choices={MODES.map(item => ({ value: item.value, label: item.label, icon: item.icon }))} onChange={value => void choose(value)} /> : null}
    {error ? <p className={s.err} role="alert">{error}</p> : null}
    {effectiveMode!=="manual"&&pairedPhone?.mode!=="scan"?<details className={s.detection} data-testid="lobby-detection-advanced"><summary>Advanced</summary><label className={ui.label}>
      <input type="checkbox" checked={autoDetect} disabled={ended || fixedDetection} onChange={event=>chooseDetection(event.target.checked)} /> Auto-detect cards
    </label>{fixedDetection ? <p className={s.tcheckNote}>The organizer chose the starting detection mode.</p> : null}</details>:null}
    {effectiveMode === "webcam" && companion ? <CompanionPanel room={room} autoDetect={autoDetect} onCheck={setWebcamCheck} onUsePhone={onUsePhone} />
      : effectiveMode === "webcam" ? <WebcamPanel room={room} voiceRecognition={voiceRecognition} autoDetect={autoDetect} onCheck={setWebcamCheck} onUsePhone={onUsePhone} />
      : effectiveMode === "phone" && PHONE_CAMERA_ENABLED ? <PhonePanel room={room} initialPair={issued} onPairChange={setIssued} autoDetect={autoDetect} onRead={() => setPhoneRead(true)} onUnpaired={() => { setIssued(null); last.current = "webcam"; onModeChange("webcam"); }} />
      : <p className={s.manual} data-testid="lobby-manual-note"><Keyboard size={18} strokeWidth={1.5} aria-hidden /> No camera. You play by tapping and typing on the virtual field. Cards move when you tap them, drag them or type them.</p>}
    {tournament ? <TournamentCheck {...precheck} /> : null}
    {room.solo ? null : <OtherSeats room={room} cameras={cameras} />}
  </div>;
}
