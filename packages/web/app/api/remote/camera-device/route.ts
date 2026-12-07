import { remoteBody, remoteDuelsEnabled, remoteError, remoteJson } from "@/lib/remote-duels";
import { remoteAssert } from "@yugidraft/shared/remote";
import { cameraDevicesEnabled, claimCameraDevice, followCameraPair, forgetCameraDevice, limitCameraDeviceAttempts, rememberCameraDevice, startCameraDevice, stopCameraPair } from "@/lib/remote/phone-server";
export const runtime = "nodejs";
/**
 * The webcam companion (no session; proxy.ts lets only this POST through). `remember` turns a live desktop pair into a
 * credential, `claim` asks for a camera link to the user's seated Activity table (`live`: the device token of the camera shown
 * now, so the companion can follow the player to another table), `start` clears a Stop and claims, `forget`
 * revokes the credential, `stop` (device token of the live pair) stops the camera and stores "off". `follow` (`live` only, no
 * credential) asks for a link to the table where the live camera's player is now.
 * 404 unless DISCORD_ACTIVITY_ENABLED=1 and REMOTE_DUELS=1. A per-IP ceiling applies.
 */
export async function POST(request: Request) {
  if (!remoteDuelsEnabled() || !cameraDevicesEnabled()) return remoteJson({ error: "Not found" }, 404);
  try {
    limitCameraDeviceAttempts(request);
    const body = await remoteBody(request, ["action", "credential", "device", "label", "live"]);
    if (body.action === "remember") return remoteJson(await rememberCameraDevice(body.device, body.label), 201);
    if (body.action === "claim") return remoteJson(await claimCameraDevice(body.credential, body.live));
    if (body.action === "follow") return remoteJson(await followCameraPair(body.live));
    if (body.action === "start") return remoteJson(await startCameraDevice(body.credential));
    if (body.action === "stop") { await stopCameraPair(body.device); return remoteJson({ ok: true }); }
    remoteAssert(body.action === "forget", "Unknown action");
    await forgetCameraDevice(body.credential);
    return remoteJson({ ok: true });
  } catch (e) { return remoteError(e); }
}
