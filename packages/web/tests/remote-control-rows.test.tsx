// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RemoteActionProposal, RemoteRoom } from "@yugidraft/shared/remote";
import { useControlChange } from "../src/components/remote/ui/control-ui";
import { useLayers } from "../src/components/remote/ui/use-layers";
import * as catalog from "../src/components/remote/ui/catalog";
import type { TwinCard } from "../src/components/remote/ui/model";
import { applyTap, tapRoom } from "./tap-room-fixture";

const FACTS: Record<number, catalog.CardInfo> = Object.fromEntries([
  { id: 1, name: "Snake-Eye Ash", type: "Effect Monster", race: "Pyro" },
  { id: 2, name: "Mystic Mine", type: "Spell Card", race: "Field" },
  { id: 3, name: "Skill Drain", type: "Trap Card", race: "Continuous" },
].map(card => [card.id, card as catalog.CardInfo]));

type Card = Partial<TwinCard> & { ref: string; zone: TwinCard["zone"] };
const put = (room: RemoteRoom, seat: number, { zone, ...card }: Card) =>
  applyTap(room, { type: "twin.place", actorSeat: seat, seat, zone, card: { faceUp: true, position: "attack", ...card } } as RemoteActionProposal);

/** `reduce: false` records the action only. Any other send also runs through the real reducer. */
function mount(start: RemoteRoom, { reduce = true } = {}) {
  const sent: RemoteActionProposal[] = [], toast = vi.fn();
  let control!: ReturnType<typeof useControlChange>, room = start;
  function Host() {
    const [now, setNow] = React.useState(start); room = now;
    const layers = useLayers();
    control = useControlChange({ room: now, live: true, extraZones: true, layers, toast, info: id => id === undefined ? undefined : FACTS[id], name: seat => `Player ${seat + 1}`,
      act: async action => { sent.push(action); const next = reduce ? applyTap(now, action) : now; setNow(next); return next; } });
    return control.node;
  }
  render(<Host />);
  return { sent, toast, get: () => control, room: () => room, card: (seat: number, ref: string) => room.state.seats[seat].twin.find(item => item.ref === ref)! };
}
const click = (id: string) => fireEvent.click(screen.getByTestId(id));
beforeEach(() => { vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} }); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("takes a Spell/Trap to the first free Spell & Trap Zone and a Field Spell to the Field Zone in one click", async () => {
  let room = put(tapRoom(), 0, { ref: "mine", zone: "spell-trap", slot: 1, cardId: 3 });
  room = put(put(room, 1, { ref: "trap", zone: "spell-trap", slot: 4, cardId: 3 }), 1, { ref: "field", zone: "field", cardId: 2 });
  const table = mount(room);
  await act(async () => { table.get().take(0, 1, table.card(1, "trap")); });
  expect(table.sent[0]).toMatchObject({ type: "twin.control", actorSeat: 0, seat: 1, toSeat: 0, cardRef: "trap", zone: "spell-trap", slot: 2 });
  await act(async () => { table.get().take(0, 1, table.card(1, "field")); });
  expect(table.sent[1]).toMatchObject({ type: "twin.control", toSeat: 0, cardRef: "field", zone: "field" });
  expect(table.sent[1]).not.toHaveProperty("slot");
  expect(table.card(0, "field")).toMatchObject({ zone: "field", ownerSeat: 1 });
  // The taken Field Spell also goes back in one click.
  await act(async () => { table.get().giveBack(0, table.card(0, "field")); });
  expect(table.card(1, "field").ownerSeat).toBeUndefined();
});

it("offers another row when the preferred Field Zone is occupied", () => {
  const table = mount(put(put(tapRoom(), 0, { ref: "mine", zone: "field", cardId: 2 }), 1, { ref: "theirs", zone: "field", cardId: 2 }));
  act(() => { table.get().take(0, 1, table.card(1, "theirs")); });
  expect(table.sent).toEqual([]);
  expect(screen.getByTestId("control-row-monster")).toHaveAttribute("aria-pressed", "true");
  expect(table.toast).not.toHaveBeenCalled();
});

it("asks for the zone of a taken monster, and can place it in a Spell & Trap Zone", async () => {
  const table = mount(put(tapRoom(), 1, { ref: "ash", zone: "monster", slot: 1, cardId: 1, position: "defense" }));
  act(() => { table.get().take(0, 1, table.card(1, "ash")); });
  expect(screen.getByTestId("control-zone-M3")).toBeTruthy();
  click("control-row-spell-trap");
  await act(async () => { click("control-zone-S3"); });
  expect(table.sent).toEqual([expect.objectContaining({ zone: "spell-trap", slot: 3, position: "attack" })]);
  expect(table.card(0, "ash")).toMatchObject({ zone: "spell-trap", slot: 3, ownerSeat: 1 });
});

