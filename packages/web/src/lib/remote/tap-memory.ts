import { isLikelyFaceDown } from "@yugidraft/vision";
import { sameObservedCard } from "./same-card";
import { tapToIdentifyNow } from "./zone-grid";

/**
 * Tap to identify: what this browser saw at each spot of a camera, so a click on a card that is now face down can still name it.
 * This memory stays in this browser. Nothing here goes to the server, to the data channel or to the board.
 */
/** `x` and `y` are 0..1 in the frame. `r` is in frame heights, so it means the same across and down. */
export type TapSpot = { x: number; y: number; r: number };
/** `confirmed`: the player named this card (This is it, search, voice). A read never takes the name away. `declined`: the few different cards the player chose to Keep against, so it does not ask again. */
export type TapEntry = TapSpot & { cardId: number; name: string; ref?:string; confirmed?: boolean; declined?: number[]; at: number };
type SeatMemory = { camera?: string; entries: TapEntry[] };
type TableMemory = Record<string, SeatMemory>;
type Point = { x: number; y: number };

const MAX_ENTRIES = 40;
const MAX_DECLINED = 5;
/** About half of a card's width, in frame heights, for a read with no outline. */
const DEFAULT_RADIUS = .1;
const storageKey = (slug: string) => `dd-remote-tap-memory:v2:${slug}`;
/** Holds the memory for this page when storage is blocked. */
const pageMemory = new Map<string, TableMemory>();

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isEntry = (value: unknown): value is TapEntry => {
  const entry = value as Partial<TapEntry> | null;
  return !!entry && typeof entry === "object" && finite(entry.x) && finite(entry.y) && finite(entry.r) && finite(entry.cardId) && finite(entry.at) && typeof entry.name === "string" && (entry.ref === undefined || typeof entry.ref === "string") && (entry.confirmed === undefined || typeof entry.confirmed === "boolean") && (entry.declined === undefined || Array.isArray(entry.declined) && entry.declined.every(finite));
};
/** Stored text can be anything: only well formed seats and entries are kept. */
function parseMemory(raw: string | null): TableMemory {
  const value = JSON.parse(raw ?? "{}") as unknown, table: TableMemory = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return table;
  for (const [seat, stored] of Object.entries(value)) {
    const memory = stored as Partial<SeatMemory> | null;
    if (!memory || typeof memory !== "object" || !Array.isArray(memory.entries)) continue;
    table[seat] = { entries: memory.entries.filter(isEntry).slice(-MAX_ENTRIES), ...(typeof memory.camera === "string" ? { camera: memory.camera } : {}) };
  }
  return table;
}
function load(slug: string): TableMemory {
  const held = pageMemory.get(slug); if (held) return held;
  let value: TableMemory = {};
  try { value = parseMemory(sessionStorage.getItem(storageKey(slug))); } catch { /* Memory-only fallback. */ }
  pageMemory.set(slug, value); return value;
}
function save(slug: string, value: TableMemory) {
  try { sessionStorage.setItem(storageKey(slug), JSON.stringify(value)); } catch { /* Memory-only fallback. */ }
}
/** Width / height of each camera's frame, from its last click. Distances are measured in frame heights. */
const frameAspect = new Map<number, number>();
export const noteTapFrame = (seat: number, width: number, height: number) => { if (width > 0 && height > 0) frameAspect.set(seat, width / height); };
const distanceIn = (aspect: number) => (a: Point, b: Point) => Math.hypot((a.x - b.x) * aspect, a.y - b.y);

/** The pixels of this card show a back. The detector's face-down class alone is not enough: a dark front can get it. Art sleeves stay undecided. */
export function faceDownInFrame(frame: HTMLCanvasElement | undefined, quad: readonly Point[]): boolean {
  if (!frame || quad.length !== 4) return false;
  try {
    const xs = quad.map(point => point.x * frame.width), ys = quad.map(point => point.y * frame.height);
    const left = Math.max(0, Math.floor(Math.min(...xs))), top = Math.max(0, Math.floor(Math.min(...ys)));
    const width = Math.min(frame.width, Math.ceil(Math.max(...xs))) - left, height = Math.min(frame.height, Math.ceil(Math.max(...ys))) - top;
    if (width < 24 || height < 24) return false;
    const image = frame.getContext("2d")?.getImageData(left, top, width, height);
    return !!image && isLikelyFaceDown({ width, height, data: image.data });
  } catch { return false; }
}

/**
 * The memory of one camera, or null when that camera is not in Tap to identify: Auto-detect neither reads nor writes it.
 * Runs on a click. Another camera device on this seat clears its entries.
 */
export function tapMemoryFor(slug: string, seat: number, hub: { tapMode(seat: number): boolean; cameraId?: string }) {
  if (!tapToIdentifyNow(seat) && !hub.tapMode(seat)) return null;
  const camera = tapToIdentifyNow(seat) ? hub.cameraId || undefined : undefined;
  const table = load(slug), memory = table[seat] ??= { entries: [] };
  const distance = distanceIn(frameAspect.get(seat) ?? 16 / 9);
  const sameSpot = (a: TapSpot, b: TapSpot) => distance(a, b) <= Math.max(a.r, b.r);
  const write = () => save(slug, table);
  const nearest = (spot: TapSpot) => memory.entries.filter(entry => sameSpot(entry, spot)).sort((a, b) => distance(a, spot) - distance(b, spot))[0];
  if (camera && camera !== memory.camera) {
    if (memory.camera) memory.entries = [];
    memory.camera = camera;
    write();
  }
  return {
    spot(x: number, y: number, quad?: readonly Point[]): TapSpot {
      // The short side of the card: a longer radius reaches the next column.
      const r = quad?.length === 4 ? Math.min(distance(quad[0], quad[1]), distance(quad[1], quad[2])) / 2 : DEFAULT_RADIUS;
      return { x, y, r };
    },
    recall(spot: TapSpot): TapEntry | undefined { return nearest(spot); },
    /** Where this browser last saw this board card. Entries are kept oldest first. */
    spotOf(ref: string): TapSpot | undefined { return memory.entries.filter(entry => entry.ref === ref).at(-1); },
    /** The card replaces what this spot held. The oldest entries go first. The same card seen again keeps its confirmed name. */
    remember(spot: TapSpot, card: { cardId: number; name?: string; ref?:string; confirmed?: boolean }) {
      const prior = nearest(spot), same = !!prior && sameObservedCard(prior, card);
      const confirmed = card.confirmed || prior?.confirmed && same;
      const declined = same ? prior?.declined : undefined;
      memory.entries = [...memory.entries.filter(entry => !sameSpot(entry, spot)), { ...spot, cardId: card.cardId, name: card.name ?? `Card ${card.cardId}`, ...(card.ref?{ref:card.ref}:{}), ...(confirmed?{confirmed:true}:{}), ...(declined?.length?{declined}:{}), at: Date.now() }].slice(-MAX_ENTRIES);
      write();
    },
    /** The player kept the remembered card against this other card: a later read of it here does not ask again. */
    decline(spot: TapSpot, cardId: number) {
      const prior = nearest(spot); if (!prior) return;
      prior.declined = [...(prior.declined ?? []).filter(id => id !== cardId), cardId].slice(-MAX_DECLINED); write();
    },
    /** The click found no card here, so the card that was here left. */
    forget(spot: TapSpot) {
      const kept = memory.entries.filter(entry => !sameSpot(entry, spot));
      if (kept.length !== memory.entries.length) { memory.entries = kept; write(); }
    },
  };
}
