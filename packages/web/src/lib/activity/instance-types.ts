import type { RemoteVisibility } from "@yugidraft/shared/remote";

/** POST /api/discord/instance: the live table of one voice-channel Activity, and where the asking person sits. */
export type ActivityInstanceTable = {
  slug: string; status: "lobby" | "active"; seatCount: number; seatsTaken: number; visibility: RemoteVisibility;
  mySeat: number | null; hostedByMe: boolean; formatId: string | null;
};
/** The person's running duel at another table, for the launch pad's "Return to your table". */
export type ActivityElsewhere = { slug: string; status: "active" };
/** POST /api/discord/instance answer. `away`: seated players of a running duel who left DuelCam (their seat waits). */
/** `privateTable`: the channel's table is private and this person has no seat in it; `table` and `hold` are then null. */
/** `hold`: the channel's ended table while a rematch may still come; DuelCam opens it instead of a new table. */
export type ActivityInstanceAnswer = { table: ActivityInstanceTable | null; away: string[]; elsewhere: ActivityElsewhere | null; hold: { slug: string } | null; privateTable?: boolean; created?: boolean; seated?: boolean };
