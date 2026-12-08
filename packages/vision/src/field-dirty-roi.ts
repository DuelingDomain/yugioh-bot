/**
 * The camera crop for a targeted detector pass over one or two changed zones (pure geometry).
 * The detector scales a region so that its long side is 448 px (CARD_DETECTOR.cropLongSide).
 */
import { boundsOf } from './geometry';
import type { FractionalBox, Point } from './types';

/** More changed zones than this (a board wipe, a bumped camera) always take the whole frame. */
export const TARGET_MAX_ZONES = 2;
/** A whole-frame pass must follow at least this often, also while zones keep changing. */
export const TARGET_MAX_FULL_GAP_MS = 6000;
/** Targeted passes in a row before the next one must be a whole frame. */
export const TARGET_MAX_RUN = 3;
/** Room around the zones, as a share of the longest zone side: sideways (Defense) cards, loose placement, context. */
const PAD = .4;
/** The crop is never a thin strip: the detector needs context on both axes. */
const MIN_SHAPE = .6;
/** A longer crop would show cards smaller than the whole-frame pass does (448 / 960 of the frame, with some room). */
const MAX_LONG_SHARE = .6, MAX_AREA = .5;

/**
 * `zones`: quads of the changed zone cells (they set the padding). `cards`: outlines that must be inside too.
 * Returns undefined when a crop would not be clearly better than the whole frame.
 */
export function dirtyZoneRegion(zones: readonly (readonly Point[])[], cards: readonly (readonly Point[])[], width: number, height: number): FractionalBox | undefined {
  if (!zones.length || width <= 0 || height <= 0) return undefined;
  const boxes = [...zones, ...cards].map(q => boundsOf([...q]));
  const pad = PAD * Math.max(...zones.map(q => { const b = boundsOf([...q]); return Math.max(b.w * width, b.h * height); }));
  let left = Math.min(...boxes.map(b => b.x * width)) - pad, right = Math.max(...boxes.map(b => (b.x + b.w) * width)) + pad;
  let top = Math.min(...boxes.map(b => b.y * height)) - pad, bottom = Math.max(...boxes.map(b => (b.y + b.h) * height)) + pad;
  const long = Math.max(right - left, bottom - top);
  const grow = (low: number, high: number): [number, number] => {
    const more = Math.max(0, long * MIN_SHAPE - (high - low)) / 2;
    return [low - more, high + more];
  };
  [left, right] = grow(left, right);
  [top, bottom] = grow(top, bottom);
  left = Math.max(0, left); top = Math.max(0, top); right = Math.min(width, right); bottom = Math.min(height, bottom);
  const w = right - left, h = bottom - top;
  if (w < 32 || h < 32 || Math.max(w, h) > MAX_LONG_SHARE * Math.max(width, height) || w * h > MAX_AREA * width * height) return undefined;
  return { x: left / width, y: top / height, w: w / width, h: h / height };
}
