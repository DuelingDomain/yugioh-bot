// Ported from mathulbrich/duel-lens f6968f3682d53a79c4a9fef591300615eda61c11 (Apache-2.0).
// Modified: profile geometry and application-neutral contracts. See licenses/duel-lens.LICENSE.
import type { SessionLike, TensorCtor } from '../embed';
import { cropRGBA, rotate90, type RGBAImage } from '../pixels';
import { createCardDetector, type DetectedCard, type Timings } from './detector';
import { refineCard } from './refine';
import { CARD_DETECTOR } from './spec';
import type { Point } from '../types';
import { clipToConvex, polygonArea } from '../geometry';
import { wrapHalfTurn } from './geometry';
/** Stage timings of the last detect() call in this realm (profile only). */
export let lastDetectTimings: Timings | null = null;
export async function detect(session: SessionLike, Tensor: TensorCtor, image: RGBAImage, longSide: number, minScore: number = CARD_DETECTOR.minConfidence, enlarge = false): Promise<DetectedCard[]> {
  const detector = createCardDetector({ session, Tensor });
  const cards = await detector.findCards(image, { longSide, minScore, enlarge });
  lastDetectTimings = detector.last;
  return cards;
}

function contains(pts: Point[], p: Point): boolean {
  let sign = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const cross = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
    if (cross && sign && Math.sign(cross) !== sign) return false;
    if (cross) sign = Math.sign(cross);
  }
  return true;
}
export function chooseCard(cards: DetectedCard[], image: RGBAImage, click?: Point): DetectedCard | undefined {
  const p = { x: (click?.x ?? .5) * image.width, y: (click?.y ?? .5) * image.height };
  const found = cards.filter(b => contains(b.pts.map(([x, y]) => ({ x, y })), p));
  if (found.length) return found.sort((a, b) => (a.w * a.h) - (b.w * b.h))[0];
  // Do not select a different card elsewhere on the table when the click misses.
  return click ? undefined : cards.filter(b => b.kind === 'face-up').sort((a, b) => Math.hypot(a.cx - p.x, a.cy - p.y) - Math.hypot(b.cx - p.x, b.cy - p.y))[0];
}
export function refinedCorners(card: DetectedCard, image: RGBAImage, frameArea = image.width * image.height): Point[] {
  // A card the turned view found (findSidewaysCard) keeps its outline: the fit below works on upright cards only.
  const refined = card.turned ? { refined: 'quad' as const, pts: card.pts } : refineCard(image, card);
  // Preserve upstream edge-fit tilt as well as full side/corner refinement.
  const pts = refined.refined !== 'none' ? refined.pts : card.pts;
  const quad = pts.map(([x, y]) => ({ x, y }));
  const area = polygonArea(quad);
  if (!Number.isFinite(area) || area < 16 || area > frameArea * 1.2 || clipToConvex(quad, [{x:0,y:0},{x:image.width,y:0},{x:image.width,y:image.height},{x:0,y:image.height}]).length < 3) return [];
  return quad;
}

/** A card the detector scores below this may be lying sideways (Defense Position): the model is trained on upright cards. */
export const SIDEWAYS_CHECK_BELOW = 0.85;
/** The turned view must score at least this, and beat the weak outline by `SIDEWAYS_GAIN`, to replace it (an upright card in shadow scores .5-.65, so a poor turned box must not replace it). */
const SIDEWAYS_MIN = 0.78;
const SIDEWAYS_GAIN = 0.12;
/** A turned box that lies over the weak outline's centre with a landscape card's shape may win at this lower score and gain. */
const SIDEWAYS_SHAPED_MIN = 0.62;
const SIDEWAYS_SHAPED_GAIN = 0.06;

/**
 * A card that lies sideways, found by turning the area around `near` a quarter turn. The detector scores a
 * sideways card .35-.75 with a wrong box, while the same card upright scores .85-.94. One turn finds it either way:
 * a card with its top to the right or to the left is upright or upside down then, and the reader tries both.
 * The box comes back in `image` pixels with corners in the card's own order, so a straightened view of it is upright
 * or upside down, never sideways. `weak` is the score of the outline checked (none: no outline, `near` is only a guess of the card's place and size). Null when the turned view is no better.
 */
