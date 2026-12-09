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
 * The viewport fallback. A PiP popout is low (about 220 px); a phone in portrait is narrow but tall, and a phone in
 * landscape is wider than 480 px, so neither matches.
 */
export const COMPACT_VIEWPORT_QUERY = "(max-height: 300px), (max-width: 480px) and (max-height: 400px)";

/** The table page of a live table (/discord/remote/:slug). Replays, lists and the launch pad keep their normal layout. */
export const isActivityTablePath = (path: string | null) => !!path && /^\/discord\/remote\/[A-Za-z0-9_-]{1,100}\/?$/.test(path);

/** True when the Activity shows its compact camera-only layout. `mode` is null before Discord sent any layout event. */
export function isCompactLayout(mode: number | null, smallViewport: boolean): boolean {
  if (mode === LAYOUT_MODE.PIP) return true;
  if (mode === LAYOUT_MODE.FOCUSED) return false;
  return smallViewport;
}
