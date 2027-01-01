"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useSyncExternalStore, type ReactNode } from "react";
import {
  DUELCAM_THEMES, chooseDuelcamTheme, duelcamOwnerAnswer, duelcamThemeBootScript, holdDuelcamThemeAttribute,
  readDuelcamTheme, reportDuelcamOwner, shownDuelcamTheme, subscribeDuelcamTheme, type DuelcamThemeState,
} from "@/lib/remote/duelcam-theme";
import { Icon } from "./icons";
import s from "./duelcam-theme.module.css";
import "./duelcam-themes.css";

const Viewer = createContext<number | null>(null);
const LOCKED: DuelcamThemeState = { theme: "default", unlocked: false };
function useViewerTheme(userId: number | null) {
  return useSyncExternalStore(subscribeDuelcamTheme, () => userId === null ? LOCKED : readDuelcamTheme(userId), () => LOCKED);
}

/** Wraps a DuelCam screen: the signed-in viewer's saved theme colours the whole document while the screen is open. */
export function DuelcamThemeScope({ userId, children }: { userId: number; children: ReactNode }) {
  const theme = shownDuelcamTheme(useViewerTheme(userId));
  useLayoutEffect(() => {
    // The first client render still has the server's empty state: read the saved one, so the boot colours stay.
    return holdDuelcamThemeAttribute(shownDuelcamTheme(readDuelcamTheme(userId)));
  }, [userId, theme]);
  return <Viewer.Provider value={userId}>
    <script suppressHydrationWarning type={typeof window === "undefined" ? undefined : "text/plain"} dangerouslySetInnerHTML={{ __html: duelcamThemeBootScript(userId) }} />
    {children}
  </Viewer.Provider>;
}

/** The table screen passes each room answer here: the server's owner flag unlocks the themes, or locks them again. A refused read locks them too. */
export function useDuelcamThemeAccess(room: Parameters<typeof duelcamOwnerAnswer>[0] | undefined, refused = false) {
  const userId = useContext(Viewer);
  const owner = refused ? false : room ? duelcamOwnerAnswer(room) : null;
  useEffect(() => { if (userId !== null) reportDuelcamOwner(userId, owner); }, [userId, owner]);
}

/** The viewer's current theme id, for a link that opens another window (the camera page). */
export function useShownDuelcamTheme() {
  return shownDuelcamTheme(useViewerTheme(useContext(Viewer)));
}

/** The theme swatches in Settings. Nothing shows outside a DuelCam theme scope. */
export function DuelcamThemePicker() {
  const userId = useContext(Viewer);
  const state = useViewerTheme(userId);
  if (userId === null) return null;
  const shown = shownDuelcamTheme(state);
  return <div className={s.picker} data-row="" data-testid="duelcam-theme-picker">
    <p className={s.label}>Colour theme<small>{state.unlocked ? "Only your screen changes." : "New themes are coming soon."}</small></p>
    <div className={s.grid} role="radiogroup" aria-label="Colour theme">
      {DUELCAM_THEMES.map(theme => {
        const locked = !state.unlocked && theme.id !== "default";
        return <button key={theme.id} type="button" role="radio" aria-checked={shown === theme.id} className={s.swatch}
          disabled={locked} aria-label={locked ? `${theme.name}, coming soon` : theme.name} title={locked ? "Coming soon" : theme.name}
          data-testid={`duelcam-theme-${theme.id}`} data-locked={locked ? "" : undefined} onClick={() => chooseDuelcamTheme(userId, theme.id)}>
          <span className={s.dots} aria-hidden="true">{theme.swatch.map(color => <i key={color} style={{ background: color }} />)}</span>
          <span className={s.name}>{theme.name}</span>
          {locked ? <Icon name="lock" className={s.lock} /> : null}
        </button>;
      })}
    </div>
  </div>;
}
