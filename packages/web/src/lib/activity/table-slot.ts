import { createContext, useContext, type ComponentType } from "react";
import type { RemoteVisibility, SeatCount } from "@yugidraft/shared/remote";

/**
 * What the DuelCam Activity adds to the shared Remote Duels table screens (lobby, table, spectator). The Activity table page
 * provides it; on the website it is null, so the shared screens render exactly as before. No Discord SDK here: the shared UI
 * imports this module on the website too.
 */
export type ActivityTableSlot = {
  /** This table belongs to the voice channel of this Activity: Leave seat keeps the person here as a spectator. */
  voiceTable: boolean;
  /** Invite (Discord's invite dialog) and the More menu, as a sheet button row (lobby) or table bar buttons. */
  Actions: ComponentType<{ variant: "sheet" | "bar" }>;
  /** The host of the voice-channel lobby changes the seats or who may watch. Rejects with a plain message. */
  /** Opens Discord's invite dialog (the open seat's Invite). Resolves false when Discord did not open it. */
  openInvite?: () => Promise<boolean>;
  setSeatCount: (seatCount: SeatCount) => Promise<void>;
  setVisibility: (visibility: RemoteVisibility) => Promise<void>;
  /** The person left their seat on purpose (true) or took one (false): a DuelCam open after leaving lets them watch, not sit. */
  rememberWatching: (on: boolean) => void;
};

export const ActivityTableSlotContext = createContext<ActivityTableSlot | null>(null);
export const useActivityTableSlot = () => useContext(ActivityTableSlotContext);
