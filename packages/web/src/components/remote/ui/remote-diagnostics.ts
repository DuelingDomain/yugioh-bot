import type { RemoteRoom } from "@yugidraft/shared/remote";
import { recognitionBackendNow } from "./recognition-backend";

export interface CollectRemoteDiagnosticsOptions {
  room: RemoteRoom | null;
  autoDetect?: boolean | null;
  videoRate?: number | null;
  phoneCamera?: boolean;
  isActivity?: boolean;
}

const RECENT_LOG_LIMIT = 30;
const USER_AGENT_MAX = 180;
const TEXT_MAX = 200;

function compactText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, TEXT_MAX) : undefined;
}

function extractRecentLog(room: RemoteRoom | null): Array<Record<string, unknown>> {
  if (!room) return [];
  const raw = Array.isArray(room.events) ? room.events : [];
  return raw.slice(-RECENT_LOG_LIMIT).map((event) => {
    const entry: Record<string, unknown> = {
      kind: event?.action?.type ?? "unknown",
    };
    if (typeof event?.actorSeat === "number") entry.seat = event.actorSeat;
    const text = Array.isArray(event?.messages) ? compactText(event.messages[0]) : undefined;
    if (text) entry.text = text;
    if (typeof event?.at === "number") entry.at = event.at;
    return entry;
  });
}

/**
 * Collects a compact, JSON-safe diagnostic snapshot for remote bug and camera reports.
 * Never includes video frames or sensitive credentials.
 */
export function collectRemoteDiagnostics(opts: CollectRemoteDiagnosticsOptions): Record<string, unknown> {
  const { room } = opts;
  let reader = "current";
  let backend: string | null = null;
  let mode = "auto";
  let ms: number | null = null;
  let note = "";
  let readerNote = "";
  try {
    const vision = recognitionBackendNow();
    reader = vision.reader;
    backend = vision.backend;
    mode = vision.mode;
    ms = vision.ms;
    note = vision.note;
    readerNote = vision.readerNote;
  } catch {
    /* Non-browser or unavailable recognition state. */
  }

  return {
    capturedAt: new Date().toISOString(),
    table: room
      ? {
          slug: room.slug,
          status: room.status,
          format: room.format?.id ?? null,
          seatCount: room.seatCount,
          solo: room.solo,
          mySeat: room.mySeat,
          recentLog: extractRecentLog(room),
        }
      : null,
    vision: {
      reader,
      backend,
      mode,
      ms,
      note: note.slice(0, TEXT_MAX),
      readerNote: readerNote.slice(0, TEXT_MAX),
      autoDetect: opts.autoDetect ?? null,
      videoRate: opts.videoRate ?? null,
      phoneCamera: Boolean(opts.phoneCamera),
    },
    client: {
      isActivity: Boolean(opts.isActivity),
      viewport: typeof window !== "undefined" ? [window.innerWidth, window.innerHeight] : null,
      userAgent: typeof navigator !== "undefined" ? navigator.userAgent.slice(0, USER_AGENT_MAX) : null,
    },
  };
}
