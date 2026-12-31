import Database from "better-sqlite3";
import { afterAll, afterEach, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migratedMemoryDatabase } from "../helpers/memory-database.js";
import { seedUser } from "../helpers/identity.js";
import { createRemoteDuelService } from "../../src/services/remote-duels.js";
import { projectRemoteSpectator, remoteActionSchema, remoteProxyLayoutOf, remoteUndoHistory, remoteUndoneActionIds, REMOTE_LP_MERGE_MS } from "../../src/remote/index.js";

const data = mkdtempSync(join(tmpdir(), "remote-proxy-lp-"));
mkdirSync(join(data, "card-scripts"));
writeFileSync(join(data, "strings.conf"), "");
{
  const catalog = new Database(join(data, "cards.cdb"));
  catalog.exec("create table datas(id integer primary key,ot integer,alias integer,setcode integer,type integer,race integer,attribute integer,atk integer default 0,def integer default 0,level integer default 1); create table texts(id integer primary key,name text,desc text)");
  for (const [id, name, type] of [[14558127, "Ash Blossom", 0x21], [47355498, "Necrovalley", 0x80002], [5318639, "Mystical Space Typhoon", 0x10002]] as const) {
    catalog.prepare("insert into datas(id,ot,alias,setcode,type,race,attribute) values(?,3,0,0,?,1,1)").run(id, type);
    catalog.prepare("insert into texts values(?,?, '')").run(id, name);
    writeFileSync(join(data, "card-scripts", "c" + id + ".lua"), "");
  }
  catalog.close();
}
afterAll(() => rmSync(data, { recursive: true, force: true }));
const databases: Database.Database[] = [];
afterEach(() => databases.splice(0).forEach(db => db.close()));

/** A started three-player table: seats 0, 1 and 2 are users a, b and c. */
function table() {
  const db = migratedMemoryDatabase(); databases.push(db);
  const users = ["a", "b", "c"].map(key => seedUser(db, key).userId);
  const service = createRemoteDuelService(db, { dataDirectory: data });
  const slug = service.create({ guildId: "g", userId: users[0], displayName: "A", gameId: "ygo", seatCount: 3 }, 3000).slug;
  service.join(slug, "g", users[1], "B", 1, 3001); service.join(slug, "g", users[2], "C", 2, 3001);
  for (const user of users) service.ready(slug, "g", user, true, 3002);
  service.start(slug, "g", users[0], 3003);
  let n = 0, clock = 3100;
  const room = (seat = 0) => service.get(slug, "g", users[seat]);
  /** Each action is 1 ms after the one before; `wait` moves the clock. `baseSeq` defaults to the newest sequence. */
  const send = (seat: number, input: Record<string, unknown>, baseSeq = room().lastSeq) => {
    const key = "k" + (++n);
    service.act(slug, "g", users[seat], { baseSeq, action: remoteActionSchema.parse({ actorSeat: seat, idempotencyKey: key, ...input }) }, ++clock);
    return key;
  };
  return { service, slug, users, room, send, wait: (ms: number) => { clock += ms; }, state: () => room().state };
}

