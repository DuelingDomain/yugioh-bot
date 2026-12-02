import { RemoteReplayScreen } from "@/components/remote/ui/replay";

export const dynamic = "force-dynamic";

/** The website's replay screen inside the Activity. */
export default async function ActivityRemoteReplayPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <RemoteReplayScreen slug={slug} />;
}
