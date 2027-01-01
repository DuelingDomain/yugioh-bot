"use client";

import type { TapReason } from "./tap-offer";
import { useSyncExternalStore } from "react";
import { normalizeZoneSpacing, fieldZoneCells, createFieldCalibration, fieldMatPoint, FIELD_ROW, onMat, zoneCellAt, type FieldCalibration, type FieldDebug, type FieldFormat, type FieldOrientation, type FieldTrack, type PlayerSide, type ZoneOverrides, type ZoneRect } from "@yugidraft/vision";

type Point = { x: number; y: number };
/** One zone of the Master Rule mat, in mat units (0..1 across and down, seen from the owner's seat). */
export interface GridCell { zone: string; label: string; x: number; y: number; w: number; h: number }

/** Master Rule zones: Field, M1-M5, Banished/GY on top; Extra, S1-S5, Deck below; two EMZ above M2 and M4 when the format has them. */
export {normalizeZoneSpacing};
export type { ZoneOverrides };
/**
 * The one zone geometry for the overlay, the lobby view, the calibration editor and the zone assignment (which reads
 * the same cells in `@yugidraft/vision`). Pass a calibration to include its spacing and per-zone rectangles.
 */
export function fieldGridCells(format: FieldFormat = "normal", spacing: number | Pick<FieldCalibration, "zoneSpacing" | "zones"> = 1, zones?: ZoneOverrides): GridCell[] {
  return typeof spacing === "number" ? fieldZoneCells(format, spacing, zones) : fieldZoneCells(format, spacing.zoneSpacing, zones ?? spacing.zones);
}
/** The Banished zone the player moved (mat units), or undefined while it sits where the layout puts it. */
export const banishedOf = (calibration?: Pick<FieldCalibration, "zones">): ZoneRect | undefined => { const r = calibration?.zones?.BANISHED; return r && [r.x, r.y, r.w, r.h].every(Number.isFinite) ? r : undefined; };
/** The sideways Banished cell of the default layout. */
export const defaultBanished = (format: FieldFormat = "normal"): ZoneRect => { const { x, y, w, h } = fieldZoneCells(format).find(c => c.zone === "BANISHED")!; return { x, y, w, h }; };
/** The same grid with the Banished zone moved (or back at its place with `undefined`). Corners, side and everything else stay. */
export const withBanished = (grid: FieldCalibration, rect?: ZoneRect): FieldCalibration => ({ ...createFieldCalibration(grid.corners, grid.orientation, grid.zoneSpacing, rect ? { BANISHED: rect } : undefined), layout: grid.layout });
/** Draw order for overlapping cells: largest first, so the cell on top is the one a card in the overlap is assigned to. */
export const byAreaDesc = <T extends { w: number; h: number }>(cells: readonly T[]): T[] => [...cells].sort((a, b) => b.w * b.h - a.w * a.h);
/** The grid shown before the player calibrates: most of the picture, as in the calibration dialog's first guess. */
export const DEFAULT_GRID_CORNERS: Point[] = [{ x: .08, y: .08 }, { x: .92, y: .08 }, { x: .92, y: .92 }, { x: .08, y: .92 }];
let defaultGrid: FieldCalibration | undefined;
export const defaultGridCalibration = () => defaultGrid ??= createFieldCalibration(DEFAULT_GRID_CORNERS);
/** The same picture area with the corner labels turned half a way round: Spell & Trap row on top for a bottom-side grid. */
const relabelHalfTurn = (corners: Point[]) => [corners[2], corners[3], corners[0], corners[1]];
const DEFAULT_GRID_CORNERS_TURNED = relabelHalfTurn(DEFAULT_GRID_CORNERS);
/** Legacy records have no saved flag: they count as placed when the corners left the first guess (in either corner labelling). */
export const isPlacedCalibration = (calibration?: FieldCalibration) => !!calibration?.orientation
  && [DEFAULT_GRID_CORNERS, DEFAULT_GRID_CORNERS_TURNED].every(guess => calibration.corners.some((corner, i) => Math.abs(corner.x - guess[i].x) > .002 || Math.abs(corner.y - guess[i].y) > .002));
