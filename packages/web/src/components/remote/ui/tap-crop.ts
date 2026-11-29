import type { Pt } from "./quads";

export type TapCrop = {
  frame: HTMLCanvasElement;
  point: Pt;
  sourceSize: { w: number; h: number };
  /** Maps a reader outline back onto the video. */
  toFeed(point: Pt): Pt;
  /** The same crop from the newest video frame, for a retry. Undefined when the video has no new frame. */
  fresh?(): HTMLCanvasElement | undefined;
};

export function captureTapCrop(video: HTMLVideoElement, point: Pt): TapCrop | undefined {
  const { videoWidth: width, videoHeight: height } = video;
  if (!width || !height || video.readyState < 2) return;
  // A card can cover about a third of the feed height. Leave room to catch
  // its edges when the tap lands on a corner, including sideways cards.
  const side = Math.round(height * .72);
  const w = Math.min(width, side), h = Math.min(height, side);
  const left = Math.min(width - w, Math.max(0, Math.round(point.x * width - w / 2)));
  const top = Math.min(height - h, Math.max(0, Math.round(point.y * height - h / 2)));
  const frame = document.createElement("canvas");
  const scale = Math.min(1, 640 / Math.max(w, h));
  frame.width = Math.round(w * scale);
  frame.height = Math.round(h * scale);
  const frameTime = video.currentTime;
  const ctx = frame.getContext("2d");
  if (!ctx || frame.width < 3 || frame.height < 3) return;
  ctx.drawImage(video, left, top, w, h, 0, 0, frame.width, frame.height);
  return {
    frame,
    point: { x: (point.x * width - left) / w, y: (point.y * height - top) / h },
    sourceSize: { w: width, h: height },
    toFeed: p => ({ x: (left + p.x * w) / width, y: (top + p.y * h) / height }),
    fresh: () => video.currentTime === frameTime ? undefined : captureTapCrop(video, point)?.frame,
  };
}
