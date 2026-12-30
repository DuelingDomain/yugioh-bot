"use client";

import { useSyncExternalStore } from "react";

export const COMMAND_DECK_UI_KEY = "dd-duelcam-ui";

const listeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (typeof window === "undefined") return () => { listeners.delete(listener); };
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === COMMAND_DECK_UI_KEY) listener();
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

/** Programmatically toggle stored preferences (useful in tests and settings). */
export function setCommandDeckUiPref(mode: "command-deck" | "classic" | null) {
  try {
    if (mode === null) window.localStorage.removeItem(COMMAND_DECK_UI_KEY);
    else window.localStorage.setItem(COMMAND_DECK_UI_KEY, mode);
  } catch { /* storage blocked */ }
  notify();
}
