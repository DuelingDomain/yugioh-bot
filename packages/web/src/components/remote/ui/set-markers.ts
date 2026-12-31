import type { FieldBack } from "@/lib/remote/field-track-cache";
import { cellsFor, type TwinCard, type ZoneKey } from "./model";

type Point = { x: number; y: number };
const keyOf = (zone: FieldBack["zone"]) => (zone === "FIELD" ? "f" : zone.startsWith("EMZ") ? `e${zone.slice(3)}` : zone.toLowerCase()) as ZoneKey;
const area = (quad: readonly Point[]) => Math.abs(quad.reduce((sum, a, i) => { const b = quad[(i + 1) % quad.length]; return sum + a.x * b.y - b.x * a.y; }, 0)) / 2;
const centre = (quad: readonly Point[]): Point => ({ x: quad.reduce((sum, p) => sum + p.x, 0) / quad.length, y: quad.reduce((sum, p) => sum + p.y, 0) / quad.length });
const inside = (quad: readonly Point[], p: Point) => {
  let sign = 0;
  for (let i = 0; i < quad.length; i++) {
    const a = quad[i], b = quad[(i + 1) % quad.length], cross = Math.sign((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x));
    if (cross && sign && cross !== sign) return false;
    sign ||= cross;
  }
  return true;
};
/** Two outlines of one card: the middle of one lies in the other. Cards in neighbouring zones never overlap that far. */
const sameCard = (a: readonly Point[], b: readonly Point[]) => inside(a, centre(b)) || inside(b, centre(a));

/**
 * The face-down outlines of a camera that get a "Set" marker. The board wins over an outline: a zone with a face-up card gets none, because
 * the outline is older than the reveal. Each zone and each physical card gets one marker, on its most complete outline (the later one of two equal outlines).
 */
export function setMarkers(backs: readonly FieldBack[], twin: readonly TwinCard[] = []): FieldBack[] {
  const cells = cellsFor(twin, true);
  const best = backs.map((back, index) => ({ back, index, area: area(back.quad) }))
    .filter(({ back }) => back.zone !== "DECK" && back.zone !== "EXTRA" && !cells[keyOf(back.zone)]?.card?.faceUp)
    .sort((a, b) => b.area - a.area || b.index - a.index);
  const kept: typeof best = [];
  for (const item of best) if (!kept.some(other => other.back.zone === item.back.zone || sameCard(other.back.quad, item.back.quad))) kept.push(item);
  return kept.sort((a, b) => a.index - b.index).map(item => item.back);
}
