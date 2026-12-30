// @vitest-environment jsdom
import React, { useRef, useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { RemoteAction, RemoteRoom, RemoteUndoEntry } from "@yugidraft/shared/remote";
import * as remoteRoom from "../src/components/remote/ui/use-remote-room";
import * as scanReview from "../src/components/remote/phone/scan-review";
import * as watcher from "../src/components/remote/field-watcher";
import { RemoteTableScreen } from "../src/components/remote/ui/table";
import { LpPopover, lpDelta, lpUndoState, parseLpInput, placeLpPopover, type LpUndo, type OnLp } from "../src/components/remote/ui/lp-popover";
import { applyTap, tapRoom } from "./tap-room-fixture";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function Seat({ seat = 1, lp = 8000, onLp, undo }: { seat?: number; lp?: number; onLp: OnLp; undo?: LpUndo }) {
  const anchor = useRef<HTMLButtonElement>(null); const [open, setOpen] = useState(false);
  return <><button ref={anchor} type="button" onClick={() => setOpen(on => !on)}>LP {seat}</button>
    {open ? <LpPopover anchor={anchor} seat={seat} name="Bob" you={seat === 0} lp={lp} onLp={onLp} undo={undo} onClose={() => setOpen(false)} /> : null}</>;
}
const box = () => screen.getByRole("textbox");
const type = (value: string) => fireEvent.change(box(), { target: { value } });
const enter = () => fireEvent.keyDown(box(), { key: "Enter" });

it.each([
  ["-2800", 8000, -2800], ["−2800", 8000, -2800], ["+1000", 8000, 1000], ["=2800", 8000, -5200], ["2800", 8000, -5200], ["2,800", 1000, 1800],
  ["/2", 7500, -3750], ["÷2", 3725, -1862], ["half", 1, 0],
])("reads %s at %i LP as a change of %i", (text, lp, delta) => {
  expect(lpDelta(parseLpInput(text)!, lp)).toBe(delta);
});
it.each(["", "-", "=", "abc", "+0", "--500", "5+5", "/3", "12.5", "1000000"])("refuses %j", text => expect(parseLpInput(text)).toBeNull());

it.each([
  ["-3000+2500", 8000, -500],
  ["-1800-2400", 8000, -4200],
  ["+1000+500", 8000, 1500],
  ["+2500-3000", 8000, -500],
  ["-(3000-2500)", 8000, -500],
  ["+(1800+2400)", 8000, 4200],
  ["=3000-2500", 8000, -7500],
  ["=1800+2400", 8000, -3800],
  ["=8000/2", 8000, -4000],
  ["=3725/2", 8000, -6137],
])("parses battle-math expression %s at %i LP as a change of %i", (text, lp, delta) => {
  const parsed = parseLpInput(text);
  expect(parsed).not.toBeNull();
  expect(lpDelta(parsed!, lp)).toBe(delta);
});

it.each(["=2500-3000", "=8000/0", "-3000+3000", "-(500-500)", "-8000/2"])("refuses invalid battle-math %j", text => {
  expect(parseLpInput(text)).toBeNull();
});

it("previews the total while typing, sends one relative delta on Enter and gives the focus back", () => {
  const onLp = vi.fn(); render(<Seat onLp={onLp} />);
  const opener = screen.getByText("LP 1"); fireEvent.click(opener);
  expect(screen.getByRole("dialog", { name: "Bob's LP" })).toHaveTextContent("8000");
  expect(box()).toHaveFocus();
  type("-2800"); expect(screen.getByTestId("lp-preview")).toHaveTextContent("8000 → 5200 (−2800)");
  enter();
  expect(onLp.mock.calls).toEqual([[-2800, undefined]]);
  expect(screen.queryByRole("dialog")).toBeNull(); expect(opener).toHaveFocus();
  // An exact total goes out as the difference, and is worked out again from the LP at the moment it is sent.
  fireEvent.click(opener); type("=2800"); enter();
  expect(onLp.mock.calls[1][0]).toBe(-5200); expect(onLp.mock.calls[1][1](7000)).toBe(-4200);
});

it("sends nothing for nonsense, Escape or a press outside", () => {
  const onLp = vi.fn(); render(<Seat onLp={onLp} />);
  fireEvent.click(screen.getByText("LP 1")); type("abc"); enter();
  expect(box()).toHaveAttribute("aria-invalid", "true"); expect(screen.getByTestId("lp-preview")).toHaveTextContent("Not an amount");
  type("-500"); fireEvent.keyDown(box(), { key: "Escape" }); expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByText("LP 1")); fireEvent.pointerDown(document.body); expect(screen.queryByRole("dialog")).toBeNull();
  expect(onLp).not.toHaveBeenCalled();
});

