/**
 * Changed-zone speedups, on drawn camera frames with the real pixel analyzer: a mat, cards that stand, turn, flip and
 * slide, and a skin-coloured arm. Only the detector and the reader are stand-ins; the detector costs simulated time.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFieldWatcher, type FieldEvent } from './field-watcher';
import { createFieldAnalyzer } from './field-motion';
import { createFieldCalibration, DEFAULT_FIELD_ORIENTATION, fieldCenter, fieldMatPoint, fieldZoneCells, type FieldZone } from './field-zones';
import { createDirtyZones, DIRTY_URGENT_MS } from './field-dirty-zones';
import { createZoneInstant, type ZoneInstantChange } from './zone-instant';
import { detectScene } from './detect-scene';
import { SceneRefiner } from './scene-refiner';
import type { ModelSession } from './runtime';
import type { TensorCtor } from './embed';
import { dirtyZoneRegion } from './field-dirty-roi';
import { zoneSpecsFromCalibration, type GrayFrame, type ZoneTier } from './zone-events';
import { boundsOf } from './geometry';
import { yugioh } from './games/yugioh';
import type { DetectedQuad, DetectOptions, FractionalBox, RecognitionResult } from './types';

const W = 320, H = 180, FULL_MS = 300, CROP_MS = 120, GAP_MS = 70, HOLD_MS = 1200;
const calibration = createFieldCalibration([{ x: .05, y: .05 }, { x: .95, y: .95 }]);
const cells = fieldZoneCells('normal', calibration.zoneSpacing, calibration.zones);
const centreOf = (zone: FieldZone) => { const c = cells.find(c => c.zone === zone)!; const p = fieldMatPoint({ x: c.x + c.w / 2, y: c.y + c.h / 2 }, calibration); return { x: p.x * W, y: p.y * H }; };

interface Card { id: string; zone: FieldZone; defense?: boolean; down?: boolean; /** One-colour sleeve, close to the mat's tone. */ flat?: boolean }
const CARD_W = 32, CARD_H = 46;
const boxOf = (card: Card) => { const c = centreOf(card.zone), w = card.defense ? CARD_H : CARD_W, h = card.defense ? CARD_W : CARD_H; return { x0: c.x - w / 2, y0: c.y - h / 2, w, h }; };
/** Portrait corner order, as the detector reports it: a Defense card's own top edge is on the right. */
const outlineOf = (card: Card): DetectedQuad => {
  const { x0, y0, w, h } = boxOf(card), tl = { x: x0 / W, y: y0 / H }, tr = { x: (x0 + w) / W, y: y0 / H }, br = { x: (x0 + w) / W, y: (y0 + h) / H }, bl = { x: x0 / W, y: (y0 + h) / H };
  return { quad: card.defense ? [tr, br, bl, tl] : [tl, tr, br, bl], kind: card.down ? 'face-down' : 'face-up', confidence: .95, partial: false };
};
const frontPixel = (id: string, u: number, v: number) => {
  const k = id.charCodeAt(0) - 64;
  if (u < .06 || u > .94 || v < .04 || v > .96) return [25, 25, 25];
  if (u > .12 && u < .88 && v > .18 && v < .70) return [60 + 140 * ((u * (1 + k % 3)) % 1), 40 + 130 * ((v * (1 + k % 2) + k * .17) % 1), 70 + 80 * Math.sin((25 + k * 4) * u) * Math.cos((20 + k * 3) * v)];
  if (u > .10 && u < .90 && v > .76 && v < .92) return v % .035 < .012 ? [65, 55, 45] : [220, 210, 180];
  return k % 2 ? [35, 145, 120] : [120, 60, 150];
};
const backPixel = (u: number, v: number) => u < .05 || u > .95 || v < .035 || v > .965 ? [225, 225, 230] : [40, 70, 190];

