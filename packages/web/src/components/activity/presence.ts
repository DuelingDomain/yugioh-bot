"use client";

import { useMemo } from "react";
import useSWR from "swr";
import { useActivitySession } from "./activity-shell";
import { askInstance } from "./instance-client";

/** The presence heartbeat. Below the 90 s seat grace even when a hidden frame's timers run once a minute. */
export const HEARTBEAT_MS = 20_000;

/**
 * DuelCam check-in (POST /api/discord/instance, lookup): keeps the person's seat at the voice channel's table while DuelCam is
 * open on any Activity page (a solo demo, the tables list), and answers the channel's table, `away`, `elsewhere` and `hold`.
 * One SWR key for the whole Activity, so the shell's heartbeat and a table page share one request.
 */
export function useActivityPresence(refreshInterval = HEARTBEAT_MS) {
  const session = useActivitySession()!;
  const ids = useMemo(() => ({ instanceId: session.instanceId, channelId: session.channelId ?? undefined, guildId: session.guildId ?? undefined }), [session]);
  return useSWR("activity:presence", () => askInstance(ids), { refreshInterval, refreshWhenHidden: true, revalidateOnFocus: false });
}

/** Mounted once by the Activity shell. */
export function ActivityPresence() { useActivityPresence(); return null; }
