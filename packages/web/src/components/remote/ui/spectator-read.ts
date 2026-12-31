"use client";

import { useCallback, useEffect, useRef } from "react";
import type { RemoteRoom } from "@yugidraft/shared/remote";
import type { SpectatorVideo } from "@/lib/remote/spectator-video";
import type { Tier } from "./popup";
import type { ReadResult } from "./recognizer";
import { captureTapCrop } from "./tap-crop";

/** What a spectator's click on a camera gives: a card to show, or a line that says why none. */
export type SpectatorRead =
  | { card: { cardId: number; name: string; tier?: Tier; bestMatch?: boolean; covered?: boolean } }
  | { note: string };

/** A cold reader loads its models and card index before the first read. */
const LOAD_LIMIT_MS = 60_000;
/** A slow PC gets longer than a player's tap: nothing else waits for this read. */
const READ_LIMIT_MS = 10_000;
const FACE_DOWN = { note: "That card is face down." };

/** The confidence rules of a player's tap: only a sure read or a best match names one card. A weaker read is told as a doubt. */
function outcome(read: ReadResult, name: string, bestMatch: boolean): SpectatorRead {
  if (read.faceDown) return FACE_DOWN;
  if (read.reader !== "vision") return { note: "The card reader could not run in this browser. Click the card to try again." };
  const top = read.guesses[0];
  if (read.noCard || !top) return { note: `No card found there on ${name}'s camera.` };
  const card = { cardId: top.cardId, name: top.name };
  if (read.tier === "sure" && !read.covered) return { card: { ...card, tier: "sure" } };
  if (bestMatch) return { card: { ...card, bestMatch: true } };
  const maybe = read.guesses.slice(0, 2).map(guess => guess.name).filter(Boolean).join(" or ");
  return { note: `${read.covered ? "That card is partly covered." : "Not sure about that card."}${maybe ? ` It could be ${maybe}.` : ""} Click its middle to try again.` };
}

/**
 * Reads the card at a point of a camera for a person who watches. Over WebRTC the feed owner is asked first, as before. When the owner
 * cannot be asked or names nothing (the relay, a phone camera), this browser reads the picture that it already shows.
 * The card reader loads on the first such click and is disposed with the page. Nothing is written to the table.
 * Gives undefined when a newer click or the end of the page replaced the read.
 */
export function useSpectatorRead() {
  const running = useRef<AbortController>(undefined);
  const loaded = useRef<Promise<typeof import("./recognizer")>>(undefined);
  useEffect(() => () => {
    running.current?.abort();
    void loaded.current?.then(reader => reader.disposeRecognizer());
    loaded.current = undefined;
  }, []);
  return useCallback(async ({ video, room, seat, name, x, y, onStatus }: {
    video: SpectatorVideo; room: RemoteRoom; seat: number; name: string; x: number; y: number;
    /** Progress text. It starts with "Reading", which keeps the note on screen. */ onStatus: (text: string) => void;
  }): Promise<SpectatorRead | undefined> => {
    running.current?.abort();
    const controller = running.current = new AbortController();
    // The picture of the click, kept before any wait.
    const element = video.picture(seat);
    const crop = element ? captureTapCrop(element, { x, y }) : undefined;
    const owner = await video.requestRead(seat, x, y);
    if (controller.signal.aborted) return;
    if (owner?.faceDown) return FACE_DOWN;
    const top = owner?.candidates[0];
    if (owner && top) return { card: { cardId: top.cardId, name: top.name, tier: owner.tier, ...(owner.covered ? { covered: true } : {}) } };
    if (!crop) return { note: `There is no picture from ${name}'s camera to read.` };
    try {
      const [reader, { recognitionPriorsFor }] = await Promise.all([loaded.current ??= import("./recognizer"), import("@/lib/remote/recognition-priors")]);
      if (controller.signal.aborted) return;
      if (!reader.readerReady()) {
        onStatus("Reading… The card reader loads first. This can take a while.");
        await reader.runUntilAbort(AbortSignal.any([controller.signal, AbortSignal.timeout(LOAD_LIMIT_MS)]), () => reader.prewarmRecognizer());
      }
      onStatus(`Reading the card on ${name}'s camera…`);
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(READ_LIMIT_MS)]);
      const read = await reader.runUntilAbort(signal, () => reader.readTapCard(crop.frame, crop.point, recognitionPriorsFor(room, seat), signal, false, undefined, crop.fresh));
      if (controller.signal.aborted) return;
      return outcome(read, name, reader.isBestMatch(read));
    } catch {
      if (controller.signal.aborted) return;
      return { note: "The card reader did not finish. Click the card to try again." };
    }
  }, []);
}
