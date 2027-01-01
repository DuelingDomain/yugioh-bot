"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import useSWR from "swr";
import type { PhoneMember, PhoneScan } from "@/lib/remote/phone-protocol";
import { ConnectionState } from "livekit-client";
import type { RemoteRoom, RemoteFieldTracks, RemoteFieldCard } from "@yugidraft/shared/remote";
import {markBackTiming} from '@/lib/remote/field-timing';
import {FieldTrackCache,type FieldBack} from '@/lib/remote/field-track-cache';
import { isWebRtcAvailable } from "@/lib/remote/ws-video-viewer";
import { RemoteVideo, type VideoSnapshot } from "@/lib/remote/video";
import type { RescanReply, RescanResult } from "@/lib/remote/video-protocol";
import type { CameraTraffic } from "@/lib/remote/video-stats";
import { cardInfo, loadCards } from "./catalog";
import { readSavedCamera, saveCamera, savedCameraIfPresent } from "./camera-choice";
import { CAMERA_UNPLUGGED_MESSAGE, cameraErrorMessage, listCameras, openCamera, watchCameras } from "@/lib/remote/camera-hotplug";
import { companionCameraMode } from "./companion-camera";
import { phoneCameraAllowed } from "@/lib/remote/phone-access";
import type { SetupView } from "@/lib/remote/setup-help";
import { noteRosterRead } from "./roster-age";
import phoneStyles from "@/components/remote/phone/phone.module.css";
import { recognitionPriorsFor } from "@/lib/remote/recognition-priors";
import { READ_CHECK_TIMEOUT_MS, checkDecklistReads, peekCandidates, scopePeek, scopeReadResult } from "@/lib/remote/read-check";
import { optimizeRecognitionCapture, releaseCameraLock } from '@/lib/remote/camera-lock';
import { useCameraLock } from '@/lib/remote/use-camera-lock';
import { currentZoneGrid, useCardDetection } from '@/lib/remote/zone-grid';
import { recognitionBackendNow, subscribeRecognitionBackend } from './recognition-backend';
import type { PeerVision } from '@/lib/remote/peer-vision';
import { readVideoRate, saveVideoRate, type VideoRate } from '@/lib/remote/video-rate';
import { loadFieldCalibrationRecord } from '@/lib/remote/use-field-watcher';
import { e2eRecognize } from "@/lib/remote/e2e-field-hook";
import type { TapCrop } from "./tap-crop";
import { readerBusy, makeRecognizeRawFeed, readCard, readTapCard, askAi, recordFeedback, peekCard, readBoard, disposeRecognizer, prewarmRecognizer, type AiAnswer, type BoardAnswer, type FeedbackSource, type Peek, type PeekAnswer, type ReadCard, type ReadResult } from "./recognizer";

export type Health = { q: "good" | "warn" | "bad" | "off"; label: string; detail: string };
/** Something a <video> element can show. Local previews and LiveKit tracks look the same to the tile. */
import type { FieldCalibration } from '@yugidraft/vision';

export type FeedSource = { attach: (el: HTMLVideoElement) => () => void; local: boolean };