interface World { cards: Card[]; arm?: FieldZone; armShift?: number; gain: number }
function draw(world: World): ImageData {
  const data = new Uint8ClampedArray(W * H * 4);
  const boxes = world.cards.map(card => ({ card, ...boxOf(card) }));
  const arm = world.arm && { x: centreOf(world.arm).x + (world.armShift ?? 0), y: centreOf(world.arm).y };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let rgb: number[] = [32 + (x * 7 + y * 13) % 9, 34 + (x * 5 + y * 11) % 9, 40 + (x * 3 + y * 17) % 9];
    for (const b of boxes) {
      if (x < b.x0 || x >= b.x0 + b.w || y < b.y0 || y >= b.y0 + b.h) continue;
      const across = (x + .5 - b.x0) / b.w, down = (y + .5 - b.y0) / b.h;
      const u = b.card.defense ? down : across, v = b.card.defense ? 1 - across : down;
      rgb = b.card.down ? b.card.flat ? [72, 74, 82] : backPixel(u, v) : frontPixel(b.card.id, u, v);
    }
    // An arm from the near edge of the picture, over the zone.
    if (arm && Math.abs(x - arm.x) < 24 && y > arm.y - 30) rgb = [198, 142, 112];
    data.set([...rgb.map(c => c * world.gain), 255], (y * W + x) * 4);
  }
  return { width: W, height: H, data, colorSpace: 'srgb' };
}
const sure = (cardId: string): RecognitionResult => ({ candidates: [{ cardId, score: .95 }, { cardId: 'ZZ', score: .4 }], tier: 'sure', quality: { detected: true, cornersFound: true, framesUsed: 1, selectedFrameIndices: [0], sharpness: 20, fallback: false }, identityEmbedding: { space: 'art-box', values: Array.from({ length: 8 }, (_, i) => i === cardId.charCodeAt(0) - 65 ? 1 : 0) }, timingsMs: { sharpness: 0, detect: 0, warp: 0, embed: 0, search: 0, total: 40 }, backend: 'wasm' });

const inside = (box: FractionalBox, p: { x: number; y: number }) => p.x >= box.x && p.x <= box.x + box.w && p.y >= box.y && p.y <= box.y + box.h;
const grayOf = (image: ImageData): GrayFrame => { const data = new Uint8Array(W * H); for (let i = 0; i < W * H; i++) data[i] = (image.data[i * 4] * 77 + image.data[i * 4 + 1] * 150 + image.data[i * 4 + 2] * 29) >> 8; return { width: W, height: H, data }; };

