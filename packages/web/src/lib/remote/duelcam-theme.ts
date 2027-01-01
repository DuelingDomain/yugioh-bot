/**
 * DuelCam colour themes. One theme applies to every DuelCam screen through `html[data-duelcam-theme]`; the default
 * theme sets no attribute at all. The token values are in components/remote/ui/duelcam-themes.css.
 * The five new themes are locked: only the site owner (the server's flag in the room answer) can choose them.
 * Each viewer's choice is saved per player in this browser, and only changes what that viewer sees.
 */
export const DUELCAM_THEMES = [
  { id: "default", name: "Default", swatch: ["#0e1729", "#6d52f5", "#e8b94f", "#eceaf4"] },
  { id: "sun", name: "Sun Court", swatch: ["#2c1018", "#ffb358", "#8debff", "#fff1de"] },
  { id: "veil", name: "Veil Chamber", swatch: ["#231235", "#66efd5", "#ffd167", "#f9f0ff"] },
  { id: "reef", name: "Reef Signal", swatch: ["#062b2d", "#ffab83", "#ffe471", "#edffff"] },
  { id: "print", name: "Print Club", swatch: ["#fffaf0", "#283bb9", "#893675", "#211f26"] },
  { id: "hours", name: "After Hours", swatch: ["#1c1c20", "#ff93d0", "#d8ff65", "#ffffff"] },
] as const;
export type DuelcamThemeId = (typeof DUELCAM_THEMES)[number]["id"];

export const DUELCAM_THEME_ATTR = "data-duelcam-theme";
export const duelcamThemeKey = (userId: number) => `dd-duelcam-theme:v1:${userId}`;

export type DuelcamThemeState = { theme: DuelcamThemeId; unlocked: boolean };
const LOCKED: DuelcamThemeState = { theme: "default", unlocked: false };
const isThemeId = (value: unknown): value is DuelcamThemeId => DUELCAM_THEMES.some(item => item.id === value);

/**
 * What a room answer says about the owner: true (owner), false (the server says no) or null (it cannot tell: the
 * viewer has no seat, so the server sends no owner flag for an owner either).
 */
export function duelcamOwnerAnswer(room: { devClip?: boolean; isDeveloper?: boolean; mySeat?: number; spectator?: boolean }): boolean | null {
  if (room.devClip === true || room.isDeveloper === true) return true;
  return room.mySeat !== undefined && room.mySeat >= 0 && !room.spectator ? false : null;
}

/** The theme the viewer sees: the saved choice only while the themes are unlocked for this player. */
export const shownDuelcamTheme = (state: DuelcamThemeState): DuelcamThemeId => state.unlocked ? state.theme : "default";

const listeners = new Set<() => void>();
const cache = new Map<number, { raw: string | null; state: DuelcamThemeState }>();
export function subscribeDuelcamTheme(listener: () => void) {
  listeners.add(listener);
  const storage = (event: StorageEvent) => { if (!event.key || event.key.startsWith("dd-duelcam-theme:")) listener(); };
  if (typeof window !== "undefined") window.addEventListener("storage", storage);
  return () => { listeners.delete(listener); if (typeof window !== "undefined") window.removeEventListener("storage", storage); };
}

/** The saved state of one player. The same object until the stored value changes (useSyncExternalStore). */
export function readDuelcamTheme(userId: number): DuelcamThemeState {
  let raw: string | null = null;
  try { raw = localStorage.getItem(duelcamThemeKey(userId)); }
  catch { return cache.get(userId)?.state ?? LOCKED; }
  const known = cache.get(userId);
  if (known && known.raw === raw) return known.state;
  let state = LOCKED;
  try {
    const value = JSON.parse(raw ?? "null") as Partial<DuelcamThemeState> | null;
    if (value) state = { theme: isThemeId(value.theme) ? value.theme : "default", unlocked: value.unlocked === true };
  } catch { /* a damaged value reads as the default theme */ }
  cache.set(userId, { raw, state });
  return state;
}

function write(userId: number, state: DuelcamThemeState) {
  let raw: string | null = JSON.stringify(state);
  try { localStorage.setItem(duelcamThemeKey(userId), raw); }
  catch { raw = null; /* storage blocked: the choice lasts for this visit */ }
  cache.set(userId, { raw, state });
  listeners.forEach(listener => listener());
}

/** Applies the server's answer for this player. A "no" locks the themes again; "cannot tell" changes nothing. */
export function reportDuelcamOwner(userId: number, owner: boolean | null) {
  if (owner === null) return;
  const state = readDuelcamTheme(userId);
  if (state.unlocked !== owner) write(userId, { ...state, unlocked: owner });
}

export function chooseDuelcamTheme(userId: number, theme: DuelcamThemeId) {
  const state = readDuelcamTheme(userId);
  if (state.unlocked) write(userId, { ...state, theme });
}

/** Runs while the page HTML is read, so a reload does not show the default colours first. */
export const duelcamThemeBootScript = (userId: number) =>
  `try{var v=JSON.parse(localStorage.getItem(${JSON.stringify(duelcamThemeKey(Math.trunc(userId)))})||"null");` +
  `if(v&&v.unlocked&&/^(${DUELCAM_THEMES.slice(1).map(item => item.id).join("|")})$/.test(v.theme))` +
  `document.documentElement.setAttribute("${DUELCAM_THEME_ATTR}",v.theme)}catch(e){}`;

let holders = 0;
/** Puts the theme on <html> for one DuelCam screen. The returned function takes it off again when no screen is left. */
export function holdDuelcamThemeAttribute(theme: DuelcamThemeId) {
  holders++;
  const root = document.documentElement;
  if (theme === "default") root.removeAttribute(DUELCAM_THEME_ATTR);
  else root.setAttribute(DUELCAM_THEME_ATTR, theme);
  return () => { if (--holders === 0) root.removeAttribute(DUELCAM_THEME_ATTR); };
}

/*
 * The camera window (another browser or a phone) has no saved choice. The link that opens it names the theme
 * (`&theme=`), and it shows only when the server says that the seat's player may use themes.
 */
const CAMERA_KEY = "dd-duelcam-camera-theme";
export const duelcamThemeLinkPart = (theme: DuelcamThemeId) => theme === "default" ? "" : `&theme=${theme}`;

/** Reads the theme of a camera link before the page removes the pairing part of the URL. A reload keeps it. */
export function rememberCameraTheme() {
  try {
    const hash = new URLSearchParams(location.hash.slice(1)), query = new URLSearchParams(location.search);
    const theme = hash.get("theme") ?? query.get("theme");
    if (isThemeId(theme)) sessionStorage.setItem(CAMERA_KEY, theme);
    else if (hash.has("pair") || query.has("pair")) sessionStorage.removeItem(CAMERA_KEY);
  } catch { /* no storage: the default theme */ }
}

/** Applies the link's theme on the camera page. `entitled` is the server's answer for the seat's player. */
export function applyCameraTheme(entitled: unknown) {
  try {
    const theme = sessionStorage.getItem(CAMERA_KEY);
    if (!isThemeId(theme) || theme === "default") return;
    if (entitled === true) document.documentElement.setAttribute(DUELCAM_THEME_ATTR, theme);
    else document.documentElement.removeAttribute(DUELCAM_THEME_ATTR);
  } catch { /* no page or no storage: nothing to colour */ }
}
