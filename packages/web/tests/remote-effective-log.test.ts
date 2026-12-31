import { expect, it } from "vitest";
import type { RemoteActionProposal, RemoteEvent, RemoteRoom } from "@yugidraft/shared/remote";
import { buildLog, logRowShown, type LogFilter, type LogRow } from "@/components/remote/ui/log-model";

const NAMES = ["Kaiba", "Yugi"];
type Loose = { type: string; actorSeat?: number } & Record<string, unknown>;
/** Events one step apart unless `at` says otherwise; the id is `e<seq>`. */
const table = (...actions: [action: RemoteActionProposal | Loose, at?: number][]): RemoteEvent[] => actions.map(([action, at], index) => {
  const seq = index + 1, id = `e${seq}`, time = at ?? seq * 10_000;
  return { id, seq, at: time, userId: null, actorSeat: (action as Loose).actorSeat ?? null, action: { ...action, idempotencyKey: id, at: time } } as unknown as RemoteEvent;
});
const rowsOf = (events: RemoteEvent[], lp: number[] = [8000, 8000]): LogRow[] => buildLog({
  events, turn: 1, turnSeat: 0, name: seat => NAMES[seat], cardName: () => undefined, refName: () => "Dark Magician", publicCode: () => undefined, chain: new Map(), lpNow: seat => lp[seat],
  room: { seats: [], state: {} } as unknown as RemoteRoom, fmtTime: String, firstSeq: 0, voice: [{ id: "vx:15000", time: "", text: "pass turn" }],
}).flatMap(turn => turn.rows);
const line = (row: LogRow) => `${row.actor}${row.lp ? ":" : ""} ${row.rest}`;
const shown = (rows: LogRow[], filter: LogFilter, undone = false) => rows.filter(row => logRowShown(row, filter, undone)).map(row => row.id);
const start: Loose = { type: "table.started" };

it("marks every undone action, hides it by default and sorts the rest into the pills", () => {
  const rows = rowsOf(table(
    [start],
    [{ type: "twin.flip", actorSeat: 0, seat: 0, cardRef: "a", faceUp: true }],
    [{ type: "twin.counters", actorSeat: 0, seat: 0, cardRef: "a", delta: 1 }],
    [{ type: "phase.set", actorSeat: 0, phase: "main1" }],
    [{ type: "effect.activated", actorSeat: 0, source: { name: "Raigeki" } }],
    [{ type: "twin.place", actorSeat: 0, seat: 0, zone: "graveyard", card: { ref: "b", name: "Raigeki" }, undoWith: "e5" }],
    [{ type: "twin.move", actorSeat: 1, seat: 1, zone: "graveyard", cardRef: "c", source: "auto", name: "Kuriboh" }],
    [{ type: "undo", actorSeat: 0, targetActionId: "e6", alsoUndid: ["e5"] }],
    [{ type: "undo", actorSeat: 0, targetActionId: "e4" }],
    [{ type: "undo", actorSeat: 0, targetActionId: "e3" }],
    [{ type: "chain.ok", actorSeat: 1 }],
    [{ type: "some.future.action", actorSeat: 0 }],
  ));
  expect(rows.filter(row => row.undone).map(row => row.id)).toEqual(["e6", "e5", "e4", "e3"]);
  expect(shown(rows, "all")).toEqual(["e11", "e7", "e2", "vx:15000", "e1"]);
  expect(shown(rows, "play")).toEqual(["e2", "e1"]);
  expect(shown(rows, "detect")).toEqual(["e7"]);
  // Everything is still there, and each Undo line names what it took back. The unknown action has no line.
  expect(shown(rows, "all", true)).toHaveLength(12);
  const undo = rows.find(row => row.id === "e8")!;
  expect(undo.undoes).toEqual(["e6", "e5"]);
  expect(line(undo)).toBe("Kaiba undid: Raigeki placed on Kaiba's field; activated Raigeki");
});

it("writes who changed whose LP, by how much, and the totals, with fast changes as one row", () => {
  const lp = (actorSeat: number, seat: number, delta: number): Loose => ({ type: "lp.change", actorSeat, seat, delta, reason: "Manual adjustment" });
  const rows = rowsOf(table(
    [start, 0],
    [lp(0, 1, -1000), 10_000],
    [lp(1, 1, -500), 20_000], [lp(1, 1, -500), 21_000], [lp(1, 1, -500), 22_000],
    [lp(1, 1, 300), 40_000],
    [lp(0, 1, -100), 50_000], [lp(0, 1, -100), 51_000],
    [{ type: "undo", actorSeat: 0, targetActionId: "e8", alsoUndid: ["e7"] }, 52_000],
    [lp(0, 1, -9000), 60_000],
  ), [8000, 0]);
  expect(rows.filter(row => row.lp || row.undoes).map(line)).toEqual([
    "Kaiba: Yugi −9000 LP (5800 → 0)",
    "Kaiba undid: Yugi −200 LP",
    "Kaiba: Yugi −200 LP (5800 → 5600)",
    "Yugi: their own LP +300 (5500 → 5800)",
    "Yugi: their own LP −1500 (7000 → 5500)",
    "Kaiba: Yugi −1000 LP (8000 → 7000)",
  ]);
  expect(rows.filter(row => row.undone).map(row => row.lp)).toEqual([{ seat: 1, delta: -200, from: 5800, to: 5600 }]);
});

it("counts LP back from now when the start of the game is not loaded, and makes up no total", () => {
  const hit = (delta: number): Loose => ({ type: "lp.change", actorSeat: 0, seat: 1, delta, reason: "Manual adjustment" });
  expect(rowsOf(table([hit(-500)], [hit(-1000)], [{ type: "undo", actorSeat: 0, targetActionId: "e2" }], [hit(-700)]), [8000, 6800]).filter(row => row.lp).map(line)).toEqual([
    "Kaiba: Yugi −700 LP (7500 → 6800)", "Kaiba: Yugi −1000 LP (7500 → 6500)", "Kaiba: Yugi −500 LP (8000 → 7500)"]);
  expect(rowsOf(table([hit(-3000)]), [8000, 0]).filter(row => row.lp).map(line)).toEqual(["Kaiba: Yugi −3000 LP"]);
});
