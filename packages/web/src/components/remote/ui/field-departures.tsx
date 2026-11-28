'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RemoteActionProposal, TwinCard } from '@yugidraft/shared/remote';
import { fieldCameraStamp, playerStamp } from '@/lib/remote/field-timing';
import type { ClearMatSince } from './tap-preread';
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
  tapDefault?: { startedAt: number; clearMatSince: ClearMatSince };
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
    function tick(ref: string, timer: DepartureTimer, initial = false) {
      const item = items.get(ref);
      if (!item || timers.get(ref) !== timer) return;
      const now = performance.now();
      if (timer.deadline !== undefined) timer.remaining = Math.max(0, timer.deadline - now);
      if (document.hidden) {
        timer.deadline = undefined;
        if (item.secondsLeft !== undefined) item.secondsLeft = Math.ceil(timer.remaining / 1000);
        show();
        return;
      }
      if (timer.remaining === 0) { void choose(ref); return; }
      timer.deadline ??= now + timer.remaining;
      const secondsLeft = Math.ceil(timer.remaining / 1000);
      // A Tap departure starts with a clear frame. Display updates use the reader's latest sample.
      const tap = item.tapDefault;
      item.secondsLeft = !tap || initial || tap.clearMatSince(tap.startedAt, { refresh: false }) ? secondsLeft : undefined;
      timer.timeout = setTimeout(() => tick(ref, timer), timer.remaining - (secondsLeft - 1) * 1000);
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
      add(card: TwinCard, observedAt: number, wait: number | null = WAIT_MS, clearMatSince?: ClearMatSince) {
        if (items.has(card.ref) || card.token || card.ownerSeat !== undefined) return;
        const origin = card.zone === 'departing' ? card.departedFrom : card;
        if (!origin) return;
        items.set(card.ref, { ref: card.ref, name: card.faceUp ? card.name ?? 'Card' : 'Set card',
          origin: { zone: origin.zone, slot: origin.slot }, observedAt, cardId: card.cardId ?? card.passcode,
          tapDefault: clearMatSince ? { startedAt: performance.now(), clearMatSince } : undefined });
        if (wait === null) { show(); return; }
        const timer: DepartureTimer = { remaining: wait };
        timers.set(card.ref, timer);
        if (wait > 0) tick(card.ref, timer, true);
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
function FieldDepartureChip({ item, choose, destination }: { item: DepartureRow; choose: DepartureQueue['choose']; destination?: FieldDepartureChoice }) {
  const [expanded, setExpanded] = useState(false);
  const primary = DESTINATIONS.find(([choice]) => choice === destination) ?? DESTINATIONS[0];
  const likely = [primary[0] === 'gy' ? 'banish' : 'gy', 'hand', 'set'];
  const countdown = destination !== undefined && item.secondsLeft !== undefined && !item.busy;
  const button = ([choice, text]: typeof DESTINATIONS[number]) => <button type="button" key={choice}
    className={`${s.btn} ${s.sm} ${s.q}`} disabled={item.busy} onClick={() => void choose(item.ref, choice)}>{text}</button>;
  return <div className={s.departureChip} role="group" aria-label={`${item.name} left - where?`}>
    <div className={s.departureHeading}>
      <b role="status">{item.name} left</b>
      {countdown ? <span className={s.departureStatus}>→ {primary[1]} in {item.secondsLeft} s</span>
        : <span className={item.busy ? undefined : s.departureStatus}>{item.busy ? 'Saving…' : 'Choose where it went'}</span>}
    </div>
    {[primary, ...DESTINATIONS.filter(([choice]) => likely.includes(choice))].map(button)}
    <button type="button" className={`${s.btn} ${s.sm} ${s.q}`} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? 'Less' : 'More…'}</button>
    {expanded ? <div className={s.departureOptions}>
      {DESTINATIONS.filter(([choice]) => choice !== primary[0] && !likely.includes(choice)).map(button)}
    </div> : null}
    {item.error ? <span role="alert">{item.error}</span> : null}
  </div>;
}

export function FieldDepartureList({ queue, defaultChoice = item => fieldDepartureDefault(item.arrival) }: { queue: DepartureQueue; defaultChoice?: (item: PendingFieldDeparture) => FieldDepartureChoice | undefined }) {
  const list = useRef<HTMLDivElement>(null);
  const hasRows = queue.rows.length > 0;
  useLayoutEffect(() => {
    const choices = list.current;
    const slot = choices?.parentElement;
    const shell = slot?.parentElement;
    if (!choices || !slot?.classList.contains(s.departureSlot) || !shell) return;
    // The phone layout shows seat 1 first in a one-on-one duel.
    const firstSeat = slot.closest(`.${s.app}`)?.getAttribute('data-mode') === '1v1' ? s.s1 : s.s0;
    const camera = shell.querySelector(`.${s.stage} > .${firstSeat} .${s.cams}`);
    if (!camera) return;
    const measure = () => {
      const bounds = camera.getBoundingClientRect();
      choices.style.setProperty('--departure-camera-top', `${bounds.top - slot.getBoundingClientRect().top}px`);
      choices.style.setProperty('--departure-camera-height', `${bounds.height}px`);
    };
    measure();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    observer?.observe(shell);
    observer?.observe(camera);
    window.addEventListener('resize', measure);
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure); };
  }, [hasRows]);
  if (!hasRows) return null;
  return <div ref={list} className={s.departureChoices} role="region" aria-label="Choose departure destinations" data-testid="field-departures">
    {queue.rows.map(item => <FieldDepartureChip key={item.ref} item={item} choose={queue.choose} destination={item.secondsLeft === undefined ? undefined : defaultChoice(item)} />)}
  </div>;
}
