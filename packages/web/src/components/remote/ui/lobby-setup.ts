import type { LocalCamera } from "@/lib/remote/setup-help";

/** What the lobby's camera step reports. */
export type LobbySetup = { kind: "webcam" | "phone" | "manual"; camera: boolean; cardCheck: boolean; /** The card check cannot run on this device, so it counts as passed. */ cardSkipped?: boolean; /** What the webcam preview in this lobby is doing or why it failed; the setup status tells the table. */ local?: LocalCamera | null; remembered?: boolean };
export const EMPTY_SETUP: LobbySetup = { kind: "webcam", camera: false, cardCheck: false };
