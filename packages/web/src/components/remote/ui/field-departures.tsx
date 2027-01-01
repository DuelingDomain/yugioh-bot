'use client';

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { RemoteActionProposal, TwinCard } from '@yugidraft/shared/remote';
import { autoPilesEnabled } from '@/lib/remote/auto-piles';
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
  removalProven?: boolean;
  arrival?: { zone: 'graveyard' | 'banished'; faceUp: boolean };
  tapDefault?: { startedAt: number; clearMatSince: ClearMatSince };
  /** Tap mode: a quiet single line. It has no countdown and no automatic destination; the player opens it, answers it or dismisses it. */
  quiet?: boolean;
};
type DepartureRow = PendingFieldDeparture & { secondsLeft?: number; busy?: boolean; playerChoice?: boolean; error?: string };
type DepartureTimer = { remaining: number; deadline?: number; timeout?: ReturnType<typeof setTimeout> };
const WAIT_MS = 5000;
const pending = new Map<string, { items: Map<string, DepartureRow>; cancel(ref: string): void; show(): void }>();
const keyOf = (scope: string, seat: number) => `${scope}:${seat}`;
export const pendingFieldDeparture = (scope: string, seat: number, ref: string): PendingFieldDeparture | undefined =>
  pending.get(keyOf(scope, seat))?.items.get(ref);
export const pendingFieldDepartureRefs = (scope: string, seat: number): readonly string[] => [...(pending.get(keyOf(scope, seat))?.items.keys() ?? [])];

export function confirmTapFieldPresence(scope: string, seat: number, ref: string) {
  const queue = pending.get(keyOf(scope, seat));
  if (!queue?.items.get(ref)?.playerChoice) queue?.cancel(ref);
}