it("syncs where a proxy is drawn to every player, with no Undo entry, no stale write and no trace after the proxy leaves", () => {
  const t = table();
  // Given face-down: its ref is private for a spectator.
  const kaiju = { ref: "kaiju", cardId: 14558127, name: "Ash Blossom", slot: 2, faceUp: false, position: "defense" };
  t.send(0, { type: "twin.place", seat: 1, zone: "monster", give: true, card: kaiju });
  t.send(1, { type: "twin.place", seat: 1, zone: "monster", card: { ref: "own", cardId: 14558127, name: "Ash Blossom", slot: 4, faceUp: true } });
  // Each player gets only their own Undo history.
  const history = () => [0, 1].map(seat => t.room(seat).state.undoHistory?.map(entry => entry.actionId));
  const before = history(), seq = t.room().lastSeq;

  // The controller drags and resizes it: the place reaches every player and spectator, and is no entry in anyone's Undo history.
  t.send(1, { type: "twin.layout", seat: 1, cardRef: "kaiju", layout: { x: 0.4, y: 0.6, scale: 1.3 } });
  for (const seat of [0, 1, 2]) expect(remoteProxyLayoutOf(t.room(seat).state, 1, "kaiju")).toEqual({ x: 0.4, y: 0.6, scale: 1.3 });
  expect(history()).toEqual(before);
  expect(t.room().lastSeq).toBe(seq + 1);
  // A spectator gets the place under the same private name that the card has in the rest of their view.
  const watched = projectRemoteSpectator(t.service.snapshot(t.slug, "g")).state;
  const hiddenRef = watched.seats[1].twin.find(card => card.ownerSeat === 0)!.ref;
  expect(hiddenRef).not.toBe("kaiju");
  expect(watched.proxyLayouts).toEqual({ ["1:" + hiddenRef]: { x: 0.4, y: 0.6, scale: 1.3 } });

  // The same place again writes nothing. The owner can move it too; a third player and a normal card cannot.
  t.send(1, { type: "twin.layout", seat: 1, cardRef: "kaiju", layout: { x: 0.4, y: 0.6, scale: 1.3 } });
  expect(t.room().lastSeq).toBe(seq + 1);
  t.send(0, { type: "twin.layout", seat: 1, cardRef: "kaiju", layout: { x: 0.5, y: 0.5 } });
  expect(remoteProxyLayoutOf(t.state(), 1, "kaiju")).toEqual({ x: 0.5, y: 0.5 });
  expect(() => t.send(2, { type: "twin.layout", seat: 1, cardRef: "kaiju", layout: { scale: 1.2 } })).toThrow("Only the controller or the owner can move this proxy");
  expect(() => t.send(1, { type: "twin.layout", seat: 1, cardRef: "own", layout: { scale: 1.2 } })).toThrow("Only a proxy on the field can be moved on the camera picture");
  // A proxy never shrinks below a readable card or grows past one and a half cards.
  for (const scale of [0.5, 1.6]) expect(remoteActionSchema.safeParse({ type: "twin.layout", actorSeat: 1, idempotencyKey: "x", seat: 1, cardRef: "kaiju", layout: { scale } }).success).toBe(false);

  // A drag is never stale and makes no other write stale: a camera write that started before it still lands.
  const old = t.room().lastSeq;
  t.send(1, { type: "twin.layout", seat: 1, cardRef: "kaiju", layout: { x: 0.3, y: 0.3, scale: 1.5 } }, 0);
  const flip = t.send(1, { type: "twin.flip", seat: 1, cardRef: "kaiju", faceUp: false, position: "attack" }, old);
  expect(t.state().seats[1].twin.find(card => card.ref === "kaiju")).toMatchObject({ position: "attack" });

  // An Undo of a game action keeps the place of the proxy, and a later drag does not block that Undo.
  t.send(0, { type: "twin.layout", seat: 1, cardRef: "kaiju", layout: { x: 0.7, y: 0.2, scale: 1.1 } });
  t.send(1, { type: "undo", targetActionId: flip });
  expect(t.state().seats[1].twin.find(card => card.ref === "kaiju")).toMatchObject({ position: "defense" });
  expect(remoteProxyLayoutOf(t.state(), 1, "kaiju")).toEqual({ x: 0.7, y: 0.2, scale: 1.1 });

  // Reset puts it back on its zone. A proxy that goes home leaves no place behind.
  t.send(1, { type: "twin.layout", seat: 1, cardRef: "kaiju", layout: null });
  expect(t.state().proxyLayouts).toBeUndefined();
  t.send(1, { type: "twin.layout", seat: 1, cardRef: "kaiju", layout: { scale: 1.4 } });
  t.send(1, { type: "twin.move", seat: 1, cardRef: "kaiju", zone: "graveyard" });
  expect(t.state().seats[0].twin.find(card => card.ref === "kaiju")).toMatchObject({ zone: "graveyard" });
  expect(t.state().proxyLayouts).toBeUndefined();
  expect(t.service.replay(t.slug, "g", t.users[0])).toEqual(t.state());
});

