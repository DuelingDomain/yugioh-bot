import { describe, expect, it } from "vitest";
import {
  remoteActionSchema,
  remoteEmzSlotOccupant,
  remoteFacingSeat,
  remoteMirrorEmzSlot,
  ygoModule,
} from "../../src/remote/index.js";

let cardSeq = 1000;
function place(
  state: ReturnType<typeof ygoModule.initialState>,
  seat: number,
  slot: 1 | 2,
  ref: string,
  extra: Record<string, unknown> = {},
) {
  const id = ++cardSeq;
  return ygoModule.reduce(
    state,
    remoteActionSchema.parse({
      type: "twin.place",
      actorSeat: seat,
      seat,
      zone: "extra-monster",
      at: state.updatedAt + 1,
      idempotencyKey: `k-${ref}-${seat}-${slot}`,
      card: { ref, cardId: id, name: `Extra Monster ${id}`, slot, faceUp: true, position: "attack" },
      ...extra,
    }),
  );
}

describe("Fix #5a: count-aware facing-seat EMZ occupancy", () => {
  it("maps facing seats accurately for 1/2/3/4 players", () => {
    expect(remoteMirrorEmzSlot(1)).toBe(2);
    expect(remoteMirrorEmzSlot(2)).toBe(1);

    expect(remoteFacingSeat(0, 1)).toBeNull();
    expect([remoteFacingSeat(0, 2), remoteFacingSeat(1, 2)]).toEqual([1, 0]);
    expect([remoteFacingSeat(0, 3), remoteFacingSeat(1, 3), remoteFacingSeat(2, 3)]).toEqual([1, 0, null]);
    expect([remoteFacingSeat(0, 4), remoteFacingSeat(1, 4), remoteFacingSeat(2, 4), remoteFacingSeat(3, 4)]).toEqual([1, 0, 3, 2]);
  });

  it("blocks mirrored EMZ occupancy for ordinary monsters in 2-player tables and allows the free EMZ", () => {
    let state = ygoModule.initialState({ seatCount: 2 });
    state = place(state, 0, 1, "s0-emz1");
    expect(remoteEmzSlotOccupant(state.seats, 2, 1, 2)?.card.ref).toBe("s0-emz1");
    expect(remoteEmzSlotOccupant(state.seats, 2, 1, 1)).toBeUndefined();

    // Seat 1's EMZ2 is the same physical zone as Seat 0's EMZ1 -> must reject!
    expect(() => place(state, 1, 2, "s1-emz2")).toThrow(/occupied/i);
    // Seat 1's EMZ1 is free -> succeeds.
    state = place(state, 1, 1, "s1-emz1");
    expect(state.seats[1].twin.find(c => c.ref === "s1-emz1")?.slot).toBe(1);
  });

  it("pairs seats 0<->1 and leaves seat 2 unpaired in 3-player tables", () => {
    let state = ygoModule.initialState({ seatCount: 3 });
    state = place(state, 0, 1, "s0-emz1");

    // Seat 1 is paired with Seat 0 -> mirrored EMZ2 blocked.
    expect(() => place(state, 1, 2, "s1-emz2")).toThrow(/occupied/i);

    // Seat 2 is unpaired -> neither EMZ1 nor EMZ2 is blocked by seat 0 or seat 1.
    state = place(state, 2, 2, "s2-emz2");
    state = place(state, 2, 1, "s2-emz1");
    expect(state.seats[2].twin.map(c => c.slot).sort()).toEqual([1, 2]);

    // Seat 2 occupying both EMZs does not block Seat 1's free EMZ1.
    state = place(state, 1, 1, "s1-emz1");
    expect(state.seats[1].twin.find(c => c.ref === "s1-emz1")?.slot).toBe(1);
  });

  it("pairs 0<->1 and 2<->3 independently in 4-player tables without cross-pair interference", () => {
    let state = ygoModule.initialState({ seatCount: 4 });
    state = place(state, 0, 1, "s0-emz1");

    // Unrelated pair (seats 2 and 3) is NOT blocked by seat 0's EMZ1.
    state = place(state, 2, 2, "s2-emz2");
    // Seat 3 faces Seat 2 -> Seat 3's EMZ1 (mirrored from Seat 2's EMZ2) IS blocked!
    expect(() => place(state, 3, 1, "s3-emz1")).toThrow(/occupied/i);
    // Seat 3's EMZ2 is free.
    state = place(state, 3, 2, "s3-emz2");
    expect(state.seats[3].twin.find(c => c.ref === "s3-emz2")?.slot).toBe(2);
  });

  it("refuses an Undo that puts a card back into a zone the facing seat now uses, and replays an old log unchanged", () => {
    let state = place(ygoModule.initialState({ seatCount: 2 }), 0, 1, "s0-emz1");
    state = ygoModule.reduce(state, remoteActionSchema.parse({ type: "twin.move", actorSeat: 0, seat: 0, cardRef: "s0-emz1", zone: "graveyard", at: state.updatedAt + 1, idempotencyKey: "k-away" }));
    const removal = state.undoHistory!.at(-1)!.actionId;
    state = place(state, 1, 2, "s1-emz2");
    const undo = remoteActionSchema.parse({ type: "undo", actorSeat: 0, targetActionId: removal, at: state.updatedAt + 1, idempotencyKey: "k-undo" });
    expect(() => ygoModule.reduce(state, undo)).toThrow(/slot is occupied/i);
    const replayed = ygoModule.reduce(state, undo, { replay: true, undoVersion: 1 });
    expect(replayed.seats[0].twin.find(c => c.ref === "s0-emz1")?.zone).toBe("extra-monster");
  });

  it("honors vacatedRef and Xyz materialRefs on EMZ placement", () => {
    let state = ygoModule.initialState({ seatCount: 2 });
    state = place(state, 0, 1, "old-emz");

    // Replacing via vacatedRef succeeds cleanly.
    state = place(state, 0, 1, "new-emz", { vacatedRef: "old-emz" });
    expect(state.seats[0].twin.find(c => c.ref === "new-emz")?.slot).toBe(1);

    // Xyz summon on top of own EMZ material succeeds cleanly.
    state = place(state, 0, 1, "xyz-emz", { summon: { kind: "xyz", materialRefs: ["new-emz"] } });
    expect(state.seats[0].twin.find(c => c.ref === "xyz-emz")?.slot).toBe(1);
  });
});
