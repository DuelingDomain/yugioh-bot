"use client";
import { useCallback, useState } from "react";
import type { RemoteRoom } from "@yugidraft/shared/remote";
import { inActivity, openOutside, publicOrigin } from "@/lib/activity/runtime";
import { useVideoHub } from "./video-hub";
import { useShownDuelcamTheme } from "./duelcam-theme";
import { duelcamThemeLinkPart } from "@/lib/remote/duelcam-theme";

/** Discord's Activity frame has no camera permission today. A runtime check, so the in-frame webcam comes back by itself if Discord ever allows it. */
export function cameraAllowedInFrame(): boolean {
  const doc = document as Document & { featurePolicy?: { allowsFeature(name: string): boolean }; permissionsPolicy?: { allowsFeature(name: string): boolean } };
  try { return (doc.permissionsPolicy ?? doc.featurePolicy)?.allowsFeature("camera") ?? false; } catch { return false; }
}
/** True in the DuelCam Activity while Discord blocks the camera: the seat's webcam runs in the browser companion. Website: false. */
export const companionCameraMode = () => typeof document !== "undefined" && inActivity() && !cameraAllowedInFrame();

/**
 * The webcam companion of my seat, for the lobby and the table settings: `open` makes a one-use 2-minute desktop link and
 * opens it outside Discord (a fragment, never sent to a server); `stop` drops the pair and stores "off", so a remembered
 * PC does not start the camera again until the player asks. `stop` answers false when the pair stayed.
 */
export function useCompanionCamera(room: RemoteRoom) {
  const hub = useVideoHub();
  const theme = useShownDuelcamTheme();
  const pair = hub.phones.find(item => item.seat === room.mySeat && item.kind === "desktop");
  const source = pair?.paired ? hub.sourceFor(room.mySeat) : null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [opened, setOpened] = useState<{ expiresAt: number } | null>(null);
  const api = `/api/remote/${room.slug}/phone`;
  const open = useCallback(async () => {
    setBusy(true); setError("");
    try {
      const response = await fetch(api, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind: "desktop" }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      openOutside(`${publicOrigin()}/duels/remote/${room.slug}/cam#pair=${encodeURIComponent(data.token)}&mode=desktop${duelcamThemeLinkPart(theme)}`);
      setOpened({ expiresAt: data.expiresAt }); await hub.refreshPhones();
    } catch (e) { setError(e instanceof Error ? e.message : "Could not open the camera page"); }
    finally { setBusy(false); }
  }, [api, room.slug, hub, theme]);
  const stop = useCallback(async function stopCamera(): Promise<boolean> {
    setBusy(true); setError("");
    try {
      if (!await hub.removeCamera(() => fetch(api, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: "off" }) }), () => void stopCamera())) return false;
      setOpened(null); await hub.refreshPhones();
      return true;
    } catch (e) { setError(e instanceof Error ? e.message : "Could not stop the camera"); return false; }
    finally { setBusy(false); }
  }, [api, hub]);
  return { pair, source, live: !!source && pair?.mode !== "scan", busy, error, opened, setOpened, open, stop };
}