/**
 * The start layout of every camera choice: the Spell & Trap row (Deck, S5..S1, Extra) at the top of the picture, the Main Monster row
 * in the middle and the Extra Monster row at the bottom. Only the corner labels move, half a way round; the grid stays where it is, so a
 * Bottom-side grid is drawn like a Top-side one. A side turned to Left or Right is a sideways camera and is left alone.
 * The Turn buttons, Mirror and the two-card setup change the layout afterwards.
 */
export function startLayoutCorners(corners: Point[], orientation?: FieldOrientation): Point[] {
  if (corners.length !== 4 || !orientation || (orientation.playerSide !== "top" && orientation.playerSide !== "bottom")) return corners;
  try {
    const grid = createFieldCalibration(corners, orientation);
    return fieldMatPoint({ x: .5, y: 2.5 * FIELD_ROW }, grid).y > fieldMatPoint({ x: .5, y: .5 * FIELD_ROW }, grid).y ? relabelHalfTurn(corners) : corners;
  } catch { return corners; }
}
/** Corners of a fresh grid for a camera choice (the guess before the player has chosen). */
export const startGridCorners = (orientation?: FieldOrientation): Point[] => startLayoutCorners(DEFAULT_GRID_CORNERS, orientation);
/** Webcams usually face the player across the table (flipped); a phone is held from the player's own side. */
export const defaultSideFor = (kind: "webcam" | "phone"): PlayerSide => kind === "phone" ? "bottom" : "top";
const guessed = new Map<PlayerSide, FieldCalibration>(); const guessedFrom = new WeakMap<FieldCalibration, Map<PlayerSide, FieldCalibration>>();
/**
 * What a feed draws and the controls show. A saved calibration with a side is used as is; without one, the grid
 * is drawn on the likely side only as a guess. The watcher still waits until the player confirms it.
 */
export function displayCalibration(calibration: FieldCalibration | undefined, defaultSide: PlayerSide = "bottom"): FieldCalibration {
  if (calibration?.orientation) return calibration;
  const cache = calibration ? guessedFrom.get(calibration) ?? guessedFrom.set(calibration, new Map()).get(calibration)! : guessed;
  let value = cache.get(defaultSide);
  if (!value) { value = createFieldCalibration(calibration?.corners ?? DEFAULT_GRID_CORNERS, { playerSide: defaultSide, mirrored: false }); cache.set(defaultSide, value); }
  return value;
}

/** The mat's own four corners (top left first, seen from its owner) in picture coordinates, for art that has a top and a left. */
export const matCornersOf = (calibration: FieldCalibration) => [[0, 0], [1, 0], [1, 1], [0, 1]].map(([x, y]) => fieldMatPoint({ x, y }, calibration));

/** Cell corners and centre in normalized picture coordinates, through the calibration's homography. */
export function projectCell(cell: GridCell, calibration: FieldCalibration) {
  const at = (x: number, y: number) => fieldMatPoint({ x, y }, calibration);
  return { corners: [at(cell.x, cell.y), at(cell.x + cell.w, cell.y), at(cell.x + cell.w, cell.y + cell.h), at(cell.x, cell.y + cell.h)], center: at(cell.x + cell.w / 2, cell.y + cell.h / 2) };
}

/**
 * The two zones a card lies across, or null when it sits in one zone.
 * A 5 by 5 sample inside the card outline is mapped onto the mat; a second zone holding a quarter or more of the samples counts.
 */
