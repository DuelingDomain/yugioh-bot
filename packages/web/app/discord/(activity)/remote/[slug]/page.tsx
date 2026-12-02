import { RemoteTableScreen } from "@/components/remote/ui/table";

export const dynamic = "force-dynamic";

/**
 * The website's table screen, unchanged, inside the Activity. No tournament panel (tournaments stay on the website), no
 * admin watch (admin APIs never take the Activity session) and no Hybrid reader (the iframe is not cross-origin isolated).
 */
export default async function ActivityRemoteTablePage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <RemoteTableScreen slug={slug} hybridEnabled={false} />;
}
