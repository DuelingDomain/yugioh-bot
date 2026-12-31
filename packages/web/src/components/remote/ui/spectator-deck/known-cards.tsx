"use client";

import { useEffect, useRef, useState } from "react";
import { Disclosure } from "./disclosure";
import { Icon } from "../icons";
import d from "./spectator-deck.module.css";

/** A card every spectator may know: revealed in hand, read by the player's camera, or face up on the field. */
export type DeckCard = { key: string; cardId: number; name: string; kind: "hand" | "read" | "field" };
type OpenCard = (card: DeckCard, anchor: DOMRect) => void;

const GROUPS = [
  { kind: "hand", testid: "hand-strip", title: "In hand" },
  { kind: "read", testid: "tap-reads", title: "Recently read" },
  { kind: "field", testid: "public-cards", title: "On the field" },
] as const;

/** One entry for each card: the hand comes first, then recent reads, then the field. */
export function uniqueCards(cards: readonly DeckCard[]): DeckCard[] {
  const seen = new Set<number>();
  return GROUPS.flatMap(group => cards.filter(card => card.kind === group.kind && !seen.has(card.cardId) && !!seen.add(card.cardId)));
}

function CardButton({ card, onOpen }: { card: DeckCard; onOpen: OpenCard }) {
  return <button type="button" className={d.card} data-kind={card.kind} title={`${card.name}. ${GROUPS.find(group => group.kind === card.kind)?.title}`}
    onClick={event => onOpen(card, event.currentTarget.getBoundingClientRect())}>
    {card.kind === "hand" ? <Icon name="palm" /> : null}<span>{card.name}</span>
  </button>;
}

function CardList({ seat, cards, onOpen }: { /** Set only where this list is the one place a card shows: the test ids must stay unique. */ seat?: number; cards: readonly DeckCard[]; onOpen: OpenCard }) {
  return <>{GROUPS.map(group => {
    const items = cards.filter(card => card.kind === group.kind);
    return items.length ? <section key={group.kind}>
      <h3 className={d.listTitle}>{group.title}</h3>
      <ul className={d.list} data-testid={seat === undefined ? undefined : `${group.testid}-${seat}`} aria-label={group.title}>{items.map(card => <li key={card.key}><CardButton card={card} onOpen={onOpen} /></li>)}</ul>
    </section> : null;
  })}</>;
}

/** 3 and 4 seats: one button in the nameplate that lists the known cards. */
export function KnownCardsButton({ seat, name, cards, faceDown, onOpen }: { seat: number; name: string; cards: readonly DeckCard[]; faceDown: number; onOpen: OpenCard }) {
  if (!cards.length && !faceDown) return null;
  return <Disclosure label={`${name}'s known cards: ${cards.length}`} testid={`known-all-${seat}`} className={d.tool} button={<><Icon name="card" /><b>{cards.length}</b></>}>
    {close => <div className={d.listBox}>
      {faceDown ? <p className={d.set} data-testid={`set-count-${seat}`}>{faceDown} Set</p> : null}
      <CardList seat={seat} cards={cards} onOpen={(card, anchor) => { close(); onOpen(card, anchor); }} />
    </div>}
  </Disclosure>;
}

/** 1v1: one line under the camera. It shows as many cards as fit; "+N" lists the rest. */
export function KnownCardsStrip({ seat, name, cards, faceDown, onOpen }: { seat: number; name: string; cards: readonly DeckCard[]; faceDown: number; onOpen: OpenCard }) {
  const row = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(3);
  useEffect(() => {
    const node = row.current; if (!node || typeof ResizeObserver === "undefined") return;
    // Each card needs about 176 px for a name a person can read.
    const measure = () => setRoom(Math.max(1, Math.floor(node.clientWidth / 176)));
    measure(); const observer = new ResizeObserver(measure); observer.observe(node); return () => observer.disconnect();
  }, []);
  const shown = cards.slice(0, room);
  return <div className={d.strip} role="group" aria-label={`${name}'s known cards`} data-testid={`known-${seat}`}>
    <span className={d.stripLabel}>Known</span>
    <div ref={row} className={d.chips}>
      {shown.length ? GROUPS.map(group => {
        const items = shown.filter(card => card.kind === group.kind);
        return items.length ? <ul key={group.kind} className={d.group} data-testid={`${group.testid}-${seat}`} aria-label={group.title}>{items.map(card => <li key={card.key}><CardButton card={card} onOpen={onOpen} /></li>)}</ul> : null;
      }) : <span className={d.none}>No known cards yet</span>}
    </div>
    {faceDown ? <span className={d.set} data-testid={`set-count-${seat}`}>{faceDown} Set</span> : null}
    {cards.length > shown.length ? <Disclosure up label={`${cards.length - shown.length} more known cards of ${name}`} testid={`known-all-${seat}`} className={d.tool} button={<b>+{cards.length - shown.length}</b>}>
      {close => <div className={d.listBox}><CardList cards={cards.slice(shown.length)} onOpen={(card, anchor) => { close(); onOpen(card, anchor); }} /></div>}
    </Disclosure> : null}
  </div>;
}