export function straddledZones(quad: readonly Point[], calibration: FieldCalibration, cells: readonly GridCell[]): [string, string] | null {
  if (quad.length !== 4) return null;
  const counts = new Map<string, number>(); let inside = 0;
  for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) {
    const u = .1 + .2 * i, v = .1 + .2 * j;
    const top = { x: quad[0].x + (quad[1].x - quad[0].x) * u, y: quad[0].y + (quad[1].y - quad[0].y) * u };
    const bottom = { x: quad[3].x + (quad[2].x - quad[3].x) * u, y: quad[3].y + (quad[2].y - quad[3].y) * u };
    const mat = onMat({ x: top.x + (bottom.x - top.x) * v, y: top.y + (bottom.y - top.y) * v }, calibration);
    const cell = zoneCellAt(mat, cells);
    if (!cell) continue; inside++; counts.set(cell.zone, (counts.get(cell.zone) ?? 0) + 1);
  }
  if (inside < 12) return null;
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  return ranked.length > 1 && ranked[1][1] >= inside * .25 ? [ranked[0][0], ranked[1][0]] : null;
}

/** What the field watcher shares with the camera feeds: the saved calibration and the cards it sees. */
export interface ZoneGridState {
  ownSeat: number | null; format: FieldFormat; calibration?: FieldCalibration;
  /** The own zones were placed on the mat (the shared "calibrated" rule), not only a side saved. */
  placed?: boolean;
  /** An unconfirmed grid is only for drawing and editing, never for clicks or tracking. */
  preview?: FieldCalibration;
  /** Auto reads this own feed locally, without attaching cards to the board. */
  localRead?: { onSlow(): void };
  /** Skip background work on weak devices or after a slow-reader fallback. */
  clickOnly?: boolean;
  tapReason?: TapReason | null;
  onSlowTap?: () => void;
  /** Side to guess for the own feed until the player confirms one. */
  defaultSide?: PlayerSide;
  tracks: readonly { id: string; zone: string; quad: readonly Point[] }[];
  /** Opens the calibration dialog. Missing when the watcher is not running. */
  calibrate?: () => void;
  setCalibration?: (value:FieldCalibration) => void;
}
const empty: ZoneGridState = { ownSeat: null, format: "normal", tracks: [] };
let current = empty;
export const currentZoneGrid = () => current;
/** Own Deck/Extra piles the camera sees off the mat (dimmed on the board). Local only. */
let missingPiles: { seat: number | null; zones: readonly string[] } = { seat: null, zones: [] };
const missingListeners = new Set<() => void>();
export function publishMissingPiles(seat: number, zones: readonly string[]) {
  if (missingPiles.seat === seat && missingPiles.zones.join() === zones.join()) return;
  missingPiles = { seat, zones: [...zones] }; for (const listener of missingListeners) listener();
}
export function useMissingPiles(seat: number): readonly string[] {
  const value = useSyncExternalStore(listener => { missingListeners.add(listener); return () => { missingListeners.delete(listener); }; }, () => missingPiles, () => missingPiles);
  return value.seat === seat ? value.zones : [];
}
/** "Scan field" beside the virtual board: the field watcher re-syncs the board at once. Local only. `ready` is false while the camera is off. */
export interface FieldScanState { seat: number | null; scanning: boolean; enabled: boolean; /** The saved mode is read, so `enabled` is the player's mode. */ loaded?: boolean; ready: boolean; scan?: () => void; setDetection?: (on: boolean) => void; /** Why the field watcher cannot run. Empty when it is fine. */ error?: string }
let fieldScan: FieldScanState = { seat: null, scanning: false, enabled: false, ready: false };
const scanListeners = new Set<() => void>();
export function publishFieldScan(next: FieldScanState) {
  if (fieldScan.seat === next.seat && fieldScan.scanning === next.scanning && fieldScan.enabled === next.enabled && fieldScan.loaded === next.loaded && fieldScan.ready === next.ready && fieldScan.scan === next.scan && fieldScan.setDetection === next.setDetection && fieldScan.error === next.error) return;
  fieldScan = next; for (const listener of scanListeners) listener();
}
/** Starts a field scan for my seat when the camera is on and auto-detect is watching; the S key calls it. Returns false when it did nothing. */
export function runFieldScan(): boolean {
  if (!fieldScan.enabled || !fieldScan.ready || fieldScan.scanning || !fieldScan.scan) return false;
  fieldScan.scan(); return true;
}
const useFieldScanStore = () => useSyncExternalStore(listener => { scanListeners.add(listener); return () => { scanListeners.delete(listener); }; }, () => fieldScan, () => fieldScan);
/** Why my seat's Auto-detect cannot run (its card reader failed to start), or an empty string. */
export function useFieldWatcherError(): string { return useFieldScanStore().error ?? ""; }
/** Card detection of my seat at the table: Auto-detect or Tap to identify. Null before the watcher is on the page and has read the saved mode. */
export function useCardDetection(): { seat: number; autoDetect: boolean; set: (on: boolean) => void } | null {
  const value = useFieldScanStore();
  return value.seat !== null && value.setDetection && value.loaded ? { seat: value.seat, autoDetect: value.enabled, set: value.setDetection } : null;
}
/** Read outside React: this seat is mine and in Tap to identify. */
export const tapToIdentifyNow = (seat: number) => fieldScan.seat === seat && !!fieldScan.setDetection && !fieldScan.enabled;
/** Card detection of my seat as a name. */
export type DetectionMode = "auto" | "tap";
/**
 * The virtual field in "Webcam only" terms. The field is hidden until the person turns it on, in every detection mode;
 * a stored choice (null: none yet) wins. Seats that need the board keep it (`needsBoard` in the table).
 */
