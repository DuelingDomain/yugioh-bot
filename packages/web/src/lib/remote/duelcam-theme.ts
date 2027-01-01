/**
 * DuelCam colour themes. One theme applies to every DuelCam screen through `html[data-duelcam-theme]`; the default
 * theme sets no attribute at all. The token values are in components/remote/ui/duelcam-themes.css.
 * The five new themes are locked: only the site owner can choose them. The permission is the server's current
 * answer, kept in memory only. The browser saves the theme id alone, per player; it changes that viewer's screen only.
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

const isThemeId = (value: unknown): value is DuelcamThemeId => DUELCAM_THEMES.some(item => item.id === value);

/** The theme on screen: the saved choice only while the server says that this viewer may use themes. */
export const shownDuelcamTheme = (saved: DuelcamThemeId, allowed: boolean): DuelcamThemeId => allowed ? saved : "default";

const listeners = new Set<() => void>();
/** Choices that storage did not take: they last for this visit. */
const unsaved = new Map<number, DuelcamThemeId>();
export function subscribeDuelcamTheme(listener: () => void) {
  listeners.add(listener);
  const storage = (event: StorageEvent) => { if (!event.key || event.key.startsWith("dd-duelcam-theme:")) listener(); };
  if (typeof window !== "undefined") window.addEventListener("storage", storage);
  return () => { listeners.delete(listener); if (typeof window !== "undefined") window.removeEventListener("storage", storage); };
}

let owner = false;
export const duelcamThemeOwner = () => owner;
/** The current server answer for the table on screen (the owner rule of the overlay skins). Never saved. */
export function setDuelcamThemeOwner(value: boolean) {
  if (owner === value) return;
  owner = value;
  listeners.forEach(listener => listener());
}

/** The saved theme of one player. It gives no permission: see shownDuelcamTheme. */
export function readDuelcamTheme(userId: number): DuelcamThemeId {
  const kept = unsaved.get(userId);
  if (kept) return kept;
  try {
    const value = localStorage.getItem(duelcamThemeKey(userId));
    return isThemeId(value) ? value : "default";
  } catch { return "default"; }
}

export function chooseDuelcamTheme(userId: number, theme: DuelcamThemeId) {
  if (!owner) return;
  try { localStorage.setItem(duelcamThemeKey(userId), theme); unsaved.delete(userId); }
  catch { unsaved.set(userId, theme); }
  listeners.forEach(listener => listener());
}

const holds: { theme: DuelcamThemeId }[] = [];
function applyHeldTheme() {
  const theme = holds.find(item => item.theme !== "default")?.theme;
  if (theme) document.documentElement.setAttribute(DUELCAM_THEME_ATTR, theme);
  else document.documentElement.removeAttribute(DUELCAM_THEME_ATTR);
}
/** Puts the theme on <html> for one DuelCam screen. Screens can nest (Activity). The returned function lets it go. */
export function holdDuelcamThemeAttribute(theme: DuelcamThemeId) {
  const hold = { theme };
  holds.push(hold);
  applyHeldTheme();
  return () => { holds.splice(holds.indexOf(hold), 1); applyHeldTheme(); };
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
