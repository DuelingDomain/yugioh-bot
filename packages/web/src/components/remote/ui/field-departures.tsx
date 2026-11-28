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
  tapDefault?: { startedAt: number; clearMatSince(since: number): boolean };
};
type DepartureRow = PendingFieldDeparture & { secondsLeft?: number; busy?: boolean; playerChoice?: boolean; error?: string };
type DepartureTimer = { remaining: number; deadline?: number; timeout?: ReturnType<typeof setTimeout> };
const WAIT_MS = 5000;
const pending = new Map<string, { items: Map<string, DepartureRow>; cancel(ref: string): void; show(): void }>();
const keyOf = (scope: string, seat: number) => `${scope}:${seat}`;
export const pendingFieldDepartureRefs = (scope: string, seat: number): readonly string[] => [...(pending.get(keyOf(scope, seat))?.items.keys() ?? [])];

export function confirmTapFieldPresence(scope: string, seat: number, ref: string) {
  const queue = pending.get(keyOf(scope, seat));
  if (!queue?.items.get(ref)?.playerChoice) queue?.cancel(ref);
}

export function noteFieldPileArrival(scope: string, seat: number, zone: 'graveyard' | 'banished', cardId: number, faceUp: boolean): boolean {
  const queue = pending.get(keyOf(scope, seat));
  if (!queue) return false;
  const matches = [...queue.items.values()].filter(item => item.cardId === cardId);
  if (matches.length === 1 && !matches[0].busy) {
    matches[0].arrival = { zone, faceUp };
    queue.show();
  }
  // The fan must not add a new copy while a matching ref is still awaiting a destination.
  return matches.length > 0;
}