export async function findSidewaysCard(session: SessionLike, Tensor: TensorCtor, area: SidewaysArea, near: { cx: number; cy: number; w: number; h: number }, weak?: number): Promise<DetectedCard | undefined> {
  const long = Math.max(near.w, near.h);
  const side = Math.round(long * 1.9);
  const x0 = Math.max(0, Math.round(near.cx - side / 2)), y0 = Math.max(0, Math.round(near.cy - side / 2));
  const w = Math.min(side, area.width - x0), h = Math.min(side, area.height - y0);
  if (w < 32 || h < 32) return;
  const roi = area.sample(x0, y0, w, h);
  // The view may be a smaller copy of the area (a large frame): sx, sy lead back to its pixels.
  const sx = w / roi.width, sy = h / roi.height;
  const turned = rotate90(roi, 'cw');
  // A clockwise turn sends (x, y) to (h - y, x); back again, x = y' and y = h - x'.
  const back = (x: number, y: number): [number, number] => [x0 + y * sx, y0 + (roi.height - x) * sy];
  const away = (c: DetectedCard) => { const [x, y] = back(c.cx, c.cy); return Math.hypot(x - near.cx, y - near.cy); };
  const detector = createCardDetector({ session, Tensor });
  const cards = await detector.findCards(turned, { longSide: CARD_DETECTOR.cropLongSide, minScore: CARD_DETECTOR.minScore, enlarge: true });
  lastDetectTimings = detector.last;
  // The box seen from the picture: the shape and size of a card lying on its side, and the weak outline's centre is on it. The model boxes an
  // upright card in shadow at its own default shape (1.49-1.5 wide), where a card really there comes out at 1.31-1.40. The sides are the box's own
  // (the two long edges against the two short ones), so a tilt does not change the shape.
  const shaped = (c: DetectedCard) => {
    const pts = c.pts.map(([x, y]) => back(x, y)), edges = pts.map((p, i) => { const q = pts[(i + 1) % pts.length]; return { len: Math.hypot(q[0] - p[0], q[1] - p[1]), flat: Math.abs(q[0] - p[0]) >= Math.abs(q[1] - p[1]) }; });
    const mean = (flat: boolean) => { const e = edges.filter(x => x.flat === flat); return e.length ? e.reduce((t, x) => t + x.len, 0) / e.length : 0; };
    const across = mean(true), down = mean(false), aspect = across / (down || 1);
    if (pts.length !== 4 || edges.filter(x => x.flat).length !== 2 || aspect < 1.3 || aspect > 1.44 || across < long * .9 || across > long * 1.4) return false;
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i], [xj, yj] = pts[j];
      if ((yi > near.cy) !== (yj > near.cy) && near.cx < (xj - xi) * (near.cy - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
  const found = cards
    .filter(c => c.kind === 'face-up' && away(c) <= long * (weak === undefined ? .5 : .35) && (weak === undefined || (c.h * sx >= long * .7 && c.h * sx <= long * 1.4))
      && (c.conf >= Math.max(SIDEWAYS_MIN, (weak ?? 0) + SIDEWAYS_GAIN) || (weak !== undefined && c.conf >= SIDEWAYS_SHAPED_MIN && c.conf >= weak + SIDEWAYS_SHAPED_GAIN && shaped(c))))
    .sort((a, b) => b.conf - a.conf)[0];
  if (!found) return;
  const [cx, cy] = back(found.cx, found.cy);
  // The turned view is the picture turned a quarter clockwise, so the card's tilt there is the tilt here plus 90 degrees.
  return { ...found, cx, cy, w: found.w * sy, h: found.h * sx, angle: wrapHalfTurn(found.angle - Math.PI / 2), turned: true, pts: found.pts.map(([x, y]) => back(x, y)) };
}

/** The pixels findSidewaysCard looks at: the area's size, and a region of it (any resolution; a copy is fine). */
export interface SidewaysArea {
  width: number;
  height: number;
  sample(x: number, y: number, w: number, h: number): RGBAImage;
}

/** A plain frame as a SidewaysArea. */
export const frameArea = (image: RGBAImage): SidewaysArea => ({ width: image.width, height: image.height, sample: (x, y, w, h) => cropRGBA(image, x, y, w, h) });
