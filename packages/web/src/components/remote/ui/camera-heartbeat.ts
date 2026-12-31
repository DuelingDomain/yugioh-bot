"use client";

import { useCallback, useEffect, useRef } from "react";
import useSWR from "swr";
import type { RemoteRoom } from "@yugidraft/shared/remote";
import { workerInterval } from "@/lib/remote/keep-alive";
import type { SetupStatus } from "@/lib/remote/setup-help";
import { remoteApi, tabId } from "./api";

/** The lobby's camera state of each seat (GET and POST /api/remote/[slug]/cameras). */
export type LobbyCameras = { manual: number[]; live: number[]; off: number[]; setup: SetupStatus[] };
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
    try { await mutate(await remoteApi<LobbyCameras>(`/${slug}/cameras`, { live, tab: tabId, hidden: document.hidden }), { revalidate: false }); }
    catch { /* The next beat tries again. */ }
  }, [slug, enabled]);
  useEffect(() => { void beat(); }, [beat, live]);
  // A worker timer: a covered or background window slows ordinary timers to more than the server's grace. Where a worker is
  // not allowed, the report says the page is hidden, and the server then waits longer. Going to the background reports at once;
  // a page that closes or reloads says that its picture is gone.
  useEffect(() => {
    if (!enabled) return;
    const stop = workerInterval(() => void beat(), BEAT_MS);
    const shown = () => void beat();
    const gone = () => void fetch(`/api/remote/${slug}/cameras`, { method: "POST", keepalive: true, headers: { "content-type": "application/json" }, body: JSON.stringify({ live: false, tab: tabId }) }).catch(() => undefined);
    document.addEventListener("visibilitychange", shown);
    window.addEventListener("pagehide", gone);
    return () => { stop(); document.removeEventListener("visibilitychange", shown); window.removeEventListener("pagehide", gone); };
  }, [enabled, beat, slug]);
  return { cameras: data, beat };
}
