"use client";

import { matFitCalibration, type FieldCalibration, type MatFitResult, type PlayerSide } from "@yugidraft/vision";
import { visionWorkerPaths } from "@/lib/activity/runtime";

/** The picture is too dark to read; or a part of the mat was seen but not its full width; or no printed zones were seen. */
export type MatSearchMiss = "dark" | "partial" | "none";
export type MatSearchResult = { grid: FieldCalibration; fit: MatFitResult; frame: HTMLCanvasElement } | { miss: MatSearchMiss; frame?: HTMLCanvasElement };

/** Each look uses a newer frame, and a closer view of the centre: the mat may be small in the picture, and a hand or blur may be gone. */
const LOOKS = [1, .7, .5];
const LOOK_GAP_MS = 350;
const PREVIEW_WIDTH = 960;

const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(done, ms);
  function done() { signal.removeEventListener("abort", stop); resolve(); }
  function stop() { clearTimeout(timer); reject(signal.reason); }
  signal.addEventListener("abort", stop, { once: true });
});

/** Draw the current camera picture, upside down when the player turned this camera by 180 degrees. */
export function drawFeed(video: CanvasImageSource, width: number, height: number, rotated: boolean): HTMLCanvasElement {
  const canvas = document.createElement("canvas"); canvas.width = Math.round(width); canvas.height = Math.round(height);
  const context = canvas.getContext("2d")!;
  if (rotated) { context.translate(canvas.width, canvas.height); context.rotate(Math.PI); }
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/**
 * Look for the printed zones of the mat. The search runs in a worker, so the page stays usable, and the picture never leaves this device.
 * With `rotated` the picture, `side` and the found grid are all in the turned view that the player sees.
 * Rejects only when `signal` stops it.
 */
export async function searchMatZones(video: HTMLVideoElement, { side, mirrored, rotated = false, signal }: { side: PlayerSide; mirrored?: boolean; rotated?: boolean; signal: AbortSignal }): Promise<MatSearchResult> {
  let miss: MatSearchMiss = "none", frame: HTMLCanvasElement | undefined;
  for (const [look, zoom] of LOOKS.entries()) {
    if (look) await wait(LOOK_GAP_MS, signal);
    let picture: ImageBitmap | undefined;
    try {
      picture = await createImageBitmap(rotated ? drawFeed(video, video.videoWidth, video.videoHeight, true) : video);
      signal.throwIfAborted();
      const scale = Math.min(1, PREVIEW_WIDTH / picture.width);
      const preview = frame = drawFeed(picture, picture.width * scale, picture.height * scale, false);
      const { fitToMat } = await import("@yugidraft/vision");
      signal.throwIfAborted();
      const fit = await fitToMat(picture, { signal, workerUrl: visionWorkerPaths().workerUrl, playerSide: side, mirrored, zoom });
      signal.throwIfAborted();
      const grid = matFitCalibration(fit);
      if (grid) return { grid, fit, frame: preview };
      // More looks do not help in the dark: tell the player at once.
      if (fit.reason === "too-dark") return { miss: "dark", frame };
      if (fit.flags.colWindowAmbiguous) miss = "partial";
    } catch (error) {
      if (signal.aborted) throw error;
      // The worker or the frame failed: a later look can still work.
    } finally { picture?.close(); }
  }
  return { miss, frame };
}
