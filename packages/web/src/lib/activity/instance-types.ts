import type { RemoteVisibility } from "@yugidraft/shared/remote";

/** POST /api/discord/instance: the live table of one voice-channel Activity, and where the asking person sits. */
export type ActivityInstanceTable = {
  slug: string; status: "lobby" | "active"; seatCount: number; seatsTaken: number; visibility: RemoteVisibility;
  mySeat: number | null; hostedByMe: boolean; formatId: string | null;
};