it("steps at once, stays open, and only one popover is open at a time", () => {
  const onLp = vi.fn(); render(<><Seat seat={0} onLp={onLp} /><Seat seat={1} onLp={onLp} /></>);
  fireEvent.click(screen.getByText("LP 1"));
  for (const label of ["minus 1000", "minus 500", "minus 100", "plus 100", "plus 500"]) fireEvent.click(screen.getByRole("button", { name: `Bob ${label}` }));
  fireEvent.click(screen.getByRole("button", { name: "Halve Bob's LP" }));
  expect(onLp.mock.calls.map(call => call[0])).toEqual([-1000, -500, -100, 100, 500, -4000]);
  expect(screen.getByRole("dialog", { name: "Bob's LP" })).toBeInTheDocument();
  fireEvent.click(screen.getByText("LP 0"));
  expect(screen.getAllByRole("dialog")).toHaveLength(1); expect(screen.getByRole("dialog", { name: "Your LP" })).toBeInTheDocument();
});

it("enables Undo LP only for my newest action on this seat's LP, and waits for a change on its way", async () => {
  const entry = (action: unknown, reason?: string) => ({ action, reason }) as RemoteUndoEntry; const name = (seat: number) => `P${seat}`;
  const lp = { type: "lp.change", seat: 1, delta: -500 };
  expect(lpUndoState(entry(lp), 1, name).enabled).toBe(true);
  expect(lpUndoState(undefined, 1, name).enabled).toBe(false);
  expect(lpUndoState(entry({ type: "turn.end" }), 1, name)).toEqual({ enabled: false, title: "Your last action was not an LP change" });
  expect(lpUndoState(entry(lp), 0, name)).toEqual({ enabled: false, title: "Your last LP change was on P1's LP" });
  expect(lpUndoState(entry(lp, "Too late"), 1, name)).toEqual({ enabled: false, title: "Too late" });

  let arrive = () => {}; const onUndo = vi.fn();
  render(<Seat onLp={() => new Promise<void>(done => { arrive = done; })} undo={{ enabled: true, title: "Undo", onUndo }} />);
  fireEvent.click(screen.getByText("LP 1")); const undo = screen.getByTestId("lp-undo");
  fireEvent.click(screen.getByRole("button", { name: "Bob minus 500" })); fireEvent.click(undo);
  expect(onUndo).not.toHaveBeenCalled();
  arrive(); await waitFor(() => expect(undo).toHaveAttribute("aria-disabled", "false"));
  fireEvent.click(undo); expect(onUndo).toHaveBeenCalledTimes(1);
});

it("opens above the LP total, clear of the phases, and inside the window", () => {
  const view = { left: 8, top: 8, right: 1000, bottom: 700 }, seat = { left: 100, top: 50, right: 600, bottom: 690 }, lp = { left: 110, top: 600, right: 200, bottom: 640 };
  expect(placeLpPopover(lp, seat, [], 288, 240, view)).toEqual({ left: 110, top: 352 });
  // The phases sit between the camera and the LP: the popover goes above them.
  expect(placeLpPopover(lp, seat, [{ left: 100, top: 560, right: 600, bottom: 595 }], 288, 240, view)).toEqual({ left: 110, top: 312 });
  expect(placeLpPopover({ left: 900, top: 20, right: 990, bottom: 60 }, seat, [], 288, 240, view)).toEqual({ left: 312, top: 68 });
});

