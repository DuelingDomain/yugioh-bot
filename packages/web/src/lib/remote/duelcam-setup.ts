"use client";

import { useMemo, useSyncExternalStore } from "react";
import { autoDetectOptedIn, saveTapChoice } from "./tap-offer";

/**
 * The DuelCam setup of one signed-in player on this device: the camera, its 180 degree picture turn, the mat zones per camera and
 * picture shape, and whether the setup was finished. A returning player gets all of it back on every table.
 * One localStorage record per player. Older keys are only read, so an older setup still counts until the player saves again.
 * Auto-detect or Tap stays in tap-offer.ts (already per player, and the table reads it there); this module wraps it.
 */
export type SetupUser = number | string | null | undefined;
export interface SetupCamera { deviceId: string; label?: string }
/** `record` is the calibration record of use-field-watcher.ts; this module does not look inside. `aspect` is picture width / height. */
export interface SavedZones { aspect: number | null; savedAt: number; record: unknown }
interface CameraSettings { label?: string; rotated180?: boolean; usedAt?: number; zones?: SavedZones[] }
interface Stored { camera?: SetupCamera | null; cameras?: Record<string, CameraSettings>; playsWithoutZones?: boolean; duelcamSetupCompleted?: boolean }

export interface DuelcamSetup {
  /** The camera the player picked last. */ camera: SetupCamera | null;
  /** Settings by camera key: a webcam's device id, "desktop-companion", or "phone:<id>". */
  cameras: Readonly<Record<string, Readonly<{ label?: string; rotated180: boolean; zones: readonly SavedZones[] }>>>;
  /** Auto-detect cards (true) or Tap to identify (false). */ autoDetect: boolean;
  /** The player chose to go on without mat zones. */ playsWithoutZones: boolean;
  /** The player finished the setup: zones confirmed, or an explicit choice to go on without them, with a working camera. */ duelcamSetupCompleted: boolean;
}
export type DuelcamSetupPatch = Partial<Pick<DuelcamSetup, "camera" | "autoDetect" | "playsWithoutZones" | "duelcamSetupCompleted">>;

const LEGACY_CAMERA_KEY = "dd-remote-camera:v1";
export const duelcamSetupKey = (user: SetupUser) => `dd-duelcam-setup:v1:${user ?? "local"}`;
const MAX_CAMERAS = 12, MAX_SHAPES = 4;
/** Two pictures have the same shape when their aspect ratios differ by at most this share. */
const SHAPE_TOLERANCE = .02;

const listeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };
/** Written here when the browser refuses storage, so the choices still hold on this page. */
const unsaved = new Map<string, string>();
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function readRaw(user: SetupUser): string {
  const key = duelcamSetupKey(user);
  try { return unsaved.get(key) ?? localStorage.getItem(key) ?? ""; } catch { return unsaved.get(key) ?? ""; }
}
/** Feeds read their picture turn on every render: parse a record again only when its text changed. Callers never change the result. */
let parsed: { raw: string; value: Stored } = { raw: "", value: {} };
function parse(raw: string): Stored {
  if (parsed.raw === raw) return parsed.value;
  let value: Stored = {};
  try { const read: unknown = JSON.parse(raw || "{}"); if (isObject(read)) value = read as Stored; } catch { /* A broken record counts as empty. */ }
  parsed = { raw, value };
  return value;
}
function camerasOf(stored: Stored): Record<string, CameraSettings> {
  return isObject(stored.cameras) ? Object.fromEntries(Object.entries(stored.cameras).filter(([, value]) => isObject(value))) : {};
}
const zonesOf = (camera?: CameraSettings): SavedZones[] => Array.isArray(camera?.zones) ? camera.zones.filter(item => isObject(item) && isObject(item.record)) : [];

function write(user: SetupUser, change: (stored: Stored) => Stored) {
  const key = duelcamSetupKey(user), value = JSON.stringify(change(parse(readRaw(user))));
  try { localStorage.setItem(key, value); unsaved.delete(key); } catch { unsaved.set(key, value); }
  notify();
}
function writeCamera(user: SetupUser, cameraKey: string, change: (camera: CameraSettings) => CameraSettings) {
  write(user, stored => {
    const cameras = { ...camerasOf(stored) };
    cameras[cameraKey] = { ...change(cameras[cameraKey] ?? {}), usedAt: Date.now() };
    // Phone pairings and changed device ids leave old entries behind: keep the ones used last, and always the one just written.
    const kept = Object.entries(cameras).sort((a, b) => Number(b[0] === cameraKey) - Number(a[0] === cameraKey) || (b[1].usedAt ?? 0) - (a[1].usedAt ?? 0)).slice(0, MAX_CAMERAS);
    return { ...stored, cameras: Object.fromEntries(kept) };
  });
}

function legacyCamera(): SetupCamera | null {
  try { const deviceId = localStorage.getItem(LEGACY_CAMERA_KEY); return deviceId ? { deviceId } : null; } catch { return null; }
}
function build(stored: Stored, autoDetect: boolean, legacy: SetupCamera | null): DuelcamSetup {
  const camera = isObject(stored.camera) && typeof stored.camera.deviceId === "string" && stored.camera.deviceId ? stored.camera as SetupCamera : null;
  return {
    // `null` is a cleared choice; only a player who never chose here falls back to the older key of this browser.
    camera: stored.camera === undefined ? legacy : camera,
    cameras: Object.fromEntries(Object.entries(camerasOf(stored)).map(([key, value]) => [key, { ...(value.label ? { label: value.label } : {}), rotated180: value.rotated180 === true, zones: zonesOf(value) }])),
    autoDetect, playsWithoutZones: stored.playsWithoutZones === true, duelcamSetupCompleted: stored.duelcamSetupCompleted === true,
  };
}
const snapshots = new Map<string, { from: string; value: DuelcamSetup }>();
/** The whole saved setup. The same object comes back while nothing changed. */
export function readDuelcamSetup(user: SetupUser): DuelcamSetup {
  const key = duelcamSetupKey(user), raw = readRaw(user), autoDetect = autoDetectOptedIn(playerOf(user)), legacy = legacyCamera();
  const from = `${autoDetect}|${legacy?.deviceId ?? ""}|${raw}`, known = snapshots.get(key);
  if (known?.from === from) return known.value;
  const value = build(parse(raw), autoDetect, legacy);
  snapshots.set(key, { from, value });
  return value;
}
/** tap-offer.ts keys its choice by the numeric player id. */
const playerOf = (user: SetupUser) => { const id = typeof user === "string" ? Number(user) : user; return typeof id === "number" && Number.isFinite(id) ? id : undefined; };