it("gives a card on my field to the only opponent in one click, and opens the picker when no zone is free", async () => {
  let room = put(put(tapRoom(), 0, { ref: "trap", zone: "spell-trap", slot: 5, cardId: 3 }), 0, { ref: "field", zone: "field", cardId: 2 });
  room = put(put(room, 1, { ref: "x", zone: "spell-trap", slot: 1, cardId: 3 }), 1, { ref: "y", zone: "field", cardId: 2 });
  const table = mount(room);
  await act(async () => { table.get().give(table.card(0, "trap")); });
  expect(table.sent).toEqual([expect.objectContaining({ type: "twin.control", actorSeat: 0, seat: 0, toSeat: 1, cardRef: "trap", zone: "spell-trap", slot: 2 })]);
  expect(table.toast).toHaveBeenCalledWith("Skill Drain is now in Player 2's Spell & Trap Zone 2. Undo takes it back.");
  act(() => { table.get().give(table.card(0, "field")); });
  expect(table.sent).toHaveLength(1);
  expect(screen.getByTestId("give-bar").textContent).toContain("No opponent has a free Field Zone");
});

it("opens the picker for a give with two opponents", () => {
  const base = tapRoom();
  const room = put({ ...base, seatCount: 3, seats: [...base.seats, { ...base.seats[1], seat: 2, userId: 3, displayName: "Player 3" }],
    state: { ...base.state, seats: [...base.state.seats, { ...structuredClone(base.state.seats[1]), seat: 2 }] } }, 0, { ref: "ash", zone: "monster", slot: 1, cardId: 1 });
  const table = mount(room);
  act(() => { table.get().give(table.card(0, "ash")); });
  expect(table.sent).toEqual([]);
  expect(screen.getByTestId("give-slot-1-m1")).toBeTruthy(); expect(screen.getByTestId("give-slot-2-m1")).toBeTruthy();
});

it("the give dialog sends the chosen row, face and position", async () => {
  const search = vi.spyOn(catalog, "searchCards");
  const table = mount(tapRoom(), { reduce: false });
  const pick = async (id: number) => {
    search.mockResolvedValue([FACTS[id]]);
    act(() => { table.get().giveFromHand(); });
    fireEvent.change(screen.getByTestId("give-search"), { target: { value: FACTS[id].name } });
    await waitFor(() => screen.getByTestId("give-pick")); click("give-pick");
  };
  await pick(1);
  expect(screen.getByTestId("give-row-monster").getAttribute("aria-pressed")).toBe("true");
  click("give-position-defense"); click("give-choose-zone");
  await act(async () => { click("give-slot-1-m4"); });
  expect(table.sent[0]).toMatchObject({ type: "twin.place", give: true, seat: 1, zone: "monster", card: { cardId: 1, slot: 4, faceUp: true, position: "defense" } });

  // A monster as a Continuous Spell: no battle position is asked.
  await pick(1);
  click("give-row-spell-trap"); expect(screen.queryByTestId("give-position-attack")).toBeNull(); click("give-choose-zone");
  await act(async () => { click("give-slot-1-s2"); });
  expect(table.sent[1]).toMatchObject({ zone: "spell-trap", card: { cardId: 1, slot: 2, faceUp: true, position: "attack" } });

  // A Field Spell starts on the Field row. One opponent has one Field Zone, so no zone click follows.
  await pick(2);
  expect(screen.getByTestId("give-row-field").getAttribute("aria-pressed")).toBe("true");
  click("give-face-down");
  await act(async () => { click("give-choose-zone"); });
  expect(table.sent[2]).toMatchObject({ zone: "field", give: true, seat: 1, card: { cardId: 2, faceUp: false } });
});

it("opens another row when all Main Monster Zones are occupied", async () => {
  let room = tapRoom();
  for (let slot = 1; slot <= 5; slot++) room.state.seats[0].twin.push({ ref: `m${slot}`, zone: "monster", slot, cardId: 100 + slot, faceUp: true, position: "attack" });
  room = put(room, 1, { ref: "theirs", zone: "monster", slot: 1, cardId: 1 });
  const table = mount(room);
  act(() => { expect(table.get().take(0, 1, table.card(1, "theirs"))).toBe(true); });
  expect(screen.getByTestId("control-row-spell-trap")).toHaveAttribute("aria-pressed", "true");
  await act(async () => { click("control-zone-S3"); });
  expect(table.sent[0]).toMatchObject({ type: "twin.control", zone: "spell-trap", slot: 3 });
});