function rig(cards: Card[], options: { zoneTier?: ZoneTier } = {}) {
  const world: World = { cards: structuredClone(cards), gain: 1 };
  let at = 1000, image: ImageData | undefined, drawn = '';
  const frame = () => { const key = JSON.stringify(world); if (key !== drawn) { drawn = key; image = draw(world); } return image!; };
  const passes: { at: number; opts: DetectOptions; path?: string }[] = [], events: (FieldEvent & { at: number })[] = [];
  let reads = 0;
  const visible = () => world.cards.filter(c => !world.arm || Math.abs(centreOf(c.zone).x - centreOf(world.arm).x) > 30);
  const watcher = createFieldWatcher({
    profile: yugioh, calibration, now: () => at, hidden: () => false, clone: async f => f,
    analyze: createFieldAnalyzer(),
    getPriors: () => ({ decklist: cards.map(c => c.id) }),
    ...(options.zoneTier ? { zoneInstant: { tier: options.zoneTier, maxPerSecond: 10 } } : {}),
    buffer: { sample: async () => ({ frame: frame(), at }), ...(options.zoneTier ? { gray: () => grayOf(frame()) } : {}) },
    recognizer: {
      detectCards: async (_frame, opts: DetectOptions = {}) => {
        passes.push({ at, opts });
        at += opts.region ? CROP_MS : FULL_MS;
        const region = opts.region;
        return visible().map(outlineOf).filter(c => !region || c.quad.some(p => inside(region, p)))
          .map(c => ({ ...c, partial: !!region && !c.quad.every(p => inside(region, p)) }));
      },
      recognize: async (_frames, opts) => {
        reads++;
        const centre = fieldCenter(opts!.card!);
        const hit = world.cards.reduce((best, c) => Math.hypot(centreOf(c.zone).x / W - centre.x, centreOf(c.zone).y / H - centre.y) < Math.hypot(centreOf(best.zone).x / W - centre.x, centreOf(best.zone).y / H - centre.y) ? c : best);
        return sure(hit.id);
      },
    },
  });
  // As the app does: each new card gets its saved ref at once.
  watcher.subscribe(e => { if (e.type === 'reading') return; events.push({ ...e, at }); if (e.type === 'placed') watcher.confirm(e.track.id, e.track.cardId, e.track.id, false); });
  const settle = () => new Promise<void>(r => setImmediate(r));
  const tick = async (count = 1) => { for (let i = 0; i < count; i++) { at += GAP_MS; await watcher.tick(); await settle(); } };
  const run = async (ms: number) => { const end = at + ms; while (at < end) await tick(); };
  const tracks = () => watcher.getSnapshot().tracks.filter(t => !t.removed);
  return {
    world, watcher, passes, events, tick, run, tracks, frame,
    get at() { return at; }, set at(v: number) { at = v; }, get reads() { return reads; },
    /** The board as the camera starts: every card is named, then the scene stays quiet. */
    async start() {
      await run(9000);
      const found = tracks();
      assert.deepEqual(found.map(t => `${t.zone}:${t.state}`).sort(), cards.map(c => `${c.zone}:identified`).sort(), 'the starting board is read');
      passes.length = 0; events.length = 0;
    },
    /** An arm covers the zone, changes the card, and leaves. Returns when the arm left. */
    async play(zone: FieldZone, change: () => void, atRelease?: () => void) {
      // A real reach lasts about a second and keeps moving, so detector passes run (and spend budget) under the hand.
      const reach = async (ms: number) => { const end = at + ms; for (let i = 0; at < end; i++) { world.armShift = i % 2 * 6; await tick(); } };
      world.arm = zone; await reach(HOLD_MS / 2); change(); await reach(HOLD_MS / 2); world.arm = undefined; world.armShift = undefined; atRelease?.(); passes.length = 0; events.length = 0;
      return at;
    },
    /** Tick until an event matches (or fail), and report the simulated time since `since`. */
    async until(since: number, match: (e: FieldEvent) => boolean, limit = 4000) {
      while (!events.some(match) && at - since < limit) await tick();
      const event = events.find(match);
      assert.ok(event, `no matching event within ${limit} ms: ${events.map(e => `${e.type} ${e.track.zone}`).join(', ') || 'none'}`);
      return { event, ms: event.at - since };
    },
  };
}
const board: Card[] = [{ id: 'A', zone: 'M1' }, { id: 'B', zone: 'M2' }, { id: 'C', zone: 'M4' }, { id: 'D', zone: 'M5' }, { id: 'E', zone: 'S2' }];
const targeted = (opts: DetectOptions) => !!opts.region && opts.turned === true;
const trackAt = (r: ReturnType<typeof rig>, zone: FieldZone) => r.tracks().find(t => t.zone === zone)!;
const summary = (r: ReturnType<typeof rig>) => r.tracks().map(t => `${t.id} ${t.zone} ${t.cardId} ${t.position} ${t.faceDown}`).sort();

test('a Monster turned to Defense on a crowded board keeps its card and moves after one cropped pass', async context => {
  const r = rig(board);
  try {
    await r.start();
    const before = trackAt(r, 'M2'), others = summary(r).filter(s => !s.startsWith(before.id)), reads = r.reads;
    const released = await r.play('M2', () => { r.world.cards[1].defense = true; });
    const { event, ms } = await r.until(released, e => e.type === 'moved');
    context.diagnostic(`ATK -> DEF: ${ms} ms after the arm left`);
    assert.deepEqual([event.track.id, event.track.cardId, event.track.zone, event.track.position, event.track.faceDown], [before.id, 'B', 'M2', 'defense', false]);
    assert.equal(r.passes.length, 1, 'one detector pass, then pixels');
    assert.ok(targeted(r.passes[0].opts), 'the pass is a crop around the changed zone, with the sideways check');
    const region = r.passes[0].opts.region!;
    assert.ok(region.w * region.h < .3, `crop area ${region.w * region.h}`);
    assert.ok(ms <= 500, `latency ${ms}`);
    assert.equal(r.reads, reads, 'the identity is kept: no new read');
    await r.run(2000);
    assert.deepEqual(summary(r).filter(s => !s.startsWith(before.id)), others, 'other cards are untouched');
    assert.deepEqual(r.events.map(e => e.type), ['moved']);
    assert.ok(r.passes.some(p => !p.opts.region), 'a whole-frame pass reconciles afterwards');
    // And back to Attack.
    const again = await r.play('M2', () => { r.world.cards[1].defense = false; });
    const back = await r.until(again, e => e.type === 'moved');
    assert.deepEqual([back.event.track.id, back.event.track.position], [before.id, 'attack']);
    assert.equal(r.reads, reads);
  } finally { r.watcher.dispose(); }
});