export function resolveWebcamOnly(choice: boolean | null): boolean {
  return choice ?? true;
}
/** True while this seat is mine and in Tap to identify: the table follows no cards, so a click reads the camera. */
export function useTapToIdentify(seat: number): boolean {
  const value = useFieldScanStore();
  return value.seat === seat && !!value.setDetection && !value.enabled;
}
/** The scan state of my seat while auto-detect is on; null for any other seat. */
export function useFieldScan(seat: number): FieldScanState | null {
  const value = useSyncExternalStore(listener => { scanListeners.add(listener); return () => { scanListeners.delete(listener); }; }, () => fieldScan, () => fieldScan);
  return value.seat === seat && value.enabled && value.scan ? value : null;
}
const listeners = new Set<() => void>();
export function publishZoneGrid(next: ZoneGridState) { current = next; for (const listener of listeners) listener(); }
export const clearZoneGrid = () => publishZoneGrid(empty);
export function useZoneGrid(): ZoneGridState {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => current, () => empty);
}

/** Own and opponent grids share the same per-player preference across the feed and its controls. */
const gridPrefs = new Map<string, boolean>();
const prefListeners = new Set<() => void>();
const subscribePrefs = (listener: () => void) => { prefListeners.add(listener); return () => { prefListeners.delete(listener); }; };
const notifyPrefs = () => { for (const listener of prefListeners) listener(); };
// v2: the overlay is off until the person turns it on. Older keys are not read: the old default saved "on" without a click.
const gridKey = (own: boolean, playerId?: number) => `dd-zone-overlay:v2:${playerId ?? "local"}:${own ? "own" : "opponent"}`;
export function readGridPref(own: boolean, playerId?: number): boolean {
  const key = gridKey(own, playerId);
  const remembered = gridPrefs.get(key);
  if (remembered !== undefined) return remembered;
  try {
    return localStorage.getItem(key) === "1";
  } catch { return false; }
}
export function writeGridPref(own: boolean, on: boolean, playerId?: number) {
  const key = gridKey(own, playerId);
  try { localStorage.setItem(key, on ? "1" : "0"); gridPrefs.delete(key); }
  catch { gridPrefs.set(key, on); }
  notifyPrefs();
}
export function useGridPreference(playerId: number | undefined, own: boolean) {
  const visible = useSyncExternalStore(subscribePrefs, () => readGridPref(own, playerId), () => false);
  return [visible, (on: boolean) => writeGridPref(own, on, playerId)] as const;
}

