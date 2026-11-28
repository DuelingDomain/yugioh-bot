'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { RemoteActionProposal, TwinCard } from '@yugidraft/shared/remote';
import { fieldCameraStamp, playerStamp } from '@/lib/remote/field-timing';
import s from './remote-ui.module.css';

const DESTINATIONS = [
  ['gy', 'GY'], ['banish', 'Banished'], ['banish-down', 'Banished face-down'], ['hand', 'Hand'],
  ['set', 'Set face-down'], ['deck-top', 'Deck top'], ['deck-shuffle', 'Deck shuffle'],
  ['extra-down', 'Extra Deck face-down'], ['extra-up', 'Extra Deck face-up Pendulum'], ['keep', 'Still here / mistake'],
] as const;
export type FieldDepartureChoice = typeof DESTINATIONS[number][0];
export type PendingFieldDeparture = {
  ref: string;
  name: string;
  origin: { zone: string; slot?: number };
  observedAt: number;
  cardId?: number;
  arrival?: { zone: 'graveyard' | 'banished'; faceUp: boolean };
};
type DepartureRow = PendingFieldDeparture & { busy?: boolean; playerChoice?: boolean; error?: string };
const WAIT_MS = 5000;
const pending = new Map<string, { items: Map<string, DepartureRow>; cancel(ref: string): void }>();
const keyOf = (scope: string, seat: number) => `${scope}:${seat}`;
export const pendingFieldDepartureRefs = (scope: string, seat: number): readonly string[] => [...(pending.get(keyOf(scope, seat))?.items.keys() ?? [])];

export function confirmTapFieldPresence(scope: string, seat: number, ref: string) {
  const queue = pending.get(keyOf(scope, seat));
  if (!queue?.items.get(ref)?.playerChoice) queue?.cancel(ref);
}

export function noteFieldPileArrival(scope: string, seat: number, zone: 'graveyard' | 'banished', cardId: number, faceUp: boolean): boolean {
  const matches = [...(pending.get(keyOf(scope, seat))?.items.values() ?? [])].filter(item => item.cardId === cardId);
  if (matches.length !== 1 || matches[0].busy) return false;
  matches[0].arrival = { zone, faceUp };
  return true;
}

export function fieldDepartureMove(item: PendingFieldDeparture, card: TwinCard, seat: number, choice: FieldDepartureChoice, automatic: boolean): Extract<RemoteActionProposal, { type: 'twin.move' }> {
  const move = { type: 'twin.move' as const, actorSeat: seat, seat, cardRef: item.ref, fieldDeparture: true as const,
    ...(card.faceUp && card.name ? { name: item.name } : {}),
    ...(automatic ? { source: 'auto' as const, cam: fieldCameraStamp(undefined, 'camera', 'departure-default', item.observedAt) }
      : { confirmed: true, cam: playerStamp('departure-choice') }) };
  switch (choice) {
    case 'keep': return { ...move, ...item.origin, faceUp: card.faceUp, position: card.position };
    case 'set': return { ...move, ...item.origin, faceUp: false, position: card.position };
    case 'hand': return { ...move, zone: 'hand', faceUp: false, position: 'attack' };
    case 'deck-top': case 'deck-shuffle': return { ...move, zone: 'deck', faceUp: false, position: 'attack', deckPlacement: choice === 'deck-top' ? 'top' : 'shuffle' };
    case 'extra-down': case 'extra-up': return { ...move, zone: 'extra', faceUp: choice === 'extra-up', position: 'attack', ...(choice === 'extra-up' ? { pendulum: true } : {}) };
    case 'banish': case 'banish-down': return { ...move, zone: 'banished', faceUp: choice === 'banish', position: 'attack' };
    case 'gy': return { ...move, zone: 'graveyard', faceUp: true, position: 'attack' };
  }
}

export function useFieldDepartures(scope: string, seat: number, save: (item: PendingFieldDeparture, choice?: FieldDepartureChoice) => Promise<boolean>) {
  const [rows, setRows] = useState<DepartureRow[]>([]);
  const saveRef = useRef(save); saveRef.current = save;
  const key = keyOf(scope, seat);
  const queue = useMemo(() => {
    const items = new Map<string, DepartureRow>();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const show = () => setRows([...items.values()]);
    const untimer = (ref: string) => { clearTimeout(timers.get(ref)); timers.delete(ref); };
    const cancel = (ref: string) => { untimer(ref); if (items.delete(ref)) show(); };
    async function choose(ref: string, choice?: FieldDepartureChoice) {
      const item = items.get(ref);
      if (!item || item.busy) return;
      untimer(ref);
      item.busy = true; item.playerChoice = choice !== undefined; item.error = undefined; show();
      try {
        if (!await saveRef.current(item, choice)) throw new Error('Could not save the destination. Choose again.');
        if (items.get(ref) === item) cancel(ref);
      } catch (error) {
        if (items.get(ref) !== item) return;
        item.busy = false; item.playerChoice = false;
        item.error = error instanceof Error ? error.message : 'Could not save the destination. Choose again.';
        show();
      }
    }
    return {
      items, cancel, choose,
      add(card: TwinCard, observedAt: number, wait: number | null = WAIT_MS) {
        if (items.has(card.ref) || card.token || card.ownerSeat !== undefined) return;
        const origin = card.zone === 'departing' ? card.departedFrom : card;
        if (!origin) return;
        items.set(card.ref, { ref: card.ref, name: card.faceUp ? card.name ?? 'Card' : 'Set card',
          origin: { zone: origin.zone, slot: origin.slot }, observedAt, cardId: card.cardId ?? card.passcode });
        if (wait !== null) timers.set(card.ref, setTimeout(() => void choose(card.ref), wait));
        show();
      },
      clear() { if (!items.size) return; for (const ref of items.keys()) untimer(ref); items.clear(); show(); },
    };
  }, [key]);
  useEffect(() => {
    pending.set(key, queue);
    return () => { pending.delete(key); queue.clear(); };
  }, [key, queue]);
  return { ...queue, rows };
}

export function FieldDepartureList({ queue }: { queue: ReturnType<typeof useFieldDepartures> }) {
  if (!queue.rows.length) return null;
  return <div className={`${s.depDock} ${s.departureChoices}`} data-testid="field-departures">
    <div className={s.depPanel} aria-label="Choose departure destinations">
      {queue.rows.map(item => <div key={item.ref} role="group" aria-label={`${item.name} left - where?`}>
        <b role="status">{item.name} left - where?</b>
        {DESTINATIONS.map(([choice, label]) => <button type="button" key={choice} className={`${s.btn} ${s.sm} ${s.q}`} disabled={item.busy} onClick={() => void queue.choose(item.ref, choice)}>{label}</button>)}
        {item.error ? <span role="alert">{item.error}</span> : null}
      </div>)}
    </div>
  </div>;
}
