import Database from "better-sqlite3";
import { afterAll, afterEach, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migratedMemoryDatabase } from "../helpers/memory-database.js";
import { seedUser } from "../helpers/identity.js";
import { createRemoteDuelService } from "../../src/services/remote-duels.js";
import { remoteActionSchema, remoteProxyInSlot, remoteProxyLayoutOf, remoteProxyOnField, type RemoteState } from "../../src/remote/index.js";

const data = mkdtempSync(join(tmpdir(), "remote-solo-practice-"));
mkdirSync(join(data, "card-scripts"));
writeFileSync(join(data, "strings.conf"), "");
{
  const catalog = new Database(join(data, "cards.cdb"));
  catalog.exec("create table datas(id integer primary key,ot integer,alias integer,setcode integer,type integer,race integer,attribute integer,atk integer default 0,def integer default 0,level integer default 1); create table texts(id integer primary key,name text,desc text)");
  for (const [id, name, type] of [[14558127, "Ash Blossom", 0x21], [47355498, "Necrovalley", 0x80002]] as const) {
    catalog.prepare("insert into datas(id,ot,alias,setcode,type,race,attribute) values(?,3,0,0,?,1,1)").run(id, type);
    catalog.prepare("insert into texts values(?,?, '')").run(id, name);
    writeFileSync(join(data, "card-scripts", "c" + id + ".lua"), "");
  }
  catalog.close();
}
afterAll(() => rmSync(data, { recursive: true, force: true }));
const databases: Database.Database[] = [];
afterEach(() => databases.splice(0).forEach(db => db.close()));

function setup() {
  const db = migratedMemoryDatabase(); databases.push(db);
  const userId = seedUser(db, "a").userId;
  // The web app turns the opening roll on: practice must skip it anyway.
  return { db, userId, service: createRemoteDuelService(db, { dataDirectory: data, openingRoll: true }) };
}
/** A started practice table. The seat never pressed Ready. */
function practice() {
  const { db, userId, service } = setup();
  const created = service.create({ guildId: "g", userId, displayName: "A", gameId: "ygo", seatCount: 1, solo: true, bestOf: 3, matchTimeMinutes: 50 }, 3000);
  const slug = created.slug;
  service.start(slug, "g", userId, 3003);
  let n = 0, clock = 3100;
  const room = () => service.get(slug, "g", userId);
  const send = (input: Record<string, unknown>) => {
    const key = "k" + (++n);
    service.act(slug, "g", userId, { baseSeq: room().lastSeq, action: remoteActionSchema.parse({ actorSeat: 0, idempotencyKey: key, ...input }) }, clock += 2000);
    return key;
  };
  return { db, userId, service, slug, created, room, send, state: () => room().state };
}
const board = ({ undo: _undo, undoHistory: _history, ...state }: RemoteState) => state;

it("opens a real one-seat table: no bot, no dice, no clock, and turns come back to the player", () => {
  const t = practice();
  expect(t.created).toMatchObject({ seatCount: 1, solo: true, visibility: "private", bestOf: 1, status: "lobby" });
  expect(t.created.seats).toEqual([expect.objectContaining({ seat: 0, bot: false, userId: t.userId })]);
  const room = t.room();
  expect(room).toMatchObject({ status: "active", seatCount: 1 });
  expect(room.state).toMatchObject({ seatCount: 1, turn: 1, turnSeat: 0, phase: "draw", ended: false });
  expect(room.state.seats).toHaveLength(1);
  expect(room.state.match.opening).toBeUndefined();
  expect(room.state.match.ownFirst).toBeUndefined();
  expect(room.state.match.clock).toBeUndefined();

  for (const turn of [2, 3, 4]) {
    t.send({ type: "turn.end" });
    expect(t.state()).toMatchObject({ turn, turnSeat: 0, phase: "draw", ended: false });
  }
  for (const phase of ["standby", "main1", "battle", "main2", "end"]) { t.send({ type: "phase.set", phase }); expect(t.state().phase).toBe(phase); }
  // A timer edit does nothing here, and other people cannot sit or watch.
  t.send({ type: "time.set", minutes: 30 });
  expect(t.state().match.clock).toBeUndefined();
  const other = seedUser(t.db, "b").userId;
  expect(() => t.service.join(t.slug, "g", other, "B")).toThrow();
  expect(() => t.service.spectate(t.slug, "g", other)).toThrow("not found");
  expect(t.service.list("g", t.userId, "live")).toEqual([expect.objectContaining({ slug: t.slug, seatCount: 1 })]);
});

