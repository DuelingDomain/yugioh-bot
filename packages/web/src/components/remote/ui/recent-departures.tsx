'use client';
import { useState } from 'react';
import type { RemoteActionProposal, RemoteRoom } from '@yugidraft/shared/remote';
import { FIELD_LEAVE_DESTINATIONS, fieldLeaveLabel } from '@/lib/remote/field-proposals';
import { useAutoPiles } from '@/lib/remote/auto-piles';
import { inActivity } from '@/lib/activity/runtime';
import { useActivityTableSlot } from '@/lib/activity/table-slot';
import { playerStamp } from '@/lib/remote/field-timing';
import { cardCode, cardName } from './model';
import { cardInfo } from './catalog';
import s from './remote-ui.module.css';

const PILES = ['hand', 'deck', 'extra', 'graveyard', 'banished'];

/** The History list keeps corrections and targeted Undo available after an automatic move. */
export function RecentDepartures({ room, seat, onAction }: { room: RemoteRoom; seat: number; onAction(action: RemoteActionProposal): void }) {
  // With automatic piles off nobody is asked where a card went.
  const mine = useAutoPiles() && (room.solo || seat === room.mySeat);
  const activitySlot = useActivityTableSlot();
  const activity = !!activitySlot || inActivity();
  const piles = activity ? [...PILES, 'departing'] : PILES;
  const events = mine ? [...room.events].reverse().filter(e => e.action.type === 'twin.move' && e.action.seat === seat && e.action.source === 'auto' && e.action.cam?.by !== 'player' && ['hand','extra','graveyard','banished', ...(activity ? ['departing'] : [])].includes(e.action.zone)) : [];
  const seen = new Set<string>();
  const moved = events.flatMap(e => {
    if (e.action.type !== 'twin.move' || seen.has(e.action.cardRef)) return [];
    seen.add(e.action.cardRef);
    const ref=e.action.cardRef,card = room.state.seats[seat]?.twin.find(c => c.ref === ref);
    // A card that is back on the field (Undo) or moved on to another zone no longer counts as a departure.
    return card && piles.includes(card.zone) ? [{ card, id: e.id }] : [];
  });
  // Every card still without a pile stays listed (also one a new card pushed off its cell, or one past the newest 6).
  const parked = activity && mine ? (room.state.seats[seat]?.twin ?? []).filter(card => card.zone === 'departing' && !card.token && card.ownerSeat === undefined) : [];
  const items = [
    ...parked.map(card => ({ card, id: moved.find(item => item.card.ref === card.ref)?.id ?? `departing:${card.ref}` })),
    ...moved.filter(item => !parked.some(card => card.ref === item.card.ref)).slice(0, 6),
  ];
  const [open, setOpen] = useState(false);
  if (!items.length) return null;
  const live = room.status === 'active' && !room.state.ended && !room.state.seats[seat]?.eliminated;
  return <div data-testid="recent-departures" data-notice-size={items.length}>
    <button type="button" className={s.depChip} aria-expanded={open} onClick={() => setOpen(!open)}>Left the field ({items.length})</button>
    {open ? <div className={s.depPanel}>
      {items.map(({ card, id }) => {
      const change = [...room.state.undoHistory??[]].sort((a,b)=>b.order-a.order).find(e => !e.undone && e.actorSeat === (room.solo ? seat : room.mySeat) && e.cards.includes(`${seat}:${card.ref}`));
      const question = `${cardName(card, cardInfo(cardCode(card)))} left — choose where it went`;
      const parkedCard = card.zone === 'departing';
      return <div key={id} role="group" aria-label={question}>
        <b>{question}</b><span> → {parkedCard ? 'off the field' : fieldLeaveLabel(card.zone,card.faceUp)}</span>
        {FIELD_LEAVE_DESTINATIONS.map(d => <button type="button" className={`${s.btn} ${s.sm} ${s.q}`} key={d.title} disabled={!live || !piles.includes(card.zone) || card.zone === d.zone && (d.zone !== 'banished' || card.faceUp === !('down' in d))} onClick={() => onAction({type:'twin.move',actorSeat:room.solo?seat:room.mySeat,seat,cardRef:card.ref,zone:d.zone,confirmed:true,cam:playerStamp('recent-departure'),...(parkedCard?{fieldDeparture:true as const,...(d.zone==='hand'?{faceUp:false,position:'attack' as const}:{})}:{}),...(d.zone === 'banished' ? {faceUp:!('down' in d)} : d.zone === 'graveyard' ? {faceUp:true} : d.zone === 'extra'&&card.faceUp&&/pendulum/i.test(cardInfo(cardCode(card))?.type??'')?{faceUp:true,pendulum:true}:d.zone === 'deck' || d.zone === 'extra' ? {faceUp:false} : {})})}>{d.title}</button>)}
        <button type="button" className={`${s.btn} ${s.sm} ${s.q}`} disabled={!live || !change || !!change.reason} title={change?.reason} onClick={() => { if (change) onAction({type:'undo',actorSeat:room.solo?seat:room.mySeat,targetActionId:change.actionId,cam:playerStamp('recent-departure-undo')}); }}>Undo</button>
      </div>;
      })}
    </div> : null}
  </div>;
}
