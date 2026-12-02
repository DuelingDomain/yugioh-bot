import type { Metadata } from "next";
import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { isDiscordActivityEnabled } from "@/lib/discord-activity-token";
import { remoteDuelsEnabled } from "@/lib/remote-duels";
import { activityLivekitHost, activityPublicOrigin } from "@/lib/activity/server-config";
import { ActivityShell } from "@/components/activity/activity-shell";
import "@/components/activity/activity-frame.css";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "DuelCam | Dueling Domain", robots: { index: false, follow: false }, referrer: "no-referrer" };

/**
 * DuelCam Discord Activity pages (/discord, /discord/remote, /discord/remote/[slug], .../replay). The server cannot see the
 * Activity session on a page load (the Bearer is in memory, sent only on API calls), so every page is the client shell
 * plus the shared Remote Duels UI. 404 unless DISCORD_ACTIVITY_ENABLED=1 and REMOTE_DUELS=1.
 */
export default async function ActivityLayout({ children }: { children: ReactNode }) {
  if (!isDiscordActivityEnabled() || !remoteDuelsEnabled()) notFound();
  return <ActivityShell clientId={process.env.DISCORD_ACTIVITY_CLIENT_ID!.trim()} livekitHost={activityLivekitHost()} publicOrigin={await activityPublicOrigin()}>{children}</ActivityShell>;
}