type Hub = {
  cameraLock?: ReturnType<typeof useCameraLock>;
  solo: boolean;
  /** Asks another seat's Auto-detect to Scan field again (a data message, not a game action). Needs a seat; 15 s apart per seat. */
  requestRescan(seat: number): Promise<RescanResult>;
  /** The Auto-detect of my seat answers Rescan requests here: `started` when it runs a Scan field, `off` when it is not watching. */
  setRescanHandler(handler: ((from: number) => RescanReply) | null): void;
  /** False until the room's saved camera choice (phone, manual) has loaded. Do not start a camera before this is true. */
  rosterReady: boolean;
  /** The last roster read. Only the hub reads it from the server. */
  roster?: { help?: SetupView[]; modes: { seat: number; mode: string }[] };
  phones: PhoneMember[];
  /** The ended table whose phone waits for my seat to ask for it ("Use my phone again"). */
  phoneBack?: string;
  phoneScan: PhoneScan | null;
  clearPhoneScan(note?: string): void;
  manual(seat: number): boolean;
  /** The seat's chosen camera is a phone. The choice outlives an expired or revoked QR. */
  phoneMode(seat: number): boolean;
  refreshPhones(): Promise<unknown>;
  receivePhone(): Promise<void>;
  answerPhoneScan(note: string): void;
  connection: ConnectionState | "local" | "off";
  cameraOn: boolean;
  /** Lobby only: show my preview camera to the table. null stops it. After the start it does nothing. */
  shareLobbyCamera(track: MediaStreamTrack | null): void;
  /** True where video comes over the relay only and that seat sends nothing to it (no companion and no table link). */
  unrelayed(seat: number): boolean;
  /** My webcam was lost while table video stayed up: `cameraOn` is false, and picking a camera starts it again. */
  captureLost?: boolean;
  /** The browser encoder stayed CPU limited while sending the camera. Used only for the "Switch to 15 fps?" offer. */
  cpuConstrained: boolean;
  /** Frames per second sent for my webcam, and the change of it (saved per browser). `videoRateAvailable` is false without table video from this computer. */
  videoRate: VideoRate;
  videoRateAvailable: boolean;
  setVideoRate(rate: VideoRate): void;
  /** Opponents cannot see my webcam: the publish failed after the encoder check. `retryVideo` tries again. */
  sendFailed: boolean;
  retryVideo(): void;
  /** Looks at the encoder now: true while the browser still says it is CPU limited. */
  cpuStillLimited(): Promise<boolean>;
  starting: boolean;
  error: string;
  devices: MediaDeviceInfo[];
  cameraId: string;
  micPublished: boolean;
  sourceFor(seat: number): FeedSource | null;
  health(seat: number): Health;
  /** WebRTC counters per camera sent or received (owner Debug panel). Empty without table video. */
  trafficStats(): Promise<CameraTraffic[]>;
  /** Another player's reader speed and video rate, for the chip on their feed. Undefined for my own seat and for a player who sent none. */
  peerVision(seat: number): PeerVision | undefined;
  subscribePeerVision(listener: () => void): () => void;
  setFrozen(seat: number, frozen: boolean): void;
  /** Read this before a wait (a permission check), and give it to `enableCamera`: a phone chosen in between then wins. */
  cameraPick(): number;
  /** Call when the player asks for a phone, before the request: an open webcam start ends even if the roster is late. */
  phonePicked(): void;
  /**
   * Sends a request that removes a camera of my seat. False: the server could not confirm it; the camera stays on screen
   * and a message offers a retry. Every other failure throws. It reads the roster once, so the caller must not read it
   * again; `read: false` is for a caller that reads it later, or never (an unconfirmed removal is still read).
   */
  removeCamera(send: () => Promise<Response>, read?: boolean): Promise<boolean>;
  /** The answer to a new camera link: `earlierCamera: "unconfirmed"` warns at once, before the next roster read. */
  warnEarlierCamera?(slug: string, answer: { earlierCamera?: string }): void;
  enableCamera(pick?: number): Promise<void>;
  /** Leave manual or phone mode and start this device's webcam. */
  useWebcam(): Promise<void>;
  disableCamera(): Promise<void>;
  selectCamera(id: string): Promise<void>;
  setMic(on: boolean): void;
  trackedAt(seat:number,x:number,y:number):RemoteFieldCard|undefined;
  trackedCalibration?(seat:number):FieldCalibration|undefined;
  trackedCards(seat:number):RemoteFieldCard[];
  trackedBacks(seat:number):FieldBack[];
  subscribeFieldBacks(listener:()=>void):()=>void;
  publishFieldTracks(message:RemoteFieldTracks):void;
  /** This seat's player uses Tap to identify. */
  tapMode(seat:number):boolean;
  /** Reads the card at a normalized point of a seat's feed. */
  read(seat: number, x: number, y: number, card?: ReadCard, frames?: HTMLCanvasElement[],force?:boolean,click?:{crop?:TapCrop;nextCrop?:()=>HTMLCanvasElement|undefined;signal:AbortSignal;/** When the caller gives up, in `performance.now()` ms (the tap limit counted from the press). The decklist check and the owner fallback stop before it. */deadline?:number}): Promise<ReadResult>;
  /** Optional AI second opinion on a read. Owner only; answers "off" where the server has it disabled. */
  askAi(token: number): Promise<AiAnswer>;
  /** Saves a confirmed card as a training sample (only when this person opted in). Never throws. */
  recordFeedback(token: number, passcode: number, source: FeedbackSource): Promise<{ ok: boolean; note: string }>;
  /** Names one outlined card of a frozen frame. Local only. */
  peek(seat: number, frame: HTMLCanvasElement, card: ReadCard, cards: ReadCard[], signal: AbortSignal, background?: boolean): Promise<PeekAnswer>;
  /** Peeks several cards of one frame (a pile scan). A private-deck seat gets ONE decklist check for all of them, not one request per card. */
  peekMany(seat: number, frame: HTMLCanvasElement, items: { card: ReadCard; cards: ReadCard[] }[], signal: AbortSignal): Promise<PeekAnswer[]>;
  /** Reads all outlined cards of a frozen frame. Local only. */
  readBoard(seat: number, frame: HTMLCanvasElement, cards: ReadCard[], signal: AbortSignal): Promise<BoardAnswer>;
};
const emptyBacks:FieldBack[]=[];
const noop = async () => undefined;
/** A camera removal the server has not confirmed. `slug`: the table it belongs to. */
type PendingRemoval = PhoneMember & { slug?: string };
/** One budget for the decklist check and the feed owner's closed read together, counted from the start of the local read. A later caller deadline (a cold reader waits up to 20 s) only shortens it. */
const OWNER_BUDGET_MS = 1500;
/** Stay this far inside the caller's deadline, and skip the owner fallback when less than MIN_OWNER_MS is left. */
const DEADLINE_MARGIN_MS = 150, MIN_OWNER_MS = 200;
const Ctx = createContext<Hub>({ requestRescan: async () => "unavailable", setRescanHandler: () => undefined, rosterReady: true, phones: [], phoneScan: null, clearPhoneScan: () => undefined, manual: () => false, phoneMode: () => false, cameraPick: () => 0, phonePicked: () => undefined, removeCamera: async send => (await send()).ok, refreshPhones: async () => undefined, receivePhone: noop, answerPhoneScan: () => undefined, solo: true, connection: "off", cameraOn: false, shareLobbyCamera: () => undefined, unrelayed: () => false, cpuConstrained: false, videoRate: 30, videoRateAvailable: false, setVideoRate: () => undefined, sendFailed: false, retryVideo: () => undefined, cpuStillLimited: async () => false, starting: false, error: "", devices: [], cameraId: "", micPublished: false,
  trackedAt:()=>undefined,trackedCards:()=>[],trackedBacks:()=>emptyBacks,subscribeFieldBacks:()=>()=>undefined,publishFieldTracks:()=>undefined,tapMode:()=>false,
  sourceFor: () => null, trafficStats: async () => [], peerVision: () => undefined, subscribePeerVision: () => () => undefined, health: () => ({ q: "off", label: "No feed", detail: "" }), setFrozen: () => undefined, enableCamera: noop, useWebcam: noop, disableCamera: noop, selectCamera: noop, setMic: () => undefined,
  read: async () => ({ guesses: [], reader: "none", frames: 0, note: "" }), askAi: async () => ({ status: "off", note: "" }), recordFeedback: async () => ({ ok: false, note: "" }),
  peek: async () => ({ status: "unavailable", note: "" }), peekMany: async (_seat, _frame, items) => items.map(() => ({ status: "unavailable" as const, note: "" })), readBoard: async () => ({ status: "unavailable", note: "" }) });
export const useVideoHub = () => useContext(Ctx);
export function useTapSeat(seat:number){
  const {tapMode,subscribeFieldBacks}=useVideoHub();
  return useSyncExternalStore(subscribeFieldBacks,()=>tapMode(seat),()=>false);
}
/** The reader speed chip data of another player's seat. */
export function usePeerVision(seat:number){
  const {peerVision,subscribePeerVision}=useVideoHub();
  return useSyncExternalStore(subscribePeerVision,()=>peerVision(seat),()=>undefined);
}
/** Back markers never participate in the public identity/click cache. */
export function useFieldBacks(seat:number){
  const {trackedBacks,subscribeFieldBacks}=useVideoHub();
  const backs=useSyncExternalStore(subscribeFieldBacks,()=>trackedBacks(seat),()=>emptyBacks),previous=useRef<FieldBack[]>([]);
  useEffect(()=>{const refs=new Set([...previous.current,...backs].map(b=>b.ref));previous.current=backs;
    const frame=requestAnimationFrame(()=>{for(const ref of refs)markBackTiming(ref,'backRender',{seat,visible:backs.some(b=>b.ref===ref)});});return()=>cancelAnimationFrame(frame);
  },[backs,seat]);return backs;
}

const emptySnapshot: VideoSnapshot = { connection: ConnectionState.Disconnected, feeds: [], devices: [], cameraId: "", microphone: false, error: "", videoRate: 30 };

const HIDDEN_ROSTER_MS = 5000;