/** Change some settings; the others stay. The zones and the picture turn belong to one camera and have their own calls. */
export function updateDuelcamSetup(user: SetupUser, { autoDetect, ...patch }: DuelcamSetupPatch) {
  if (autoDetect !== undefined) saveTapChoice(autoDetect ? "keep" : "switch", playerOf(user));
  const known = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
  if (Object.keys(known).length) write(user, stored => ({ ...stored, ...known }));
  else notify();
}
/** Setup is done: the lobby and the guided setup stop asking. `withoutZones` = the player chose to play without mat zones. */
export function markDuelcamSetupCompleted(user: SetupUser, { withoutZones = false }: { withoutZones?: boolean } = {}) {
  updateDuelcamSetup(user, { duelcamSetupCompleted: true, playsWithoutZones: withoutZones });
}
/** Show the setup again. The camera, its turn, the zones and the detection mode stay saved, so the player only checks them. */
export function resetDuelcamSetup(user: SetupUser) {
  updateDuelcamSetup(user, { duelcamSetupCompleted: false, playsWithoutZones: false });
}

const perTable = (cameraKey: string) => cameraKey.startsWith("phone:") || cameraKey === "desktop-companion";
/** The settings of this camera. A browser can give a webcam a new device id, so the same label counts as the same webcam. */
function sameCamera(user: SetupUser, cameraKey: string, label?: string): CameraSettings[] {
  const cameras = camerasOf(parse(readRaw(user))), exact = cameras[cameraKey];
  const named = label && !perTable(cameraKey)
    ? Object.entries(cameras).filter(([key, value]) => key !== cameraKey && !perTable(key) && value.label === label).map(([, value]) => value).sort((a, b) => (b.usedAt ?? 0) - (a.usedAt ?? 0)) : [];
  return exact ? [exact, ...named] : named;
}
/** True when this player turned this camera's picture by 180 degrees. Display only: the sent video and the saved zones do not change. */
export function readCameraRotation(user: SetupUser, cameraKey: string | undefined, label?: string): boolean {
  if (!cameraKey) return false;
  return sameCamera(user, cameraKey, label).find(camera => typeof camera.rotated180 === "boolean")?.rotated180 ?? false;
}
export function saveCameraRotation(user: SetupUser, cameraKey: string | undefined, rotated180: boolean, label?: string) {
  if (cameraKey) writeCamera(user, cameraKey, camera => ({ ...camera, rotated180, ...(label ? { label } : {}) }));
}

const sameShape = (a: number | null, b: number | null) => a === null || b === null || Math.abs(a / b - 1) <= SHAPE_TOLERANCE;
/**
 * The saved zones of this camera for this picture shape, or the newest ones when the shape is not known yet.
 * `byLabel` also looks at other ids of the same webcam.
 */
export function readCameraZones(user: SetupUser, cameraKey: string, { aspect = null, label, byLabel = false }: { aspect?: number | null; label?: string; byLabel?: boolean } = {}): SavedZones | undefined {
  for (const camera of byLabel ? sameCamera(user, cameraKey, label) : sameCamera(user, cameraKey)) {
    const fits = zonesOf(camera).filter(item => sameShape(item.aspect, aspect)).sort((a, b) => b.savedAt - a.savedAt)[0];
    if (fits) return fits;
  }
  return undefined;
}
export function saveCameraZones(user: SetupUser, cameraKey: string, { aspect, label, record }: { aspect: number | null; label?: string; record: unknown }) {
  writeCamera(user, cameraKey, camera => {
    const others = zonesOf(camera).filter(item => !sameShape(item.aspect, aspect));
    // Later than every other shape, also when the clock did not move.
    const savedAt = Math.max(Date.now(), ...others.map(item => item.savedAt + 1));
    return { ...camera, ...(label ? { label } : {}), zones: [{ aspect, savedAt, record }, ...others].slice(0, MAX_SHAPES) };
  });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  // Another tab of the same player.
  const storage = (event: StorageEvent) => { if (event.key === null || event.key.startsWith("dd-")) listener(); };
  window.addEventListener("storage", storage);
  return () => { listeners.delete(listener); window.removeEventListener("storage", storage); };
}
export const subscribeDuelcamSetup = subscribe;
const EMPTY: DuelcamSetup = { camera: null, cameras: {}, autoDetect: false, playsWithoutZones: false, duelcamSetupCompleted: false };

/** The saved setup of this player, live, with its actions. */
export function useDuelcamSetup(user: SetupUser) {
  const setup = useSyncExternalStore(subscribe, () => readDuelcamSetup(user), () => EMPTY);
  return useMemo(() => ({
    setup,
    update: (patch: DuelcamSetupPatch) => updateDuelcamSetup(user, patch),
    complete: (options?: { withoutZones?: boolean }) => markDuelcamSetupCompleted(user, options),
    reset: () => resetDuelcamSetup(user),
  }), [setup, user]);
}
