"use client";

import { cardArt, type CardInfo } from "./catalog";
import { cardCode, cardName, type TwinCard } from "./model";
import { PILE_LABEL, pileCards, type PileZone } from "./pile-viewer";
import s from "./seat-piles.module.css";

const PILES: { zone: PileZone; short: string }[] = [{ zone: "graveyard", short: "GY" }, { zone: "banished", short: "Banished" }, { zone: "deck", short: "Deck" }, { zone: "extra", short: "Extra" }];

export type SeatPilesProps = {
  seat: number; name: string; twin: readonly TwinCard[]; info: (id: number | undefined) => CardInfo | undefined;
  /** The viewer controls this seat at a live table: only then do its Deck and Extra Deck open. */ own: boolean;
  onPile: (zone: PileZone, opener: HTMLElement) => void;
  /** The Deck menu (View Deck, Surrender). Absent: the Deck opens in the pile viewer. */ onDeck?: (opener: HTMLElement) => void;
  deckListSizes?: { deck: number; extra: number };
};

/** The piles of one seat as buttons, for a table with no virtual board. An empty pile is quiet but still opens: that is the way to its manual tools. */
export function SeatPiles({ seat, name, twin, info, own, onPile, onDeck, deckListSizes }: SeatPilesProps) {
  return <div className={s.row} role="group" aria-label={`${name}'s piles`} data-testid={`wc-piles-${seat}`}>
    {PILES.map(({ zone, short }) => {
      const cards = pileCards(twin, zone), count = cards.length, top = cards[0];
      const hidden = zone === "deck" || zone === "extra", locked = hidden && !own;
      // Only the public piles show their top card.
      const code = !hidden && top?.faceUp ? cardCode(top) : undefined;
      const listed = zone === "deck" ? deckListSizes?.deck : zone === "extra" ? deckListSizes?.extra : undefined;
      // The table holds only the Deck cards it was told about, so the label does not claim a full Deck count.
      const held = `${count} card${count === 1 ? "" : "s"}${hidden ? " the table holds" : ""}`;
      const title = locked ? `${name}'s ${PILE_LABEL[zone]} is private` : hidden ? listed ? `${PILE_LABEL[zone]} · registered with ${listed} cards` : PILE_LABEL[zone]
        : top ? `${PILE_LABEL[zone]} · top: ${top.faceUp ? cardName(top, info(cardCode(top))) : "face-down card"}` : `${PILE_LABEL[zone]} · empty`;
      return <button key={zone} type="button" className={s.pile} data-testid={`seat-pile-${seat}-${zone}`} data-empty={count ? undefined : ""} aria-disabled={locked || undefined} title={title}
        aria-label={`${name} ${PILE_LABEL[zone]}: ${held}. ${locked ? "Private" : "Open"}`}
        onClick={event => { if (locked) return; if (zone === "deck" && onDeck) onDeck(event.currentTarget); else onPile(zone, event.currentTarget); }}>
        {code ? <img className={s.art} src={cardArt(code, "small")} alt="" draggable={false} /> : null}
        <span className={s.label}>{short}</span>{count ? <b className={s.count}>{count}</b> : null}
      </button>;
    })}
  </div>;
}
