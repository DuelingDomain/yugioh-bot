'use client';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { RemoteActionProposal, RemoteRoom } from '@yugidraft/shared/remote';
import { FIELD_LEAVE_DESTINATIONS, fieldLeaveLabel } from '@/lib/remote/field-proposals';
import { useAutoPiles } from '@/lib/remote/auto-piles';
import { inActivity } from '@/lib/activity/runtime';
import { useActivityTableSlot } from '@/lib/activity/table-slot';
import { playerStamp } from '@/lib/remote/field-timing';
import { cardCode, cardName } from './model';
import { cardInfo } from './catalog';
import s from './remote-ui.module.css';

/** A card that just left the field shows as a small note for this long. */
const NOTE_MS = 8000;
const NOTE_MAX = 3;
const PILES = ['hand', 'deck', 'extra', 'graveyard', 'banished'];
/** Free space left of the camera box (px) below which the notes stay at the box corner. */
const MIN_FREE = 24;
type Anchor = { l: number; b: number; w: number; h: number };

/**
 * Cards the camera just sent away from the field (the default destination, or a pile it saw). A floating overlay on the left: it never moves the board.
 * Each new card shows as a compact note that fades by itself; a click on it opens that card's destinations. The summary chip
 * stays and lists every kept card, so a destination can be fixed later. Nothing here takes focus.
 * DuelCam Activity: this chip is the one departure notice. It also lists every card that is off the field with no pile yet
 * (`departing`), and no notes pop up over the camera.
 */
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
  const [open, setOpen] = useState<string | null>(null);
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set());
  const [, tick] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  // When each entry first showed here. Entries that were already there at mount (a reload, a late join) never pop up as notes.
  const firstSeen = useRef(new Map<string, number>());
  const mounted = useRef(false);
  for (const { id } of items) if (!firstSeen.current.has(id)) firstSeen.current.set(id, mounted.current ? Date.now() : 0);
  const now = Date.now();
  const fresh = activity ? [] : items.filter(({ id }) => !gone.has(id) && (firstSeen.current.get(id) ?? 0) > 0 && now - firstSeen.current.get(id)! < NOTE_MS);
  const nextEnd = Math.min(...fresh.map(({ id }) => firstSeen.current.get(id)! + NOTE_MS));
  useEffect(() => { mounted.current = true; }, []);
  useEffect(() => {
    if (!Number.isFinite(nextEnd)) return;
    const timer = setTimeout(() => tick(n => n + 1), Math.max(50, nextEnd - Date.now() + 20));
    return () => clearTimeout(timer);
  }, [nextEnd]);
  // A panel for a card that dropped out of the list (Undo, or more than 6 newer cards) closes.
  const openGone = !!open && open !== 'all' && !items.some(({ id }) => id === open);
  useEffect(() => { if (openGone) setOpen(null); }, [openGone]);
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(null); };
    // Escape closes this panel first: the capture phase and stopPropagation keep the table's own Escape handlers (drawers, prompts) from acting on the same key.
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); setOpen(null); } };
    document.addEventListener('pointerdown', away, true); document.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('pointerdown', away, true); document.removeEventListener('keydown', key, true); };
  }, [open]);
  // On a wide screen the overlay sits at the bottom left of this seat's camera box. It starts in the free space left of the box when there is some (no LP, zone or toolbar is covered), so it covers less of the picture.
  // It is fixed, so it moves nothing.
  // Without a camera box to measure (a layout that hides it) CSS puts it above the dock and the phase bar.
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const has = items.length > 0;
  useLayoutEffect(() => {
    if (!has) return;
    const boxSelector = `[data-testid="feed-box-${seat}"]`;
    const measure = () => {
      let next: Anchor | null = null;
      const box = document.querySelector<HTMLElement>(boxSelector), r = box?.getBoundingClientRect();
      const toolbar = box?.querySelector('[data-feed-toolbar]')?.getBoundingClientRect();
      const aboveToolbar = toolbar && toolbar.height > 0 ? window.innerHeight - toolbar.top + 8 : 0;
      if (window.innerWidth > 900) {
        if (box && r && r.width >= 160 && r.height >= 100) {
          // Rule: the notes start at the seat's left edge whenever the camera box leaves more than MIN_FREE px free there, so they cover only the picture part (note width minus free space) that the free space cannot hold.
          // Starting at the seat edge never clips and never covers more than starting at the box corner would. With no free space they sit at the box corner.
          const seatLeft = document.querySelector<HTMLElement>(`[data-testid="seat-${seat}"]`)?.getBoundingClientRect().left ?? r.left;
          const left = r.left - seatLeft > MIN_FREE ? Math.round(seatLeft) + 8 : Math.round(r.left) + 8;
          // Over the picture, the notes sit above the "revealed in hand" chip when that one is there.
          const chip = box.querySelector<HTMLElement>(`.${s.hover}`)?.getBoundingClientRect();
          const bottom = chip && chip.height > 0 ? window.innerHeight - chip.top + 8 : window.innerHeight - r.bottom + 8;
          next = { l: left, b: Math.round(Math.max(bottom, aboveToolbar)), w: Math.round(r.right) - left - 8, h: Math.round(r.height) - 16 };
        }
      } else {
        // On a phone the turn and phase bar sits above the dock. The overlay goes above that bar, so it never covers it.
        const r = document.querySelector<HTMLElement>('[data-testid="rail"]')?.getBoundingClientRect();
        if (r && r.height > 0) next = { l: 0, b: Math.round(Math.max(window.innerHeight - r.top + 8, aboveToolbar)), w: 0, h: 0 };
      }
      if (!next && aboveToolbar > 0) next = { l: 0, b: Math.round(aboveToolbar), w: 0, h: 0 };
      setAnchor(prev => prev?.l === next?.l && prev?.b === next?.b && prev?.w === next?.w && prev?.h === next?.h ? prev : next);
    };
    measure();
    // The camera box changes size with the window and with the layout. The chip appears and goes inside the box.
    // Both observers fire in bursts (the feed redraws often), so the measuring runs at most once per frame.
    let frame = 0;
    const schedule = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; measure(); }); };
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule), mutate = new MutationObserver(schedule);
    for (const element of [document.querySelector(boxSelector), document.querySelector(`${boxSelector} [data-feed-toolbar]`), document.querySelector(`[data-testid="seat-${seat}"]`)]) if (element) resize?.observe(element);
    const box = document.querySelector(boxSelector); if (box) mutate.observe(box, { childList: true, subtree: true });
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', schedule, true);
    return () => { resize?.disconnect(); mutate.disconnect(); cancelAnimationFrame(frame); window.removeEventListener('resize', measure); window.removeEventListener('scroll', schedule, true); };
  }, [has, seat]);
  if (!items.length) return null;
  const live = room.status === 'active' && !room.state.ended && !room.state.seats[seat]?.eliminated;
  const shown = open ? items.filter(({ id }) => open === 'all' || id === open) : [];
  const notes = open ? [] : fresh.slice(0, NOTE_MAX);
  return <div ref={root} className={s.depDock} data-testid="recent-departures"
    style={anchor ? { '--dep-b': `${anchor.b}px`, ...(anchor.w ? { '--dep-l': `${anchor.l}px`, '--dep-w': `${anchor.w}px`, '--dep-h': `${anchor.h}px` } : {}) } as CSSProperties : undefined}>
    {shown.length ? <div className={s.depPanel}>
      {shown.map(({ card, id }) => {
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
    <div className={s.depNotes} role="status">
      {notes.map(({ card, id }) => <button type="button" key={id} className={s.depNote} onClick={() => { setOpen(id); setGone(g => new Set(g).add(id)); }}>
        <b>{cardName(card, cardInfo(cardCode(card)))} left — choose where it went</b>
      </button>)}
      {!open && fresh.length > NOTE_MAX ? <span className={s.depMore}>+{fresh.length - NOTE_MAX}</span> : null}
    </div>
    <button type="button" className={s.depChip} aria-expanded={open === 'all'} onClick={() => { setOpen(open === 'all' ? null : 'all'); setGone(new Set(items.map(i => i.id))); }}>Left the field ({items.length})</button>
  </div>;
}
