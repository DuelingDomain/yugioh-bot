import type { RemoteRoom } from "@yugidraft/shared/remote";

/** The server says whether this viewer may pair a phone as their camera. No answer means no. */
export const phoneCameraAllowed = (room: RemoteRoom) => (room as RemoteRoom & { phoneCameraAllowed?: unknown }).phoneCameraAllowed === true;
