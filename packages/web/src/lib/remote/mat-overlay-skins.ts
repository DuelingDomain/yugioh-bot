import { useSyncExternalStore } from "react";

/**
 * Browser-local presentation preferences for the playmat overlay: skin and opacity.
 * Never sent to a server. A skin with `state: "locked"` is listed but only the site owner can select it: the
 * room answer says who that is (`setMatOverlayOwner`). For everybody else a saved locked skin shows the default.
 */
export type MatOverlaySkinId = "solid-vision" | "shadow-tablet" | "millennium-filigree"
  | "ion-drift" | "orbital-tide" | "razor-wing" | "river-crown" | "thorn-eclipse" | "sprout-trail" | "frost-paws";

export interface MatOverlaySkin {
  id: MatOverlaySkinId;
  label: string;
  note: string;
  state: "available" | "locked";
}

export const MAT_OVERLAY_SKINS: readonly MatOverlaySkin[] = [
  { id: "solid-vision", label: "Solid Vision HUD", note: "Holographic corner reticles and EMZ chevrons", state: "available" },
  { id: "shadow-tablet", label: "Shadow Tablet", note: "Obsidian-amethyst frames with antique gold ticks · future reward", state: "locked" },
  { id: "millennium-filigree", label: "Millennium Filigree", note: "Brushed gold hairlines and lapis EMZ geometry · future reward", state: "locked" },
  { id: "ion-drift", label: "Ion Drift", note: "Offset lanes and clipped speed marks · future reward", state: "locked" },
  { id: "orbital-tide", label: "Orbital Tide", note: "Broken orbital arcs with small satellites · future reward", state: "locked" },
  { id: "razor-wing", label: "Razor Wing", note: "Hinged steel trays and a hot orange blade · future reward", state: "locked" },
  { id: "river-crown", label: "River Crown", note: "Turquoise lotus fans and sun disks · future reward", state: "locked" },
  { id: "thorn-eclipse", label: "Thorn Eclipse", note: "Crescent seals and curling crimson thorns · future reward", state: "locked" },
  { id: "sprout-trail", label: "Sprout Trail", note: "Element badges, tall grass and stitched borders · future reward", state: "locked" },
  { id: "frost-paws", label: "Frost Paws", note: "Snow-cat ears, whiskers and paw prints · future reward", state: "locked" },
];

export const DEFAULT_MAT_OVERLAY_SKIN: MatOverlaySkinId = "solid-vision";

export const MAT_OVERLAY_SKIN_KEY = "dd-mat-overlay-skin:v1";
export const MAT_OVERLAY_OPACITY_KEY = "dd-mat-overlay-opacity:v1";

export const MAT_OVERLAY_OPACITY_MIN = 0.3;
export const MAT_OVERLAY_OPACITY_MAX = 1.0;
export const DEFAULT_MAT_OVERLAY_OPACITY = 0.85;

export function isMatOverlaySkin(value: unknown): value is MatOverlaySkinId {
  return typeof value === "string" && MAT_OVERLAY_SKINS.some((skin) => skin.id === value);
}

export function isMatOverlaySkinAvailable(id: MatOverlaySkinId, owner = false): boolean {
  return owner || MAT_OVERLAY_SKINS.find((skin) => skin.id === id)?.state === "available";
}

/** A value that is unknown, or locked for this viewer, falls back to the default. */
export function normalizeMatOverlaySkin(value: unknown, owner = false): MatOverlaySkinId {
  return isMatOverlaySkin(value) && isMatOverlaySkinAvailable(value, owner) ? value : DEFAULT_MAT_OVERLAY_SKIN;
}

export function clampMatOverlayOpacity(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MAT_OVERLAY_OPACITY;
  const clamped = Math.min(MAT_OVERLAY_OPACITY_MAX, Math.max(MAT_OVERLAY_OPACITY_MIN, value));
  return Math.round(clamped * 100) / 100;
}

/**
 * One cached value per key for the whole page, so the Settings control and the overlay agree at once.
 * The server snapshot stays at the default for hydration; the first client read follows the saved value.
 */
