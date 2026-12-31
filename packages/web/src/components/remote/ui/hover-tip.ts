import type { PileZone } from "./pile-viewer";

const LABEL: Record<PileZone, string> = { graveyard: "Graveyard", banished: "Banished", deck: "Deck", extra: "Extra Deck" };
/** The hover pill of a pile on a camera. An empty pile has none: it would only cover the picture. */
export function pileHoverTip(pile: PileZone, count: number): { label: string; detail: string } | null {
  return count > 0 ? { label: LABEL[pile], detail: `${count} card${count === 1 ? "" : "s"}` } : null;
}
