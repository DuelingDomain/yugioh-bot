import { notFound } from "next/navigation";
import { remoteDuelViewerId } from "@/lib/remote-duels";
import { DuelcamThemeScope } from "@/components/remote/ui/duelcam-theme";
import { isOwnerUser } from "@/lib/owner-access";
import { RemoteReplayScreen } from "@/components/remote/ui/replay";
export const dynamic = "force-dynamic";
export default async function RemoteReplayPage({ params }: { params: Promise<{ slug: string }> }) {
  const userId = await remoteDuelViewerId();
  if (userId === null) notFound();
  const { slug } = await params;
  return <DuelcamThemeScope userId={userId} owner={isOwnerUser(userId)}><RemoteReplayScreen slug={slug} /></DuelcamThemeScope>;
}
