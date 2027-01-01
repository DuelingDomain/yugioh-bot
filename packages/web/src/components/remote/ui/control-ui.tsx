"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { RemoteActionProposal, RemoteRoom } from "@yugidraft/shared/remote";
import type { ControlOffer } from "@/lib/remote/card-logic";
import { isFieldSpell } from "@/lib/remote/field-legality";
import { isMonsterInfo, searchCards, type CardInfo } from "./catalog";
import { cardCode, cardName, cellsFor, type TwinCard, type ZoneKey } from "./model";
import { PopupFrame } from "./popup";
import type { useLayers } from "./use-layers";
import s from "./remote-ui.module.css";
import t from "./stats-tokens.module.css";
import c from "./control-ui.module.css";

type Act = (action: RemoteActionProposal) => Promise<RemoteRoom | null>;
const CENTER = { anchor: null, feed: null };
type Row = "monster" | "spell-trap" | "field";
const ROWS: Record<Row, readonly ZoneKey[]> = { monster: ["m1", "m2", "m3", "m4", "m5"], "spell-trap": ["s1", "s2", "s3", "s4", "s5"], field: ["f"] };
const ROW_NAME: Record<Row, string> = { monster: "Monster Zone", "spell-trap": "Spell & Trap Zone", field: "Field Zone" };
/** The Field Zone is one cell, so it has no slot number. */
const slotOf = (key: ZoneKey) => key === "f" ? undefined : Number(key[1]);
const zoneText = (key: ZoneKey) => key === "f" ? "Field Zone" : `${ROW_NAME[key[0] === "m" ? "monster" : "spell-trap"]} ${key[1]}`;
/** The row a card belongs in by its type. An unread card counts as a monster. The player can always choose another row. */
const rowOfType = (info: CardInfo | undefined): Row => isFieldSpell(info) ? "field" : knownNonMonster(info) ? "spell-trap" : "monster";
/** A card the player gives away: what it is and how it lands. A card on the field keeps its own state (`card`); a card from the hand is made from this draft. */
type Give = { seat: number; row: Row; name: string; card?: TwinCard; draft?: { cardId: number; position: "attack" | "defense"; faceUp: boolean } };
type Position = "attack" | "defense";
/** One dialog. `card` and `equip` pick a card; `place` asks the row and the zone (and the position of a revived card); `hand` picks a card to give and how it lands. */
type View =
  | { step: "card"; seat: number; offer: ControlOffer }
  | { step: "place"; taker: number; from: number; card: TwinCard; revive: boolean; give?: boolean; position?: Position; row: Row }
  | { step: "hand"; seat: number; /** An empty zone of an opponent's field that was clicked: the chosen card goes straight there. */ target?: { seat: number; key: ZoneKey } }
  | { step: "equip"; seat: number; card: TwinCard };

/** A card that is known not to be a monster (a Spell or Trap in a Graveyard). An unread card is not excluded. */
const knownNonMonster = (info: CardInfo | undefined) => !!info?.type && !/monster/i.test(info.type);

/**
 * Control change and equip links on a Remote Duels table. A card that is revived from a Graveyard, or taken from the opponent's field,
 * moves to my side with one twin.control action; "Return control" sends it back. The row follows the card (Monster, Spell & Trap or Field Zone),
 * and the player can choose another one. A monster asks for its zone, because the column matters; a Spell, a Trap or a Field Spell goes to the first
 * free zone at once. A revived card also asks its position. An activated card that takes control (card logic) opens the picker by itself.
 * A monster that equips itself asks which monster it equips.
 */
