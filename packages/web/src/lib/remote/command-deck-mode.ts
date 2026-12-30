"use client";

import { useSyncExternalStore } from "react";

export const COMMAND_DECK_UI_KEY = "dd-duelcam-ui";
export const VIRTUAL_FIELD_KEY = "dd-duelcam-virtual-field";

const listeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (typeof window === "undefined") return () => { listeners.delete(listener); };
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === COMMAND_DECK_UI_KEY || event.key === VIRTUAL_FIELD_KEY) listener();
  };
  const onPop = () => listener();
  window.addEventListener("storage", onStorage);
  window.addEventListener("popstate", onPop);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("popstate", onPop);
  };
}

function queryParam(name: string): string | null {
  if (typeof window === "undefined") return null;
  try { return new URLSearchParams(window.location.search).get(name); } catch { return null; }
}

function storageItem(key: string): string | null {
  if (typeof window === "undefined") return null;
  try { return window.localStorage.getItem(key); } catch { return null; }
}

/**
 * Presentation gate for DuelCam Command Deck:
 * - Active by default when `activityUi === true` UNLESS `?ui=classic` or `localStorage["dd-duelcam-ui"] === "classic"` is set.
 * - Website (`activityUi === false`) stays Classic UNLESS `?ui=command-deck` is explicitly set.
 */
export function isCommandDeckEnabled(activityUi: boolean): boolean {
  const param = queryParam("ui");
  if (param === "classic") return false;
  if (param === "command-deck") return true;
  if (!activityUi) return false;
  return storageItem(COMMAND_DECK_UI_KEY) !== "classic";
}

export function useCommandDeckMode(activityUi: boolean): boolean {
  return useSyncExternalStore(
    subscribe,
    () => isCommandDeckEnabled(activityUi),
    () => activityUi,
  );
}

/**
 * Opt-in gate for docking the existing horizontal HoloField underneath the camera stage in DuelCam.
 * Disabled by default; enabled when `?field=1` or `localStorage["dd-duelcam-virtual-field"] === "1"`.
 */
export function isUnderneathFieldEnabled(): boolean {
  const param = queryParam("field");
  if (param === "1") return true;
  if (param === "0") return false;
  return storageItem(VIRTUAL_FIELD_KEY) === "1";
}

export function useUnderneathFieldEnabled(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => isUnderneathFieldEnabled(),
    () => false,
  );
}

/** Programmatically toggle stored preferences (useful in tests and settings). */
export function setCommandDeckUiPref(mode: "command-deck" | "classic" | null) {
  try {
    if (mode === null) window.localStorage.removeItem(COMMAND_DECK_UI_KEY);
    else window.localStorage.setItem(COMMAND_DECK_UI_KEY, mode);
  } catch { /* storage blocked */ }
  notify();
}

export function setUnderneathFieldPref(enabled: boolean) {
  try {
    if (enabled) window.localStorage.setItem(VIRTUAL_FIELD_KEY, "1");
    else window.localStorage.removeItem(VIRTUAL_FIELD_KEY);
  } catch { /* storage blocked */ }
  notify();
}
