import type { CameraReportReason } from "@yugidraft/shared/services";

/** Browser-safe copy of the shared reasons (the shared services index pulls in SQLite). The `satisfies` keeps both lists in step. */
export const CAMERA_REPORT_REASON_LABEL = {
  inappropriate: "Inappropriate content", harassment: "Harassment", not_game: "Not showing the game", other: "Other",
} as const satisfies Record<CameraReportReason, string>;
export const CAMERA_REPORT_REASONS = Object.keys(CAMERA_REPORT_REASON_LABEL) as CameraReportReason[];
export const CAMERA_REPORT_NOTE_MAX = 500;
export type { CameraReportReason };

/** What this viewer chose for each remote seat of one room: hidden camera and muted voice. Kept for the browser tab session only. */
export type CameraSafetyState = { hidden: number[]; muted: number[] };
const EMPTY: CameraSafetyState = { hidden: [], muted: [] };
const key = (slug: string) => `remote-camera-safety:${slug}`;
const seats = (value: unknown) => Array.isArray(value) ? [...new Set(value.filter((seat): seat is number => Number.isInteger(seat) && seat >= 0 && seat <= 3))].sort() : [];

export function readCameraSafety(slug: string): CameraSafetyState {
  try {
    const raw = sessionStorage.getItem(key(slug)); if (!raw) return EMPTY;
    const parsed = JSON.parse(raw) as Partial<CameraSafetyState>;
    return { hidden: seats(parsed.hidden), muted: seats(parsed.muted) };
  } catch { return EMPTY; }
}
export function writeCameraSafety(slug: string, state: CameraSafetyState): void {
  try { sessionStorage.setItem(key(slug), JSON.stringify(state)); } catch { /* storage blocked: the choice lasts until reload */ }
}
