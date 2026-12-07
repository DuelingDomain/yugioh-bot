import { ActivityTable } from "@/components/activity/activity-table";

export const dynamic = "force-dynamic";

/**
 * The website's table screen inside the Activity, with the Activity's Invite, More menu and voice-channel lobby settings.
 * No tournament panel (tournaments stay on the website) and no admin watch (admin APIs never take the Activity session).
 * The Hybrid reader is on unless REMOTE_HYBRID_USER_IDS limits it: the reader's files are then anonymous in the Activity, so
 * there is no per-user list here. The iframe is not cross-origin isolated, so the reader runs on one WASM thread.
 */
export default async function ActivityRemoteTablePage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <ActivityTable slug={slug} hybridEnabled={process.env.REMOTE_HYBRID_USER_IDS === undefined} />;
}