test('a face-up card turned face-down flips quickly on its own ref, and turns back up', async context => {
  const r = rig(board);
  try {
    await r.start();
    const before = trackAt(r, 'M4');
    const released = await r.play('M4', () => { r.world.cards[2].down = true; });
    const { event, ms } = await r.until(released, e => e.type === 'flipped');
    context.diagnostic(`face-up -> face-down: ${ms} ms after the arm left`);
    assert.deepEqual([event.track.id, event.track.zone, event.track.faceDown], [before.id, 'M4', true]);
    assert.ok(targeted(r.passes[0].opts));
    assert.ok(ms <= 550, `latency ${ms}`);
    await r.run(1500);
    assert.deepEqual(r.events.map(e => e.type), ['flipped'], 'no removal, no new card');
    const again = await r.play('M4', () => { r.world.cards[2].down = false; });
    const up = await r.until(again, e => (e.type === 'flipped' || e.type === 'placed') && !e.track.faceDown && e.track.cardId === 'C');
    context.diagnostic(`face-down -> face-up (with the read): ${up.ms} ms`);
    assert.equal(up.event.track.id, before.id);
    assert.equal(r.tracks().length, board.length);
  } finally { r.watcher.dispose(); }
});

test('a slide to the next zone crops both zones and keeps the ref', async context => {
  const r = rig(board);
  try {
    await r.start();
    const before = trackAt(r, 'M2'), reads = r.reads;
    const released = await r.play('M2', () => { r.world.cards[1].zone = 'M3'; });
    const { event, ms } = await r.until(released, e => e.type === 'moved');
    context.diagnostic(`slide M2 -> M3: ${ms} ms after the arm left`);
    assert.deepEqual([event.track.id, event.track.cardId, event.track.zone], [before.id, 'B', 'M3']);
    assert.ok(ms <= 500, `latency ${ms}`);
    assert.equal(r.reads, reads);
    await r.run(2000);
    assert.deepEqual(r.events.map(e => e.type), ['moved']);
    assert.equal(r.tracks().length, board.length);
  } finally { r.watcher.dispose(); }
});

test('a card put into an empty zone of a crowded board is found in a crop and read once', async context => {
  const r = rig(board);
  try {
    await r.start();
    const others = summary(r), reads = r.reads;
    const released = await r.play('S4', () => { r.world.cards.push({ id: 'F', zone: 'S4' }); });
    const { event, ms } = await r.until(released, e => e.type === 'placed');
    context.diagnostic(`new card in S4: ${ms} ms after the arm left`);
    assert.deepEqual([event.track.zone, event.track.cardId], ['S4', 'F']);
    assert.ok(targeted(r.passes[0].opts));
    assert.equal(r.reads, reads + 1);
    await r.run(2000);
    assert.deepEqual(summary(r).filter(s => others.includes(s)), others);
    assert.deepEqual(r.events.map(e => e.type), ['placed']);
  } finally { r.watcher.dispose(); }
});

test('an arm waved over cards, an arm resting on one and a flickering lamp change nothing', async () => {
  const r = rig(board);
  try {
    await r.start();
    const before = summary(r);
    for (const zone of ['M2', 'M4', 'S2'] as const) { r.world.arm = zone; await r.tick(2); r.world.arm = undefined; await r.tick(4); }
    assert.equal(r.passes.filter(p => targeted(p.opts)).length, 0, 'the picture returned: nothing is dirty');
    // A short rest of the arm on a card is not a departure, a turn or a flip.
    r.world.arm = 'M4'; await r.tick(3); r.world.arm = undefined; await r.run(1500);
    for (let i = 0; i < 12; i++) { r.world.gain = i % 2 ? 1 : .82; await r.tick(); }
    r.world.gain = 1; await r.run(2000);
    assert.equal(r.passes.filter(p => targeted(p.opts)).length, 0);
    assert.deepEqual(r.events.map(e => e.type), []);
    assert.deepEqual(summary(r), before);
  } finally { r.watcher.dispose(); }
});

test('a board wipe of three or more zones takes the whole frame and removes the cards', async () => {
  const r = rig(board);
  try {
    await r.start();
    const released = await r.play('M2', () => { r.world.cards = r.world.cards.filter(c => c.id === 'E'); });
    while (r.events.filter(e => e.type === 'removed').length < 4 && r.at - released < 6000) await r.tick();
    assert.equal(r.passes.filter(p => targeted(p.opts)).length, 0, 'no targeted crop');
    assert.deepEqual(r.events.filter(e => e.type === 'removed').map(e => e.track.zone).sort(), ['M1', 'M2', 'M4', 'M5']);
    assert.deepEqual(r.tracks().map(t => t.zone), ['S2']);
  } finally { r.watcher.dispose(); }
});