it("has no idle time limit once it has started; a practice lobby and a two-seat table still close", () => {
  const t = practice();
  const lobby = t.service.create({ guildId: "g", userId: t.userId, displayName: "A", gameId: "ygo", seatCount: 1, solo: true }, 3000);
  const pair = t.service.create({ guildId: "g", userId: t.userId, displayName: "A", gameId: "ygo", seatCount: 2 }, 3000);
  const warned = t.service.sweepIdle(3000 + 8 * 60_000).map(x => x.slug);
  expect(warned.sort()).toEqual([lobby.slug, pair.slug].sort());
  const closed = t.service.sweepIdle(3000 + 10 * 60_000).filter(x => x.status === "ended").map(x => x.slug);
  expect(closed.sort()).toEqual([lobby.slug, pair.slug].sort());
  const day = 24 * 60 * 60_000;
  expect(t.service.sweepIdle(day)).toEqual([]);
  expect(t.room()).toMatchObject({ status: "active", idleWarningAt: null });
  // A player who comes back after a long break goes on: the request does not close the table either.
  t.service.act(t.slug, "g", t.userId, { baseSeq: t.room().lastSeq, action: remoteActionSchema.parse({ type: "turn.end", actorSeat: 0, idempotencyKey: "back" }) }, 2 * day);
  expect(t.room()).toMatchObject({ status: "active", state: { turn: 2 } });
  expect(t.service.connectionAccess(t.slug, "g", t.userId)).toMatchObject({ status: "active", seatCount: 1 });
});

it("goes on at 0 LP, takes it back with Undo, and ends only when the player ends it", () => {
  const t = practice();
  const lost = t.send({ type: "lp.change", seat: 0, delta: -8000, reason: "manual" });
  expect(t.state()).toMatchObject({ ended: false });
  expect(t.state().seats[0]).toMatchObject({ resources: { lp: 0 }, eliminated: false });
  t.send({ type: "turn.end" });
  t.send({ type: "undo", targetActionId: "k2" });
  t.send({ type: "undo", targetActionId: lost });
  expect(t.state()).toMatchObject({ ended: false, turn: 1 });
  expect(t.state().seats[0].resources.lp).toBe(8000);

  t.send({ type: "player.leave" });
  expect(t.room()).toMatchObject({ status: "ended", state: { ended: true, winnerSeat: null } });
  expect(board(t.service.replay(t.slug, "g", t.userId))).toEqual(board(t.state()));
  // It is no match: not in the history.
  expect(t.service.listHistory("g", t.userId).items).toEqual([]);
});