export function noteFieldPileArrival(scope: string, seat: number, zone: 'graveyard' | 'banished', cardId: number, faceUp: boolean): boolean {
  // With automatic piles off no row waits for a destination, so the fan itself adds the card.
  const queue = autoPilesEnabled() ? pending.get(keyOf(scope, seat)) : undefined;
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
    ...(automatic ? { source: 'auto' as const, cam: { ...fieldCameraStamp(undefined, 'camera', 'departure-default', item.observedAt),
      ...(item.removalProven ? { departureProven: true as const } : {}) } }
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
    // A quiet line the player dismissed stays away until the card is seen on the field again (cancel).
    const dismissed = new Set<string>();
    const show = () => setRows([...items.values()]);
    const untimer = (ref: string) => { clearTimeout(timers.get(ref)?.timeout); timers.delete(ref); };
    const cancel = (ref: string) => { untimer(ref); dismissed.delete(ref); if (items.delete(ref)) show(); };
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
      dismiss(ref: string) {
        if (items.get(ref)?.busy) return;
        untimer(ref); dismissed.add(ref);
        if (items.delete(ref)) show();
      },
      settleSeen(ref: string) {
        if (!items.get(ref)?.error) void choose(ref, undefined, true);
      },
      visibility() {
        for (const [ref, timer] of timers) {
          clearTimeout(timer.timeout);
          tick(ref, timer);
        }
      },
      add(card: TwinCard, observedAt: number, wait: number | null = WAIT_MS, clearMatSince?: ClearMatSince, removalProven = !!clearMatSince, quiet = false) {
        if (dismissed.has(card.ref)) return;
        const existing = items.get(card.ref);
        if (existing && (!removalProven || existing.removalProven || existing.busy) || card.token || card.ownerSeat !== undefined) return;
        const origin = card.zone === 'departing' ? card.departedFrom : card;
        if (!origin) return;
        untimer(card.ref);
        items.set(card.ref, { ref: card.ref, name: card.faceUp ? card.name ?? 'Card' : 'Set card',
          origin: { zone: origin.zone, slot: origin.slot }, observedAt, cardId: card.cardId ?? card.passcode,
          ...(removalProven ? { removalProven } : {}), ...(quiet ? { quiet } : {}),
          tapDefault: clearMatSince ? { startedAt: performance.now(), clearMatSince } : undefined });
        if (wait === null) { show(); return; }
        const timer: DepartureTimer = { remaining: wait };
        timers.set(card.ref, timer);
        if (wait > 0) tick(card.ref, timer, true);
        else { timer.timeout = setTimeout(() => tick(card.ref, timer), 0); show(); }
      },
      clear() { dismissed.clear(); if (!items.size) return; for (const ref of items.keys()) untimer(ref); items.clear(); show(); },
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
function FieldDepartureChip({ item, choose, dismiss, destination }: { item: DepartureRow; choose: DepartureQueue['choose']; dismiss: DepartureQueue['dismiss']; destination?: FieldDepartureChoice }) {
  const [expanded, setExpanded] = useState(false);
  const [opened, setOpened] = useState(false);
  const primary = DESTINATIONS.find(([choice]) => choice === destination) ?? DESTINATIONS[0];
  const likely = [primary[0] === 'gy' ? 'banish' : 'gy', 'hand', 'set'];
  const countdown = destination !== undefined && item.secondsLeft !== undefined && !item.busy;
  const button = ([choice, text]: typeof DESTINATIONS[number]) => <button type="button" key={choice}
    className={`${s.btn} ${s.sm} ${s.q}`} disabled={item.busy} onClick={() => void choose(item.ref, choice)}>{text}</button>;
  const question = `${item.name} left — choose where it went`;
  const quiet = !!item.quiet;
  const choices = <>
    {[primary, ...DESTINATIONS.filter(([choice]) => likely.includes(choice))].map(button)}
    <button type="button" className={`${s.btn} ${s.sm} ${s.q}`} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? 'Less' : 'More…'}</button>
    {expanded ? <div className={s.departureOptions}>
      {DESTINATIONS.filter(([choice]) => choice !== primary[0] && !likely.includes(choice) && (quiet || countdown || choice !== 'keep')).map(button)}
    </div> : null}
  </>;
  return <div className={s.departureChip} role="group" aria-label={question} data-quiet={quiet || undefined}
    data-notice-prompt={item.error || (!quiet && !countdown && !item.busy ? question : undefined)}>
    <div className={s.departureHeading}>
      <b>{question}</b>
      {countdown ? <span className={s.departureStatus}>→ {primary[1]} in {item.secondsLeft} s</span>
        : item.busy ? <span>Saving…</span> : null}
      {quiet ? <>
        <button type="button" className={`${s.btn} ${s.sm} ${s.q}`} aria-expanded={opened} onClick={() => setOpened(!opened)}>{opened ? 'Close' : 'Choose'}</button>
        <button type="button" className={`${s.btn} ${s.sm} ${s.q}`} disabled={item.busy} data-notice-dismiss="" onClick={() => dismiss(item.ref)}>Dismiss</button>
      </> : countdown ? null : <button type="button" className={`${s.btn} ${s.sm} ${s.q}`} disabled={item.busy} data-notice-dismiss="Still here" onClick={() => void choose(item.ref, "keep")}>Still here</button>}
    </div>
    {quiet ? (opened ? <div className={s.departureOptions}>{choices}</div> : null) : choices}
    {item.error ? <span className={s.departureError}>{item.error}</span> : null}
  </div>;
}

export function FieldDepartureList({ queue, defaultChoice = item => fieldDepartureDefault(item.arrival), compactOnPhone = false, dock }: {
  queue: DepartureQueue;
  /** History holds all destinations, including quiet tap reports. */
  dock?: HTMLElement | null;
  defaultChoice?: (item: PendingFieldDeparture) => FieldDepartureChoice | undefined;
  compactOnPhone?: boolean;
}) {
  const list = useRef<HTMLDivElement>(null);
  const rowsId = useId();
  const [expanded, setExpanded] = useState(false);
  const rows = queue.rows;
  const count = rows.length;
  const hasRows = count > 0;
  const collapsed = compactOnPhone && !expanded;
  useEffect(() => {
    if (!hasRows || !compactOnPhone) setExpanded(false);
  }, [hasRows, compactOnPhone]);

  useLayoutEffect(() => {
    const choices = list.current;
    const slot = choices?.parentElement;
    const shell = slot?.parentElement;
    const app = slot?.closest(`.${s.app}`);
    const mobile = window.matchMedia?.('(max-width: 900px)');
    if (!choices || !slot?.classList.contains(s.departureSlot) || !shell || !app || !mobile) return;
    const bar = shell.querySelector(`.${s.bar}`);
    const ownSeat = `.${s.seat}.${s.mine}`;
    const controls = shell.querySelectorAll(`.${s.lpstrip}, .${s.seat} .${s.sh}, .${s.seat} .${s.lp}, ${ownSeat} .${s.ptrack}, ${ownSeat} [data-feed-toolbar]${collapsed ? `, ${ownSeat} .${s.fwrap}` : ''}`);
    const minRoom = collapsed ? 40 : compactOnPhone ? 104 : 72;
    const measure = () => {
      if (!mobile.matches) return;
      const anchor = slot.getBoundingClientRect().top;
      const start = anchor + 4;
      const end = Math.min(app.getBoundingClientRect().bottom, bar?.getBoundingClientRect().top ?? Infinity) - 4;
      const occupied = [...controls].map(control => control.getBoundingClientRect())
        .filter(rect => rect.height > 0 && rect.bottom > start && rect.top < end)
        .sort((a, b) => a.top - b.top);
      // Use the first gap with room to operate the overlay, or the largest gap on a short viewport.
      let nextTop = start;
      let top = start;
      let room = 0;
      for (const rect of occupied) {
        const gap = rect.top - 4 - nextTop;
        if (gap > room) { top = nextTop; room = gap; }
        if (room >= minRoom) break;
        nextTop = Math.max(nextTop, rect.bottom + 4);
      }
      if (room < minRoom && end - nextTop > room) { top = nextTop; room = end - nextTop; }
      choices.style.setProperty('--departure-top', `${top - anchor}px`);
      choices.style.setProperty('--departure-room', `${room}px`);
    };
    measure();
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    observer?.observe(shell);
    observer?.observe(app);
    if (bar) observer?.observe(bar);
    controls.forEach(control => observer?.observe(control));
    app.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure);
    return () => {
      observer?.disconnect();
      app.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
    };
  }, [hasRows, collapsed, compactOnPhone]);
  if (dock) return createPortal(queue.rows.map(item => <FieldDepartureChip key={item.ref} item={item}
    choose={queue.choose} dismiss={queue.dismiss} destination={item.secondsLeft === undefined ? undefined : defaultChoice(item)} />), dock, 'departures');
  if (!hasRows) return null;
  return <div ref={list} className={s.departureChoices} role="region" aria-label="Choose departure destinations" data-testid="field-departures" data-collapsed={collapsed || undefined}>
    {compactOnPhone ? <button type="button" className={`${s.btn} ${s.departureSummary}`} aria-controls={rowsId} aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
      Left the field ({count})
    </button> : null}
    <div id={rowsId} className={s.departureRows}>
      {rows.map(item => <FieldDepartureChip key={item.ref} item={item} choose={queue.choose} dismiss={queue.dismiss} destination={item.secondsLeft === undefined ? undefined : defaultChoice(item)} />)}
    </div>
  </div>;
}