test('three zones that change at once take the whole frame', async () => {
  const r = rig(board);
  try {
    await r.start();
    // All three appear in the same frame, as the reach ends.
    const released = await r.play('M2', () => {}, () => { r.world.cards.push({ id: 'F', zone: 'M3' }, { id: 'G', zone: 'S3' }, { id: 'H', zone: 'S4' }); });
    while (r.events.filter(e => e.type === 'placed').length < 3 && r.at - released < 6000) await r.tick();
    assert.equal(r.passes.filter(p => targeted(p.opts)).length, 0);
    assert.deepEqual(r.events.filter(e => e.type === 'placed').map(e => `${e.track.zone} ${e.track.cardId}`).sort(), ['M3 F', 'S3 G', 'S4 H']);
  } finally { r.watcher.dispose(); }
});

test('a card taken off the board is removed by whole-frame passes only', async () => {
  const r = rig(board);
  try {
    await r.start();
    const before = trackAt(r, 'M4');
    const released = await r.play('M4', () => { r.world.cards.splice(2, 1); });
    const { event } = await r.until(released, e => e.type === 'removed');
    assert.equal(event.track.id, before.id);
    assert.equal(r.passes.filter(p => targeted(p.opts)).length, 0);
    assert.equal(r.tracks().length, board.length - 1);
  } finally { r.watcher.dispose(); }
});

test('the instant zone watch classifies a turned card without a read and the card keeps its name', async () => {
  const tier: ZoneTier = { name: 'cpu4', idleIntervalMs: 33, settleMs: 120, budget: 1, preRead: false, maxPreReads: 0 };
  const r = rig(board, { zoneTier: tier });
  const frames = async (count: number) => { for (let i = 0; i < count; i++) { r.at += 33; r.watcher.pushZoneFrame(grayOf(r.frame()), r.at); for (let k = 0; k < 4; k++) await new Promise<void>(done => setImmediate(done)); } };
  try {
    await r.start();
    await frames(6);
    const before = trackAt(r, 'M2'), reads = r.reads;
    r.world.arm = 'M2'; await frames(3); await r.tick(2);
    r.world.cards[1].defense = true; await frames(3);
    r.world.arm = undefined; r.events.length = 0;
    const released = r.at;
    await r.tick(); await frames(8);
    assert.ok((r.watcher.zoneInstantStats()?.changes ?? 0) >= 1, JSON.stringify(r.watcher.zoneInstantStats()));
    assert.equal(r.reads, reads, 'an occupied zone costs no read');
    const { event } = await r.until(released, e => e.type === 'moved');
    assert.deepEqual([event.track.id, event.track.cardId, event.track.position], [before.id, 'B', 'defense']);
    assert.equal(r.reads, reads);
  } finally { r.watcher.dispose(); }
});

test('a zone is dirty only after movement, a hand-free rest and a different picture', () => {
  const zones = createDirtyZones();
  const a = Array.from({ length: 24 }, (_, i) => i % 2 ? .8 : .2), b = Array.from({ length: 24 }, (_, i) => i < 12 ? .9 : .1);
  let at = 0, hand = false;
  const see = (look: number[], moving = false) => { const previousAt = at; at += 60; zones.observe({ zone: 'M1', look, moving, blocked: () => hand }, at, previousAt); };
  see(a); see(b); see(b); see(b);
  assert.deepEqual(zones.dirty(), [], 'a change nobody moved into is light drift');
  see(a, true); hand = true; see(a); see(a); see(a);
  assert.deepEqual(zones.dirty(), [], 'a hand on the zone');
  assert.deepEqual(zones.pending(), ['M1']);
  hand = false; see(a);
  assert.deepEqual(zones.dirty(), [], 'one quiet sample is not rest');
  see(a); see(a);
  assert.deepEqual(zones.dirty(), ['M1']);
  assert.equal(zones.urgent(at), true);
  assert.equal(zones.urgent(at + DIRTY_URGENT_MS + 1), false, 'urgency is bounded');
  see(a, true);
  assert.deepEqual(zones.dirty(), [], 'movement cancels');
  see(b); see(b);
  assert.deepEqual(zones.pending(), [], 'back to the settled picture: a hand passed over');
  see(a, true); see(a); zones.hint('M1', at); see(a);
  assert.deepEqual(zones.dirty(), ['M1'], 'the zone watch already timed the rest');
});

