import { ActivityTable } from "@/components/activity/activity-table";

export const dynamic = "force-dynamic";

/**
 * The website's table screen inside the Activity, with the Activity's Invite, More menu and voice-channel lobby settings.
 * No tournament panel (tournaments stay on the website), no admin watch (admin APIs never take the Activity session) and no
 * Hybrid reader (the iframe is not cross-origin isolated).
 */
export default async function ActivityRemoteTablePage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <ActivityTable slug={slug} />;
}
