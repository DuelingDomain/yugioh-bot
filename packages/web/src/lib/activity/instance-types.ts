import type { RemoteVisibility } from "@yugidraft/shared/remote";

/** POST /api/discord/instance: the live table of one voice-channel Activity, and where the asking person sits. */
export type ActivityInstanceTable = {
  slug: string; status: "lobby" | "active"; seatCount: number; seatsTaken: number; visibility: RemoteVisibility;
  mySeat: number | null; hostedByMe: boolean; formatId: string | null;
};
/** The person's running duel at another table, for the launch pad's "Return to your table". */
export type ActivityElsewhere = { slug: string; status: "active" };
/** POST /api/discord/instance answer. `away`: seated players of a running duel who left DuelCam (their seat waits). */
export type ActivityInstanceAnswer = { table: ActivityInstanceTable | null; away: string[]; elsewhere: ActivityElsewhere | null; created?: boolean; seated?: boolean };
