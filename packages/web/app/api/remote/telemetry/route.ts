import { recordProductEvent } from "@yugidraft/shared/analytics";
import { getDb } from "@/lib/db";
import { remoteBody, remoteError, remoteJson, requireRemoteActor } from "@/lib/remote-duels";

export const runtime = "nodejs";

const ALLOWED_FEATURES = new Set(["autodetect_on", "pip_mode", "webcam_companion", "phone_companion"] as const);
type RemoteFeature = "autodetect_on" | "pip_mode" | "webcam_companion" | "phone_companion";

/** Lightweight, privacy-safe feature telemetry for DuelCam / Remote Duels (closed enum, no PII). */
export async function POST(request: Request) {
  const actor = await requireRemoteActor();
  if (!actor.ok) return actor.response;
  try {
    const body = await remoteBody(request, ["feature"]);
    if (typeof body.feature !== "string" || !ALLOWED_FEATURES.has(body.feature as RemoteFeature)) {
      return remoteJson({ error: "Invalid feature" }, 400);
    }
    recordProductEvent(getDb(), "remote_feature_used", actor.userId, {
      source: actor.source === "discord_activity" ? "discord_activity" : "web",
      feature: body.feature as RemoteFeature,
    });
    return new Response(null, { status: 204, headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return remoteError(error);
  }
}