it("joins quick LP changes into one Undo step and marks every joined change as undone", () => {
  const t = table();
  const lp = () => t.state().seats[1].resources.lp;
  const own = () => remoteUndoHistory(t.state(), 0);
  const taps = [-500, -500, -500].map(delta => t.send(0, { type: "lp.change", seat: 1, delta, reason: "damage" }));
  expect(lp()).toBe(6500);
  expect(own()).toHaveLength(1);
  expect(own()[0]).toMatchObject({ actionId: taps[0], merged: taps.slice(1), action: { type: "lp.change", seat: 1, delta: -1500 } });

  // A change after the pause, a change on another seat and a change by another player are their own steps.
  t.wait(REMOTE_LP_MERGE_MS + 1);
  const late = t.send(0, { type: "lp.change", seat: 1, delta: -1000, reason: "damage" });
  const otherSeat = t.send(0, { type: "lp.change", seat: 0, delta: 300, reason: "gain" });
  t.send(1, { type: "lp.change", seat: 2, delta: -300, reason: "damage" });
  t.send(0, { type: "lp.change", seat: 2, delta: -300, reason: "damage" });
  expect(own().map(entry => entry.actionId)).toEqual(["k7", otherSeat, late, taps[0]]);
  expect(remoteUndoHistory(t.room(1).state, 1)).toHaveLength(1);

  // One Undo takes back the three joined taps, and the log can strike all three.
  for (const id of ["k7", otherSeat, late]) t.send(0, { type: "undo", targetActionId: id });
  const undo = t.send(0, { type: "undo", targetActionId: taps[0] });
  expect(lp()).toBe(8000);
  const events = t.room().events;
  expect(events.find(event => event.id === undo)?.action).toMatchObject({ type: "undo", targetActionId: taps[0], alsoUndid: taps.slice(1) });
  const undone = remoteUndoneActionIds(events);
  for (const id of [...taps, late, otherSeat]) expect(undone.has(id)).toBe(true);
  expect(t.service.replay(t.slug, "g", t.users[0])).toEqual(t.state());
});

it("lists a camera read that corrected its own placement in the Undo of that placement, so the log strikes both", () => {
  const t = table();
  const placed = t.send(0, { type: "twin.place", seat: 0, zone: "monster", source: "auto", card: { ref: "seen", cardId: 5318639, slot: 1 } });
  const read = t.send(0, { type: "card.identified", seat: 0, cardRef: "seen", cardId: 14558127, zone: "monster", slot: 1, source: "auto" });
  expect(remoteUndoHistory(t.state(), 0)).toMatchObject([{ actionId: placed, merged: [read] }]);
  const undo = t.send(0, { type: "undo", targetActionId: placed });
  expect(t.state().seats[0].twin).toEqual([]);
  expect(t.room().events.find(event => event.id === undo)?.action).toMatchObject({ alsoUndid: [read] });
  expect([placed, read].every(id => remoteUndoneActionIds(t.room().events).has(id))).toBe(true);
});

it("gives a Spell to an opponent's Spell & Trap Zone and a Field Spell to their Field Zone, and a third player takes control of both", () => {
  const t = table();
  t.send(0, { type: "twin.place", seat: 1, zone: "spell-trap", give: true, card: { ref: "mst", cardId: 5318639, name: "Mystical Space Typhoon", slot: 3, faceUp: false } });
  t.send(0, { type: "twin.place", seat: 1, zone: "field", give: true, card: { ref: "valley", cardId: 47355498, name: "Necrovalley", faceUp: true } });
  const twin = (ref: string) => t.state().seats[1].twin.find(card => card.ref === ref);
  expect(twin("mst")).toMatchObject({ zone: "spell-trap", slot: 3, faceUp: false, ownerSeat: 0 });
  expect(twin("valley")).toMatchObject({ zone: "field", faceUp: true, ownerSeat: 0, cardId: 47355498 });
  expect(twin("valley")).not.toHaveProperty("slot");
  // The Field Zone holds one card, and a Field Zone give takes no slot.
  expect(() => t.send(2, { type: "twin.place", seat: 1, zone: "field", give: true, card: { ref: "valley-2", cardId: 47355498, name: "Necrovalley", faceUp: true } })).toThrow(/proxy/);
  expect(() => t.send(0, { type: "twin.place", seat: 2, zone: "field", give: true, card: { ref: "valley-3", cardId: 47355498, name: "Necrovalley", faceUp: true, slot: 1 } })).toThrow(/Field Zone/);
  // Take control keeps the row: the Field Spell goes to the taker's Field Zone and the Set Spell stays face-down. Both stay their owner's cards.
  t.send(2, { type: "twin.control", seat: 1, toSeat: 2, cardRef: "valley", zone: "field", faceUp: true });
  t.send(2, { type: "twin.control", seat: 1, toSeat: 2, cardRef: "mst", zone: "spell-trap", slot: 2, faceUp: true });
  const taken = (ref: string) => t.state().seats[2].twin.find(card => card.ref === ref);
  expect(taken("valley")).toMatchObject({ zone: "field", faceUp: true, ownerSeat: 0 });
  expect(taken("mst")).toMatchObject({ zone: "spell-trap", slot: 2, faceUp: false, ownerSeat: 0 });
  expect(t.state().seats[1].twin).toEqual([]);
  expect(t.service.replay(t.slug, "g", t.users[0])).toEqual(t.state());
});