it("changes LP from the table: a step, an exact total from the newest LP, and Undo LP of that entry", async () => {
  const room: RemoteRoom = { ...applyTap(tapRoom(), { type: "lp.change", actorSeat: 0, seat: 1, delta: -500, reason: "Manual adjustment" }), lastEventAt: Date.now(), startedAt: Date.now() };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ phones: [], modes: [] }))); vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { value: () => undefined, configurable: true });
  const action = vi.fn(async (_: RemoteAction) => room);
  const newest = structuredClone(room); newest.state.seats[1].resources.lp = 7000;
  vi.spyOn(remoteRoom, "useRemoteRoom").mockReturnValue({ room, action, operation: vi.fn(), transaction: vi.fn(async (work: (latest: RemoteRoom, send: typeof action) => unknown) => work(newest, action)) } as unknown as remoteRoom.RoomController);
  vi.spyOn(watcher, "AutoFieldWatcher").mockReturnValue(<></>); vi.spyOn(scanReview, "PhoneScanReview").mockReturnValue(<></>);
  render(<RemoteTableScreen slug={room.slug} hybridEnabled={false} />);
  expect(screen.queryByRole("button", { name: "Player 2 minus 500" })).toBeNull();
  const total = screen.getByRole("button", { name: "Player 2, 7500 life points. Change LP" }); fireEvent.click(total);
  fireEvent.click(screen.getByRole("button", { name: "Player 2 minus 500" }));
  await waitFor(() => expect(action).toHaveBeenLastCalledWith(expect.objectContaining({ type: "lp.change", actorSeat: 0, seat: 1, delta: -500 }), undefined));
  type("2800"); enter();
  await waitFor(() => expect(action).toHaveBeenLastCalledWith(expect.objectContaining({ type: "lp.change", seat: 1, delta: -4200 })));
  fireEvent.click(total); fireEvent.click(screen.getByTestId("lp-undo"));
  await waitFor(() => expect(action).toHaveBeenLastCalledWith(expect.objectContaining({ type: "undo", targetActionId: room.state.undoHistory!.at(-1)!.actionId }), undefined));
  fireEvent.click(screen.getByRole("button", { name: "Player 1, 8000 life points. Change LP" }));
  expect(screen.getByTestId("lp-undo")).toHaveAttribute("title", "Your last LP change was on Player 2's LP");
});

it("serializes two rapid halves against the updated LP total", async () => {
  const { createRoomMutationQueue } = await import("../src/lib/remote/room-mutations");
  let room: RemoteRoom = { ...tapRoom(), lastEventAt: Date.now(), startedAt: Date.now() };
  const post = vi.fn(async (action: Parameters<typeof applyTap>[1]) => { await Promise.resolve(); room = applyTap(room, action); return room; });
  const queue = createRoomMutationQueue(() => room, post);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ phones: [], modes: [] })));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(remoteRoom, "useRemoteRoom").mockReturnValue({ room, ...queue, operation: vi.fn() } as unknown as remoteRoom.RoomController);
  vi.spyOn(watcher, "AutoFieldWatcher").mockReturnValue(<></>);
  vi.spyOn(scanReview, "PhoneScanReview").mockReturnValue(<></>);
  render(<RemoteTableScreen slug={room.slug} hybridEnabled={false} />);
  fireEvent.click(screen.getByTestId("lp-pill-0"));
  fireEvent.click(screen.getByRole("button", { name: "Halve your LP" }));
  fireEvent.click(screen.getByRole("button", { name: "Halve your LP" }));
  await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
  expect(room.state.seats[0].resources.lp).toBe(2000);
});