test('the crop covers sideways cards and gives up when it would not help', () => {
  const quad = (x: number, y: number, w: number, h: number) => [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }];
  const one = dirtyZoneRegion([quad(.4, .4, .1, .25)], [], 1280, 720)!;
  const crop = boundsOf(quad(one.x, one.y, one.w, one.h));
  assert.ok(crop.x < .4 - .04 && crop.x + crop.w > .5 + .04, 'room for a sideways card');
  assert.ok(one.w * one.h < .25);
  assert.equal(dirtyZoneRegion([quad(.1, .4, .1, .25), quad(.8, .4, .1, .25)], [], 1280, 720), undefined, 'far apart');
});

test('the zone watch wakes an idle watcher and its hint survives the first motion diff', async () => {
  const tier: ZoneTier = { name: 'cpu4', idleIntervalMs: 33, settleMs: 120, budget: 1, preRead: false, maxPreReads: 0 };
  const r = rig(board, { zoneTier: tier });
  const frames = async (count: number) => { for (let i = 0; i < count; i++) { r.at += 33; r.watcher.pushZoneFrame(grayOf(r.frame()), r.at); for (let k = 0; k < 4; k++) await new Promise<void>(done => setImmediate(done)); } };
  try {
    await r.start();
    await frames(6);
    const before = trackAt(r, 'M2'), idleSince = r.at;
    // The main loop takes no sample while the card turns: only the zone watch sees it.
    // The arm keeps moving, so the zone does not settle under it.
    const reach = async () => { for (let i = 0; i < 4; i++) { r.world.armShift = i % 2 * 16; await frames(1); } };
    r.world.arm = 'M2'; await reach();
    r.world.cards[1].defense = true; await reach();
    r.world.arm = undefined; r.world.armShift = undefined; await frames(8);
    assert.ok(r.at - idleSince >= 250);
    assert.equal(r.watcher.zoneInstantStats()?.changes, 1, JSON.stringify(r.watcher.zoneInstantStats()));
    r.passes.length = 0; r.events.length = 0;
    await r.tick();
    assert.equal(r.passes.length, 1, 'the first sample already runs the pass');
    assert.ok(targeted(r.passes[0].opts));
    const { event } = await r.until(r.at, e => e.type === 'moved');
    assert.deepEqual([event.track.id, event.track.position], [before.id, 'defense']);
  } finally { r.watcher.dispose(); }
});

test('a hand resting on an occupied zone never becomes its baseline', async () => {
  const world: World = { cards: [{ id: 'B', zone: 'M2' }], gain: 1 };
  const changes: ZoneInstantChange[] = [];
  let at = 1000;
  const instant = createZoneInstant({
    calibration: () => calibration, tier: { name: 'cpu4', idleIntervalMs: 33, settleMs: 120, budget: 1, preRead: false, maxPreReads: 0 },
    now: () => at, gray: () => grayOf(draw(world)), sample: async () => ({ frame: draw(world), at }), release: () => {},
    zoneCard: zone => { const c = cells.find(c => c.zone === zone)!; return { quad: [[c.x, c.y], [c.x + c.w, c.y], [c.x + c.w, c.y + c.h], [c.x, c.y + c.h]].map(([x, y]) => fieldMatPoint({ x, y }, calibration)), kind: 'face-up', confidence: .75, partial: false }; },
    eligible: zone => zone !== 'M2', occupied: zone => zone === 'M2', changed: change => changes.push(change),
    busy: () => false, read: async () => sure('B'), deliver: () => {},
  });
  // One buffer for all frames, as a camera loop may do.
  const buffer = grayOf(draw(world));
  const frames = async (count: number) => { for (let i = 0; i < count; i++) { at += 33; buffer.data.set(grayOf(draw(world)).data); instant.push(buffer, at); for (let k = 0; k < 4; k++) await new Promise<void>(done => setImmediate(done)); } };
  try {
    // The zone's baseline is the card.
    await frames(4);
    world.arm = 'M2'; await frames(10);
    assert.ok(instant.stats().skipped['state-hand'], JSON.stringify(instant.stats()));
    const unchanged = instant.stats().skipped.unchanged ?? 0;
    world.arm = undefined; await frames(10);
    assert.ok((instant.stats().skipped.unchanged ?? 0) > unchanged, JSON.stringify(instant.stats()));
    assert.equal(changes.length, 0);
    // A real change on the same zone still reports.
    at += 1000;
    world.cards[0].defense = true; await frames(10);
    assert.deepEqual(changes.map(c => c.zone), ['M2']);
  } finally { instant.dispose(); }
});

