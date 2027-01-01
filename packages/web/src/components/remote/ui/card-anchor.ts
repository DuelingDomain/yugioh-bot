import type { Pt } from "./quads";

const between = (a: Pt, b: Pt, t = .5) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

/** Picture coordinates after display transforms. The detector can start at any corner, in either winding. */
export function cardAnchors(quad: readonly Pt[]) {
  if (quad.length !== 4 || quad.some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y))) return;
  // Compare opposite pairs by slope. Picture aspect scales both slopes equally, even in a small tile.
  const slope = (i: number) => {
    const a = quad[i], b = quad[i + 1], c = quad[(i + 2) % 4], d = quad[(i + 3) % 4];
    return (Math.abs(a.y - b.y) + Math.abs(c.y - d.y)) / (Math.abs(a.x - b.x) + Math.abs(c.x - d.x));
  };
  // Near 45 degrees both pairs fit: take the shorter pair, so the corner order of one frame cannot move the label.
  const length = (i: number) => {
    const a = quad[i], b = quad[i + 1], c = quad[(i + 2) % 4], d = quad[(i + 3) % 4];
    return Math.hypot(a.x - b.x, a.y - b.y) + Math.hypot(c.x - d.x, c.y - d.y);
  };
  const s0 = slope(0), s1 = slope(1), close = Math.min(s0, s1) > .8 * Math.max(s0, s1);
  const i = (close ? length(0) <= length(1) : s0 <= s1) ? 0 : 1;
  const first: [Pt, Pt] = [quad[i], quad[i + 1]];
  const opposite: [Pt, Pt] = [quad[(i + 2) % 4], quad[(i + 3) % 4]];
  const [upper, lower] = between(...first).y < between(...opposite).y ? [first, opposite] : [opposite, first];
  const [left, right] = upper.sort((a, b) => a.x - b.x);
  const top = between(left, right), bottom = between(lower[0], lower[1]);
  const width = Math.abs(lower[0].x - lower[1].x);
  if (!width || bottom.y <= top.y || bottom.y < 0 || top.y > 1 || Math.max(top.x, bottom.x) < 0 || Math.min(top.x, bottom.x) > 1) return;
  return { top, bottom, width, counter: between(left, right, .86), marks: between(left, right, .24) };
}
