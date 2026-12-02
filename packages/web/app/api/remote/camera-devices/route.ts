import { remoteBody, remoteError, remoteJson, requireRemoteActor } from "@/lib/remote-duels";
import { remoteAssert } from "@yugidraft/shared/remote";
import { cameraDevicesEnabled, listCameraDevices, revokeCameraDevices } from "@/lib/remote/phone-server";
export const runtime = "nodejs";
/** The signed-in player's remembered camera PCs: list them, or forget one (`id`) or all. 404 unless DISCORD_ACTIVITY_ENABLED=1. */
export async function GET() {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  if (!cameraDevicesEnabled()) return remoteJson({ error: "Not found" }, 404);
  return remoteJson({ devices: listCameraDevices(actor.userId) });
}
export async function DELETE(request: Request) {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  if (!cameraDevicesEnabled()) return remoteJson({ error: "Not found" }, 404);
  try {
    const body = request.headers.get("content-length") === "0" || !request.body ? {} : await remoteBody(request, ["id"]);
    remoteAssert(body.id === undefined || (typeof body.id === "string" && /^[a-f0-9]{32}$/.test(body.id)), "Invalid device");
    return remoteJson({ forgotten: await revokeCameraDevices(actor.userId, body.id as string | undefined) });
  } catch (e) { return remoteError(e); }
}