test('a flat-sleeved Set that leaves an untouched zone is not carried through a targeted pass', async () => {
  const r = rig(board);
  try {
    await r.start();
    const set = trackAt(r, 'S2');
    const down = await r.play('S2', () => { Object.assign(r.world.cards[4], { down: true, flat: true }); });
    await r.until(down, e => e.type === 'flipped' && e.track.faceDown);
    await r.run(8000);
    assert.equal(trackAt(r, 'S2').id, set.id);
    // The Set leaves in the same reach that turns M2. Bare mat matches its flat look, so S2 never reads as changed.
    const released = await r.play('M2', () => { r.world.cards[1].defense = true; r.world.cards.splice(4, 1); });
    const { event } = await r.until(released, e => e.type === 'removed', 6000);
    assert.equal(event.track.id, set.id);
    assert.equal(r.passes.filter(p => targeted(p.opts)).length, 0, 'the missing Set forces the whole frame');
  } finally { r.watcher.dispose(); }
});

test('crops on a turned, warped mat stay in the frame, and the frame edge does not cut a card', async () => {
  const corners = [{ x: .2, y: .08 }, { x: .82, y: .12 }, { x: 1.05, y: 1.02 }, { x: -.04, y: .96 }];
  for (const playerSide of ['left', 'bottom'] as const) {
    const warped = createFieldCalibration(corners, { ...DEFAULT_FIELD_ORIENTATION, playerSide });
    let crops = 0;
    for (const c of fieldZoneCells('normal', warped.zoneSpacing, warped.zones)) {
      const quad = [[c.x, c.y], [c.x + c.w, c.y], [c.x + c.w, c.y + c.h], [c.x, c.y + c.h]].map(([x, y]) => fieldMatPoint({ x, y }, warped));
      const region = dirtyZoneRegion([quad], [], 1280, 720);
      if (!region) continue;
      crops++;
      assert.ok(region.x >= 0 && region.y >= 0 && region.w > 0 && region.h > 0 && region.x + region.w <= 1 + 1e-9 && region.y + region.h <= 1 + 1e-9, `${playerSide} ${c.zone} ${JSON.stringify(region)}`);
      for (const p of quad) assert.ok(inside(region, { x: Math.max(0, Math.min(1, p.x)), y: Math.max(0, Math.min(1, p.y)) }), `${playerSide} ${c.zone} is inside its crop`);
    }
    assert.ok(crops > 0, playerSide);
  }
  // One card on the left edge of the detector input: it touches the frame edge, or an edge inside the frame.
  class Tensor { constructor(public type: unknown, public data: unknown, public dims: number[]) {} }
  const session = { backend: 'wasm', run: async (feeds: Record<string, Tensor>) => {
    const [, , height, width] = feeds.image.dims, gw = width / 4, gh = height / 4, n = gw * gh;
    const heat = new Float32Array(n * 2), box = new Float32Array(n * 6), i = Math.floor(gh / 2) * gw + 10;
    heat[i] = .9; box[2 * n + i] = Math.log(20); box[3 * n + i] = Math.log(30); box[5 * n + i] = 1;
    return { heat: { dims: [1, 2, gh, gw], data: heat }, box: { dims: [1, 6, gh, gw], data: box } };
  } } as unknown as ModelSession;
  const image = { width: 896, height: 896, data: new Uint8ClampedArray(896 * 896 * 4).fill(120) };
  const find = async (x: number) => (await detectScene(image, yugioh, session, Tensor as unknown as TensorCtor, { region: { x, y: .25, w: .5, h: .5 } }, new SceneRefiner(c => c.pts.map(([x, y]) => ({ x, y })))))[0];
  const outer = await find(0), interior = await find(.25);
  assert.ok(Math.min(...outer.quad.map(p => p.x)) * image.width <= 2, 'the card reaches the frame edge');
  assert.equal(outer.partial, false);
  assert.equal(interior.partial, true);
});