export function fieldDepartureDefault(arrival?: PendingFieldDeparture['arrival']): FieldDepartureChoice {
  return arrival?.zone === 'banished' ? (arrival.faceUp ? 'banish' : 'banish-down') : 'gy';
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

type DepartureSaveResult = boolean | 'blocked' | 'waiting';

export function useFieldDepartures(scope: string, seat: number, save: (item: PendingFieldDeparture, choice?: FieldDepartureChoice, seenOnly?: boolean) => Promise<DepartureSaveResult>) {
  const [rows, setRows] = useState<DepartureRow[]>([]);
  const saveRef = useRef(save); saveRef.current = save;
  const key = keyOf(scope, seat);
  const queue = useMemo(() => {
    const items = new Map<string, DepartureRow>();
    const timers = new Map<string, DepartureTimer>();
    const show = () => setRows([...items.values()]);
    const untimer = (ref: string) => { clearTimeout(timers.get(ref)?.timeout); timers.delete(ref); };
    const cancel = (ref: string) => { untimer(ref); if (items.delete(ref)) show(); };
    async function choose(ref: string, choice?: FieldDepartureChoice, seenOnly = false) {
      const item = items.get(ref);
      if (!item || item.busy) return;
      if (!seenOnly) { untimer(ref); item.secondsLeft = undefined; }
      item.busy = true; item.playerChoice = choice !== undefined; item.error = undefined; show();
      try {
        const result = await (seenOnly ? saveRef.current(item, choice, true) : saveRef.current(item, choice));
        if (items.get(ref) !== item) return;
        if (result === true) cancel(ref);
        else if (result === 'waiting') {
          item.busy = false;
          const timer = timers.get(ref);
          if (timer?.remaining === 0) tick(ref, timer);
          else show();
        } else if (result === 'blocked') { item.busy = false; show(); }
        else throw new Error('Could not save the destination. Choose again.');
      } catch (error) {
        if (items.get(ref) !== item) return;
        untimer(ref);
        item.secondsLeft = undefined;
        item.busy = false; item.playerChoice = false;
        item.error = error instanceof Error ? error.message : 'Could not save the destination. Choose again.';
        show();
      }
    }
    function tick(ref: string, timer: DepartureTimer) {
      const item = items.get(ref);
      if (!item || timers.get(ref) !== timer) return;
      const now = performance.now();
      if (timer.deadline !== undefined) timer.remaining = Math.max(0, timer.deadline - now);
      if (document.hidden) {
        timer.deadline = undefined;
        item.secondsLeft = Math.ceil(timer.remaining / 1000);
        show();
        return;
      }
      if (timer.remaining === 0) { void choose(ref); return; }
      timer.deadline ??= now + timer.remaining;
      item.secondsLeft = Math.ceil(timer.remaining / 1000);
      timer.timeout = setTimeout(() => tick(ref, timer), timer.remaining - (item.secondsLeft - 1) * 1000);
      show();
    }
    return {
      items, cancel, choose, show,
      settleSeen(ref: string) {
        if (!items.get(ref)?.error) void choose(ref, undefined, true);
      },
      visibility() {
        for (const [ref, timer] of timers) {
          clearTimeout(timer.timeout);
          tick(ref, timer);
        }
      },
      add(card: TwinCard, observedAt: number, wait: number | null = WAIT_MS, clearMatSince?: (since: number) => boolean) {
        if (items.has(card.ref) || card.token || card.ownerSeat !== undefined) return;
        const origin = card.zone === 'departing' ? card.departedFrom : card;
        if (!origin) return;
        items.set(card.ref, { ref: card.ref, name: card.faceUp ? card.name ?? 'Card' : 'Set card',
          origin: { zone: origin.zone, slot: origin.slot }, observedAt, cardId: card.cardId ?? card.passcode,
          tapDefault: clearMatSince ? { startedAt: performance.now(), clearMatSince } : undefined });
        if (wait === null) { show(); return; }
        const timer: DepartureTimer = { remaining: wait };
        timers.set(card.ref, timer);
        if (wait > 0) tick(card.ref, timer);
        else { timer.timeout = setTimeout(() => tick(card.ref, timer), 0); show(); }
      },
      clear() { if (!items.size) return; for (const ref of items.keys()) untimer(ref); items.clear(); show(); },
    };
  }, [key]);
  useEffect(() => {
    pending.set(key, queue);
    document.addEventListener('visibilitychange', queue.visibility);
    return () => { pending.delete(key); document.removeEventListener('visibilitychange', queue.visibility); queue.clear(); };
  }, [key, queue]);
  return { ...queue, rows };
}

type DepartureQueue = ReturnType<typeof useFieldDepartures>;
function FieldDepartureChip({ item, choose, destination }: { item: DepartureRow; choose: DepartureQueue['choose']; destination: FieldDepartureChoice }) {
  const [expanded, setExpanded] = useState(false);
  const quick = ['gy', destination === 'gy' ? 'banish' : destination, 'hand', 'set'];
  const label = DESTINATIONS.find(([choice]) => choice === destination)?.[1];
  const button = ([choice, text]: typeof DESTINATIONS[number], extra = false) => <button type="button" key={choice}
    className={`${s.btn} ${s.sm} ${s.q}${extra ? ` ${s.departureExtra}` : ''}`} disabled={item.busy} onClick={() => void choose(item.ref, choice)}>{text}</button>;
  return <div role="group" aria-label={`${item.name} left - where?`} data-expanded={expanded || undefined}>
    <div className={s.departureHeading}>
      <b role="status">{item.name} left - where?</b>
      {item.secondsLeft !== undefined ? <span className={s.departureCountdown}>→ {label} in {item.secondsLeft} s</span> : null}
    </div>
    {DESTINATIONS.filter(([choice]) => quick.includes(choice)).map(option => button(option))}
    <button type="button" className={`${s.btn} ${s.sm} ${s.q} ${s.departureMore}`} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? 'Less' : 'More…'}</button>
    {DESTINATIONS.filter(([choice]) => !quick.includes(choice)).map(option => button(option, true))}
    {item.error ? <span role="alert">{item.error}</span> : null}
  </div>;
}

export function FieldDepartureList({ queue, defaultChoice = item => fieldDepartureDefault(item.arrival) }: { queue: DepartureQueue; defaultChoice?: (item: PendingFieldDeparture) => FieldDepartureChoice }) {
  if (!queue.rows.length) return null;
  return <div className={`${s.depDock} ${s.departureChoices}`} data-testid="field-departures">
    <div className={s.depPanel} aria-label="Choose departure destinations">
      {queue.rows.map(item => <FieldDepartureChip key={item.ref} item={item} choose={queue.choose} destination={item.secondsLeft === undefined ? 'gy' : defaultChoice(item)} />)}
    </div>
  </div>;
}
