"use client";

import { useCallback, useContext, useEffect, useId, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { watchVideoFrames } from "@/lib/remote/video-protocol";
import type {RemoteFieldCard,TwinCard} from '@yugidraft/shared/remote';
import {hitTrackedCards} from '@/lib/remote/field-track-cache';
import { sameObservedCard } from "./model";
import { loadCards, warmCardArt, useCardInfo } from "./catalog";
import { Icon } from "./icons";
import { CameraSafetyControls, HiddenFeed, SAFETY_SEAT_ATTR, useCameraSafety } from "./camera-safety";
import { StageHintSlot } from "./command-deck/stage-hint-slot";
import type { Rect } from "./popup";
import { attachOwnFeed, detachOwnFeed, detectCards, type BoardRead, type Peek } from "./recognizer";
import { hitTest, neighbour, readableCards, toFeedCards, type FeedCard, type Pt } from "./quads";
import { useVideoHub, useFieldBacks, useTapSeat, usePeerVision, type Health } from "./video-hub";
import { PeerVisionChip } from "./peer-vision-chip";
import { TapModeBanner, TapModeChip } from "./tap-mode-banner";
import { ZoneGridOverlay, FieldDebugOverlay } from "./zone-grid";
import { cardAnchors } from "./card-anchor";
import { HubFeedCards } from "./feed-cards";
import { DevClipQuick } from "./dev-clip-quick";
import { setMarkers } from "./set-markers";
import {fieldCenter,fieldZoneCells,fieldZoneLocation,mapFieldZone,onMat,zoneCellAt} from '@yugidraft/vision';
import { noteTapFrame, tapMemoryFor } from "@/lib/remote/tap-memory";
import { turnPoint } from "@/lib/remote/feed-rotation";
import { useTapToIdentify, useZoneGrid, useGridPreference, useHoverFreeze, currentZoneGrid, useFieldDebugEnabled } from "@/lib/remote/zone-grid";
import s from "./remote-ui.module.css";
import { isTypingTarget } from "@/lib/typing-target";
import { printedStats } from "./card-stats";
import statsStyle from "./stats-tokens.module.css";
import { isThemedListOpen } from "@/components/ui/themed-select";
import type { TournamentMode } from "@/lib/remote/tournament-detection";
import { watchTapFeed, type LocalRead } from "./tap-preread";
import { captureTapCrop, type TapCrop } from "./tap-crop";
import type { PublicPile } from "./pile-viewer";

/** A card the table has identified on a feed. Normalized to the video frame (0..1). `quad` is set when it came from an outline. */
export type FeedMark = { id: string; x: number; y: number; label: string; notInDecklist: boolean; show: boolean; cardCode?: number; ref?: string; quad?: Pt[];
  /** The person may add this card to the decklist: it is theirs (or a solo table) and the deck stays valid. */
  canAdd?: boolean };
/** A reticle for a read in progress, finished or failed. */
export type FeedReticle = { id: string; x: number; y: number; state: "reading" | "done" | "fail"; text: string; quad?: Pt[] };
/** What a click on an outlined card sends up. `anchor` is the card's box on screen (viewport pixels) for popovers. */
export type FeedHit = {
  x: number; y: number; quad: Pt[]; kind: "face-up" | "face-down"; confidence: number; refined: boolean; covered: boolean; index: number; count: number;
  anchor: Rect;
  /** The video area on screen, so a popup can stay inside the feed. */
  feed: Rect;
  /** The sharpest frames around the click. The reader uses them at once instead of sampling the camera again. */
  frames?: HTMLCanvasElement[];
  /** True for a click on the live feed. The table then drops the result if the person closed the popup meanwhile. */
  live?: boolean;
  pressedAt?: number;
  cached?:RemoteFieldCard;
  preread?: { cardId: number; name: string; invalidate(): void };
  copyWitnesses?:(matches:readonly TwinCard[],tapRefAt?:(card:FeedCard)=>string|undefined)=>Promise<{ cards: RemoteFieldCard[]; capturedAt?: number }>;capturedAt?:number;
  frozenFrame?:HTMLCanvasElement;
};
/** Where a click landed, before the card under it is known. */
export type FeedStart = { x: number; y: number; anchor: Rect; feed: Rect; tap?: boolean; pressedAt?: number; preread?: {cardId:number;name:string}; changedRef?: string };
export type FeedPoint = {
  anchor: Rect; feed: Rect; frames?: HTMLCanvasElement[]; live?: boolean; tap?: boolean;
  local?: boolean; crop?: TapCrop; nextCrop?: () => HTMLCanvasElement | undefined;
  copyWitnesses?: FeedHit["copyWitnesses"]; changedRef?: string;
};
type Box = { left: number; top: number; width: number; height: number };
type Frozen = { capturedAt:number;pinned: boolean; status: "detecting" | "ready" | "unavailable" | "error"; cards: FeedCard[]; cached:RemoteFieldCard[]; note: string; ms: number; canvas: HTMLCanvasElement; pending: Pt | null };

/** The camera "..." menu sends Freeze and Read board to the feed of its seat with this window event. */
export const FEED_TOOL_EVENT = "dd-feed-tool";
export const feedTool = (seat: number, tool: "freeze" | "read") => window.dispatchEvent(new CustomEvent(FEED_TOOL_EVENT, { detail: { seat, tool } }));

const DEFAULT_RATIO = 16 / 9; const MIN_RATIO = 1; const MAX_RATIO = 2.4; // shape limits of the feed box
const CARD_H = 0.34; // card height as a share of the frame height
const CARD_ASPECT = 0.686;
const DWELL_MS = 650;
const PEER_MAX_PX = 1280;

const bounds = (quad: Pt[]) => { const xs = quad.map(p => p.x); const ys = quad.map(p => p.y); return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) }; };

/** What a board read hands back. `near` is the feed owner\'s side of the mat; `far` is the opposite side. */
export type BoardReading = { near: BoardRead[]; far: BoardRead[]; ms: number };
type PeekLabel = { id: string; state: "loading" | "ready" | "none"; text: string; tier?: Peek["tier"]; covered?: boolean };
type BoardState = { state: "reading" | "done" | "fail"; text: string };

function copyOf(canvas: HTMLCanvasElement) {
  const copy = document.createElement("canvas"); copy.width = canvas.width; copy.height = canvas.height;
  copy.getContext("2d")?.drawImage(canvas, 0, 0); return copy;
}

const FIRST_HINT_KEY = "dd-remote-first-hint";

/** A one-time hint on the own webcam. Any click on the camera, or its button, ends it for good. */
function FirstRunHint({ camRef }: { camRef: { current: HTMLElement | null } }) {
  const [shown, setShown] = useState(false);
  useEffect(() => { try { if (!localStorage.getItem(FIRST_HINT_KEY)) setShown(true); } catch { /* storage blocked: no hint */ } }, []);
  const dismiss = useCallback(() => { setShown(false); try { localStorage.setItem(FIRST_HINT_KEY, "1"); } catch { /* storage blocked */ } }, []);
  useEffect(() => {
    if (!shown) return;
    const onPress = (event: PointerEvent) => { if (camRef.current?.contains(event.target as Node)) dismiss(); };
    document.addEventListener("pointerdown", onPress, true);
    return () => document.removeEventListener("pointerdown", onPress, true);
  }, [shown, dismiss, camRef]);
  if (!shown) return null;
  return <div className={s.firstHint} role="status" data-testid="first-run-hint"><span><span className={s.hintClick}>Click a card to see it and act</span><span className={s.hintTap}>Tap a card to see it and act</span></span><button type="button" onClick={dismiss} aria-label="Dismiss hint" data-testid="first-run-hint-close">Got it</button></div>;
}

function LocalReadStats({ reads, frame, rotated }: { reads: LocalRead[]; frame: CSSProperties; rotated: boolean }) {
  const info = useCardInfo(reads.map(read => read.cardId));
  return <div className={statsStyle.feedLayer} style={frame} aria-hidden="true" data-testid="local-read-stats">
    {reads.map(({ cardId, quad }, index) => {
      const stats = printedStats(info(cardId));
      if (!stats) return null;
      const outline = rotated ? quad.map(turnPoint) : quad;
      const center = fieldCenter({ quad: outline });
      return <span key={index} className={statsStyle.label} data-testid="feed-stats"
        style={{ left: `${center.x * 100}%`, top: `${Math.max(...outline.map(p => p.y)) * 100}%` }}>
        <b>{stats.atk}{stats.def !== undefined ? `/${stats.def}` : ""}{stats.rating ? <em> {stats.rating}</em> : null}</b>
      </span>;
    })}
  </div>;
}

