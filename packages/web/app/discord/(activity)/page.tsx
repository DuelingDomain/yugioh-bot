import { ActivityLaunchPad } from "@/components/activity/launch-pad";

export const dynamic = "force-dynamic";

/** Where Discord opens DuelCam: straight into the table of this voice channel (see ActivityLaunchPad). */
export default function ActivityLaunchPage() {
  return <ActivityLaunchPad />;
}
