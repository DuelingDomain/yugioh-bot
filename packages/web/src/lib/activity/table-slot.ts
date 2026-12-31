import { createContext, useContext, type ComponentType } from "react";
import type { RemoteVisibility, SeatCount } from "@yugidraft/shared/remote";

/**
 * What the DuelCam Activity adds to the shared Remote Duels table screens (lobby, table, spectator). The Activity table page
 * provides it; on the website it is null, so the shared screens render exactly as before. No Discord SDK here: the shared UI
 * imports this module on the website too.
 */
/**
 * Surrender and Quit match of a running duel. In DuelCam they live in the More menu (M), not as two red buttons in the bar.
 * Each callback opens the table's own confirm dialog (same gates, same flow). Undefined when the player may not use it.
 */
export type ActivityLeave = { /** Solo practice: this button ends the table, so it reads "End practice". */ practice?: boolean; onSurrender?: (el: HTMLElement) => void; onQuit?: (el: HTMLElement) => void };

export type ActivityHudClasses = { row: string; button: string; label: string };

export type ActivityTableSlot = {
  /** This table belongs to the voice channel of this Activity: Leave seat keeps the person here as a spectator. */
  voiceTable: boolean;
  /** Invite (Discord's invite dialog) and the More menu, as a sheet button row (lobby) or table bar buttons. */
  Actions: ComponentType<{ /** `duel`: the bar of a running duel, with a short More menu. */ variant: "sheet" | "bar" | "duel"; /** A running duel: Surrender and Quit match go in the More menu. */ leave?: ActivityLeave; /** The Command Deck top bar: Invite and Menu take the classes of their neighbours there. */ hud?: ActivityHudClasses }>;
  /** The host of the voice-channel lobby changes the seats or who may watch. Rejects with a plain message. */
  /** Opens Discord's invite dialog (the open seat's Invite). Resolves false when Discord did not open it. */
  openInvite?: () => Promise<boolean>;
  setSeatCount: (seatCount: SeatCount) => Promise<void>;
  setVisibility: (visibility: RemoteVisibility) => Promise<void>;
  /** Opens a new solo practice table (one seat, no opponent), the same as More → Solo practice. Rejects with a plain message. */
  startSoloDemo?: () => Promise<void>;
  /** The person left their seat on purpose (true) or took one (false): a DuelCam open after leaving lets them watch, not sit. */
  rememberWatching: (on: boolean) => void;
};

export const ActivityTableSlotContext = createContext<ActivityTableSlot | null>(null);
export const useActivityTableSlot = () => useContext(ActivityTableSlotContext);