export function Feed({ seat, name, you, rotated = false, health, marks, reticles, onBegin, onPoint, onMiss, onSearch, onSelect, onAdd, onReset, onReadBoard, holdSelection, extra, onZoneCard, onTapPile, onPick, hoverTip, silentHover, onHoverEnd, onCardMenu, below, emptyText, emptyAction, prereadScope, prereadMemoryScope, twin, announcedMode, playerId, openZones, tapMiss, safetyControls, safetyRow = true, tapBanner = true, minimal = false }: {
  minimal?: boolean;
  seat: number; name: string; you: boolean; /** Show this feed rotated 180 degrees locally while keeping raw camera coordinates for inference and saved zones. */ rotated?: boolean; health: Health; marks: FeedMark[]; reticles: FeedReticle[];
  /** A click landed on the live feed. Returns the id used to discard stale reads. */
  onBegin: (seat: number, start: FeedStart) => number | void;
  /** A click that found no outlined card. The table reads at that point. */
  onPoint: (seat: number, x: number, y: number, extra: FeedPoint) => void;
  /** A click found no card (live or on a frozen frame). The table clears its mark. */
  onMiss: (seat: number, point?: { x: number; y: number }) => void;
  /** Where a Tap read just ended on No match. The pre-scan is watched there for a while: a card it reads opens as a normal pre-scan read. */
  tapMiss?: { x: number; y: number } | null;
  /** False in DuelCam: no "Auto-detect off" strip under my own camera (tapping to read is the normal way there). */ tapBanner?: boolean;
  /** Another person's camera: the Hide and Report row under it (it shows before the video arrives too). */ safetyControls?: boolean;
  /** False: the Hide and Report row is elsewhere (the DuelCam seat header). Hide and the X key still work on this feed. */ safetyRow?: boolean;
  /** The "Search card" link on the no-card note: opens the popup for a manual search at that point. */
  onSearch: (seat: number, start: FeedStart) => void;
  onSelect: (seat: number, hit: FeedHit) => void; onAdd: (mark: FeedMark) => void;
  /** The outlines and labels on this feed are stale (camera off or changed, freeze changed, video shape changed). The table drops them. */
  onReset: (seat: number) => void;
  /** Called with the cards read from the whole frame. Resolves to a short summary for the feed. */
  onReadBoard?: (seat: number, reading: BoardReading) => Promise<string>;
  /** True while the table shows a popover or tray for a card on this feed. */
  holdSelection: boolean; extra?: ReactNode;
  /** Zones ("M1", "S3" ...) that take the next click (a token or a given card is being placed). They glow on the zone grid, and the grid shows even when it is turned off. */
  openZones?: readonly string[];
  /** Webcam only: a click on a spot with no outline asks the table first. It answers true when the zone under the click holds a card it handled. */
  onZoneCard?: (seat: number, at: FeedStart) => boolean;
  onTapPile?: (seat: number, zone: PublicPile) => void;
  /** Webcam only, while the table waits for an attack target: a click on a card there picks it. It answers true when it took the click. */
  onPick?: (seat: number, x: number, y: number) => boolean;
  /** The board is shown: hoverTip only tracks the card under the pointer (for E) and shows no label. */
  silentHover?: boolean;
  /** The pointer left the camera picture (also onto this feed's toolbar): no card is under it. */
  onHoverEnd?: (seat: number) => void;
  /** The name line for the card under the pointer, from the outlines or from the zone. */
  hoverTip?: (seat: number, x: number, y: number, track?: boolean) => { label: string; detail?: string; /** A key hint under the name, e.g. "Activate" for E. Hidden on small cameras. */ hint?: string } | null;
  /** Right click (or a long press) on the camera. The table opens the card actions for the card under the point, if it knows one. The event goes on to the table menu. */
  onCardMenu?: (seat: number, at: { x: number; y: number }, mouse: boolean, where: { anchor: Rect; feed: Rect }) => void;
  /** A strip under the video box (camera controls). It never covers the video. */
  below?: ReactNode; emptyText: string; emptyAction?: ReactNode;
  playerId?: number;
  prereadScope?: string;
  prereadMemoryScope?: string;
  twin?: readonly TwinCard[];
  announcedMode?: TournamentMode;
}) {
  const hub = useVideoHub();
  const backs = useFieldBacks(seat);
  const peerVision = usePeerVision(seat);
  // A remote camera this viewer hid (Hide or Report) shows nothing: the video is not attached, so no frame of it reaches the screen.
  const hintSlot = useContext(StageHintSlot);
  const safety = useCameraSafety(), veiled = !you && !!safetyControls && !!safety?.hidden(seat);
  const source = veiled ? null : hub.sourceFor(seat);
  const video = useRef<HTMLVideoElement>(null); const wrap = useRef<HTMLDivElement>(null); const cam = useRef<HTMLDivElement>(null); const holder = useRef<HTMLDivElement>(null);
  const maskId = useId().replace(/:/g, "");
  const [box, setBox] = useState<Box | null>(null);
  // The box has the camera's real shape (4:3 or 16:9 webcams, a phone), so the whole video fills it with no bars and no crop.
  const [ratio, setRatio] = useState(DEFAULT_RATIO);
  const [frozen, setFrozenState] = useState<Frozen | null>(null);
  const [active, setActive] = useState(-1); const [hover, setHover] = useState(-1); const [selected, setSelected] = useState<string | null>(null);
  const [liveHover, setLiveHover] = useState<{ key: string; quad: Pt[]; cardId: number } | null>(null);
  const warmedIds = useRef(new Set<number>());
  const warmCard = useCallback((cardId: number | undefined) => {
    if (!cardId || cardId <= 0 || warmedIds.current.has(cardId)) return;
    warmedIds.current.add(cardId);
    void loadCards([cardId], { preload: true });
    warmCardArt([cardId], ["full"]);
  }, []);
  const [peekLabel, setPeekLabel] = useState<PeekLabel | null>(null); const [board, setBoard] = useState<BoardState | null>(null);
  const peekCache = useRef(new Map<string, PeekLabel>()); const boardRun = useRef<AbortController | null>(null);
  const [hovered, setHovered] = useState(false); const auto = useHoverFreeze(); // Hover freeze is an opt-in mode now (Settings in the table drawer). A click on the live feed is the main way to read a card.
  const [say, setSay] = useState("");
  const [flash, setFlash] = useState<{ point: Pt; key: number } | null>(null);
  const flashAt = (point: Pt) => setFlash(previous => ({ point, key: (previous?.key ?? 0) + 1 }));
  const frozenRef = useRef<Frozen | null>(null); frozenRef.current = frozen;
  // "No card here" note at the click, with a link to search by hand. It fades after a few seconds.
  const [miss, setMiss] = useState<Pt | null>(null); const missTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showMiss = (p: Pt) => { setMiss(p); setSay("No card here."); if (missTimer.current) clearTimeout(missTimer.current); missTimer.current = setTimeout(() => setMiss(null), 4200); };
  useEffect(() => () => { if (missTimer.current) clearTimeout(missTimer.current); }, []);
  const run = useRef(0); const dwell = useRef<ReturnType<typeof setTimeout> | null>(null); const lastMove = useRef<Pt>({ x: -1, y: -1 });
  const phonePointerHandled=useRef(false);
  const lastPointer=useRef("mouse");
  // A press on the camera that closes an open themed list only closes it: it starts no card read.
  // The window's capture phase runs before the list's own document listener closes it. A later press sets this again.
  // Activity: a press on the camera while the card popup is open only closes the popup (left or right button), so it starts no read and opens no menu.
  const closingPress=useRef(false);
  const closingContext=useRef(false);
  useEffect(()=>{
    const onPress=(event:PointerEvent)=>{
      const target=event.target as HTMLElement|null;
      const onCam=!!target&&!!cam.current?.contains(target);
      const closesOverlay=onCam&&!!document.querySelector('[data-activity][data-open-layer="card"],[data-activity][data-open-layer="log"],[data-activity][data-open-layer="insp"],[data-activity][data-open-layer="pile"]')&&!target!.closest('[data-layer]');
      closingPress.current=(isThemedListOpen()&&onCam)||closesOverlay;
      closingContext.current=closesOverlay&&event.button===2;
    };
    window.addEventListener("pointerdown",onPress,true);return()=>window.removeEventListener("pointerdown",onPress,true);
  },[]);
  // Webcam only: the name line that follows the pointer over a card.
  // The text changes state; the position follows the pointer through the element, so a move does not render the whole feed.
  const [tip, setTip] = useState<{ left: number; top: number; label: string; detail?: string; hint?: string; wide: boolean; flip: boolean } | null>(null);
  const tipPoint = useRef<Pt | null>(null);
  const tipContent = tip && tipPoint.current && !silentHover ? hoverTip?.(seat, tipPoint.current.x, tipPoint.current.y, false) : null;
  const tipBox = useRef<HTMLDivElement>(null);
  const setFrozenHealth = hub.setFrozen;

  // "Show zone grid": off by default, remembered on this device.
  const tapSeat = useTapSeat(seat) && !you;
  const zoneGrid = useZoneGrid();
  // "Show zone grid" and "Hover freeze" are set in Settings of the table drawer.
  const [gridOn] = useGridPreference(playerId, you), debugOn = useFieldDebugEnabled();
  useEffect(() => {
    const element = video.current; if (!element || !source) return;
    const detach = source.attach(element);
    const stopWatching = watchVideoFrames(element, stalled => setFrozenHealth(seat, stalled));
    return () => { stopWatching(); detach(); setFrozenHealth(seat, false); };
  }, [source, seat, setFrozenHealth]);

  useEffect(() => { if (!source) setRatio(DEFAULT_RATIO); }, [source]);
  useEffect(() => {
    const element = video.current; const area = cam.current; if (!element || !area) return;
    const measure = () => {
      const w = area.clientWidth; const h = area.clientHeight; const vw = element.videoWidth; const vh = element.videoHeight;
      if (!w || !h || !vw || !vh) { setBox(null); return; }
      const real = Math.min(MAX_RATIO, Math.max(MIN_RATIO, vw / vh));
      setRatio(previous => Math.abs(previous - real) < 0.002 ? previous : real);
      const scale = Math.min(w / vw, h / vh); const width = vw * scale; const height = vh * scale;
      setBox({ left: (w - width) / 2, top: (h - height) / 2, width, height });
    };
    measure();
    const observer = new ResizeObserver(measure); observer.observe(area);
    element.addEventListener("loadedmetadata", measure); element.addEventListener("resize", measure);
    return () => { observer.disconnect(); element.removeEventListener("loadedmetadata", measure); element.removeEventListener("resize", measure); };
  }, [source]);

  const grab = useCallback(() => {
    const element = video.current; if (!element || !element.videoWidth || element.readyState < 2) return null;
    // The own feed is read at the camera's own size; other feeds are capped to limit the canvas size.
    const scale = you ? 1 : Math.min(1, PEER_MAX_PX / Math.max(element.videoWidth, element.videoHeight));
    const w = Math.round(element.videoWidth * scale); const h = Math.round(element.videoHeight * scale);
    const canvas = document.createElement("canvas");
    if (canvas.width !== w) canvas.width = w; if (canvas.height !== h) canvas.height = h;
    const context = canvas.getContext("2d"); if (!context) return null;
    context.drawImage(element, 0, 0, w, h); return canvas;
  }, [you]);
  const tapOwn = useTapToIdentify(seat) && you;
  const preread = useRef<ReturnType<typeof watchTapFeed> | null>(null);
  // The track stream can still say Tap while Auto rebuilds the board. Use the announced modes here.
  const opponentTap = tapSeat || announcedMode === "tap" || peerVision?.detect === "tap" ||
    (announcedMode !== "auto" && peerVision?.detect !== "auto");
  const tap = you ? tapOwn : opponentTap;
  const showGridControls = you ? zoneGrid.ownSeat === seat : !opponentTap;
  const localRead = you && zoneGrid.ownSeat === seat ? zoneGrid.localRead : undefined;
  const [reads, setReads] = useState<LocalRead[]>([]);
  const prereadEnabled = !!prereadScope && health.label !== "Camera muted" && !zoneGrid.clickOnly && (!!localRead || tapOwn);
  const fieldTwin = useRef(twin); fieldTwin.current = twin;
  const { peek, trackedAt, tapMode, cameraId } = hub;
  useEffect(() => {
    const element = video.current;
    if (!prereadEnabled || !source || !element) return;
    const feed = watchTapFeed({
      video: element, capture: grab, format: zoneGrid.format, onSlowTap: zoneGrid.onSlowTap,
      calibration: zoneGrid.ownSeat === seat ? zoneGrid.calibration : undefined,
      local: localRead ? { seat, onReads: setReads, onSlow: localRead.onSlow } : undefined,
      field: !localRead && prereadScope ? {
        scope: prereadScope, seat, current: ref => fieldTwin.current?.find(card => card.ref === ref),
        recover: (point, identity) => {
          if (!prereadMemoryScope) return;
          const memory = tapMemoryFor(prereadMemoryScope, seat, { tapMode, cameraId });
          const remembered = memory?.recall(memory.spot(point.x, point.y));
          if (!remembered?.ref || !sameObservedCard(remembered, identity)) return;
          return fieldTwin.current?.find(card => card.ref === remembered.ref && card.faceUp && sameObservedCard(card, identity) &&
            ['monster','spell-trap','extra-monster','field','pendulum'].includes(card.zone));
        },
      } : undefined,
      tracked: point => !localRead && !!trackedAt(seat, point.x, point.y),
      peek: (frame, card, signal) => peek(seat, frame, card, [], signal, true),
    });
    preread.current = feed;
    return () => { preread.current = null; feed.stop(); if (localRead) setReads([]); };
  }, [prereadEnabled, localRead, zoneGrid.onSlowTap, prereadScope, prereadMemoryScope, source, grab, seat, zoneGrid.format, zoneGrid.ownSeat, zoneGrid.calibration, peek, trackedAt, tapMode, cameraId]);
  // Only the zone watcher needs a continuous full-resolution frame buffer.
  // Local reads take a single capture when a settled front is ready.
  const bufferOwn = you && !tapOwn && zoneGrid.ownSeat === seat && !!zoneGrid.placed;
  useEffect(() => {
    const element = video.current; if (!bufferOwn || !source || !element) return;
    attachOwnFeed(element); return () => detachOwnFeed(element);
  }, [bufferOwn, source]);
  const readAfter = useRef(false);
  const unfreeze = useCallback((message = "") => {
    readAfter.current = false; run.current++; boardRun.current?.abort(); boardRun.current = null; setBoard(null); setPeekLabel(null); peekCache.current.clear(); if (dwell.current) clearTimeout(dwell.current);
    setFrozenState(null); setActive(-1); setHover(-1); setSelected(null); if (message) setSay(message);
  }, []);
  useEffect(() => { if (!source) unfreeze(); }, [source, unfreeze]);
  // Outlines and labels are short-lived. They go when the camera turns off or changes, when the feed freezes or resumes, and when the video changes shape.
  const isFrozenNow = !!frozen;
  useEffect(() => { onReset(seat); }, [seat, source, isFrozenNow, ratio, onReset]);
  useEffect(() => () => { if (dwell.current) clearTimeout(dwell.current); }, []);
  // The table closed its popover: the outline stays frozen, only the highlight goes.
  const hadHold = useRef(false);
  useEffect(() => { if (hadHold.current && !holdSelection) setSelected(null); hadHold.current = holdSelection; }, [holdSelection]);
  useEffect(() => { if (frozen?.canvas && holder.current) holder.current.replaceChildren(frozen.canvas); }, [frozen?.canvas]);

  const noteFrame = () => { const element = video.current; if (element?.videoWidth) noteTapFrame(seat, element.videoWidth, element.videoHeight); };
  const viewPt = useCallback((p: Pt): Pt => rotated ? turnPoint(p) : p, [rotated]);
  const viewQuad = useCallback((quad: Pt[]): Pt[] => rotated ? quad.map(turnPoint) : quad, [rotated]);
  const point = useCallback((clientX: number, clientY: number): Pt | null => {
    const area = cam.current; if (!area || !box) return null;
    const rect = area.getBoundingClientRect();
    const x = (clientX - rect.left - box.left) / box.width; const y = (clientY - rect.top - box.top) / box.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) return null;
    return rotated ? turnPoint({ x, y }) : { x, y };
  }, [box, rotated]);
  const anchorOf = useCallback((quad: Pt[]) => {
    const rect = cam.current!.getBoundingClientRect(); const b = bounds(viewQuad(quad)); const bx = box ?? { left: 0, top: 0, width: rect.width, height: rect.height };
    return { left: rect.left + bx.left + b.left * bx.width, right: rect.left + bx.left + b.right * bx.width, top: rect.top + bx.top + b.top * bx.height, bottom: rect.top + bx.top + b.bottom * bx.height };
  }, [box, viewQuad]);

  const feedRect = useCallback((): Rect => {
    const rect = cam.current!.getBoundingClientRect(); const bx = box ?? { left: 0, top: 0, width: rect.width, height: rect.height };
    return { left: rect.left + bx.left, top: rect.top + bx.top, right: rect.left + bx.left + bx.width, bottom: rect.top + bx.top + bx.height };
  }, [box]);
  /** A card-sized box around a click, until the real outline is known. */
  const around = useCallback((p: Pt): Rect => {
    const feed = feedRect(); const h = (feed.bottom - feed.top) * CARD_H; const w = h * CARD_ASPECT;
    const vp = viewPt(p);
    const cx = feed.left + vp.x * (feed.right - feed.left); const cy = feed.top + vp.y * (feed.bottom - feed.top);
    return { left: cx - w / 2, right: cx + w / 2, top: cy - h / 2, bottom: cy + h / 2 };
  }, [feedRect, viewPt]);

  // Cached identity alone cannot prove a copy: verify the other outline in
  // the exact captured frame. These local reads only run for explicit clicks.
  const copyWitnesses=async(selected:FeedCard,cards:FeedCard[],cached:RemoteFieldCard[],frame:HTMLCanvasElement|undefined,matches:readonly TwinCard[],tapRefAt?:(card:FeedCard)=>string|undefined)=>{
    const result:RemoteFieldCard[]=[];if(!frame||!matches.length)return result;
    const grid=currentZoneGrid(),calibration=tapRefAt?undefined:hub.trackedCalibration?.(seat)??(grid.ownSeat===seat?grid.calibration:undefined);
    const toRead=(card:FeedCard)=>({quad:card.quad,kind:card.kind,confidence:card.confidence,partial:!card.refined,covered:card.covered});
    for(const card of cards){
      if(card.id===selected.id||card.kind!=='face-up'||card.covered)continue;
      const a=card.bounds,b=selected.bounds;
      const overlap=Math.max(0,Math.min(a.right,b.right)-Math.max(a.left,b.left))*Math.max(0,Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top));
      if(overlap/Math.min((a.right-a.left)*(a.bottom-a.top),(b.right-b.left)*(b.bottom-b.top))>=.04)continue;
      const known=hitTrackedCards(cached,card.cx,card.cy);
      const location=calibration?.orientation?fieldZoneLocation(mapFieldZone({...toRead(card)},calibration,[],grid.format).zone):undefined;
      const tapRef=tapRefAt?.(card);
      const expected=matches.find(c=>tapRefAt?c.ref===tapRef:location?c.zone===location.zone&&c.slot===location.slot:c.ref===known?.ref);
      if(!expected||result.some(witness=>witness.ref===expected.ref))continue;
      const answer=await hub.peek(seat,frame,toRead(card),cards.map(toRead),new AbortController().signal);
      if(answer.status==='ready'&&answer.peek.tier==='sure'&&!answer.peek.faceDown&&!answer.peek.covered&&sameObservedCard(expected,answer.peek)&&answer.peek.cardId)result.push({ref:expected.ref,cardId:answer.peek.cardId,name:answer.peek.name??undefined,quad:card.quad});
    }
    return result;
  };
  const choose = useCallback((card: FeedCard, count: number, index: number) => {
    setActive(index); setSelected(card.id); setFrozenState(f => f && { ...f, pinned: true });
    setSay(`Card ${index + 1} of ${count}, ${card.kind === "face-up" ? "face up" : "face down"}, selected.`);
    // The card quad belongs to the frozen frame, so the reader gets that same frame.
    const frozenFrame=frozenRef.current,canvas=frozenFrame?.canvas;
    const cached=card.kind==='face-up'&&!card.covered?hitTrackedCards(frozenRef.current?.cached??[],card.cx,card.cy):undefined;
    onSelect(seat, { x: card.cx, y: card.cy, quad: card.quad, kind: card.kind, confidence: card.confidence, refined: card.refined, covered: card.covered, index, count, copyWitnesses:async(matches,tapRefAt)=>({cards:await copyWitnesses(card,frozenFrame?.cards??[],frozenFrame?.cached??[],canvas,matches,tapRefAt),capturedAt:frozenFrame?.capturedAt}),capturedAt:frozenRef.current?.capturedAt,anchor: anchorOf(card.quad), feed: feedRect(), ...(cached?{cached,frozenFrame:canvas}:canvas ? { frames: [copyOf(canvas)] } : {}) });
  }, [anchorOf, feedRect, onSelect, seat,hub]);

  const freeze = useCallback(async (pinned: boolean, pending: Pt | null = null) => {
    const element = video.current; if (!element || !element.videoWidth) return;
    if (frozenRef.current) { setFrozenState(f => f && { ...f, pinned: f.pinned || pinned, pending: pending ?? f.pending }); return; }
    const scale = Math.min(1, 1280 / Math.max(element.videoWidth, element.videoHeight));
    const canvas = document.createElement("canvas"); canvas.width = Math.round(element.videoWidth * scale); canvas.height = Math.round(element.videoHeight * scale);
    const context = canvas.getContext("2d"); if (!context) return;
    context.drawImage(element, 0, 0, canvas.width, canvas.height);
    const token = ++run.current;
    const base: Frozen = { capturedAt:performance.now(),pinned, status: "detecting", cards: [],cached:hub.trackedCards(seat), note: "", ms: 0, canvas, pending };
    frozenRef.current = base; setFrozenState(base); setActive(-1); setHover(-1); setSelected(null); setSay("Frame frozen. Looking for cards.");
    const result = await createImageBitmap(canvas).then(detectCards, () => ({ status: "error" as const, cards: [] as [], note: "The frame could not be read." }));
    if (token !== run.current) return;
    const cards = result.status === "ready" ? toFeedCards(result.cards) : [];
    const note = result.status === "ready" ? "" : result.note;
    setFrozenState(f => f && { ...f, status: result.status, cards, note, ms: result.status === "ready" ? result.ms : 0 });
    setSay(result.status === "ready" ? (cards.length ? `${cards.length} ${cards.length === 1 ? "card" : "cards"} outlined. Tab moves between cards, Enter opens one, Escape resumes the live feed.` : "No cards found in this frame.") : note);
  }, [hub.trackedCards,seat]);

  // A click that arrived while the frame was still being read lands on its card once the outlines exist.
  useEffect(() => {
    if (!frozen || frozen.status === "detecting" || !frozen.pending || !box) return;
    const p = frozen.pending; setFrozenState(f => f && { ...f, pending: null });
    const hit = hitTest(frozen.cards, p, { w: box.width, h: box.height });
    if (hit) choose(hit, frozen.cards.length, frozen.cards.indexOf(hit)); else { onMiss(seat, p); showMiss(p); }
  }, [frozen, box, choose, onPoint, seat, around, feedRect]);

  // Duplicate placement needs simultaneous evidence. Keep this validation off the name
  // path and only capture the scene if the identified card already has another copy on the board.
  const tapWitnesses = (p: Pt): FeedHit["copyWitnesses"] => !you ? undefined : async (matches, tapRefAt) => {
    if (!matches.length) return { cards: [] };
    const frame = grab(), capturedAt = performance.now();
    if (!frame) return { cards: [] };
    const found = await createImageBitmap(frame).then(detectCards, () => undefined);
    if (found?.status !== "ready") return { cards: [] };
    const size = { w: frame.width, h: frame.height };
    const outlines = readableCards(toFeedCards(found.cards), size);
    const selected = hitTest(outlines, p, size);
    if (selected?.kind !== "face-up" || selected.covered) return { cards: [] };
    const toRead = (card: FeedCard) => ({ quad: card.quad, kind: card.kind, confidence: card.confidence, partial: !card.refined, covered: card.covered });
    const answer = await hub.peek(seat, frame, toRead(selected), outlines.map(toRead), new AbortController().signal);
    if (answer.status !== "ready" || answer.peek.tier !== "sure" || answer.peek.faceDown || answer.peek.covered ||
      !matches.some(card => sameObservedCard(card, answer.peek))) return { cards: [] };
    return { cards: await copyWitnesses(selected, outlines, [], frame, matches, tapRefAt), capturedAt };
  };

  function openTappedPile(p: Pt, tracked: RemoteFieldCard | undefined) {
    if (!onTapPile || localRead) return false;
    const trackedZone = tracked && twin?.find(card => card.ref === tracked.ref)?.zone;
    const own = zoneGrid.ownSeat === seat;
    const calibration = own ? zoneGrid.calibration : hub.trackedCalibration?.(seat);
    const cell = calibration?.orientation ? zoneCellAt(onMat(p, calibration), fieldZoneCells(zoneGrid.format, calibration.zoneSpacing, calibration.zones)) : undefined;
    const zone = trackedZone ?? cell?.zone;
    if (zone !== "GY" && zone !== "BANISHED" && zone !== "graveyard" && zone !== "banished") return false;
    const pileZone = zone === "GY" || zone === "graveyard" ? "graveyard" : "banished";
    // When the virtual pile is empty (e.g. Tap mode with Auto-detect off), let the tap read the physical card
    // sitting on top of the GY/Banished instead of opening an empty "Graveyard 0" / "Banished 0" modal.
    if (!twin?.some(card => card.zone === pileZone)) return false;
    ++run.current; setMiss(null); onTapPile(seat, pileZone);
    return true;
  }

  /** Opens a card the pre-scan has read at p, the way a tap on it does. False when there is none. */
  function openPreread(match: ReturnType<NonNullable<typeof preread.current>["hit"]>, p: Pt, pressedAt: number) {
    if (!match?.identity) return false;
    const { card, identity, invalidate } = match;
    const start = { ...fieldCenter(card), anchor: anchorOf(card.quad), feed: feedRect(), tap: true, pressedAt };
    if ((!localRead && onZoneCard?.(seat, { ...start, preread: identity })) || onBegin(seat, start) === 0) return true;
    onSelect(seat, { ...start, quad: card.quad, kind: card.kind, confidence: card.confidence, refined: true, covered: false,
      index: 0, count: 1, live: true, capturedAt: performance.now(), copyWitnesses: tapWitnesses(p), preread: { ...identity, invalidate } });
    return true;
  }
  // After a Tap read ends on No match, the background scan may still read the card there. Look for it every half second for 8 s,
  // and stop at the first key or press inside the tray (the person is searching by hand). The latest openPreread is read through a ref.
  const openPrereadRef = useRef(openPreread); openPrereadRef.current = openPreread;
  useEffect(() => {
    if (!tapMiss || !prereadEnabled) return;
    const p = { x: tapMiss.x, y: tapMiss.y }, since = performance.now();
    const stop = () => clearInterval(timer);
    const input = (event: Event) => { if (event.type === "keydown" || (event.target as Element | null)?.closest?.('[data-testid="recognition-tray"]')) stop(); };
    const timer = setInterval(() => {
      if (performance.now() - since > 8000) { stop(); return; }
      if (openPrereadRef.current(preread.current?.hit(p), p, performance.now())) stop();
    }, 500);
    const events = ["keydown", "pointerdown", "focusin", "input"] as const;
    for (const name of events) document.addEventListener(name, input, true);
    return () => { stop(); for (const name of events) document.removeEventListener(name, input, true); };
  }, [tapMiss, prereadEnabled]);

  function liveClick(p: Pt, pressedAt: number, clickAnchor?: Rect) {
    ++run.current;
    setMiss(null);
    noteFrame();
    const anchor = around(p), feed = feedRect();
    const match = prereadEnabled ? preread.current?.hit(p) : undefined;
    if (openPreread(match, p, pressedAt)) return;
    const start = { ...p, anchor, feed, tap, pressedAt, changedRef: match?.changedRef };
    if ((tapOwn || clickAnchor) && onZoneCard?.(seat, { ...start, anchor: clickAnchor ?? anchor })) return;
    if (onBegin(seat, start) === 0) return;
    setSay("Reading card.");
    const local = tap || !!localRead || you && !hub.phones.some(phone => phone.seat === seat && phone.paired);
    const element = video.current;
    const crop = local && element ? captureTapCrop(element, p) : undefined;
    const frameTime = element?.currentTime;
    const nextCrop = !tap && crop && element ? () => {
      if (video.current !== element || element.currentTime === frameTime ||
        element.videoWidth !== crop.sourceSize.w || element.videoHeight !== crop.sourceSize.h) return;
      return captureTapCrop(element, p)?.frame;
    } : undefined;
    onPoint(seat, p.x, p.y, { anchor, feed, live: true, tap, local, crop, nextCrop, changedRef: start.changedRef, copyWitnesses: tapWitnesses(p) });
  }
  function click(event: React.MouseEvent<HTMLDivElement>) {
    const pressedAt = performance.now();
    if ((event.target as HTMLElement).closest("button")) return;
    if(closingPress.current){closingPress.current=false;return;}
    if(event.detail>0 && phonePointerHandled.current){phonePointerHandled.current=false;return;}
    const p = point(event.clientX, event.clientY); if (!p || !box) return;
    wrap.current?.focus({ preventScroll: true }); noteFrame();
    const f = frozenRef.current;
    if (!f) flashAt(p);
    if (!f && onPick && onPick(seat, p.x, p.y)) return;
    const tracked = !f ? hub.trackedAt(seat, p.x, p.y) : undefined;
    if (!f && openTappedPile(p, tracked)) return;
    const cached=!localRead&&!tapOwn&&!tapSeat&&!opponentTap?tracked:undefined;
    if(cached){
      ++run.current; setMiss(null);
      onSelect(seat,{x:p.x,y:p.y,quad:cached.quad,kind:'face-up',confidence:1,refined:true,covered:false,index:0,count:1,anchor:anchorOf(cached.quad),feed:feedRect(),cached,pressedAt});
      return;
    }
    if (!f) {
      const { clientX, clientY } = event;
      liveClick(p, pressedAt, { left: clientX - 14, right: clientX + 14, top: clientY - 14, bottom: clientY + 14 });
      return;
    }
    setFrozenState(old => old && { ...old, pinned: true });
    if (f.status === "detecting") { setFrozenState(old => old && { ...old, pending: p }); return; }
    const hit = hitTest(f.cards, p, { w: box.width, h: box.height });
    if (hit) choose(hit, f.cards.length, f.cards.indexOf(hit)); else { onMiss(seat, p); showMiss(p); }
  }
  function move(event: ReactPointerEvent<HTMLDivElement>) {
    if(phonePointerHandled.current && event.buttons!==0)return;
    const p = point(event.clientX, event.clientY);
    const f = frozenRef.current;
    if (!f && p && event.pointerType === "mouse") {
      const tracked = hub.trackedAt(seat, p.x, p.y);
      if (tracked && tracked.quad?.length === 4) {
        const key = `${tracked.cardId}:${tracked.quad[0].x.toFixed(3)}:${tracked.quad[0].y.toFixed(3)}`;
        setLiveHover(old => old?.key === key ? old : { key, quad: tracked.quad, cardId: tracked.cardId });
        warmCard(tracked.cardId);
      } else {
        setLiveHover(old => old ? null : old);
      }
    } else if (f) {
      setLiveHover(old => old ? null : old);
    }
    if (hoverTip && !f && p && event.pointerType === "mouse") {
      tipPoint.current = p;
      const found = hoverTip(seat, p.x, p.y); const area = cam.current?.getBoundingClientRect();
      if (silentHover) { /* no label while the board is shown */ } else if (found && area) {
        const left = event.clientX - area.left + 14; const y = event.clientY - area.top; const top = y + 16 > area.height - 56 ? y - 54 : y + 16; const flip = left > area.width - 300;
        const wide = area.width >= 560;
        setTip(old => old && old.label === found.label && old.detail === found.detail && old.hint === found.hint && old.wide === wide && old.flip === flip ? old : { left, top, flip, wide, ...found });
        if (tipBox.current) { tipBox.current.style.left = `${left}px`; tipBox.current.style.top = `${top}px`; }
      } else setTip(null);
    }
    if (f) {
      if (f.status === "ready" && p && box) { const hit = hitTest(f.cards, p, { w: box.width, h: box.height }); const index = hit ? f.cards.indexOf(hit) : -1; setHover(old => old === index ? old : index); }
      else setHover(-1);
      return;
    }
    if (event.pointerType !== "mouse" || !auto || !source || !p || isThemedListOpen()) return;
    if (Math.hypot(event.clientX - lastMove.current.x, event.clientY - lastMove.current.y) < 5 && dwell.current) return;
    lastMove.current = { x: event.clientX, y: event.clientY };
    if (dwell.current) clearTimeout(dwell.current);
    dwell.current = setTimeout(() => { dwell.current = null; void freeze(false); }, DWELL_MS);
  }
  const calmHover = useCallback(() => { setTip(null); setLiveHover(null); if (dwell.current) { clearTimeout(dwell.current); dwell.current = null; } }, []);
  function leave() {
    onHoverEnd?.(seat); setHovered(false); setHover(-1); setLiveHover(null); setTip(null); if (dwell.current) { clearTimeout(dwell.current); dwell.current = null; }
    if (frozenRef.current && !frozenRef.current.pinned) unfreeze("Live feed.");
  }
  function key(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.ctrlKey || event.metaKey || event.altKey || isTypingTarget(event.target)) return;
    const f = frozenRef.current;
    if (event.key === "f" || event.key === "F") { event.preventDefault(); if (f) unfreeze("Live feed."); else void freeze(true); return; }
    if (!f) return;
    if (!event.shiftKey && (event.key === "r" || event.key === "R") && onReadBoard) { event.preventDefault(); void readAll(); return; }
    if (event.key === "Escape") {
      if (selected || holdSelection) { event.preventDefault(); setSelected(null); setSay("Card closed."); } else { event.preventDefault(); unfreeze("Live feed."); }
      return;
    }
    if (f.status !== "ready" || !f.cards.length || !box) return;
    const n = f.cards.length; const scale = { w: box.width, h: box.height };
    let next = -2;
    if (event.key === "Tab") { next = active + (event.shiftKey ? -1 : 1); if (next < 0 || next >= n) { if (active < 0 && !event.shiftKey) next = 0; else return; } }
    else if (event.key === "ArrowRight") next = active < 0 ? 0 : neighbour(f.cards, active, "right", scale);
    else if (event.key === "ArrowLeft") next = active < 0 ? n - 1 : neighbour(f.cards, active, "left", scale);
    else if (event.key === "ArrowDown") next = active < 0 ? 0 : neighbour(f.cards, active, "down", scale);
    else if (event.key === "ArrowUp") next = active < 0 ? n - 1 : neighbour(f.cards, active, "up", scale);
    else if (event.key === "Home") next = 0; else if (event.key === "End") next = n - 1;
    else if ((event.key === "Enter" || event.key === " ") && active >= 0) { event.preventDefault(); choose(f.cards[active], n, active); return; }
    if (next === -2) return;
    event.preventDefault(); setActive(next); setFrozenState(old => old && { ...old, pinned: true });
    const card = f.cards[next]; setSay(`Card ${next + 1} of ${n}, ${card.kind === "face-up" ? "face up" : "face down"}. Enter opens it.`);
  }
  // Hover or keyboard focus on an outline names the card after a short pause. The read stays on this device.
  const shownCard = frozen?.status === "ready" ? frozen.cards[hover >= 0 ? hover : active] : undefined;
  const frame = frozen?.canvas; const frameCards = frozen?.cards; const shownId = shownCard?.id; const shownKind = shownCard?.kind; const shownCovered = shownCard?.covered;
  useEffect(() => {
    if (!shownId || !frame || !frameCards) { setPeekLabel(null); return; }
    if (shownKind === "face-down") { setPeekLabel({ id: shownId, state: "ready", text: "Set" }); return; }
    const tracked=shownCard&&!shownCovered?hitTrackedCards(frozen?.cached??[],shownCard.cx,shownCard.cy):undefined;
    if(tracked){warmCard(tracked.cardId);setPeekLabel({id:shownId,state:'ready',text:tracked.name??`Card ${tracked.cardId}`,tier:'sure'});return;}
    const prereadHit = shownCard && !shownCovered ? preread.current?.hit({ x: shownCard.cx, y: shownCard.cy }) : undefined;
    if (prereadHit?.identity?.cardId) { warmCard(prereadHit.identity.cardId); setPeekLabel({ id: shownId, state: "ready", text: prereadHit.identity.name ?? `Card ${prereadHit.identity.cardId}`, tier: "sure" }); return; }
    const cached = peekCache.current.get(shownId); if (cached) { setPeekLabel(cached); return; }
    setPeekLabel({ id: shownId, state: "loading", text: "Reading…", covered: shownCovered });
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      const card = frameCards.find(item => item.id === shownId); if (!card) return;
      const toRead = (item: FeedCard) => ({ quad: item.quad, kind: item.kind, confidence: item.confidence, partial: !item.refined, ...(item.covered ? { covered: true } : {}) });
      const answer = await hub.peek(seat, frame, toRead(card), frameCards.map(toRead), controller.signal);
      if (controller.signal.aborted) return;
      if (answer.status === "ready" && answer.peek.cardId) warmCard(answer.peek.cardId);
      const label: PeekLabel = answer.status === "ready"
        ? { id: shownId, state: answer.peek.name ? "ready" : "none", text: answer.peek.name ?? "Not sure", tier: answer.peek.tier, covered: answer.peek.covered || card.covered }
        : { id: shownId, state: "none", text: "No preview", covered: card.covered };
      peekCache.current.set(shownId, label); setPeekLabel(label);
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [shownId, shownKind, shownCovered, frame, frameCards, hub, seat]);

  // Reads every outlined card of the frozen frame and hands the result to the table.
  const readAll = useCallback(async () => {
    const f = frozenRef.current; if (!f || f.status !== "ready" || !f.cards.length || board?.state === "reading") return;
    const controller = new AbortController(); boardRun.current = controller;
    setBoard({ state: "reading", text: `Reading ${f.cards.length} ${f.cards.length === 1 ? "card" : "cards"}…` }); setSay(`Reading ${f.cards.length} cards.`);
    const toRead = (item: FeedCard) => ({ quad: item.quad, kind: item.kind, confidence: item.confidence, partial: !item.refined, ...(item.covered ? { covered: true } : {}) });
    const answer = await hub.readBoard(seat, f.canvas, f.cards.map(toRead), controller.signal);
    if (controller.signal.aborted) return;
    boardRun.current = null;
    if (answer.status !== "ready") { setBoard({ state: "fail", text: answer.note || "Board read failed" }); setSay("Board read failed."); return; }
    const summary = onReadBoard ? await onReadBoard(seat, { near: answer.near, far: answer.far, ms: answer.ms }) : `${answer.near.length + answer.far.length} read`;
    setBoard({ state: "done", text: summary }); setSay(summary);
  }, [board?.state, hub, onReadBoard, seat]);

  // F works with the pointer over the feed even when focus sits elsewhere.
  useEffect(() => {
    if (!hovered) return;
    function onKey(event: KeyboardEvent) {
      if ((event.key !== "f" && event.key !== "F") || event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
      const target = event.target as HTMLElement;
      if (isTypingTarget(target) || wrap.current?.contains(target)) return;
      event.preventDefault(); wrap.current?.focus({ preventScroll: true });
      if (frozenRef.current) unfreeze("Live feed."); else void freeze(true);
    }
    document.addEventListener("keydown", onKey); return () => document.removeEventListener("keydown", onKey);
  }, [hovered, freeze, unfreeze]);

  // The "..." menu of this camera asks for Freeze and Read board here. Read board freezes first, then reads once the outlines are ready.
  useEffect(() => {
    function onTool(event: Event) {
      const detail = (event as CustomEvent<{ seat: number; tool: "freeze" | "read" }>).detail;
      if (!detail || detail.seat !== seat) return;
      wrap.current?.focus({ preventScroll: true });
      if (detail.tool === "freeze") { if (frozenRef.current) unfreeze("Live feed."); else void freeze(true); return; }
      if (!onReadBoard) return;
      if (frozenRef.current?.status === "ready") { void readAll(); return; }
      readAfter.current = true;
      // A freeze that gives no frozen frame (no picture yet, or it failed) must not leave the read waiting for the next freeze.
      if (!frozenRef.current) void freeze(true).then(() => { if (!frozenRef.current || frozenRef.current.status === "error") readAfter.current = false; });
    }
    window.addEventListener(FEED_TOOL_EVENT, onTool); return () => window.removeEventListener(FEED_TOOL_EVENT, onTool);
  }, [seat, freeze, unfreeze, readAll, onReadBoard]);
  useEffect(() => {
    if (!readAfter.current || !frozen || frozen.status === "detecting") return;
    readAfter.current = false; if (frozen.status === "ready" && frozen.cards.length) void readAll();
  }, [frozen, readAll]);

  const boxStyle: CSSProperties = box ? { left: box.left, top: box.top, width: box.width, height: box.height } : { display: "none" };
  const rect = (x: number, y: number, quad?: Pt[]) => {
    if (!box) return { display: "none" } as const;
    if (quad) { const b = bounds(viewQuad(quad)); return { left: box.left + b.left * box.width, top: box.top + b.top * box.height, width: (b.right - b.left) * box.width, height: (b.bottom - b.top) * box.height }; }
    const vp = viewPt({ x, y });
    const h = box.height * CARD_H; const w = h * CARD_ASPECT;
    return { left: box.left + vp.x * box.width - w / 2, top: box.top + vp.y * box.height - h / 2, width: w, height: h };
  };
  // Name and Set labels share the visible edge, leaving the lower edge for battle stats.
  const edgeLabel = (quad: Pt[] | undefined, warning = false) => {
    if (!box || !quad) return;
    const view = viewQuad(quad), anchor = cardAnchors(view);
    if (!anchor) return;
    const above = anchor.top.y * box.height >= (warning ? 62 : 32);
    const point = above ? anchor.top : anchor.bottom, b = bounds(view);
    const x = point.x * box.width;
    const style: CSSProperties = {
      left: x - b.left * box.width, top: (above ? point.y * box.height - 6 : Math.min(point.y * box.height + 10, box.height - (warning ? 62 : 32))) - b.top * box.height,
      maxWidth: Math.min(240, box.width),
      transform: `translate(clamp(${-x}px, -50%, calc(${box.width - x}px - 100%)), ${above ? "-100%" : "0px"})`,
    };
    return { style, warning: { ...style, marginTop: above ? -24 : 24 } };
  };
  const shown = hover >= 0 ? hover : active;
  const spot = frozen?.cards.find(c => c.id === selected) ?? (shown >= 0 ? frozen?.cards[shown] : undefined);
  const isFrozen = !!frozen;
  const chip = !frozen ? null
    : frozen.status === "detecting" ? "Reading the frame…"
    : frozen.status === "ready" ? (frozen.cards.length ? `${frozen.cards.length} ${frozen.cards.length === 1 ? "card" : "cards"} outlined` : "No cards found. Click one to read it anyway.")
    : frozen.status === "unavailable" ? "Outlines need the card reader. Click a card to read it here." : "Outlines failed. Click a card to read it here.";

  return <div className={s.feedcol} data-testid={`feed-col-${seat}`} style={{ "--vr": ratio } as CSSProperties}><div className={s.cams} data-mat={`cam-${seat}`} ref={wrap} tabIndex={source ? 0 : -1} role="group" onKeyDown={key} onPointerEnter={() => setHovered(true)} onPointerLeave={leave}
    aria-label={`${name}'s field camera. ${you ? "Your" : "Their"} view. Click a card to read it. Press F to freeze the frame and outline every card. Then Tab moves between cards and Enter opens one.`}
    data-testid={`feed-box-${seat}`} {...(safetyControls ? { [SAFETY_SEAT_ATTR]: seat } : {})} data-frozen={isFrozen ? frozen.status : "live"}>
    <div className={`${s.fcam} ${isFrozen ? s.fcamFrozen : ""}`} ref={cam} onClick={click} onPointerMove={move} onPointerLeave={() => onHoverEnd?.(seat)}
      onPointerDown={event => {
        lastPointer.current = event.pointerType;
        phonePointerHandled.current = false;
        if (closingPress.current || event.button !== 0 || !event.isPrimary || frozenRef.current || (event.target as HTMLElement).closest("button") || !hub.phones.some(phone => phone.seat === seat && phone.paired)) return;
        const p = point(event.clientX, event.clientY);
        if (!p) return;
        phonePointerHandled.current = true;
        if (dwell.current) { clearTimeout(dwell.current); dwell.current = null; }
        wrap.current?.focus({ preventScroll: true });
        flashAt(p);
        if (onPick?.(seat, p.x, p.y) || openTappedPile(p, hub.trackedAt(seat, p.x, p.y))) return;
        const { clientX, clientY } = event;
        liveClick(p, performance.now(), { left: clientX - 14, right: clientX + 14, top: clientY - 14, bottom: clientY + 14 });
      }}
      onPointerCancel={()=>{phonePointerHandled.current=false;}}
      onContextMenu={event => {
        if (closingContext.current) { closingContext.current = false; closingPress.current = false; event.preventDefault(); return; }
        if (!onCardMenu || !source || event.shiftKey) return;
        const p = point(event.clientX, event.clientY); if (p) onCardMenu(seat, p, lastPointer.current === "mouse", { anchor: { left: event.clientX - 14, right: event.clientX + 14, top: event.clientY - 14, bottom: event.clientY + 14 }, feed: feedRect() });
      }}
      data-testid={`feed-${seat}`} data-remote-seat={seat} data-pip-cam={seat} data-pip-name={name} data-pip-own={you ? "true" : undefined}
      style={{ cursor: !source ? "default" : hover >= 0 || liveHover ? "pointer" : "crosshair" }}>
      {source ? <video ref={video} autoPlay playsInline muted aria-hidden="true" style={rotated ? { transform: "rotate(180deg)" } : undefined} data-rotated={rotated ? "true" : undefined} /> : veiled ? <HiddenFeed seat={seat} name={name} /> : <div className={s.nofeed}>
        <Icon name="cam" /><span>{emptyText}</span>{emptyAction}
      </div>}
      {frozen ? <div className={s.still} style={boxStyle} data-testid="frozen-frame"><div className={s.stillCanvas} ref={holder} style={rotated ? { transform: "rotate(180deg)" } : undefined} /><i className={s.stillScan} hidden={frozen.status !== "detecting"} /></div> : null}
      <div className={s.grain} />
      {tip && tipContent && !frozen ? <div className={s.peek2} ref={tipBox} data-testid="hover-tip" style={{ left: tip.left, top: tip.top, transform: tip.flip ? "translateX(calc(-100% - 28px))" : undefined }} aria-hidden="true">
        <b>{tipContent.label}</b>{tipContent.detail ? <em>{tipContent.detail}</em> : null}{tipContent.hint && tip.wide ? <span className={s.peekKey} data-testid="hover-tip-key"><kbd>E</kbd>{tipContent.hint}</span> : null}</div> : null}
      {source && !frozen && showGridControls ? <ZoneGridOverlay seat={seat} box={box} overlayOn={gridOn && !tapSeat} visible={(gridOn && !tapSeat) || !!openZones?.length} rotated={rotated} openZones={openZones} twin={twin} onControlsEnter={calmHover} /> : null}
      {source && !frozen && you ? hintSlot ? createPortal(<FirstRunHint camRef={cam} />, hintSlot) : <FirstRunHint camRef={cam} /> : null}
      {localRead && reads.length && source && !frozen && box ? <LocalReadStats reads={reads} frame={boxStyle} rotated={rotated} /> : null}
      <HubFeedCards seat={seat} frame={source && box ? boxStyle : null} tap={tapOwn || tapSeat || (!you && (announcedMode === "tap" || peerVision?.detect === "tap"))} frozen={isFrozen} rotated={rotated} onProxyEnter={calmHover} />
      {source && !frozen && you && debugOn ? <FieldDebugOverlay box={box} rotated={rotated} /> : null}
      {source && !frozen && liveHover && box ? <svg className={s.quads} style={boxStyle} viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true" data-testid="live-hover-quads">
        <polygon points={viewQuad(liveHover.quad).map(pt => `${pt.x},${pt.y}`).join(" ")} className={`${s.qpoly} ${s.qhot}`} data-testid="live-hover-quad" />
      </svg> : null}
      {frozen && frozen.status === "ready" ? <svg className={s.quads} style={boxStyle} viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true" data-testid="quads">
        <defs><mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="1" height="1"><rect width="1" height="1" fill="#fff" />
          {spot ? <polygon points={viewQuad(spot.quad).map(p => `${p.x},${p.y}`).join(" ")} fill="#000" /> : null}</mask></defs>
        {spot ? <rect className={s.spot} width="1" height="1" mask={`url(#${maskId})`} /> : null}
        {frozen.cards.map((card, index) => <polygon key={card.id} points={viewQuad(card.quad).map(p => `${p.x},${p.y}`).join(" ")} style={{ "--i": index } as CSSProperties}
          className={`${s.qpoly} ${card.kind === "face-down" ? s.qdown : ""} ${card.covered ? s.qcov : ""} ${index === shown ? s.qhot : ""} ${card.id === selected ? s.qon : ""}`} data-testid="quad" data-kind={card.kind} data-selected={card.id === selected} data-active={index === active} />)}
      </svg> : null}
      {frozen && frozen.status === "ready" ? <div className={s.qnums} style={boxStyle} aria-hidden="true">
        {frozen.cards.map((card, index) => { const b = bounds(viewQuad(card.quad)); return <span key={card.id} className={`${s.qn} ${index === shown || card.id === selected ? s.qnOn : ""}`} style={{ left: `${b.left * 100}%`, top: `${b.top * 100}%` }}>{index + 1}</span>; })}
      </div> : null}
      {frozen && frozen.status === "ready" && peekLabel && shownCard && peekLabel.id === shownCard.id && !selected ? (() => { const sb = bounds(viewQuad(shownCard.quad)); return <div className={`${s.peek2} ${peekLabel.state === "loading" ? s.peek2Wait : ""} ${peekLabel.covered ? s.peek2Cov : ""}`} aria-live="off" data-testid="peek-label"
        style={{ left: box ? box.left + sb.right * box.width + 8 : 0, top: box ? box.top + sb.top * box.height : 0, transform: sb.right > 0.7 ? "translateX(calc(-100% - 16px - " + ((sb.right - sb.left) * (box?.width ?? 0)) + "px))" : undefined }}>
        <b>{peekLabel.text}</b>
        {peekLabel.tier && peekLabel.state !== "loading" ? <em>{peekLabel.tier === "sure" ? "Sure" : peekLabel.tier === "not sure" ? "Not sure" : "Low match"}</em> : null}
        {peekLabel.covered ? <em>Covered</em> : null}
      </div>; })() : null}
      {board ? <div className={`${s.boardbar} ${board.state === "reading" ? s.boardbarWait : ""} ${board.state === "fail" ? s.boardbarFail : ""}`} role="status" data-testid="board-status" data-state={board.state}>
        <span>{board.text}</span>{board.state === "reading" ? <i aria-hidden="true" /> : <button type="button" onClick={() => setBoard(null)} aria-label="Dismiss"><Icon name="x" /></button>}
      </div> : null}
      {source && !frozen ? setMarkers(backs, twin).map(back => {
        const r = rect(0, 0, back.quad);
        return <div key={back.ref} className={`${s.lk} ${s.show}`} style={r}>
          <span className={s.lb} style={edgeLabel(back.quad)?.style} data-testid="set-marker">Set</span>
        </div>;
      }) : null}
      {source && !frozen ? marks.map(mark => {
        const tracked = mark.ref && (zoneGrid.ownSeat === seat
          ? zoneGrid.tracks.find(track => track.id === mark.ref)
          : hub.trackedCards(seat).find(track => track.ref === mark.ref));
        const quad = tracked ? [...tracked.quad] : mark.quad;
        const r = rect(mark.x, mark.y, quad);
        const label = edgeLabel(quad, mark.notInDecklist);
        const flip = !label && box && typeof r.top === "number" && typeof r.height === "number" && r.top + r.height + (mark.notInDecklist ? 62 : 30) > box.top + box.height;
        return <div key={mark.id} className={`${s.lk} ${mark.notInDecklist ? s.nid : ""} ${mark.show ? s.show : ""}`} style={r} data-testid="lock">
          <span className={s.lb} style={label?.style ?? (flip ? { top: "auto", bottom: "calc(100% + 8px)" } : undefined)}>{mark.label}</span>
          {mark.notInDecklist ? <span className={s.nidc} style={label ? label.warning : flip ? { top: "auto", bottom: "calc(100% + 32px)" } : undefined}>
            <Icon name="warn" />Not in decklist{mark.canAdd ? <button type="button" onClick={() => onAdd(mark)}>Add to decklist</button> : null}
          </span> : null}
        </div>;
      }) : null}
      {source && miss && box ? (() => { const vm = viewPt(miss); return <div className={s.miss} style={{ left: box.left + Math.min(0.88, Math.max(0.12, vm.x)) * box.width, top: box.top + vm.y * box.height }} role="status" data-testid="no-card">
        <span>No card here</span>
        <button type="button" onClick={() => { const at = miss; setMiss(null); onSearch(seat, { x: at.x, y: at.y, anchor: around(at), feed: feedRect() }); }} data-testid="no-card-search">Search card</button>
      </div>; })() : null}
      {source ? reticles.map(r => <div key={r.id} className={`${s.ret} ${r.state === "done" ? s.done : r.state === "fail" ? s.fail : ""}`} style={rect(r.x, r.y, r.quad)} data-testid="reticle"><i /><b className={s.sr}>{r.text}</b></div>) : null}
      {source && !frozen && box && flash ? (() => { const vf = viewPt(flash.point); return <span key={flash.key} className={s.qflash} aria-hidden="true" data-testid="click-flash"
        style={{ left: box.left + vf.x * box.width, top: box.top + vf.y * box.height }} onAnimationEnd={() => setFlash(null)} />; })() : null}
    </div>
    {minimal ? null : <div className={s.feedTagRow}><span className={s.ctag}><i /><span className={s.ctagText}>{you ? "YOUR FIELD CAM" : "FIELD CAM"}</span></span>{!you && source && (tapSeat || peerVision?.detect === "tap") ? <TapModeChip name={name} syncing={tapSeat && peerVision?.detect === "auto"} /> : null}{!you && source ? <PeerVisionChip stats={peerVision} name={name} /> : null}<span className={s.watcherStatusSlot} data-field-watcher-status-slot />{you ? <DevClipQuick /> : null}</div>}
    {source ? <div className={`${s.fctl} ${isFrozen ? s.fctlOn : ""}`} data-feed-toolbar>
      {isFrozen ? <>
        <span className={s.fzchip} role="status" data-testid="freeze-status" data-state={frozen.status}><Icon name={frozen.status === "detecting" ? "cam" : "check"} />{chip}</span>
        {onReadBoard && frozen.status === "ready" && frozen.cards.length ? <button type="button" className={s.fzbtn} disabled={board?.state === "reading"} onClick={() => void readAll()} data-testid="read-board" aria-keyshortcuts="R">
          {board?.state === "reading" ? "Reading…" : "Read board"} <kbd>R</kbd></button> : null}
        <button type="button" className={s.fzbtn} onClick={() => unfreeze("Live feed.")} data-testid="resume-live">Resume live <kbd>Esc</kbd></button>
      </> : null}
    </div> : null}
    <div className={s.sr} aria-live="polite" role="status">{say}</div>
    {extra}
  </div>{!you && safetyControls && safetyRow ? <CameraSafetyControls seat={seat} name={name} /> : null}{you && source && tapBanner ? <TapModeBanner tapReason={zoneGrid.tapReason} /> : null}{below}</div>;
}
