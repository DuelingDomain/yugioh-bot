import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { isDiscordActivityEnabled } from "@/lib/discord-activity-token";
import { ActivityDiagnostics } from "./activity-diagnostics";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "DuelCam | Dueling Domain", robots: { index: false, follow: false }, referrer: "no-referrer" };

/** LiveKit host for the `/livekit` URL Mapping. Only the host leaves the server, never a key. */
function livekitHost(): string | null {
  try { return process.env.LIVEKIT_URL ? new URL(process.env.LIVEKIT_URL).host : null; } catch { return null; }
}

/**
 * DuelCam Discord Activity diagnostics (PR 1 spike). Discord loads this page in its iframe. It checks the SDK, sign-in,
 * Socket.IO, external links and receive-only LiveKit video, and shows a pass/fail list. 404 unless DISCORD_ACTIVITY_ENABLED=1.
 */
export default function DiscordActivityPage() {
  if (!isDiscordActivityEnabled()) notFound();
  return <ActivityDiagnostics clientId={process.env.DISCORD_ACTIVITY_CLIENT_ID!.trim()} livekitHost={livekitHost()} />;
}
