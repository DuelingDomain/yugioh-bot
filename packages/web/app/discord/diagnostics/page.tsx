import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { isDiscordActivityEnabled } from "@/lib/discord-activity-token";
import { activityLivekitHost } from "@/lib/activity/server-config";
import { ActivityDiagnostics } from "./activity-diagnostics";
import "@/components/activity/activity-frame.css";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "DuelCam | Dueling Domain", robots: { index: false, follow: false }, referrer: "no-referrer" };

/**
 * DuelCam Discord Activity diagnostics (PR 1 spike) at /discord/diagnostics; the shell links here when sign-in fails.
 * It checks the SDK, sign-in, Socket.IO, external links and receive-only LiveKit video, and shows a pass/fail list. 404 unless DISCORD_ACTIVITY_ENABLED=1.
 */
export default function DiscordActivityPage() {
  if (!isDiscordActivityEnabled()) notFound();
  return <ActivityDiagnostics clientId={process.env.DISCORD_ACTIVITY_CLIENT_ID!.trim()} livekitHost={activityLivekitHost()} />;
}
