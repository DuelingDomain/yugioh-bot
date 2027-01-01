/** A webcam that is plugged in or removed during a table: follow the camera list, open a camera with fallbacks, and say why it failed. */
import { FIELD_CAMERA_CONSTRAINTS } from "@/components/remote/ui/camera-choice";

export const NO_CAMERA_MESSAGE = "No webcam found. Plug in a webcam, then turn the camera on again.";
export const CAMERA_UNPLUGGED_MESSAGE = "The camera was unplugged or stopped. Plug it in, then turn the camera on again.";
export const TABLE_VIDEO_DOWN_MESSAGE = "Could not reach table video. Wait a moment, then try again.";

const errorName = (error: unknown) => error && typeof error === "object" && "name" in error ? String(error.name) : "";

/** The player or the browser refused the camera: another try with other settings cannot help. */
export const cameraBlocked = (error: unknown) => ["NotAllowedError", "PermissionDeniedError", "SecurityError"].includes(errorName(error));

/** A plain sentence for a camera error. Other errors keep their own message. */
export function cameraErrorMessage(error: unknown): string {
  if (cameraBlocked(error)) return "The browser blocked the camera. Allow it for this site in the address bar, then try again.";
  switch (errorName(error)) {
    case "NotFoundError": case "DevicesNotFoundError": return NO_CAMERA_MESSAGE;
    case "NotReadableError": case "TrackStartError": case "AbortError": return "The camera did not start. Close other apps or tabs that use it, or plug it in again.";
    case "OverconstrainedError": case "ConstraintNotSatisfiedError": return "This camera is not available. Pick another camera, or plug it in again.";
  }
  return error instanceof Error && error.message ? error.message : "Camera unavailable";
}

export async function listCameras(): Promise<MediaDeviceInfo[]> {
  return (await navigator.mediaDevices?.enumerateDevices?.() ?? []).filter(device => device.kind === "videoinput");
}

/** Calls `onChange` with the cameras after each plug or unplug. Returns the cleanup. Does nothing without `mediaDevices` (server, insecure page, old browser). */
export function watchCameras(onChange: (cameras: MediaDeviceInfo[]) => void): () => void {
  const media = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
  if (!media?.addEventListener) return () => undefined;
  let stopped = false, latest = 0;
  const changed = () => {
    const call = ++latest;
    // One plug can fire several events: only the newest list counts.
    void listCameras().then(cameras => { if (!stopped && call === latest) onChange(cameras); }).catch(() => undefined);
  };
  media.addEventListener("devicechange", changed);
  return () => { stopped = true; media.removeEventListener("devicechange", changed); };
}

/** The asked camera; if it is gone or fails, the default camera; if that fails at the field size, any picture the webcam gives. */
export async function openCamera(deviceId: string, cancelled: () => boolean = () => false): Promise<MediaStream> {
  const open = (video: MediaTrackConstraints | true) => navigator.mediaDevices.getUserMedia({ video, audio: false });
  const otherwise = (next: () => Promise<MediaStream>) => (error: unknown) => { if (cameraBlocked(error) || cancelled()) throw error; return next(); };
  const byDefault = () => open(FIELD_CAMERA_CONSTRAINTS).catch(otherwise(() => open(true)));
  return deviceId ? open({ deviceId: { exact: deviceId }, ...FIELD_CAMERA_CONSTRAINTS }).catch(otherwise(byDefault)) : byDefault();
}
