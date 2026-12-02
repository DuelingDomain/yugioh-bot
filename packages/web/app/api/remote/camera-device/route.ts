import { remoteBody, remoteDuelsEnabled, remoteError, remoteJson } from "@/lib/remote-duels";
import { remoteAssert } from "@yugidraft/shared/remote";
import { cameraDevicesEnabled, claimCameraDevice, forgetCameraDevice, rememberCameraDevice } from "@/lib/remote/phone-server";
export const runtime = "nodejs";
/**
 * The remembered camera companion (no session; proxy.ts lets only this POST through). `remember` turns a live desktop pair
 * into a credential, `claim` asks for a camera link to the user's seated DuelCam table, `forget` revokes the credential.
 * 404 unless DISCORD_ACTIVITY_ENABLED=1 and REMOTE_DUELS=1.
 */
export async function POST(request: Request) {
  if (!remoteDuelsEnabled() || !cameraDevicesEnabled()) return remoteJson({ error: "Not found" }, 404);
  try {
    const body = await remoteBody(request, ["action", "credential", "device", "label"]);
    if (body.action === "remember") return remoteJson(await rememberCameraDevice(body.device, body.label), 201);
    if (body.action === "claim") return remoteJson(await claimCameraDevice(body.credential));
    remoteAssert(body.action === "forget", "Unknown action");
    await forgetCameraDevice(body.credential);
    return remoteJson({ ok: true });
  } catch (e) { return remoteError(e); }
}
