"use client";

import { useEffect, useState } from "react";
import { UNDECODABLE_VIDEO, type SpectatorVideo, type SpectatorVideoSnapshot } from "@/lib/remote/spectator-video";

/** A camera that has shown no picture for this long gets a clear message and Try again, in place of "waiting". */
const NO_PICTURE_MS = 15_000;

/**
 * For one camera tile of a spectator. `problem` is set when the seat's picture cannot be expected to come by itself: this browser cannot
 * decode it (at once), or none came for 15 s. `retry` connects again and starts the wait anew.
 */
export function useNoPicture(video: SpectatorVideo | null, snapshot: SpectatorVideoSnapshot, seat: number, name: string, waiting: boolean) {
  const [late, setLate] = useState(false);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setLate(true), NO_PICTURE_MS);
    return () => { clearTimeout(timer); setLate(false); };
  }, [waiting, tries]);
  const problem = !waiting ? "" : snapshot.undecodable?.includes(seat) ? UNDECODABLE_VIDEO : late ? `No picture from ${name}'s camera.` : "";
  const retry = () => { setLate(false); setTries(value => value + 1); video?.retry(); };
  return { problem, retry };
}