export function VideoHubProvider({ room, children }: { room: RemoteRoom; children: ReactNode }) {
  const solo = room.solo;
  // Only a player who may pair a phone waits for a good roster read. For all others a failed read counts as read.
  const phoneUser = phoneCameraAllowed(room);
  const rosterSeen = useRef(false);
  // A new link said that the earlier camera is not confirmed off. Only a roster read that began later can take it back.
  const [warned, setWarned] = useState<{ slug: string; after: number } | null>(null);
  const reads = useRef(0);
  const warnEarlierCamera = useCallback((slug: string, answer: { earlierCamera?: string }) => {
    if (answer.earlierCamera === "unconfirmed") setWarned({ slug, after: reads.current });
  }, []);
  // The only read of this key: SWR sends a retry to one registration, and one without a fetcher would lose it.
  const roster = useSWR<{phones: PhoneMember[];modes:{seat:number;mode:string}[];help?:SetupView[];phoneBack?:string;unremoved?:PendingRemoval[]}>(room.status === "ended" ? null : `remote-phones:${room.slug}`, async () => {
    const read = ++reads.current;
    const response = await fetch(`/api/remote/${room.slug}/phone`, {cache:"no-store"});
    // A server, gateway or timeout failure keeps the last roster: an emptied one drops my camera, and a hidden tab does not poll again.
    if (response.status >= 500 || response.status === 429 || (response.status === 408 && rosterSeen.current)) throw new Error(`Camera roster unavailable (${response.status})`);
    if (!response.ok) {
      // A first read that fails says nothing about the saved phone choice.
      if (phoneUser && !rosterSeen.current) throw new Error(`Camera roster unavailable (${response.status})`);
      return {phones:[],modes:[]};
    }
    const data = await response.json();
    rosterSeen.current = true;
    noteRosterRead(room.slug);
    if (!data.unremoved?.some((p: PendingRemoval) => !p.slug || p.slug === room.slug)) {
      setWarned(old => old && old.slug === room.slug && read > old.after ? null : old);
    }
    return data;
  // A hidden lobby page still reads, slowly: the player may be fixing their webcam in another window.
  // In the lobby the others' setup steps ride on this poll. SWR's default 2 s dedupe would drop every other 1.5 s tick.
  }, {refreshInterval:()=>typeof document!=="undefined"&&document.hidden?HIDDEN_ROSTER_MS:1500,refreshWhenHidden:room.status==="lobby"&&room.mySeat>=0,dedupingInterval:room.status==="lobby"?1000:2000,
    // The wait must end: SWR's own backoff grows to many minutes.
    ...(phoneUser ? {onErrorRetry:(_error,_key,_config,revalidate,options)=>{setTimeout(()=>void revalidate(options),HIDDEN_ROSTER_MS);}} : {})});
  const rosterReady = roster.data !== undefined || (!phoneUser && !!roster.error);
  // A removal is not shown before the server confirmed it: my seat's camera stays while the request runs (`held`), and after
  // that while the server still lists it as not confirmed (`unremoved`, which a reload reads again). A removal of another
  // table is only reported: it is not a camera here.
  const [held, setHeld] = useState<{ slug: string; phones: PhoneMember[] } | null>(null);
  const inFlight = held?.slug === room.slug ? held.phones : null;
  const phones = useMemo(() => {
    const read = roster.data?.phones ?? [];
    const kept = inFlight ?? roster.data?.unremoved?.filter(p => !p.slug || p.slug === room.slug);
    return kept?.length && !read.some(p => p.seat === room.mySeat) ? [...read, ...kept] : read;
  }, [roster.data, inFlight, room.mySeat, room.slug]);
  const pending = inFlight ? undefined : roster.data?.unremoved;
  const warnedHere = warned?.slug === room.slug;
  const unconfirmed = !inFlight && (warnedHere || !!pending?.length);
  const elsewhere = warnedHere ? undefined : pending?.every(p => p.slug && p.slug !== room.slug) ? pending[0]?.slug : undefined;
  const removal = useRef({ slug: room.slug, mine: [] as PhoneMember[] });
  removal.current = { slug: room.slug, mine: phones.filter(p => p.seat === room.mySeat) };
  const removeCamera = useCallback(async (send: () => Promise<Response>, read = true) => {
    const { slug, mine } = removal.current;
    setHeld({ slug, phones: mine });
    try {
      const response = await send();
      const data = response.ok ? null : await response.json().catch(() => ({})) as { code?: string; error?: string };
      if (data && data.code !== "PHONE_REVOKE_UNCONFIRMED") throw new Error(data.error ?? "Could not remove the camera");
      if (read || data) await Promise.resolve(roster.mutate()).catch(() => undefined); // The server's state first, then the hold ends.
      return !data;
    } finally { setHeld(null); }
  }, [roster.mutate]);
  // Its own route: an older server refuses it, where a second DELETE would remove the camera that works now.
  const retryRemoval = () => void removeCamera(() => fetch(`/api/remote/${room.slug}/phone/confirm-removal`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).catch(() => undefined);
  const phoneWanted = phones.some(p => p.seat === room.mySeat);
  const phonePaired = phones.some(p => p.seat === room.mySeat && p.paired);
  // In the Activity without a camera permission, the camera of a solo table comes through table video (the browser companion).
  const companion = companionCameraMode();
  const localOnly = solo && !phoneWanted && !companion;
  // A solo table reads my own field tracks from this browser's cache, which needs a local camera; with the companion they come from table video.
  const localOwn = solo && !companion;
  const [phoneScan,setPhoneScan] = useState<PhoneScan|null>(null);
  const manual = useCallback((seat:number) => roster.data?.modes.some(m => m.seat===seat && m.mode==="manual") ?? false,[roster.data]);
  // My own saved phone choice counts only while I may use a phone.
  const phoneMode = useCallback((seat:number) => (phoneUser || seat !== room.mySeat) && (roster.data?.modes.some(m => m.seat===seat && m.mode==="phone") ?? false),[roster.data,phoneUser,room.mySeat]);
  // Moves when a phone takes my seat. A webcam start reads it first, and opens nothing once it has moved.
  const pick = useRef(0);
  const cameraPick = useCallback(() => pick.current, []);
  const phonePicked = useCallback(() => { ++pick.current; }, []);
  // A companion link is a webcam, so it does not count.
  const phoneTaken = phones.some(p => p.seat === room.mySeat && p.kind !== "desktop");
  useEffect(() => { if (phoneTaken) ++pick.current; }, [phoneTaken]);
  const roomRef = useRef(room); roomRef.current = room;
  const rescanHandler = useRef<((from: number) => RescanReply) | null>(null);
  const setRescanHandler = useCallback((handler: ((from: number) => RescanReply) | null) => { rescanHandler.current = handler; }, []);
  const [controller, setController] = useState<RemoteVideo | null>(null);
  const [snap, setSnap] = useState<VideoSnapshot>(emptySnapshot);
  const [frozen, setFrozenState] = useState<Record<number, boolean>>({});
  // Stable: the feed restarts its frame watch when this changes, and a restart would hide a stall for 3 s each time.
  const setFrozen = useCallback((seat: number, value: boolean) => setFrozenState(old => old[seat] === value ? old : { ...old, [seat]: value }), []);
  const [local, setLocal] = useState<MediaStream | null>(null);
  const [starting, setStarting] = useState(false);
  const [localError, setLocalError] = useState("");
  const [localDevices, setLocalDevices] = useState<MediaDeviceInfo[]>([]);
  const [localCamera, setLocalCamera] = useState("");
  const [micOn, setMicOn] = useState(false);
  const localRef = useRef<MediaStream | null>(null);
  const localEpoch = useRef(0);
  const members = JSON.stringify(room.seats.map(({ seat, userId }) => ({ seat, userId })));
  const mySeat = room.mySeat;
  // In the lobby the preview holds the camera lock; the copy that the table gets takes it over at the start.
  const lockTrack = phoneWanted ? undefined : localOnly ? local?.getVideoTracks()[0] : room.status === "lobby" ? undefined : controller?.rawLocalTrack;
  /** The player whose DuelCam setup (camera choice) this table uses. */
  const setupUser = room.seats.find(seat => seat.seat === mySeat)?.userId;
  const cameraUserKey = `${room.guildId}:${room.seats.find(seat => seat.seat === mySeat)?.userId ?? 'local'}`;
  const cameraLock = useCameraLock(lockTrack, cameraUserKey, { corners: () => {
    const grid = currentZoneGrid();
    if (grid.ownSeat === mySeat && grid.placed) return grid.calibration?.corners;
    const saved = loadFieldCalibrationRecord(`${cameraUserKey}:${mySeat}`, lockTrack?.getSettings().deviceId, lockTrack?.label);
    return saved.placed ? saved.calibration?.corners : undefined;
  } });
  const localTracks=useRef(new FieldTrackCache());
  const publishFieldTracks=useCallback((message:RemoteFieldTracks)=>{
    localTracks.current.receive(mySeat,message);
    void controller?.publishFieldTracks(message).catch(error=>controller.fail(error));
  },[controller,mySeat]);
  const trackedAt=useCallback((seat:number,x:number,y:number)=>localOwn&&seat===mySeat?(localRef.current?localTracks.current.hit(seat,x,y):undefined):controller?.trackedAt(seat,x,y),[controller,mySeat,localOwn]);
  const trackedCalibration=useCallback((seat:number)=>localOwn&&seat===mySeat?localTracks.current.calibration(seat):controller?.trackedCalibration(seat),[controller,mySeat,localOwn]);
  const tapMode=useCallback((seat:number)=>localOwn&&seat===mySeat?localTracks.current.tap(seat):controller?.trackedTap(seat)??false,[controller,mySeat,localOwn]);
  const trackedCards=useCallback((seat:number)=>localOwn&&seat===mySeat?(localRef.current?localTracks.current.snapshot(seat):[]):controller?.trackedCards(seat)??[],[controller,mySeat,localOwn]);
  const trackedBacks=useCallback((seat:number)=>localOwn&&seat===mySeat?(localRef.current?localTracks.current.backs(seat):emptyBacks):controller?.trackedBacks(seat)??emptyBacks,[controller,mySeat,localOwn]);
  const subscribeFieldBacks=useCallback((listener:()=>void)=>localOwn?localTracks.current.subscribe(listener):controller?.subscribeFieldTracks(listener)??(()=>undefined),[controller,localOwn]);
  useEffect(()=>()=>{localTracks.current.clear();},[room.slug,mySeat]);

  useEffect(() => {
    if (room.status === "ended") disposeRecognizer();
    else void prewarmRecognizer();
  }, [room.slug, room.status, localOnly, phoneWanted]);

  useEffect(() => {
    if (localOnly || room.status === "ended") return;
    const video = new RemoteVideo({
      slug: room.slug, guildId: room.guildId, seat: mySeat, members: JSON.parse(members), cameraPick,
      onPhoneScan: setPhoneScan, onPhonePresence: () => { void roster.mutate(); }, onRescan: from => rescanHandler.current?.(from) ?? "off",
      readPhone: (canvas,point,signal) => readCard(null,point,recognitionPriorsFor(roomRef.current,mySeat),signal,undefined,[canvas]),
      ownerBusy: () => readerBusy(false),
      recognize: e2eRecognize() ?? makeRecognizeRawFeed(
        async ids => { await loadCards(ids); return new Map(ids.flatMap(id => { const info = cardInfo(id); return info ? [[id, info.name] as const] : []; })); }, () => recognitionPriorsFor(roomRef.current,mySeat)),
    });
    setController(video); setSnap(video.getSnapshot());
    const off = video.subscribe(() => setSnap(video.getSnapshot()));
    return () => { off(); video.dispose(); setController(null); setSnap(emptySnapshot); };
    // The roster changes must keep the camera and the room connection.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room.slug, room.guildId, mySeat, localOnly, room.status === "ended"]);
  useEffect(() => { controller?.setMembers(JSON.parse(members)); }, [controller, members]);
  // Share a small summary of my card reader with the other players: where it runs, its speed, and whether Auto-detect is on.
  const detection = useCardDetection();
  const sharing = !!controller && snap.feeds.some(f => f.seat === mySeat && f.video) && !manual(mySeat);
  const visionDetect = detection && !detection.autoDetect ? "tap" : "auto";
  // The reader reports a new read time on every read. It is followed outside React, so the table does not render for each read.
  useEffect(() => {
    if (!controller) return;
    const report = () => {
      if (!sharing) return controller.setVision(null);
      const { backend, ms } = recognitionBackendNow();
      controller.setVision({ backend: backend === "webgpu" ? "gpu" : backend ? "cpu" : "pending", ms: ms ?? undefined, detect: visionDetect });
    };
    report();
    return subscribeRecognitionBackend(report);
  }, [controller, sharing, visionDetect]);
  const rosterKey = JSON.stringify(phones);
  useEffect(() => { controller?.phone.setRoster(JSON.parse(rosterKey),JSON.parse(members)); },[controller,rosterKey,members]);
  // A seat with a phone, or with no camera, still joins table video receive-only to see the other seats.
  // In the Activity (companion camera) every table joins at once, so the browser camera shows as soon as it publishes.
  // Before the start every table joins: the players see each other's cameras in the lobby.
  const inLobby = room.status === "lobby";
  // My seat's camera is not this page's: another seat's phone or camera page says nothing about it (`cameraOn`).
  const ownOtherCamera = phoneWanted || manual(mySeat) || companion;
  // A saved phone choice with no pair left still watches the others.
  const otherReceive = ownOtherCamera || phoneMode(mySeat) || phones.some(p=>p.paired);
  const shouldReceive = !!controller && (otherReceive || (inLobby && !solo));
  // A failed join (network, proxy, ICE) or a later drop tries again: at once, then after 1.5 s, 3 s, 6 s and 8 s.
  const receiveAttempt = useRef(0);
  // What the player wants from table video. Only "receive" joins and retries by itself; a stopped camera or a webcam session is left alone.
  const receiveModeRef = useRef<"idle" | "receive" | "webcam" | "stopped">("idle");
  const prevShouldReceiveRef = useRef(false);
  // A new phone link for my seat joins table video again, also after I left it.
  const ownPairId = phones.find(p => p.seat === mySeat && p.kind !== "desktop")?.id;
  const prevPairRef = useRef<string | undefined>(undefined);
  // A failed join can go Connecting -> Disconnected in one render batch. Then snap.connection does not change, so this tick runs the retry effect again.
  const [retryTick, setRetryTick] = useState(0);
  useEffect(() => { receiveModeRef.current = "idle"; prevShouldReceiveRef.current = false; prevPairRef.current = undefined; receiveAttempt.current = 0; }, [controller]);
  useEffect(() => {
    if (!controller) return;
    const rose = shouldReceive && !prevShouldReceiveRef.current;
    prevShouldReceiveRef.current = shouldReceive;
    const newPair = !!ownPairId && ownPairId !== prevPairRef.current;
    prevPairRef.current = ownPairId;
    if (newPair) { receiveModeRef.current = "receive"; receiveAttempt.current = 0; }
    if (!shouldReceive) { receiveAttempt.current = 0; if (receiveModeRef.current === "receive") receiveModeRef.current = "idle"; return; }
    if (rose && (receiveModeRef.current === "idle" || phoneWanted || manual(mySeat))) receiveModeRef.current = "receive";
    if (receiveModeRef.current !== "receive") return;
    if (snap.connection === ConnectionState.Connected) { receiveAttempt.current = 0; return; }
    if (snap.connection !== ConnectionState.Disconnected) return;
    let cancelled = false;
    const join = () => {
      void controller.connect("",false).finally(() => {
        if (!cancelled && receiveModeRef.current === "receive" && controller.getSnapshot().connection === ConnectionState.Disconnected) setRetryTick(t => t + 1);
      });
    };
    const attempt = receiveAttempt.current;
    if (attempt === 0) { receiveAttempt.current = 1; join(); return () => { cancelled = true; }; }
    const timer = setTimeout(() => { receiveAttempt.current = attempt + 1; join(); }, Math.min(8_000, 1_500 * 2 ** (attempt - 1)));
    return () => { cancelled = true; clearTimeout(timer); };
  },[controller,shouldReceive,phoneWanted,ownPairId,manual,mySeat,snap.connection,retryTick]);
  useEffect(() => { controller?.setLobby?.(inLobby); }, [controller, inLobby]);
  // The lobby preview's track: the table gets a copy of it (`RemoteVideo.shareCamera`), which stays on after the start.
  const [shared, setShared] = useState<MediaStreamTrack | null>(null);
  const shareLobbyCamera = useCallback((track: MediaStreamTrack | null) => { if (roomRef.current.status === "lobby") setShared(track); }, []);
  useEffect(() => {
    if (!controller || !inLobby || solo) return;
    // A paired phone or webcam companion is this seat's camera: the copy of this page's webcam goes.
    if (phonePaired) { void controller.shareCamera?.(null); return; }
    if (phoneWanted || (shared && snap.connection !== ConnectionState.Connected)) return;
    void controller.shareCamera?.(shared);
  }, [controller, shared, snap.connection, snap.watching, inLobby, solo, phoneWanted, phonePaired]);
  useEffect(() => { if(phoneScan && !phones.some(p=>p.id===phoneScan.pairId))setPhoneScan(null); },[rosterKey,phoneScan]);
  useEffect(() => () => { ++localEpoch.current; const media = localRef.current; localRef.current = null; if (media) void Promise.all(media.getVideoTracks().map(releaseCameraLock)).then(() => media.getTracks().forEach(t => t.stop())); disposeRecognizer(); }, []);

  const stopLocal = useCallback(async () => {
    ++localEpoch.current; localTracks.current.clear();
    const media = localRef.current; localRef.current = null; setLocal(null);
    if (media) { await Promise.all(media.getVideoTracks().map(releaseCameraLock)); media.getTracks().forEach(t => t.stop()); }
  }, []);
  useEffect(() => { if (phoneWanted) { void stopLocal(); void controller?.suspendCamera().catch(e => controller.fail(e)); } },[phoneWanted,controller,stopLocal]);
  const startLocal = useCallback(async (deviceId: string) => {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("The camera needs HTTPS or localhost and browser permission.");
    const stopped = stopLocal();
    const epoch = localEpoch.current;
    await stopped;
    if (epoch !== localEpoch.current) return;
    // The picked camera can be unplugged since. The browser hides the ids before permission; only a list with ids can say it is gone.
    const live = deviceId ? await listCameras().catch(() => []) : [];
    const gone = live.some(d => d.deviceId) && !live.some(d => d.deviceId === deviceId);
    // A remembered camera can be gone too (unplugged, or the id changed): openCamera then falls back to the default camera.
    const wanted = (gone ? "" : deviceId) || await savedCameraIfPresent(setupUser) || readSavedCamera(setupUser);
    if (epoch !== localEpoch.current) return;
    const picked = pick.current;
    const media = await openCamera(wanted, () => picked !== pick.current).catch(error => { if (picked === pick.current) throw error; return null; });
    if (!media) return;
    if (epoch !== localEpoch.current) { media.getTracks().forEach(track => track.stop()); return; }
    localRef.current = media;
    try { await optimizeRecognitionCapture(media.getVideoTracks()[0]); }
    catch (error) { media.getTracks().forEach(t => t.stop()); if (localRef.current === media) localRef.current = null; throw error; }
    if (epoch !== localEpoch.current) { media.getTracks().forEach(track => track.stop()); return; }
    setLocal(media); setLocalCamera(media.getVideoTracks()[0]?.getSettings().deviceId ?? deviceId);
    // An unplugged webcam ends its track. Turn the camera off, so "Turn camera on" shows again (track.stop() does not fire this).
    media.getVideoTracks()[0]?.addEventListener?.("ended", () => { if (localRef.current !== media) return; void stopLocal(); setLocalError(CAMERA_UNPLUGGED_MESSAGE); });
    const devices = await listCameras();
    if (epoch === localEpoch.current) setLocalDevices(devices);
  }, [stopLocal, setupUser]);

  useEffect(() => watchCameras(cameras => {
    setLocalDevices(cameras);
    if (cameras.length) setLocalError("");
    controller?.camerasChanged(cameras);
  }), [controller]);

  const connected = snap.connection === ConnectionState.Connected;
  // Table video can be up while my webcam is not. A phone or manual seat has no webcam of its own to lose.
  const captureLost = !localOnly && !!snap.captureLost && !phoneWanted && !manual(mySeat);
  // My seat's webcam companion is still paired, but table video has no picture from it (window closed, camera stopped).
  // The short wait covers a feed that is only late after a join.
  const pairSilent = !companion && connected && phones.some(p => p.seat === mySeat && p.paired && p.kind === "desktop" && p.mode !== "scan") && !snap.feeds.some(f => f.seat === mySeat && f.video);
  const [companionLost, setCompanionLost] = useState(false);
  useEffect(() => {
    if (!pairSilent) return;
    const timer = setTimeout(() => setCompanionLost(true), 3_000);
    return () => { clearTimeout(timer); setCompanionLost(false); };
  }, [pairSilent]);
  const guard = useCallback(async (work: () => Promise<unknown>) => {
    setStarting(true); setLocalError("");
    try { await work(); } catch (e) { const message = cameraErrorMessage(e); setLocalError(message); controller?.fail(new Error(message)); }
    finally { setStarting(false); }
  }, [controller]);

  const openWebcam = useCallback(async (start: number) => {
    receiveModeRef.current = "webcam";
    const id = await savedCameraIfPresent(setupUser);
    if (start !== pick.current) { receiveModeRef.current = "receive"; return; }
    // A lost webcam reopens inside the connected room; anything else joins table video with it.
    if (controller?.getSnapshot().captureLost) await controller.restartCamera(id); else await controller?.connect(id);
  }, [controller, setupUser]);
  const takeWebcam = useCallback(async (start = pick.current) => {
    const slug = roomRef.current.slug;
    // A paired phone is dropped first; its row would otherwise keep the table in phone mode.
    if (phones.some(p => p.seat === roomRef.current.mySeat)) { if (!await removeCamera(() => fetch(`/api/remote/${slug}/phone`, { method: "DELETE" }), false)) return; setPhoneScan(null); }
    if (!await removeCamera(() => fetch(`/api/remote/${slug}/phone`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: "webcam" }) }))) return;
    if (start !== pick.current) return;
    if (solo) await startLocal(localCamera); else await openWebcam(start);
  }, [phones, solo, startLocal, localCamera, openWebcam, removeCamera]);
  const useWebcam = useCallback(() => guard(() => takeWebcam()), [guard, takeWebcam]);
  const enableCamera = useCallback((start = pick.current) => guard(async () => {
    // A phone was chosen since the caller began: this callback may still know nothing about it.
    if (start !== pick.current) return;
    // A silent companion: the player's press drops it and starts this page's webcam.
    if (companionLost) return takeWebcam(start);
    if(phoneWanted){receiveModeRef.current="receive";await controller?.connect("",false);return;}
    if(!await removeCamera(()=>fetch(`/api/remote/${roomRef.current.slug}/phone`,{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({mode:"webcam"})})))return;
    if(start!==pick.current)return;
    if(localOnly)await startLocal(localCamera);else await openWebcam(start);
  }), [guard, companionLost, takeWebcam, localOnly, phoneWanted, startLocal, localCamera, controller,openWebcam,removeCamera]);
  const disableCamera = useCallback(async () => {
    // A paired phone is the camera: leaving table video here would not stop it for anyone, so it is removed like "Revoke phone".
    if (removal.current.mine.some(p => p.kind !== "desktop")) {
      setLocalError("");
      try { if (await removeCamera(() => fetch(`/api/remote/${roomRef.current.slug}/phone`, { method: "DELETE" }))) setPhoneScan(null); }
      catch (e) { setLocalError(e instanceof Error ? e.message : "Could not stop the phone camera"); }
      return;
    }
    await guard(async () => { receiveModeRef.current = "stopped"; if (localOnly) await stopLocal(); else await controller?.stop(); });
  }, [guard, localOnly, stopLocal, controller, removeCamera]);
  const selectCamera = useCallback((id: string) => guard(async () => {
    if (localOnly) await startLocal(id); else await controller?.selectCamera(id);
    // A camera picked at the table is the one the next lobby and table open.
    const picked = (await navigator.mediaDevices?.enumerateDevices().catch(() => []))?.find(device => device.kind === "videoinput" && device.deviceId === id);
    if (id) saveCamera(id, setupUser, picked?.label);
  }), [guard, localOnly, startLocal, controller, setupUser]);
  const setVideoRate = useCallback((rate: VideoRate) => { if (controller) void controller.setVideoRate(rate); else saveVideoRate(rate); }, [controller]);
  const retryVideo = useCallback(() => { void controller?.retryVideo(); }, [controller]);
  const cpuStillLimited = useCallback(() => controller?.cpuStillLimited() ?? Promise.resolve(false), [controller]);
  const setMic = useCallback((on: boolean) => { setMicOn(on); if (controller && connected) void controller.setMicrophone(on).catch(e => controller.fail(e)); }, [controller, connected]);

  // The same source object must come back while the stream is the same. A new object on every render would re-attach the <video> and reset it.
  const sources = useRef(new Map<number, { key: unknown; source: FeedSource }>());
  const sourceFor = useCallback((seat: number): FeedSource | null => {
    const cached = (key: unknown, make: () => FeedSource): FeedSource => {
      const old = sources.current.get(seat); if (old && old.key === key) return old.source;
      const source = make(); sources.current.set(seat, { key, source }); return source;
    };
    if (localOnly) {
      if (seat !== mySeat || !local) { sources.current.delete(seat); return null; }
      return cached(local, () => ({ local: true, attach: el => { el.srcObject = local; void el.play().catch(() => undefined); return () => { if (el.srcObject === local) el.srcObject = null; }; } }));
    }
    const track = snap.feeds.find(f => f.seat === seat)?.video;
    if (!track) { sources.current.delete(seat); return null; }
    return cached(track, () => ({ local: track.isLocal, attach: el => { track.attach(el); return () => { track.detach(el); }; } }));
  }, [localOnly, mySeat, local, snap.feeds]);

  const health = useCallback((seat: number): Health => {
    if (room.seats.find(s => s.seat === seat)?.bot) return { q: "off", label: "No camera", detail: "Test opponent" };
    if (manual(seat)) return { q: "off", label: "No camera (manual)", detail: "Typing and board twin" };
    if (localOnly) return local ? { q: "good", label: "Live", detail: "Local preview" } : { q: "off", label: "Camera off", detail: "Turn the camera on" };
    if (snap.connection === ConnectionState.Reconnecting || (snap.signalLost && snap.connection !== ConnectionState.Disconnected)) return { q: "warn", label: "Reconnecting", detail: "Your connection to table video dropped" };
    const feed = snap.feeds.find(f => f.seat === seat);
    if (feed?.video && frozen[seat]) return {q:"bad",label:"Frozen",detail:"No phone frames for 3 s"};
    // A desktop companion pair (the DuelCam webcam in the browser) is a webcam, not a phone.
    const desktop = phones.some(p => p.seat === seat && p.paired && p.kind === "desktop");
    if (feed?.phone) return {q:"good",label:feed.mode === "scan" ? "Scan mode" : desktop ? "Webcam · connected" : "Phone camera · connected",detail:feed.mode === "scan" ? "Use the board twin and log" : desktop ? "Live webcam from your browser" : "Live phone field camera"};
    // A connected player with the camera off is not a fault: grey. No feed, or a feed while table video is not connected, is a fault.
    if (!feed?.video) return feed && connected ? { q: "off", label: "Camera off", detail: "This player's camera is off" } : { q: "bad", label: "No feed", detail: connected ? "Disconnected" : "Table video is off" };
    if (frozen[seat]) return { q: "bad", label: "Frozen", detail: "No frames for 3 s" };
    if (seat === mySeat && snap.sendFailed) return { q: "bad", label: "Not sending", detail: "Opponents cannot see your camera" };
    if (feed.muted) return { q: "warn", label: "Camera muted", detail: "" };
    const q = String(feed.quality);
    if (/poor/i.test(q)) return { q: "warn", label: "Weak", detail: "Poor connection" };
    if (/lost/i.test(q)) return { q: "bad", label: "Lost", detail: "Connection lost" };
    return { q: "good", label: "Good", detail: q === "unknown" ? "Live" : q };
  }, [room.seats, localOnly, local, snap.feeds, snap.connection, snap.signalLost, snap.sendFailed, mySeat, connected, frozen, manual, phones]);

  const wait = useRef(new Map<string, (r: ReadResult) => void>());
  useEffect(() => {
    const result = snap.result; if (!result) return;
    const done = wait.current.get(result.message.requestId); if (!done) return;
    wait.current.delete(result.message.requestId);
    const { candidates, tier, faceDown, covered } = result.message;
    done({ guesses: candidates.map(c => ({ cardId: c.cardId, name: c.name, score: c.score })), reader: "vision", frames: 0, note: faceDown ? "This card is face down." : `Read on seat ${result.fromSeat + 1}'s device`, tier, faceDown, covered });
  }, [snap.result]);

  const snapRef = useRef(snap); snapRef.current = snap;
  // Another player's registered decklist is private. This browser reads the card against the full catalog, then the server keeps at most one candidate that is in that list.
  const privateDeckSeat = useCallback((seat: number) => { const info = roomRef.current.seats.find(s => s.seat === seat); return mySeat >= 0 && seat !== mySeat && !!info?.deckRegistered && !info.deck && !info.bot; }, [mySeat]);
  // One closed read on the feed owner's device. Resolves with no guesses when the signal aborts or the request fails.
  const askOwner = useCallback((seat: number, x: number, y: number, force: boolean, signal: AbortSignal) => new Promise<ReadResult>(resolve => {
    const none = (note: string): ReadResult => ({ guesses: [], reader: "none", frames: 0, note });
    if (!controller || signal.aborted) return resolve(none("No answer from the feed owner"));
    let id = "";
    const finish = (result: ReadResult) => { if (id) wait.current.delete(id); resolve(result); };
    controller.requestRecognition(seat, x, y, force).then(requestId => { id = requestId; if (signal.aborted) wait.current.delete(id); else wait.current.set(id, finish); })
      .catch(() => finish(none("No answer from the feed owner")));
    signal.addEventListener("abort", () => finish(none("No answer from the feed owner")), { once: true });
  }), [controller]);
  const read = useCallback(async (seat: number, x: number, y: number, card?: ReadCard, frames?: HTMLCanvasElement[],force=false,click?:{crop?:TapCrop;nextCrop?:()=>HTMLCanvasElement|undefined;signal:AbortSignal;/** When the caller gives up, in `performance.now()` ms (the tap limit counted from the press). The decklist check and the owner fallback stop before it. */deadline?:number}): Promise<ReadResult> => {
    const current = roomRef.current;
    const priors = recognitionPriorsFor(current, seat);
    if (click?.crop) {
      // The budget counts from when the read began to run (from its end on a cold reader), not from the queue wait before it.
      let localStart = performance.now();
      const local = await readTapCard(click.crop.frame, click.crop.point, priors, click.signal, seat === mySeat, click.nextCrop, click.crop.fresh, click.deadline, at => { localStart = at; });
      // Time left for the decklist check and the owner fallback together: the shared budget from the start of the local read, cut short by the caller's deadline minus a margin.
      const budget = localStart + OWNER_BUDGET_MS;
      const until = click.deadline !== undefined ? Math.min(click.deadline - DEADLINE_MARGIN_MS, budget) : budget;
      if (local.reader === "vision" && privateDeckSeat(seat) && local.guesses.length) {
        const checkMs = Math.min(READ_CHECK_TIMEOUT_MS, until - performance.now());
        const check = checkMs > 0 ? await checkDecklistReads(current.slug, seat, [local.guesses.map(g => ({ cardId: g.cardId, score: g.score ?? 0 }))], click.signal, checkMs) : null;
        const scoped = scopeReadResult(local, check);
        const feed = snapRef.current.feeds.find(f => f.seat === seat)?.video;
        if (scoped.guesses.length || !check || check.open || !controller || !feed) return scoped;
        // The server found no listed card among this reader's guesses. The feed owner's device knows the list and reads closed: it only gets what is left.
        const left = until - performance.now();
        if (left < MIN_OWNER_MS) return scoped;
        const owner = await askOwner(seat, x, y, force, AbortSignal.any([click.signal, AbortSignal.timeout(left)]));
        return owner.guesses.length ? owner : scoped;
      }
      if (local.reader === "vision" || (seat === mySeat && !controller?.phone.forSeat(seat))) return local;
    }
    const signal = click?.signal ?? new AbortController().signal;
    signal.throwIfAborted();
    // Own webcam reads retain the worker's queue-aware timeout and native frame ring.
    if (seat === mySeat && !controller?.phone.forSeat(mySeat)) {
      const track = localOnly ? localRef.current?.getVideoTracks()[0] : controller?.rawLocalTrack;
      return readCard(track ?? null, { x, y }, priors, signal, card, frames, true);
    }
    const noSignal = signal;
    const feed = snapRef.current.feeds.find(f => f.seat === seat)?.video;
    if (!controller || (!feed && !controller.phone.forSeat(seat))) return readCard(null, { x, y }, priors, noSignal);
    const abort = new AbortController(); const timer = setTimeout(() => abort.abort(), controller.phone.forSeat(seat) ? 60_000 : 10_000);
    let requestId = "";
    const readSignal = AbortSignal.any([signal, abort.signal]);
    try {
      if (seat === mySeat && controller.phone.forSeat(mySeat)) return await controller.phone.read(x, y, readSignal);
      const early = new Promise<ReadResult>(resolve => {
        controller.requestRecognition(seat, x, y,force).then(id => { requestId = id; if (readSignal.aborted) wait.current.delete(id); else wait.current.set(id, resolve); })
          .catch(e => { controller.fail(e); resolve({ guesses: [], reader: "none", frames: 0, note: e instanceof Error ? e.message : "Request failed" }); });
        readSignal.addEventListener("abort", () => resolve({ guesses: [], reader: "none", frames: 0, note: "No answer from the feed owner" }), { once: true });
      });
      const answer = await early;
      if (answer.guesses.length || answer.faceDown) return answer;
      const fallback = await readCard(null, { x, y }, priors, noSignal);
      return { ...fallback, note: answer.note || "The feed owner's reader found no card. Showing cards from the decklist." };
    } finally { clearTimeout(timer); if (requestId) wait.current.delete(requestId); }
  }, [mySeat, localOnly, controller, privateDeckSeat, askOwner]);

  const priorsOf = useCallback((seat: number) => recognitionPriorsFor(roomRef.current, seat), []);
  const peek = useCallback(async (seat: number, frame: HTMLCanvasElement, card: ReadCard, cards: ReadCard[], signal: AbortSignal, background?: boolean): Promise<PeekAnswer> => {
    const answer = await peekCard(frame, card, cards, priorsOf(seat), signal, background);
    if (answer.status !== "ready" || !privateDeckSeat(seat) || !answer.peek.cardId) return answer;
    const check = await checkDecklistReads(roomRef.current.slug, seat, [peekCandidates(answer.peek)], signal);
    return { status: "ready", peek: scopePeek(answer.peek, check) };
  }, [priorsOf, privateDeckSeat]);
  const peekMany = useCallback(async (seat: number, frame: HTMLCanvasElement, items: { card: ReadCard; cards: ReadCard[] }[], signal: AbortSignal): Promise<PeekAnswer[]> => {
    const answers: PeekAnswer[] = [];
    for (const item of items) answers.push(await peekCard(frame, item.card, item.cards, priorsOf(seat), signal));
    if (!privateDeckSeat(seat)) return answers;
    const named = answers.flatMap((answer, at) => answer.status === "ready" && answer.peek.cardId ? [at] : []);
    if (!named.length) return answers;
    const check = await checkDecklistReads(roomRef.current.slug, seat, named.map(at => peekCandidates((answers[at] as { peek: Peek }).peek)), signal);
    return answers.map((answer, at) => answer.status === "ready" && named.includes(at) ? { status: "ready" as const, peek: scopePeek(answer.peek, check, named.indexOf(at)) } : answer);
  }, [priorsOf, privateDeckSeat]);
  const board = useCallback(async (seat: number, frame: HTMLCanvasElement, cards: ReadCard[], signal: AbortSignal): Promise<BoardAnswer> => {
    const answer = await readBoard(frame, cards, priorsOf(seat), signal);
    if (answer.status !== "ready" || !privateDeckSeat(seat)) return answer;
    const named = [...answer.near, ...answer.far].filter(r => r.cardId);
    if (!named.length) return answer;
    const check = await checkDecklistReads(roomRef.current.slug, seat, named.map(peekCandidates), signal);
    const scoped = (list: typeof answer.near) => list.map(r => { const at = named.indexOf(r); return at < 0 ? r : scopePeek(r, check, at); });
    return { ...answer, near: scoped(answer.near), far: scoped(answer.far) };
  }, [priorsOf, privateDeckSeat]);

  const value = useMemo<Hub>(() => ({
    solo, rosterReady, roster: roster.data, cameraPick, phonePicked, removeCamera, warnEarlierCamera, phones, phoneBack: roster.data?.phoneBack, phoneScan, manual, phoneMode, refreshPhones: roster.mutate, cameraLock, setRescanHandler,
    requestRescan: seat => controller && !localOnly ? controller.requestRescan(seat) : Promise.resolve<RescanResult>("unavailable"),
    receivePhone: async () => {
      await stopLocal(); receiveModeRef.current = "receive"; receiveAttempt.current = 1;
      if (!controller) return;
      // A failed join here must also start the retry loop, even when its state changes come in one render batch.
      try { await controller.connect("",false); }
      finally { if (receiveModeRef.current === "receive" && controller.getSnapshot().connection === ConnectionState.Disconnected) setRetryTick(t => t + 1); }
    },
    answerPhoneScan: note => {if(phoneScan)controller?.phone.answer(phoneScan.id,note);},
    clearPhoneScan: note => {if(phoneScan)controller?.phone.answer(phoneScan.id,note ?? "Scan cancelled. Try again when ready.");setPhoneScan(null);},
    connection: localOnly ? (local ? "local" : "off") : snap.connection, cameraOn: localOnly ? !!local : connected && !captureLost && !companionLost && !(snap.watching && !ownOtherCamera), captureLost, shareLobbyCamera,
    unrelayed: (seat: number) => !isWebRtcAvailable() && connected && !snap.feeds.some(feed => feed.seat === seat), cpuConstrained: !localOnly && !!snap.cpuConstrained, videoRate: snap.videoRate ?? readVideoRate(), videoRateAvailable: !localOnly && connected && !captureLost && !phones.some(p => p.seat === roomRef.current.mySeat), setVideoRate, sendFailed: !localOnly && !!snap.sendFailed, retryVideo, cpuStillLimited, starting: starting || snap.connection === ConnectionState.Connecting || snap.connection === ConnectionState.Reconnecting,
    error: localError || snap.error, devices: localOnly ? localDevices : snap.devices, cameraId: localOnly ? localCamera : snap.cameraId, micPublished: micOn && connected,
    peerVision: seat => seat === mySeat ? undefined : controller?.vision.get(seat), subscribePeerVision: listener => controller?.vision.subscribe(listener) ?? (() => undefined),
    sourceFor, health, trafficStats: () => controller?.trafficStats() ?? Promise.resolve([]), setFrozen, trackedAt, trackedCards, trackedBacks, subscribeFieldBacks, trackedCalibration, publishFieldTracks, tapMode,
    enableCamera, useWebcam, disableCamera, selectCamera, setMic, read, askAi, recordFeedback, peek, peekMany, readBoard: board,
  }), [mySeat, setRescanHandler, setVideoRate, retryVideo, cpuStillLimited, solo, rosterReady, roster.data, cameraPick, phonePicked, localOnly, phones, phoneScan, manual, phoneMode, roster.mutate, stopLocal, controller, local, snap, connected, captureLost, companionLost, starting, localError, localDevices, localCamera, micOn, sourceFor, tapMode, health, enableCamera, useWebcam, disableCamera, selectCamera, setMic, setFrozen, read, peek, peekMany, board, trackedAt, trackedCards, trackedBacks, subscribeFieldBacks, trackedCalibration, publishFieldTracks, cameraLock, removeCamera, warnEarlierCamera]);
  return <Ctx value={value}>{children}{unconfirmed ? <div className={phoneStyles.unremoved} role="alert" data-testid="camera-off-unconfirmed">
    <span>{elsewhere ? `The camera at table ${elsewhere} is not confirmed off yet.` : "The camera is not confirmed off yet."}</span>
    <button type="button" onClick={retryRemoval}>Try again</button>
  </div> : null}</Ctx>;
}