function createPref<T>(key: string, fallback: T, normalize: (value: unknown) => T) {
  let current = fallback;
  let loaded = false;
  // True when the last write failed: the cache then holds the only copy of the viewer's choice.
  let unsaved = false;
  const listeners = new Set<() => void>();

  function load(): T {
    try {
      const raw = window.localStorage.getItem(key);
      return raw == null ? fallback : normalize(JSON.parse(raw));
    } catch { return fallback; }
  }

  function get(): T {
    if (!loaded && typeof window !== "undefined") {
      loaded = true;
      current = load();
    }
    return current;
  }

  function emit(): void {
    for (const listener of listeners) listener();
  }

  // A `null` key means that another tab cleared all of storage.
  function onStorage(event: StorageEvent): void {
    if (event.key !== null && event.key !== key) return;
    current = load();
    loaded = true;
    unsaved = false;
    emit();
  }

  function subscribe(listener: () => void): () => void {
    if (listeners.size === 0) {
      window.addEventListener("storage", onStorage);
      // Another tab can write while nothing listens here, so read storage again.
      if (!unsaved) loaded = false;
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) window.removeEventListener("storage", onStorage);
    };
  }

  function set(value: unknown): void {
    current = normalize(value);
    loaded = true;
    try {
      window.localStorage.setItem(key, JSON.stringify(current));
      unsaved = false;
    } catch {
      // The preference still works for this tab when storage is unavailable.
      unsaved = true;
    }
    emit();
  }

  function reset(): void {
    current = fallback;
    loaded = false;
    unsaved = false;
  }

  function usePref(): T {
    return useSyncExternalStore(subscribe, get, () => fallback);
  }

  return { get, set, reset, usePref };
}

// The cache keeps any known skin: the owner flag arrives after the first read, so the lock applies where the skin is used.
// null: the viewer never chose a style.
const skinPref = createPref<MatOverlaySkinId | null>(MAT_OVERLAY_SKIN_KEY, null, value => value === null ? null : normalizeMatOverlaySkin(value, true));
const opacityPref = createPref<number>(MAT_OVERLAY_OPACITY_KEY, DEFAULT_MAT_OVERLAY_OPACITY, clampMatOverlayOpacity);

let owner = false;
const ownerListeners = new Set<() => void>();
const subscribeOwner = (listener: () => void) => { ownerListeners.add(listener); return () => { ownerListeners.delete(listener); }; };

/** Set when the server says the viewer is the site owner (the same answer that shows the card reader choice). Never saved. */
export function setMatOverlayOwner(allowed: boolean): void {
  if (owner === allowed) return;
  owner = allowed;
  for (const listener of ownerListeners) listener();
}

/**
 * The owner rule for the locked skins, from the room answer. `refused`: the last read of the table failed for good
 * (signed out, or another account now), so the room still on screen says nothing about who looks at it.
 */
export function matOverlayOwnerOf(room: { devClip?: boolean; isDeveloper?: boolean; skinOwner?: boolean } | null | undefined, refused: boolean): boolean {
  return !refused && !!room && (room.devClip === true || room.isDeveloper === true || room.skinOwner === true);
}

export function useMatOverlayOwner(): boolean {
  return useSyncExternalStore(subscribeOwner, () => owner, () => false);
}

/** The skin to draw: the saved one, or the default while it is locked for this viewer. */
export function useMatOverlaySkin(): MatOverlaySkinId {
  const saved = skinPref.usePref(), unlocked = useMatOverlayOwner();
  return saved && isMatOverlaySkinAvailable(saved, unlocked) ? saved : DEFAULT_MAT_OVERLAY_SKIN;
}

/** Outside the Activity the skinned overlay draws only when the owner chose a style, Solid Vision too. Everyone else keeps the plain grid. */
export function useMatOverlayChosen(): boolean {
  const saved = skinPref.usePref(), unlocked = useMatOverlayOwner();
  return unlocked && saved !== null;
}

export function setMatOverlaySkin(value: MatOverlaySkinId): void {
  skinPref.set(normalizeMatOverlaySkin(value, owner));
}

export function useMatOverlayOpacity(): number {
  return opacityPref.usePref();
}

export function setMatOverlayOpacity(value: number): void {
  // The owner who moves the slider chose the shown style: the website then draws it, with this opacity.
  if (owner && skinPref.get() === null) skinPref.set(DEFAULT_MAT_OVERLAY_SKIN);
  opacityPref.set(value);
}

/** Drops the cached values so the next read comes from storage. Storage itself is not changed. */
export function resetMatOverlayPrefsForTest(): void {
  skinPref.reset();
  setMatOverlayOwner(false);
  opacityPref.reset();
}