/** "Freeze while hovering a card": off by default, remembered on this device. */
const HOVER_FREEZE_KEY = "dd-remote-hover-freeze";
export const readHoverFreeze = () => { try { return localStorage.getItem(HOVER_FREEZE_KEY) === "1"; } catch { return false; } };
export function writeHoverFreeze(on: boolean) { try { localStorage.setItem(HOVER_FREEZE_KEY, on ? "1" : "0"); } catch { /* storage may be blocked */ } notifyPrefs(); }
export const useHoverFreeze = () => useSyncExternalStore(subscribePrefs, readHoverFreeze, () => false);

/** Owner debug overlay: what the field watcher saw on its last scan. Own feed only, never sent to other seats. */
export interface FieldDebugView { /** Track id → text, for a track whose board card shows the other face. */ faces?: Readonly<Record<string, string>>; /** Frame sharpness vs its baseline and whether removals hold for blur. */ blur?: { ratio: number; hold: boolean; /** Crop sharpness a card needs to be read now. */ limit?: number }; /** Shadow over the mat and whether removals hold for it. */ shadow?: { share: number; hold: boolean }; debug?: FieldDebug; tracks: readonly FieldTrack[]; status: string; detectorMs: number; priorityPassMs?: number; zoomMs?: number; dutyPercent: number; intervalMs: number; writeError?: string; /** The watcher's own error text (why the badge says "Watcher unavailable"). */ error?: string; backend?: string; /** Why auto-placement does or does not act now (`live()`), and the 'placed' events held by the sync hold or dropped. */ gate?: { live: boolean; enabled: boolean; syncHold: boolean; calibrationNeeded: boolean; deferred: number; dropped: number }; gridShift?: { gap: number; outside: number; suspect: boolean } }
/** Debug tools are for developers only: the server says so (`room.isDeveloper`); the saved switch alone never turns them on. */
let debugPref = false, developer = false, debugOn = false, debugView: FieldDebugView | null = null;
const debugListeners = new Set<() => void>();
const debugNotify = () => { for (const listener of debugListeners) listener(); };
try { debugPref = typeof localStorage !== "undefined" && localStorage.getItem("dd-field-debug") === "1"; } catch { /* storage may be blocked */ }
export const fieldDebugEnabled = () => debugOn;
export function setFieldDeveloper(on: boolean) { if (developer === on) return; developer = on; debugOn = developer && debugPref; if (!debugOn) debugView = null; debugNotify(); }
export const useFieldDeveloper = () => useSyncExternalStore(subscribeDebug, () => developer, () => false);
export const fieldDeveloperEnabled = () => developer;
/** Clip capture alone, for the owner at their own seat (`room.devClip`): also in the DuelCam Activity, which gets no other developer tools. */
let clipSeat = false;
export function setFieldClipOwner(on: boolean) { if (clipSeat === on) return; clipSeat = on; debugNotify(); }
export const fieldClipOwnerEnabled = () => developer || clipSeat;
export const useFieldClipOwner = () => useSyncExternalStore(subscribeDebug, fieldClipOwnerEnabled, () => false);
/** Fires on every developer or debug switch change. */
export const subscribeFieldDeveloper = (listener: () => void) => subscribeDebug(listener);
export function setFieldDebugEnabled(on: boolean) { debugPref = on; debugOn = developer && on; if (!debugOn) debugView = null; try { localStorage.setItem("dd-field-debug", on ? "1" : "0"); } catch { /* storage may be blocked */ } debugNotify(); }
export function publishFieldDebug(next: FieldDebugView | null) { if (!debugOn && next) return; debugView = next; debugNotify(); }
const subscribeDebug = (listener: () => void) => { debugListeners.add(listener); return () => { debugListeners.delete(listener); }; };
export const useFieldDebugEnabled = () => useSyncExternalStore(subscribeDebug, () => debugOn, () => false);
export const useFieldDebug = () => useSyncExternalStore(subscribeDebug, () => debugView, () => null);
