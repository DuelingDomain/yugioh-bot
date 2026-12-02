import { REMOTE_OPEN_FORMATS } from "@yugidraft/shared/remote";
import { ActivityLaunchPad } from "@/components/activity/launch-pad";

export const dynamic = "force-dynamic";

/** Where Discord opens DuelCam: the table of this voice channel, or Start table / Join by code / Solo demo. */
export default function ActivityLaunchPage() {
  return <ActivityLaunchPad remoteFormats={REMOTE_OPEN_FORMATS} />;
}
