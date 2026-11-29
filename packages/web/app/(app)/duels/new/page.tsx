import { DuelCreator } from "@/components/duel/creator";
import { REMOTE_OPEN_FORMATS } from "@yugidraft/shared/remote";
import { remoteDuelViewerId } from "@/lib/remote-duels";
import { isRemoteRecordAll, isRemoteRecordUser } from "@yugidraft/shared/access/remote-record-users";
import { duelCreatorCapabilities } from "@/lib/duel-table-capabilities";

// The deployment flag and the installed host bundle can change after the web build.
export const dynamic = "force-dynamic";

export default async function NewDuelPage({ searchParams }: { searchParams: Promise<{ challenge?: string | string[]; type?: string | string[] }> }) {
  const { challenge, type } = await searchParams;
  const viewerId = await remoteDuelViewerId();
  const remoteDuels = viewerId !== null;
  const remoteRecorded = remoteDuels && (isRemoteRecordAll() || isRemoteRecordUser(viewerId));
  return <DuelCreator focusOpponent={challenge != null} remoteDuels={remoteDuels} remoteFormats={REMOTE_OPEN_FORMATS} initialRemote={remoteDuels && type === "remote"} remoteRecorded={remoteRecorded} {...await duelCreatorCapabilities()} />;
}
