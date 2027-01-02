/**
 * Compact (picture-in-picture) mode of the DuelCam Activity. When the player leaves the voice channel view, Discord shows
 * the Activity in a small popout (about 400 x 220 px); there the table page shows only the seat cameras
 * (`html[data-activity-pip]`, styles in activity-frame.css).
 *
 * Discord tells the layout with the ACTIVITY_LAYOUT_MODE_UPDATE event (no OAuth scope needed). The SDK (2.5.0) has no
 * command that reads the current mode, so until the first event, and on clients that never send it, a small viewport
 * decides. GRID (a tile in the voice channel grid) is compact only when the tile is small.
 */

/** Discord's layout modes (LayoutModeTypeObject in @discord/embedded-app-sdk 2.5.0). */
export const LAYOUT_MODE = { UNHANDLED: -1, FOCUSED: 0, PIP: 1, GRID: 2 } as const;

/**
 * The viewport fallback: both sizes must be small. A PiP popout is about 400 x 220 px. A phone with its keyboard open is
 * low but wider than 560 px in landscape and taller than 300 px in portrait, so it does not match.
 */
export const COMPACT_VIEWPORT_QUERY = "(max-width: 560px) and (max-height: 300px)";

/**
 * True when the viewport fallback may switch to compact. Never while a text field has focus on a touch screen (an open
 * keyboard shrinks the frame). On a touch screen the frame must also be clearly smaller than the screen, as a popout is.
 */
export function fallbackAllowsCompact({ matches, typing, touch, innerWidth, screenWidth }:
  { matches: boolean; typing: boolean; touch: boolean; innerWidth: number; screenWidth: number }): boolean {
  if (!matches || typing) return false;
  return !touch || innerWidth < 0.75 * screenWidth;
}

/** The table page of a live table (/discord/remote/:slug). Replays, lists and the launch pad keep their normal layout. */
export const isActivityTablePath = (path: string | null) => !!path && /^\/discord\/remote\/[A-Za-z0-9_-]{1,100}\/?$/.test(path);

/** A frame wider than this is never a popout: a PIP event then is stale (a lost FOCUSED event cannot trap the page). */
export const PIP_MAX_FRAME_WIDTH = 720;

/** True when the Activity shows its compact camera-only layout. `mode` is null before Discord sent any layout event. */
export function isCompactLayout(mode: number | null, smallViewport: boolean, frameWidth: number): boolean {
  if (mode === LAYOUT_MODE.PIP) return frameWidth <= PIP_MAX_FRAME_WIDTH;
  if (mode === LAYOUT_MODE.FOCUSED) return false;
  return smallViewport;
}

/** A camera tile as the popout selection reads it: `cam` is data-pip-cam (a seat number or "lobby"), `own` the viewer's seat. */
export type PipTile = { cam: string; own: boolean };

/**
 * Which camera tiles the popout shows. `shown` is in slot order (seat order) and `main`, when set, is the one tile that
 * fills the whole frame: the lobby preview, the only camera (solo practice), or, for a player in a 1v1, the opponent.
 * A 1v1 spectator and 3 or 4 player tables show every seat and have no main tile.
 */
export function selectPipTiles<T extends PipTile>(tiles: readonly T[]): { shown: T[]; main: T | null } {
  const lobby = tiles.find(tile => tile.cam === "lobby");
  if (lobby) return { shown: [lobby], main: lobby };
  const seats = [...tiles].sort((a, b) => Number(a.cam) - Number(b.cam));
  const others = seats.filter(tile => !tile.own);
  if (seats.length === 2 && others.length === 1) return { shown: others, main: others[0] };
  return { shown: seats, main: seats.length === 1 ? seats[0] : null };
}