export function useControlChange({ act, room, live, extraZones, layers, info, name, toast, fail = toast }: {
  act: Act; room: RemoteRoom; live: boolean; extraZones: boolean; layers: ReturnType<typeof useLayers>; info: (id: number | undefined) => CardInfo | undefined;
  name: (seat: number) => string; toast: (text: string) => void; fail?: (text: string) => void;
}) {
  const { solo, mySeat, state } = room;
  const [view, setView] = useState<View | null>(null);
  const may = useCallback((seat: number) => live && (solo || seat === mySeat), [live, solo, mySeat]);
  const open = (next: View) => { setView(next); layers.open("control"); };
  const close = () => { layers.close("control"); setView(null); };
  /** The empty zones of a row. A Trap Monster still holds its Spell & Trap Zone. */
  const freeZones = (seat: number, row: Row): ZoneKey[] => {
    const twin = state.seats[seat]?.twin ?? [], cells = cellsFor(twin, extraZones);
    return ROWS[row].filter(key => !cells[key]?.card && !(row === "spell-trap" && twin.some(item => item.trapZone === slotOf(key))));
  };
  const possessive = (seat: number) => seat === mySeat ? "your" : `${name(seat)}'s`;
  const fullText = (seat: number, row: Row) => row === "field"
    ? `There is already a card in ${possessive(seat)} Field Zone. Move it to the Graveyard first.`
    : `All of ${possessive(seat)} ${row === "monster" ? "Main Monster" : "Spell & Trap"} Zones are taken.`;
  const shownName = (card: TwinCard) => card.faceUp || card.publicIdentity ? cardName(card, info(cardCode(card))) : "The face-down card";
  const inPile = (card: TwinCard) => card.zone === "graveyard" || card.zone === "banished";
  /** The row a card goes to by default: the row it is in now, or the row of its type when it comes from a pile. */
  const rowFor = (card: TwinCard): Row => card.zone === "field" ? "field" : card.zone === "spell-trap" || card.zone === "pendulum" ? "spell-trap" : inPile(card) ? rowOfType(info(cardCode(card))) : "monster";
  /** A card that changes rows gets the position of its new row: a Continuous Spell does not keep Defense Position. */
  const rowPosition = (card: TwinCard, row: Row): { position?: Position } => rowFor(card) === row ? {} : { position: row === "monster" && !card.faceUp ? "defense" : "attack" };
  // One control change at a time: a second click while the first is still on its way does nothing, so no second proxy is made.
  const sending = useRef(false);
  const send = (action: RemoteActionProposal, saved: () => void) => {
    if (sending.current) return;
    sending.current = true;
    void act(action).then(updated => { sending.current = false; if (updated) saved(); }).catch(() => { sending.current = false; });
  };
  const said = (card: string, seat: number, key: ZoneKey) => toast(`${card} is now in ${possessive(seat)} ${zoneText(key)}. Undo takes it back.`);
  /** A control change with only one sensible destination: no dialog. */
  const moveNow = (actorSeat: number, from: number, to: number, card: TwinCard, row: Row, key: ZoneKey) => {
    const slot = slotOf(key);
    layers.close();
    send({ type: "twin.control", actorSeat, seat: from, toSeat: to, cardRef: card.ref, zone: row, ...(slot ? { slot } : {}), faceUp: card.faceUp }, () => said(shownName(card), to, key));
  };

  /** "Take control" from the card menu. A Spell, Trap or Field Spell on the field goes to the first free zone of its row; a monster asks for its zone. A card in a Graveyard also asks its position. */
  const take = (taker: number, fromSeat: number, card: TwinCard) => {
    const preferred = rowFor(card), preferredFree = freeZones(taker, preferred), revive = inPile(card);
    const row = preferredFree.length ? preferred : (["monster", "spell-trap", "field"] as const).find(candidate => freeZones(taker, candidate).length);
    if (!row) { fail(fullText(taker, preferred)); return false; }
    const free = freeZones(taker, row);
    // A monster that is used as a Continuous Spell can go to either row: ask.
    if (row === preferred && !revive && (free.length === 1 || row === "spell-trap" && !isMonsterInfo(info(cardCode(card))))) moveNow(solo ? taker : mySeat, fromSeat, taker, card, row, free[0]);
    else open({ step: "place", taker, from: fromSeat, card, revive, row });
    return true;
  };

  /** "Return control": a taken card goes back to its owner; the player picks the owner's zone. A Field Spell has one zone, so it goes at once. */
  const giveBack = (holder: number, card: TwinCard) => {
    const owner = card.ownerSeat; if (owner === undefined) return;
    const row = rowFor(card), free = freeZones(owner, row);
    if (!free.length) { fail(fullText(owner, row)); return; }
    if (row === "field") moveNow(solo ? holder : mySeat, holder, owner, card, row, free[0]);
    else open({ step: "place", taker: owner, from: holder, card, revive: false, give: true, row });
  };

  /** Give: my card on the field, or one made from the hand, goes to an opponent's free zone of the chosen row. The next click on such a zone does it. */
  const [giving, setGiving] = useState<Give | null>(null);
  const canGive = live && !solo && mySeat >= 0 && !room.spectator;
  useEffect(() => { if (giving && !canGive) setGiving(null); }, [giving, canGive]);
  useEffect(() => {
    if (!giving) return;
    const stop = (event: KeyboardEvent) => { if (event.key === "Escape" && !layers.layer) { event.preventDefault(); event.stopPropagation(); setGiving(null); } };
    window.addEventListener("keydown", stop, true);
    return () => window.removeEventListener("keydown", stop, true);
  }, [giving, layers.layer]);
  const alive = (seat: number) => !!state.seats[seat] && !state.seats[seat].eliminated;
  /** Every free zone that can receive a card of this row: living opponents only. */
  const giveTargets = (row: Row) => room.seats.filter(item => item.seat !== mySeat && alive(item.seat)).map(item => ({ seat: item.seat, name: item.displayName, slots: freeZones(item.seat, row) }));
  /** Starts the zone click for a card of mine on the field. An Extra Monster Zone card goes into a Main Monster Zone. */
  const startGive = (card: TwinCard) => {
    if (!canGive || card.token || !["monster", "extra-monster", "spell-trap", "field"].includes(card.zone)) return false;
    setGiving({ seat: mySeat, row: rowFor(card), name: card.faceUp || card.publicIdentity ? shownName(card) : "the face-down card", card });
    return true;
  };
  /** "Give control" from the card menu. Against one opponent the card goes to the first free zone of its row at once. With more opponents, or no free zone, the player picks. */
  const give = (card: TwinCard) => {
    if (!canGive || card.token) return false;
    const targets = giveTargets(rowFor(card)), only = targets.length === 1 ? targets[0] : undefined;
    if (!only?.slots.length || !["monster", "extra-monster", "spell-trap", "field"].includes(card.zone)) return startGive(card);
    setGiving(null);
    moveNow(mySeat, mySeat, only.seat, card, rowFor(card), only.slots[0]);
    return true;
  };
  /** The free zones of the chosen row on a seat that can take the card: an opponent's, alive. */
  const giveSlots = (seat: number): ZoneKey[] | undefined => giving && alive(seat) && seat !== giving.seat ? freeZones(seat, giving.row) : undefined;
  /** Sends the given card (or the card from the hand) into zone `key` of an opponent's field. `say` names the zone when the player did not click it. */
  const sendGiven = (sent: Give, seat: number, key: ZoneKey, say = false) => {
    const slot = slotOf(key), at = slot ? { slot } : {};
    const saved = () => { setGiving(now => now === sent ? null : now); if (say) said(sent.name, seat, key); };
    if (sent.card) send({ type: "twin.control", actorSeat: sent.seat, seat: sent.seat, toSeat: seat, cardRef: sent.card.ref, zone: sent.row, ...at, faceUp: sent.card.faceUp, ...rowPosition(sent.card, sent.row) }, saved);
    else if (sent.draft) send({ type: "twin.place", actorSeat: sent.seat, seat, zone: sent.row, give: true, card: { ref: crypto.randomUUID(), cardId: sent.draft.cardId, name: sent.name, ...at, faceUp: sent.draft.faceUp,
      position: sent.row !== "monster" ? "attack" : sent.draft.faceUp ? sent.draft.position : "defense" } }, saved);
  };
  const giveAt = (seat: number, key: ZoneKey, card: TwinCard | undefined): boolean => {
    if (!giving || card || !giveSlots(seat)?.includes(key)) return false;
    sendGiven(giving, seat, key);
    return true;
  };
  const rowOfKey = (key: ZoneKey) => (Object.keys(ROWS) as Row[]).find(row => ROWS[row].includes(key));
  /** A free zone on a living opponent's field. */
  const giveFreeZone = (seat: number, key: ZoneKey) => { const row = rowOfKey(key); return !!row && alive(seat) && seat !== mySeat && freeZones(seat, row).includes(key); };
  /** "Give a card from my hand here": opens the hand search with the clicked empty zone as the target. */
  const giveHere = (seat: number, key: ZoneKey) => { if (canGive && giveFreeZone(seat, key)) open({ step: "hand", seat: mySeat, target: { seat, key } }); };
  /** A suggestion chip: my card on the field goes to the opponent (control change), or one from the hand (a Kaiju) is given by its catalog id. Both then wait for the zone click. */
  const giveCard = (id: number, name: string, card?: TwinCard, row: Row = "monster") => {
    if (card) return startGive(card);
    if (!canGive) return false;
    setGiving({ seat: mySeat, row, name, draft: { cardId: id, position: "attack", faceUp: true } });
    return true;
  };
  /** The Give button next to the hand count: pick a card from my hand to give to an opponent's field. A second press cancels. */
  const giveFromHand = () => { if (giving) setGiving(null); else if (canGive) open({ step: "hand", seat: mySeat }); };

  const offer = (seat: number, wanted: ControlOffer | undefined) => {
    if (!wanted || !may(seat)) return;
    open({ step: "card", seat, offer: wanted });
  };

  /** A self-equipping monster in my Spell & Trap Zone: which monster does it equip? No link is made until the player clicks. */
  const askEquip = (seat: number, card: TwinCard) => {
    // Another popup or the inspector is open: wait. The caller asks again once the layer closes, so nothing is replaced.
    if (!may(seat) || layers.layer !== null) return false;
    open({ step: "equip", seat, card });
    return true;
  };

  const place = (v: Extract<View, { step: "place" }>, key: ZoneKey) => {
    const actorSeat = solo ? (v.give ? v.from : v.taker) : mySeat;
    const slot = slotOf(key), at = { zone: v.row, ...(slot ? { slot } : {}) };
    const position: { position?: Position } = v.revive ? { position: v.row === "monster" ? v.position ?? "attack" : "attack" } : rowPosition(v.card, v.row);
    // The player's own Graveyard: no control change, a plain move.
    if (v.from === v.taker) send({ type: "twin.move", actorSeat, seat: v.taker, cardRef: v.card.ref, ...at, faceUp: true, position: position.position ?? "attack" }, close);
    else send({ type: "twin.control", actorSeat, seat: v.from, toSeat: v.taker, cardRef: v.card.ref, ...at, faceUp: v.revive ? true : v.card.faceUp, ...position }, close);
  };

  const label = (card: TwinCard, seat: number, mine = false) => {
    const where = card.zone === "graveyard" ? "Graveyard" : card.zone === "field" ? "Field Zone" : card.zone === "spell-trap" ? `S${card.slot ?? ""}` : card.zone === "monster" ? `M${card.slot ?? ""}` : card.zone === "extra-monster" ? `EMZ${card.slot ?? ""}` : card.zone;
    const known = card.faceUp || card.publicIdentity || card.zone === "graveyard";
    return `${known ? cardName(card, info(cardCode(card))) : card.zone === "monster" || card.zone === "extra-monster" ? "Face-down monster" : "Face-down card"} · ${mine ? "yours" : name(seat)} · ${where}`;
  };
  const btn = `${s.btn} ${s.sm} ${s.q}`;

  let body: ReactNode = null, heading = "";
  if (view?.step === "card") {
    heading = view.offer.title;
    const revive = view.offer.kind === "revive";
    // A revive may use either Graveyard (own first); a take-control effect only reaches an opponent's face-up monster.
    const candidates = state.seats.flatMap(other => {
      if (other.eliminated || (!revive && other.seat === view.seat)) return [];
      return other.twin.filter(c => revive ? c.zone === "graveyard" && !knownNonMonster(info(cardCode(c))) : c.zone === "monster" || c.zone === "extra-monster")
        .filter(c => revive || c.faceUp || c.publicIdentity).map(c => ({ card: c, seat: other.seat }));
    }).sort((a, b) => Number(b.seat === view.seat) - Number(a.seat === view.seat));
    body = <>
      <div className={t.pick} style={{ maxHeight: 240 }}>
        {candidates.map(({ card, seat }) => <button key={`${seat}:${card.ref}`} type="button" className={btn} data-testid="control-pick"
          onClick={() => { if (!freeZones(view.seat, "monster").length) { fail(fullText(view.seat, "monster")); return; } setView({ step: "place", taker: view.seat, from: seat, card, revive, row: "monster" }); }}>{label(card, seat, seat === view.seat)}</button>)}
        {!candidates.length ? <p className={t.note} role="status">{revive ? "No monster in a Graveyard." : "No opponent monster on the field."} Use the card menu when the table does not show it yet.</p> : null}
      </div>
      <div className={t.row}><button type="button" className={`${s.btn} ${s.q}`} onClick={close} data-testid="control-dismiss">Not now</button></div>
    </>;
  } else if (view?.step === "place") {
    const shown = view.card.faceUp || view.card.publicIdentity || view.card.zone === "graveyard" ? cardName(view.card, info(cardCode(view.card))) : "The card";
    heading = view.give ? `Return ${shown} to ${name(view.taker)}: which zone?` : `${shown}: which zone?`;
    // A revived card has no battle position yet: ask. A card taken from the field keeps the position it has, and only a monster has one.
    const needsPosition = view.row === "monster" && (view.revive || view.from === view.taker), free = freeZones(view.taker, view.row);
    body = <>
      <RowSeg row={view.row} onRow={row => setView({ ...view, row })} id="control-row" />
      {needsPosition ? <PositionSeg position={view.position} onPosition={position => setView({ ...view, position })} id="control-position" /> : null}
      <div className={t.row} role="group" aria-label={ROW_NAME[view.row]}>
        {free.map(key => <button key={key} type="button" className={`${btn} ${c.zone}`} data-testid={`control-zone-${key.toUpperCase()}`} disabled={needsPosition && !view.position}
          aria-label={zoneText(key)} onClick={() => place(view, key)}>{key === "f" ? "Field Zone" : key.toUpperCase()}</button>)}
        {!free.length ? <p className={t.note} role="status">{fullText(view.taker, view.row)}</p> : null}
      </div>
      {needsPosition && !view.position ? <p className={t.chosen} role="status">Choose the position first.</p> : null}
      <div className={t.row}><button type="button" className={`${s.btn} ${s.q}`} onClick={close} data-testid="control-dismiss">Not now</button></div>
    </>;
  } else if (view?.step === "hand") {
    heading = "Give a card to an opponent";
    const target = view.target;
    /** The only zone this row can go to, when there is just one: the clicked empty zone, or one free zone on the whole table. */
    const onlyZone = (row: Row) => {
      if (target && ROWS[row].includes(target.key) && giveFreeZone(target.seat, target.key)) return target;
      const all = giveTargets(row).flatMap(item => item.slots.map(key => ({ seat: item.seat, key })));
      return !target && all.length === 1 ? all[0] : undefined;
    };
    body = <GiveHand targetRow={target && rowOfKey(target.key)} direct={row => !!onlyZone(row)} onClose={close} onChoose={(card, row, draft) => {
      const sent: Give = { seat: view.seat, row, name: card.name, draft: { cardId: card.id, ...draft } };
      const zone = onlyZone(row);
      close();
      // With one possible zone the card goes there at once. Otherwise the usual "click a zone" step starts.
      if (zone) { sendGiven(sent, zone.seat, zone.key, !target); return; }
      if (target) fail(ROWS[row].includes(target.key) ? "That zone is taken now. Click another free zone." : `${card.name} goes in a ${ROW_NAME[row]}. Click one.`);
      setGiving(sent);
    }} />;
  } else if (view?.step === "equip") {
    const card = view.card;
    heading = `${cardName(card, info(cardCode(card)))}: equipped to which monster?`;
    // Own monsters first, then the opponents'.
    const candidates = state.seats.flatMap(other => other.eliminated ? [] : other.twin.filter(c => (c.zone === "monster" || c.zone === "extra-monster") && c.ref !== card.ref).map(c => ({ card: c, seat: other.seat })))
      .sort((a, b) => Number(b.seat === view.seat) - Number(a.seat === view.seat));
    body = <>
      <div className={t.pick} style={{ maxHeight: 240 }}>
        {candidates.map(({ card: target, seat }) => <button key={`${seat}:${target.ref}`} type="button" className={btn} data-testid="equip-pick"
          onClick={() => { void act({ type: "twin.equip", actorSeat: solo ? view.seat : mySeat, seat: view.seat, cardRef: card.ref, target: { seat, ref: target.ref } }).then(done => { if (done) close(); }); }}>{label(target, seat, seat === view.seat)}</button>)}
        {!candidates.length ? <p className={t.note} role="status">No monster on the table yet. Use "Equipped to" in the card menu once it is placed.</p> : null}
      </div>
      <div className={t.row}><button type="button" className={`${s.btn} ${s.q}`} onClick={close} data-testid="control-dismiss">Not equipped</button></div>
    </>;
  }

  const node: ReactNode = layers.layer === "control" && view ? <PopupFrame at={CENTER} layer="control" label={heading} testid="control-dialog">
    <div className={t.dialog}><h3>{heading}</h3>{body}</div>
  </PopupFrame> : null;
  const giveOpponents = giving && canGive ? giveTargets(giving.row).filter(item => item.slots.length) : [];
  const bar = giving && canGive ? <div className={t.bar} role="toolbar" aria-label="Give a card" data-testid="give-bar">
    <span className={t.barText} role="status">{giveOpponents.length
      ? <>Click a free {ROW_NAME[giving.row]} on an opponent&apos;s field (or pick one below) for <b>{giving.name}</b>.</>
      : <>No opponent has a free {ROW_NAME[giving.row]} for <b>{giving.name}</b>. Choose another row, or free a zone first.</>}</span>
    <RowSeg row={giving.row} onRow={row => setGiving({ ...giving, row })} id="give-bar-row" />
    <span className={c.bar}>
      {giveOpponents.map(opp => (
        <span key={opp.seat} className={c.group}>
          {giveOpponents.length > 1 ? <span>{opp.name}:</span> : null}
          {opp.slots.map(key => (
            <button key={`${opp.seat}:${key}`} type="button" className={`${s.btn} ${s.sm} ${s.go} ${c.zone}`} data-testid={`give-slot-${opp.seat}-${key}`} aria-label={`${opp.name}, ${zoneText(key)}`}
              onClick={() => sendGiven(giving, opp.seat, key)}>
              {key === "f" ? "Field" : key.toUpperCase()}
            </button>
          ))}
        </span>
      ))}
    </span>
    <button type="button" className={`${s.btn} ${s.sm} ${s.q} ${c.zone}`} onClick={() => setGiving(null)} data-testid="give-cancel">Cancel <kbd>Esc</kbd></button>
  </div> : null;
  return { offer, take, giveBack, askEquip, node: <>{node}{bar}</>, may, give, giveSlots, giveAt, giveHere, giveCard, giveFromHand, giving: !!giving && canGive, canGive };
}

