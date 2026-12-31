"use client";

import { useCallback, useEffect, useRef } from "react";
import useSWR from "swr";
import type { RemoteRoom } from "@yugidraft/shared/remote";
import { workerInterval } from "@/lib/remote/keep-alive";
import { remoteApi } from "./api";

/** The lobby's camera state of each seat (GET and POST /api/remote/[slug]/cameras). */
export type LobbyCameras = { on: number[]; manual: number[]; live: number[]; off: number[] };
export const camerasKey = (slug: string) => `remote-cameras:${slug}`;
const BEAT_MS = 2500;

/**
 * A seated player in a lobby tells the server every few seconds whether this browser shows their camera picture. The server
 * lets Ready and Start through on that (lib/remote/camera-gate.ts). `live` is null until the camera step has reported.
 * The answer (the camera state of every seat) goes to the shared `camerasKey` cache.
 */
export function useCameraHeartbeat(room: RemoteRoom, live: boolean | null) {
  const slug = room.slug, enabled = !room.solo && room.mySeat >= 0 && room.status === "lobby";
  const { data, mutate } = useSWR<LobbyCameras>(enabled ? camerasKey(slug) : null);
  const current = useRef({ live, mutate }); current.current = { live, mutate };
  /** Sends the state now. Ready and Start wait for it, so the server has the newest one. */
  const beat = useCallback(async () => {
    const { live, mutate } = current.current;
    if (!enabled || live === null) return;
    try { await mutate(await remoteApi<LobbyCameras>(`/${slug}/cameras`, { live }), { revalidate: false }); }
    catch { /* The next beat tries again. */ }
  }, [slug, enabled]);
  useEffect(() => { void beat(); }, [beat, live]);
  // A worker timer: a covered or background window slows ordinary timers to more than the server's grace.
  useEffect(() => { if (enabled) return workerInterval(() => void beat(), BEAT_MS); }, [enabled, beat]);
  return { cameras: data, beat };
}
