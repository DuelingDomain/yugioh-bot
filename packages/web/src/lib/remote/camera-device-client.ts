/**
 * Browser side of "Remember this PC" for the DuelCam webcam companion. The credential is for the Remote camera only:
 * it can ask for a camera link to the owner's seated Activity table and forget itself. It never signs anybody in.
 */
const KEY = "dd-camera-device";
const CAMERA_KEY = "dd-desktop-camera-id";
export type StoredDevice = { credential: string; id: string; label: string };
export type Claim = { state: "idle" } | { state: "connected" | "busy"; slug: string; earlierCamera?: "unconfirmed" } | { state: "pair"; slug: string; token: string; expiresAt: number; earlierCamera?: "unconfirmed" };

export function readDevice(): StoredDevice | null {
  try { const value = JSON.parse(localStorage.getItem(KEY) ?? "null") as StoredDevice | null; return value && typeof value.credential === "string" ? value : null; }
  catch { return null; }
}
function store(value: StoredDevice | null) {
  try { if (value) localStorage.setItem(KEY, JSON.stringify(value)); else localStorage.removeItem(KEY); } catch { /* private window: not remembered */ }
}
/** Drop this browser's remembered credential (after the server forgot it). */
export const clearDevice = () => store(null);
export const readCameraId = () => { try { return localStorage.getItem(CAMERA_KEY) ?? ""; } catch { return ""; } };
export const saveCameraId = (id: string) => { try { if (id) localStorage.setItem(CAMERA_KEY, id); } catch { /* not remembered */ } };

async function call(body: Record<string, unknown>, signal?: AbortSignal) {
  const response = await fetch("/api/remote/camera-device", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store", signal });
  const value = await response.json().catch(() => ({})) as Record<string, unknown>;
  signal?.throwIfAborted();
  if (!response.ok) throw Object.assign(new Error(typeof value.error === "string" ? value.error : "Request failed"), { status: response.status });
  return value;
}
/** A short name the player can recognise in the forget list. */
function label() {
  const ua = navigator.userAgent;
  const os = /Windows/.test(ua) ? "Windows" : /Mac OS X/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : "PC";
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  return `${browser} on ${os}`;
}
/** Proves the live desktop pair (its device token) and keeps the credential in this browser. */
export async function rememberDevice(deviceToken: string) {
  const value = await call({ action: "remember", device: deviceToken, label: label() }) as { credential: string; id: string; label: string };
  const stored = { credential: value.credential, id: value.id, label: value.label }; store(stored); return stored;
}
/** `live`: the device token of the camera shown now (see claimCameraDevice). */
export async function claimDevice(device: StoredDevice, live?: string, signal?: AbortSignal): Promise<Claim> {
  try { return await call({ action: "claim", credential: device.credential, ...(live ? { live } : {}) }, signal) as Claim; }
  catch (error) { if ((error as { status?: number }).status === 401) store(null); throw error; }
}
/** The live camera asks for the table its player is on now, without "Remember this PC" (see followCameraPair). Stores nothing. */
export async function followPair(liveToken: string, signal?: AbortSignal): Promise<Claim> { return await call({ action: "follow", live: liveToken }, signal) as Claim; }
export async function forgetDevice(device: StoredDevice) {
  store(null);
  await call({ action: "forget", credential: device.credential }).catch(() => undefined);
}
/** Stop camera from the companion: the server drops the pair and stores "off" for the seat (survives a reload). */
export async function stopPair(deviceToken: string) { await call({ action: "stop", device: deviceToken }, AbortSignal.timeout(5000)); }
/** Start camera on a remembered PC after a Stop. */
export async function startDevice(device: StoredDevice, signal?: AbortSignal): Promise<Claim> {
  try { return await call({ action: "start", credential: device.credential }, signal) as Claim; }
  catch (error) { if ((error as { status?: number }).status === 401) store(null); throw error; }
}
/** `recorded`: this camera picture could be recorded. Absent: not known. */
export type LinkPreview = { table: string; seat: number; name: string; kind: "phone" | "desktop"; trusted: boolean; duelcamThemes?: boolean; recorded?: boolean };
/** Whose seat a camera link is for, before it is used. `trusted`: this browser remembers the same player. Throws with `status`. */
export async function previewLink(slug: string, token: string, signal?: AbortSignal): Promise<LinkPreview> {
  const device = readDevice();
  const response = await fetch(`/api/remote/${encodeURIComponent(slug)}/phone/connect`, { method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", signal,
    body: JSON.stringify(device ? { preview: token, credential: device.credential } : { preview: token }) });
  const value = await response.json().catch(() => ({})) as Record<string, unknown>;
  signal?.throwIfAborted();
  if (!response.ok) throw Object.assign(new Error(typeof value.error === "string" ? value.error : "Could not read the camera link"), { status: response.status });
  return value as LinkPreview;
}
/** The phone page after its table ended: the link for the player's next table, once there is one. Throws with `status`. */
export async function followNextTable(slug: string, deviceToken: string, signal?: AbortSignal): Promise<{ state: "idle" } | { state: "pair"; slug: string; token: string }> {
  const response = await fetch(`/api/remote/${encodeURIComponent(slug)}/phone/connect`, { method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", signal, body: JSON.stringify({ follow: deviceToken }) });
  const value = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) throw Object.assign(new Error(typeof value.error === "string" ? value.error : "Could not find the next table"), { status: response.status });
  return value as { state: "idle" } | { state: "pair"; slug: string; token: string };
}
