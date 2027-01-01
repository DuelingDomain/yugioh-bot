"use client";

import { createContext, useContext, useLayoutEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import {
  DUELCAM_THEMES, chooseDuelcamTheme, duelcamThemeOwner, holdDuelcamThemeAttribute, readDuelcamTheme,
  setDuelcamThemeOwner, shownDuelcamTheme, subscribeDuelcamTheme, type DuelcamThemeId,
} from "@/lib/remote/duelcam-theme";
import { Icon } from "./icons";
import s from "./duelcam-theme.module.css";
import "./duelcam-themes.css";

const Viewer = createContext<{ userId: number; owner: boolean } | null>(null);

/** The saved theme and whether the viewer may use it now: a table's room answer, or `viewer.owner` from the server page. */
function useViewerTheme(viewer: { userId: number; owner: boolean } | null) {
  const saved = useSyncExternalStore(subscribeDuelcamTheme, (): DuelcamThemeId => viewer ? readDuelcamTheme(viewer.userId) : "default", (): DuelcamThemeId => "default");
  const answered = useSyncExternalStore(subscribeDuelcamTheme, duelcamThemeOwner, () => false);
  const allowed = !!viewer && (viewer.owner || answered);
  return { allowed, shown: shownDuelcamTheme(saved, allowed) };
}

/**
 * Wraps a DuelCam screen: the viewer's saved theme colours the whole document while the screen is open and the server
 * allows it. `owner` is for a screen with no room answer (the replay page).
 */
export function DuelcamThemeScope({ userId, owner = false, children }: { userId: number; owner?: boolean; children: ReactNode }) {
  const { shown } = useViewerTheme({ userId, owner });
  useLayoutEffect(() => holdDuelcamThemeAttribute(shown), [shown]);
  return <Viewer.Provider value={useMemo(() => ({ userId, owner }), [userId, owner])}>{children}</Viewer.Provider>;
}

/** The table screen passes the current owner answer here. It ends with the screen. */
export function useDuelcamThemeAccess(owner: boolean) {
  useLayoutEffect(() => { setDuelcamThemeOwner(owner); return () => setDuelcamThemeOwner(false); }, [owner]);
}

/** The viewer's current theme id, for a link that opens another window (the camera page). */
export function useShownDuelcamTheme() {
  return useViewerTheme(useContext(Viewer)).shown;
}

/** The theme swatches in Settings. Nothing shows outside a DuelCam theme scope. */
export function DuelcamThemePicker() {
  const viewer = useContext(Viewer);
  const { allowed, shown } = useViewerTheme(viewer);
  if (!viewer) return null;
  return <div className={s.picker} data-row="" data-testid="duelcam-theme-picker">
    <p className={s.label}>Colour theme<small>{allowed ? "Only your screen changes." : "New themes are coming soon."}</small></p>
    <div className={s.grid} role="radiogroup" aria-label="Colour theme">
      {DUELCAM_THEMES.map(theme => {
        const locked = !allowed && theme.id !== "default";
        return <button key={theme.id} type="button" role="radio" aria-checked={shown === theme.id} className={s.swatch}
          disabled={locked} aria-label={locked ? `${theme.name}, coming soon` : theme.name} title={locked ? "Coming soon" : theme.name}
          data-testid={`duelcam-theme-${theme.id}`} data-locked={locked ? "" : undefined} onClick={() => chooseDuelcamTheme(viewer.userId, theme.id)}>
          <span className={s.dots} aria-hidden="true">{theme.swatch.map(color => <i key={color} style={{ background: color }} />)}</span>
          <span className={s.name}>{theme.name}</span>
          {locked ? <Icon name="lock" className={s.lock} /> : null}
        </button>;
      })}
    </div>
  </div>;
}