/** Which row the card goes to. */
function RowSeg({ row, onRow, id }: { row: Row; onRow: (row: Row) => void; id: string }) {
  return <div className={c.seg}><div className={s.seg} role="group" aria-label="Zone row">
    {([["monster", "Monster", "Main Monster Zone, M1 to M5"], ["spell-trap", "Spell/Trap", "Spell & Trap Zone, S1 to S5. Also for a monster that is placed as a Continuous Spell"], ["field", "Field Spell", "Field Zone"]] as const).map(([value, text, title]) =>
      <button key={value} type="button" aria-pressed={row === value} title={title} data-testid={`${id}-${value}`} onClick={() => onRow(value)}>{text}</button>)}
  </div></div>;
}

function PositionSeg({ position, onPosition, id }: { position?: Position; onPosition: (position: Position) => void; id: string }) {
  return <div className={s.seg} role="group" aria-label="Position">
    {(["attack", "defense"] as const).map(item => <button key={item} type="button" aria-pressed={position === item} data-testid={`${id}-${item}`} onClick={() => onPosition(item)}>{item === "attack" ? "Attack (ATK)" : "Defense (DEF)"}</button>)}
  </div>;
}

/** Search the catalog for the card in the hand, then ask where and how it lands. The row starts from the clicked zone, or from the card type; the player can change it (a monster placed as a Continuous Spell). */
function GiveHand({ targetRow, direct, onChoose, onClose }: { targetRow?: Row; /** This row has only one possible zone: no zone click follows. */ direct: (row: Row) => boolean; onChoose: (card: CardInfo, row: Row, draft: { position: Position; faceUp: boolean }) => void; onClose: () => void }) {
  const [query, setQuery] = useState(""); const [found, setFound] = useState<CardInfo[] | null>(null); const [chosen, setChosen] = useState<CardInfo | null>(null);
  const [position, setPosition] = useState<Position>("attack"); const [faceUp, setFaceUp] = useState(true); const [row, setRow] = useState<Row>("monster");
  useEffect(() => {
    // The name of the chosen card fills the box: no new search for it.
    const text = query.trim(); if (chosen || text.length < 2) { setFound(null); return; }
    let on = true; const timer = setTimeout(() => { void searchCards(text, true, 15).then(list => { if (on) setFound(list); }); }, 150);
    return () => { on = false; clearTimeout(timer); };
  }, [query, chosen]);
  const typing = { onKeyDown: (event: React.KeyboardEvent) => { if (event.key !== "Escape") event.stopPropagation(); } };
  return <>
    <label className={t.field}>Search a Monster, Spell or Trap by name
      <input className={t.num} style={{ width: "100%" }} type="text" autoComplete="off" placeholder="Monster, Spell or Trap name" value={query} data-autofocus data-testid="give-search" {...typing}
        onChange={event => { setQuery(event.target.value); setChosen(null); }} /></label>
    {found ? <div className={t.pick}>
      {found.map(card => <button key={card.id} type="button" className={`${s.btn} ${s.sm} ${s.q}`} data-testid="give-pick" onClick={() => { setChosen(card); setRow(targetRow ?? rowOfType(card)); setQuery(card.name); setFound(null); }}>{card.name}</button>)}
      {!found.length ? <p className={t.note} role="status">No card with that name.</p> : null}
    </div> : null}
    {chosen ? <>
      <p className={t.chosen} data-testid="give-chosen">{chosen.name}</p>
      <RowSeg row={row} onRow={setRow} id="give-row" />
      <div className={c.seg}>
        <div className={s.seg} role="group" aria-label="Face">
          {([true, false] as const).map(up => <button key={String(up)} type="button" aria-pressed={faceUp === up} data-testid={up ? "give-face-up" : "give-face-down"} onClick={() => setFaceUp(up)}>{up ? "Face-up" : "Face-down"}</button>)}
        </div>
        {row === "monster" && faceUp ? <PositionSeg position={position} onPosition={setPosition} id="give-position" /> : null}
      </div>
      {!faceUp ? <p className={t.note}>{row === "monster" ? "A face-down monster is in Defense Position. " : ""}A face-down card stays hidden from the other players. Only you can see what it is.</p> : null}
    </> : null}
    <div className={t.row}>
      <button type="button" className={`${s.btn} ${s.go}`} disabled={!chosen} data-testid="give-choose-zone" onClick={() => { if (chosen) onChoose(chosen, row, { position, faceUp }); }}>{chosen ? direct(row) ? targetRow ? "Give here" : "Give card" : "Choose a zone" : targetRow ? "Give here" : "Choose a zone"}</button>
      <button type="button" className={`${s.btn} ${s.q}`} onClick={onClose} data-testid="control-dismiss">Not now</button>
    </div>
  </>;
}