it("puts tokens and proxies on the own mat; a proxy moves on the camera picture and disappears when it leaves the field", () => {
  const t = practice();
  const hand = t.state().seats[0].handCount;
  t.send({ type: "twin.place", seat: 0, zone: "monster", card: { ref: "tok", name: "Scapegoat Token", slot: 1, token: { atk: 0, def: 0 } } });
  t.send({ type: "twin.place", seat: 0, zone: "monster", practiceProxy: true, card: { ref: "px", cardId: 14558127, name: "Ash Blossom", slot: 2 } });
  t.send({ type: "twin.place", seat: 0, zone: "field", practiceProxy: true, card: { ref: "fs", cardId: 47355498, name: "Necrovalley" } });
  const twin = () => t.state().seats[0].twin;
  const proxy = () => twin().find(card => card.ref === "px");
  expect(proxy()).toMatchObject({ zone: "monster", slot: 2, faceUp: true, proxy: true });
  expect(remoteProxyOnField(proxy()!, 0)).toBe(true);
  expect(remoteProxyInSlot(twin(), { zone: "monster", slot: 2 })?.ref).toBe("px");
  // It never came from the hand or the deck.
  expect(t.state().seats[0].handCount).toBe(hand);
  expect(t.state().deckChecks.instances).toEqual([]);

  t.send({ type: "twin.layout", seat: 0, cardRef: "px", layout: { x: 0.4, y: 0.6, scale: 1.2 } });
  expect(remoteProxyLayoutOf(t.state(), 0, "px")).toEqual({ x: 0.4, y: 0.6, scale: 1.2 });
  // The camera never moves it, and a paper copy of the same card is another card.
  t.send({ type: "twin.move", seat: 0, cardRef: "px", zone: "graveyard", source: "auto" });
  t.send({ type: "twin.place", seat: 0, zone: "monster", source: "auto", card: { ref: "paper", cardId: 14558127, name: "Ash Blossom", slot: 4 } });
  expect(proxy()).toMatchObject({ zone: "monster", slot: 2 });
  expect(twin().find(card => card.ref === "paper")).toMatchObject({ slot: 4 });
  expect(() => t.send({ type: "twin.place", seat: 0, zone: "monster", practiceProxy: true, card: { ref: "px2", cardId: 14558127, name: "Ash Blossom", slot: 4 } })).toThrow("occupied");

  t.send({ type: "twin.move", seat: 0, cardRef: "px", zone: "monster", slot: 3 });
  const before = t.state().seats[0].handCount;
  const sent = t.send({ type: "twin.move", seat: 0, cardRef: "px", zone: "graveyard" });
  expect(proxy()).toBeUndefined();
  expect(t.state().proxyLayouts).toBeUndefined();
  t.send({ type: "undo", targetActionId: sent });
  expect(proxy()).toMatchObject({ zone: "monster", slot: 3, proxy: true });
  t.send({ type: "twin.move", seat: 0, cardRef: "px", zone: "hand" });
  expect(proxy()).toBeUndefined();
  expect(t.state().seats[0].handCount).toBe(before);
  expect(board(t.service.replay(t.slug, "g", t.userId))).toEqual(board(t.state()));
});

it("keeps one seat for practice only, and keeps the solo table with bots", () => {
  const { userId, service } = setup();
  const base = { guildId: "g", userId, displayName: "A", gameId: "ygo" };
  expect(() => service.create({ ...base, seatCount: 1 })).toThrow("Only a solo practice table has one seat");
  const { slug } = service.create({ ...base, seatCount: 2, solo: true }, 3000);
  service.ready(slug, "g", userId, true, 3001);
  const room = service.start(slug, "g", userId, 3002);
  expect(room).toMatchObject({ status: "active", seatCount: 2 });
  expect(room.seats.map(seat => seat.bot)).toEqual([false, true]);
  expect(room.state.match.opening).toBeDefined();
  // No practice proxy with an opponent at the table.
  const now = room.state.match.opening!.deadline + 1;
  if (room.state.match.opening!.chosenSeat === undefined) service.act(slug, "g", userId, { baseSeq: room.lastSeq, action: { type: "match.first", actorSeat: 0, idempotencyKey: "first", seatGoesFirst: 0 } }, now - 100);
  expect(() => service.act(slug, "g", userId, { baseSeq: service.get(slug, "g", userId).lastSeq, action: remoteActionSchema.parse({ type: "twin.place", actorSeat: 0, idempotencyKey: "p", seat: 0, zone: "monster", practiceProxy: true, card: { ref: "x", cardId: 14558127, slot: 1 } }) }, now)).toThrow("Only a practice table");
});
