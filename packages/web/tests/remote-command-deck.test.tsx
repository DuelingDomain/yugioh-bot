// @vitest-environment jsdom
import React, { useRef, useState } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ygoModule, type RemoteActionProposal, type RemoteRoom } from "@yugidraft/shared/remote";
import {
  COMMAND_DECK_UI_KEY,
  isCommandDeckEnabled,
} from "../src/lib/remote/command-deck-mode";
import {
  DEFAULT_PIP_PREFS,
  PIP_STORAGE_KEY,
  clampPipWidth,
  computePipBounds,
  cornerPosition,
  innerResizeCorner,
  readPipPrefs,
  snapToNearestCorner,
  writePipPrefs,
  type PipPrefs,
} from "../src/components/remote/ui/command-deck/pip-state";
import s from "../src/components/remote/ui/remote-ui.module.css";
import { FIELD_TRANSITION_MS } from "../src/components/remote/ui/command-deck/use-field-transition";
import { SelfCamPip } from "../src/components/remote/ui/command-deck/SelfCamPip";
import { RemoteTableScreen } from "../src/components/remote/ui/table";
import * as remoteRoom from "../src/components/remote/ui/use-remote-room";
import * as watcher from "../src/components/remote/field-watcher";
import * as scanReview from "../src/components/remote/phone/scan-review";
import * as videoHub from "../src/components/remote/ui/video-hub";
import { setActivityRuntime } from "../src/lib/activity/runtime";
import { readCameraRotation } from "../src/lib/remote/duelcam-setup";
import { SOLO_PRACTICE } from "../src/components/remote/ui/create";
import { createRoomMutationQueue } from "../src/lib/remote/room-mutations";
import { applyTap, tapRoom } from "./tap-room-fixture";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
// The virtual field is switched off for users (VIRTUAL_FIELD_ENABLED). The cases for the field code turn it on.
const flags = vi.hoisted(() => ({ virtualField: false }));
vi.mock("../src/components/remote/ui/hidden-controls", async original => ({ ...await original<object>(), get VIRTUAL_FIELD_ENABLED() { return flags.virtualField; } }));

beforeEach(() => {
  window.history.replaceState({}, "", "/");
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  flags.virtualField = false;
  setActivityRuntime(null);
  localStorage.clear();
  window.history.replaceState({}, "", "/");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("command-deck-mode rollback", () => {
  it("enables Command Deck by default in Activity unless ?ui=classic or localStorage override is set", () => {
    expect(isCommandDeckEnabled(true)).toBe(true);
    localStorage.setItem(COMMAND_DECK_UI_KEY, "classic");
    expect(isCommandDeckEnabled(true)).toBe(false);
    window.history.replaceState({}, "", "/?ui=command-deck");
    expect(isCommandDeckEnabled(true)).toBe(true);
    localStorage.clear();
    window.history.replaceState({}, "", "/?ui=classic");
    expect(isCommandDeckEnabled(true)).toBe(false);
  });

  it("enables Website Command Deck by default with a Classic override", () => {
    expect(isCommandDeckEnabled(false)).toBe(true);
    window.history.replaceState({}, "", "/?ui=command-deck");
    expect(isCommandDeckEnabled(false)).toBe(true);
  });


});

describe("pip-state pure math helpers", () => {
  it("clamps width within [200, min(700, stageWidth - 32)]", () => {
    expect(clampPipWidth(100, 1280)).toBe(200);
    expect(clampPipWidth(500, 1280)).toBe(500);
    expect(clampPipWidth(900, 1600)).toBe(700);
    expect(clampPipWidth(300, 900)).toBe(300);
    expect(clampPipWidth(400, 900)).toBe(400);
  });

  it("computes safe bounds accounting for top HUD and dock", () => {
    expect(computePipBounds({ width: 1280, height: 720 }, 16)).toEqual({ left: 16, top: 64, right: 1264, bottom: 704 });
    expect(computePipBounds({ width: 1280, height: 720 }, 74)).toEqual({ left: 16, top: 64, right: 1264, bottom: 646 });
  });

  it("snaps to the nearest corner with velocity projection", () => {
    const bounds = { left: 16, top: 64, right: 1264, bottom: 704 };
    expect(snapToNearestCorner(100, 100, 0, 0, bounds)).toBe("tl");
    expect(snapToNearestCorner(1100, 100, 0, 0, bounds)).toBe("tr");
    expect(snapToNearestCorner(100, 650, 0, 0, bounds)).toBe("bl");
    expect(snapToNearestCorner(1100, 650, 0, 0, bounds)).toBe("br");
    // Fling right from near center -> snaps right.
    expect(snapToNearestCorner(600, 600, 3, 0, bounds)).toBe("br");
  });

  it("maps inner resize corners and persists prefs cleanly", () => {
    expect(innerResizeCorner("br")).toBe("tl");
    expect(innerResizeCorner("bl")).toBe("tr");
    expect(innerResizeCorner("tr")).toBe("bl");
    expect(innerResizeCorner("tl")).toBe("br");
    expect(cornerPosition("tl", 240, 135, { left: 16, top: 64, right: 1264, bottom: 704 })).toEqual({ x: 16, y: 64 });
    expect(readPipPrefs()).toEqual(DEFAULT_PIP_PREFS);
    writePipPrefs({ corner: "tl", widthPx: 320, layout: "split" });
    expect(readPipPrefs()).toEqual({ corner: "tl", widthPx: 320, layout: "split" });
    localStorage.setItem(PIP_STORAGE_KEY, "{broken");
    expect(readPipPrefs()).toEqual(DEFAULT_PIP_PREFS);
  });
});

describe("SelfCamPip interaction state machine", () => {
  function PipHarness({
    initial = DEFAULT_PIP_PREFS,
    onSplit = vi.fn(),
    onSwap = vi.fn(),
    onRotate180 = vi.fn(),
  }: {
    initial?: PipPrefs;
    onSplit?: () => void;
    onSwap?: () => void;
    onRotate180?: () => void;
  }) {
    const stageRef = useRef<HTMLDivElement>(null);
    const [prefs, setPrefs] = useState<PipPrefs>(initial);
    return (
      <div ref={stageRef} style={{ width: 1280, height: 720 }}>
        <SelfCamPip
          stageRef={stageRef}
          prefs={prefs}
          onPrefsChange={setPrefs}
          onSplit={onSplit}
          swapped={false}
          onSwap={onSwap}
          rotated180={false}
          onRotate180={onRotate180}
          isTurn={true}
          seat={0}
          label="Player 1"
        >
          <div data-testid="nested-camera" data-pip-cam="0">Cam feed</div>
          <button type="button" data-testid="nested-pile">Open pile</button>
        </SelfCamPip>
      </div>
    );
  }

  it("expands on single click after 220ms and collapses on Escape, while double-click splits with zero expand flash", () => {
    vi.useFakeTimers();
    const onSplit = vi.fn();
    render(<PipHarness onSplit={onSplit} />);
    const pip = screen.getByTestId("cd-self-pip");

    // Double click within 220ms -> immediate split, never expanded.
    fireEvent.pointerDown(pip, { pointerId: 1, button: 0, clientX: 1000, clientY: 600 });
    fireEvent.pointerUp(pip, { pointerId: 1, button: 0, clientX: 1000, clientY: 600 });
    act(() => { vi.advanceTimersByTime(100); });
    expect(pip).not.toHaveAttribute("data-expanded");
    fireEvent.pointerDown(pip, { pointerId: 1, button: 0, clientX: 1000, clientY: 600 });
    fireEvent.pointerUp(pip, { pointerId: 1, button: 0, clientX: 1000, clientY: 600 });
    expect(onSplit).toHaveBeenCalledTimes(1);
    expect(pip).not.toHaveAttribute("data-expanded");
    act(() => { vi.advanceTimersByTime(300); });
    expect(pip).not.toHaveAttribute("data-expanded");

    // Single click -> expands after 220ms -> Escape collapses.
    fireEvent.pointerDown(pip, { pointerId: 2, button: 0, clientX: 1000, clientY: 600 });
    fireEvent.pointerUp(pip, { pointerId: 2, button: 0, clientX: 1000, clientY: 600 });
    act(() => { vi.advanceTimersByTime(250); });
    expect(pip).toHaveAttribute("data-expanded", "true");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(pip).not.toHaveAttribute("data-expanded");
  });

  it("ignores nested seat controls and cancels a pending expand before a toolbar action", () => {
    vi.useFakeTimers();
    render(<PipHarness />);
    const pip = screen.getByTestId("cd-self-pip");
    const pile = screen.getByTestId("nested-pile");
    fireEvent.pointerDown(pile, { pointerId: 1, button: 0 });
    fireEvent.pointerUp(pile, { pointerId: 1, button: 0 });
    act(() => vi.advanceTimersByTime(250));
    expect(pip).not.toHaveAttribute("data-expanded");
    fireEvent.pointerDown(pip, { pointerId: 2, button: 0 });
    fireEvent.pointerUp(pip, { pointerId: 2, button: 0 });
    fireEvent.pointerDown(screen.getByTestId("cd-pip-swap"), { pointerId: 3, button: 0 });
    fireEvent.click(screen.getByTestId("cd-pip-swap"));
    act(() => vi.advanceTimersByTime(250));
    expect(pip).not.toHaveAttribute("data-expanded");
  });

  it("keeps an expanded self-view inside a short stage", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 680, height: 300, top: 0, left: 0, right: 680, bottom: 300, x: 0, y: 0, toJSON() {} });
    render(<PipHarness />);
    fireEvent.click(screen.getByRole("button", { name: "Expand self-view" }));
    const pip = screen.getByTestId("cd-self-pip");
    expect(Number.parseFloat(pip.style.width)).toBeLessThanOrEqual(308);
    expect(Number.parseFloat(pip.style.height)).toBeLessThanOrEqual(162);
  });

  it("ignores toolbar button clicks for expand/drag, supports Swap/180°, Alt ghost peek, and corner drag snap", () => {
    vi.useFakeTimers();
    const onSwap = vi.fn(), onRotate = vi.fn();
    render(<PipHarness onSwap={onSwap} onRotate180={onRotate} />);
    const pip = screen.getByTestId("cd-self-pip");

    fireEvent.pointerDown(screen.getByTestId("cd-pip-swap"), { pointerId: 1, button: 0 });
    fireEvent.click(screen.getByTestId("cd-pip-swap"));
    fireEvent.click(screen.getByTestId("cd-pip-rotate"));
    act(() => { vi.advanceTimersByTime(300); });
    expect(onSwap).toHaveBeenCalledTimes(1);
    expect(onRotate).toHaveBeenCalledTimes(1);
    expect(pip).not.toHaveAttribute("data-expanded");

    // Alt-hold X-Ray Ghost Peek
    fireEvent.keyDown(window, { key: "Alt" });
    expect(pip).toHaveAttribute("data-ghost", "true");
    fireEvent.keyUp(window, { key: "Alt" });
    expect(pip).not.toHaveAttribute("data-ghost");

    // Drag to top-left corner (>6px deadzone)
    fireEvent.pointerDown(pip, { pointerId: 3, button: 0, clientX: 1100, clientY: 600 });
    fireEvent.pointerMove(pip, { pointerId: 3, clientX: 100, clientY: 100 });
    fireEvent.pointerUp(pip, { pointerId: 3, clientX: 100, clientY: 100 });
    expect(pip).toHaveAttribute("data-corner", "tl");
    expect(screen.getByTestId("cd-pip-resize")).toHaveAttribute("data-resize-corner", "br");
  });
});

function makeRoom(seatCount: 1 | 2 | 3 | 4): RemoteRoom {
  const base = tapRoom();
  if (seatCount === 1) {
    return {
      ...base,
      ...SOLO_PRACTICE,
      seats: [base.seats[0]],
      state: ygoModule.initialState({ seatCount: 1 }),
      lastEventAt: Date.now(),
      startedAt: Date.now(),
    };
  }
  if (seatCount === 2) {
    return { ...base, lastEventAt: Date.now(), startedAt: Date.now() };
  }
  const extraSeats = Array.from({ length: seatCount }, (_, seat) => ({
    ...base.seats[seat % 2],
    seat,
    userId: seat + 1,
    displayName: `Player ${seat + 1}`,
  }));
  return {
    ...base,
    seatCount,
    seats: extraSeats,
    state: ygoModule.initialState({ seatCount }),
    lastEventAt: Date.now(),
    startedAt: Date.now(),
  };
}

function battleRoom(count: 2 | 3 = 2) {
  let room = makeRoom(count);
  for (let seat = 0; seat < count; seat++) room = applyTap(room, { type: "turn.end", actorSeat: seat });
  room = applyTap(room, { type: "phase.set", actorSeat: 0, phase: "battle" });
  room.state.seats[0].twin.push({ ref: "a", name: "Attacker", zone: "monster", slot: 1, faceUp: true, position: "attack" });
  room.state.seats[1].twin.push({ ref: "b", name: "Replacement", zone: "monster", slot: 2, faceUp: true, position: "attack" });
  room.state.attack = { id: "battle", attackerSeat: 0, attackerCardRef: "a", targetSeat: 1, targetCardRef: "b" };
  return room;
}

function renderActivityTable(room: RemoteRoom, activity = true) {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ phones: [], modes: [] })));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { value: () => undefined, configurable: true });
  let latest = room;
  const receive = (a: RemoteActionProposal) => latest = applyTap(latest, a);
  const action = vi.fn(async (_a: RemoteActionProposal) => latest);
  const queue = createRoomMutationQueue(() => latest, action);
  vi.spyOn(remoteRoom, "useRemoteRoom").mockReturnValue({
    room,
    action: queue.action,
    operation: vi.fn(),
    transaction: vi.fn(),
  } as unknown as remoteRoom.RoomController);
  vi.spyOn(watcher, "AutoFieldWatcher").mockReturnValue(<></>);
  vi.spyOn(scanReview, "PhoneScanReview").mockReturnValue(<></>);
  vi.spyOn(videoHub, "VideoHubProvider").mockImplementation(({ children }) => <>{children}</>);
  if (activity) setActivityRuntime({ publicOrigin: "https://app.example", navigate: vi.fn(), openExternal: vi.fn() });
  return { ...render(<RemoteTableScreen slug={room.slug} hybridEnabled={false} />), action, receive };
}

describe("Command Deck integration in RemoteTableScreen", () => {
  it("lets either survivor pass an eliminated player's turn without taking over the phases", async () => {
    for (const mySeat of [1, 2]) {
      const room = applyTap(makeRoom(3), mySeat === 1 ? { type: "player.concede", actorSeat: 0 }
        : { type: "lp.change", actorSeat: 0, seat: 0, delta: -8000, reason: "Damage" });
      const { action, unmount, receive } = renderActivityTable({ ...room, mySeat });
      action.mockImplementation(async a => receive(a));
      const pass = screen.getByTestId("pass-turn");
      expect(pass).toBeEnabled();
      expect(pass).toHaveTextContent("Pass for P1");
      expect(pass.title).toMatch(/Player 1.*out.*Player 2.*P/);
      expect(screen.getByTestId("phase-main1")).toHaveAttribute("aria-disabled", "true");
      fireEvent.keyDown(document.body, { key: "p", repeat: true });
      await act(async () => { fireEvent.click(pass); fireEvent.keyDown(document.body, { key: "p" }); });
      expect(action.mock.calls.map(([a]) => a)).toEqual([{ type: "turn.end", actorSeat: mySeat }]);
      unmount();
    }
  });

  it("drops a queued P when the other survivor already passed to me", async () => {
    const room = applyTap(makeRoom(3), { type: "player.concede", actorSeat: 0 });
    const { action, receive } = renderActivityTable({ ...room, mySeat: 1 });
    await act(async () => {
      fireEvent.keyDown(document.body, { key: "p" });
      expect(receive({ type: "turn.end", actorSeat: 2 }).state.turnSeat).toBe(1);
    });
    expect(action).not.toHaveBeenCalled();
  });

  it("drops a double click even when practice keeps the same turn seat", async () => {
    const { action, receive } = renderActivityTable(makeRoom(1));
    action.mockImplementation(async a => receive(a));
    const pass = screen.getByTestId("pass-turn");
    await act(async () => { fireEvent.click(pass); fireEvent.click(pass); });
    expect(action).toHaveBeenCalledTimes(1);
    // The queue has the reply before the table has rendered the next turn.
    await act(async () => fireEvent.click(pass));
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("passes an eliminated solo seat with a surviving actor", async () => {
    const room = applyTap(makeRoom(3), { type: "player.concede", actorSeat: 0 });
    const { action, receive } = renderActivityTable({ ...room, solo: true });
    action.mockImplementation(async a => receive(a));
    await act(async () => fireEvent.keyDown(document.body, { key: "p" }));
    expect((await action.mock.results[0].value).state.turnSeat).toBe(1);
  });

  it.each([0, 1])("drops a queued confirmation when seat %i's monster leaves", async seat => {
    const { action, receive } = renderActivityTable(battleRoom());
    await act(async () => {
      fireEvent.click(screen.getByTestId("proposal-confirm"));
      receive({ type: "twin.move", actorSeat: seat, seat, cardRef: seat ? "b" : "a", zone: "graveyard" });
    });
    expect(action).not.toHaveBeenCalled();
  });

  it("only offers cancellation when the attacker is gone too", () => {
    const room = battleRoom();
    room.state.attack!.targetCardRef = "gone";
    room.state.seats[0].twin[0].zone = "graveyard";
    renderActivityTable(room);
    const prompt = within(screen.getByTestId("proposal"));
    expect(prompt.queryByTestId("proposal-confirm")).toBeNull();
    expect(prompt.getByRole("button", { name: /Cancel/ })).toBeEnabled();
  });

  it.each([0, 1, null])("rechecks both monsters when retargeting (departing seat %s)", async seat => {
    const room = battleRoom();
    room.state.attack!.targetCardRef = "gone";
    const { action, receive } = renderActivityTable(room);
    action.mockImplementation(async a => receive(a));
    const prompt = within(screen.getByTestId("proposal"));
    expect(screen.queryByTestId("wc-battle")).toBeNull();
    expect(prompt.getByRole("button", { name: /Cancel/ })).toBeEnabled();
    await act(async () => fireEvent.click(prompt.getByRole("button", { name: /Retarget/ })));
    await act(async () => {
      fireEvent.click(within(screen.getByTestId("wc-cards-1")).getByText(/Replacement/));
      if (seat !== null) receive({ type: "twin.move", actorSeat: seat, seat, cardRef: seat ? "b" : "a", zone: "graveyard" });
    });
    if (seat !== null) {
      expect(action).toHaveBeenCalledTimes(1);
      return;
    }
    expect((await action.mock.results[1].value).state.attack).toMatchObject({ attackerCardRef: "a", targetCardRef: "b" });
    expect(action.mock.calls.map(([a]) => a)).toEqual([
      { type: "attack.resolve", actorSeat: 0, attackId: "battle", outcome: "cancelled" },
      { type: "attack.declare", actorSeat: 0, attackerSeat: 0, attackerCardRef: "a", targetSeat: 1, targetCardRef: "b" },
    ]);
  });

  it("uses the first Escape for Spotlight and the next for the attack", async () => {
    const { action } = renderActivityTable(battleRoom(3));
    fireEvent.click(screen.getByTestId("cd-spotlight-1"));
    expect(screen.getByTestId("cd-stage")).toHaveAttribute("data-cd-spotlight");
    await act(async () => fireEvent.keyDown(document.body, { key: "Escape" }));
    expect(screen.getByTestId("cd-stage")).not.toHaveAttribute("data-cd-spotlight");
    expect(action).not.toHaveBeenCalled();
    await act(async () => fireEvent.keyDown(document.body, { key: "Escape" }));
    expect(action.mock.calls[0][0]).toMatchObject({ type: "attack.resolve", outcome: "cancelled" });
  });

  it("gives the Duel menu priority over attack confirmation until Escape closes it", () => {
    const room = battleRoom();
    room.state.attack = { id: "battle", attackerSeat: 0, attackerCardRef: "a", targetSeat: 1, direct: true };
    const { action } = renderActivityTable(room, false);
    const menu = screen.getByTestId("bar-more");
    fireEvent.click(menu);
    expect(screen.queryByTestId("proposal")).toBeNull();
    fireEvent.keyDown(document.body, { key: "Enter" });
    fireEvent.keyDown(document.body, { key: "Escape" });
    fireEvent.keyDown(document.body, { key: "Escape", repeat: true });
    expect(menu).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByTestId("proposal")).toBeInTheDocument();
    expect(action).not.toHaveBeenCalled();
  });

  it("only asks and waits for surviving seats to confirm a result", () => {
    const room = applyTap(makeRoom(3), { type: "player.concede", actorSeat: 2 });
    room.state.match.pendingResult = { id: "result", winnerSeat: 0, confirmed: [0] };
    renderActivityTable({ ...room, mySeat: 2 });
    expect(screen.queryByTestId("declare-confirm")).toBeNull();
    cleanup();
    renderActivityTable(room);
    expect(screen.getByTestId("declare-pending")).toHaveTextContent("Waiting for Player 2 to agree");
  });

  it("distinguishes counter changes on identical tokens by field owner and zone", () => {
    let room = makeRoom(3);
    for (const slot of [1, 2]) {
      const ref = "sheep" + slot;
      room.state.seats[1].twin.push({ ref, name: "Sheep Token", zone: "monster", slot, faceUp: true, position: "defense", token: { atk: 0, def: 0, by: 0 } });
      room = applyTap(room, { type: "twin.counters", actorSeat: 0, seat: 1, cardRef: ref, delta: 1 });
    }
    renderActivityTable(room);
    expect(screen.getByTestId("undo").title).toMatch(/Player 2.*M2/);
    fireEvent.click(screen.getByTestId("history-button"));
    const rows = screen.getAllByTestId("history-entry");
    expect(rows[0]).toHaveTextContent(/Player 2.*M2.*Sheep Token/);
    expect(rows[1]).toHaveTextContent(/Player 2.*M1.*Sheep Token/);
  });

  it.each([0, 1])("lets attack participant %i resolve without a mic or keyboard", async mySeat => {
    const room = battleRoom();
    room.state.attack = { id: "battle", attackerSeat: 0, attackerCardRef: "a", targetSeat: 1, direct: true };
    const { action } = renderActivityTable({ ...room, mySeat, voiceEnabled: false }, mySeat === 1);
    expect(screen.queryByTestId("mic")).toBeNull();
    const prompt = within(screen.getByTestId("proposal"));
    await act(async () => fireEvent.click(mySeat ? prompt.getByRole("button", { name: /Cancel/ }) : prompt.getByTestId("proposal-confirm")));
    expect(action.mock.calls[0][0]).toEqual({ type: "attack.resolve", actorSeat: mySeat, attackId: "battle", outcome: mySeat ? "cancelled" : "resolved" });
  });

  it("targets a particular action in History and reserves Undo for plain Ctrl/Cmd+Z", async () => {
    const room = applyTap(applyTap(makeRoom(2), { type: "twin.place", actorSeat: 0, seat: 0, zone: "monster",
      card: { ref: "one", cardId: 46986414, slot: 1, faceUp: true, position: "attack" } }),
      { type: "lp.change", actorSeat: 0, seat: 1, delta: -100, reason: "Damage" });
    const { action } = renderActivityTable(room);
    for (const modifiers of [{ shiftKey: true }, { altKey: true }, { repeat: true }])
      fireEvent.keyDown(document.body, { key: "Z", ctrlKey: true, ...modifiers });
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("log-button"));
    const drawer = within(screen.getByTestId("log-drawer"));
    fireEvent.click(drawer.getByText("Recent actions"));
    await act(async () => fireEvent.click(drawer.getAllByTestId("history-entry")[1]));
    await act(async () => fireEvent.keyDown(document.body, { key: "z", metaKey: true }));
    expect(action.mock.calls.map(([a]) => a)).toEqual(["action-1", "action-2"].map(targetActionId => ({ type: "undo", actorSeat: 0, targetActionId })));
  });

  it("dismisses Players and lets the token creator adjust counters from the field list", async () => {
    const room = makeRoom(3);
    room.state.seats[1].twin.push({ ref: "sheep", name: "Sheep Token", zone: "monster", slot: 2, faceUp: true, position: "defense", token: { atk: 0, def: 0, by: 0 } });
    room.state.seats[2].eliminated = true;
    const { action } = renderActivityTable(room);
    expect(screen.getByTestId("lp-pill-1")).toBeEnabled();
    expect(screen.getByTestId("lp-pill-2")).toBeDisabled();
    const summary = screen.getByText("Players", { selector: "summary" }), menu = summary.closest("details")!;
    fireEvent.click(summary);
    fireEvent.pointerDown(document.body);
    expect(menu.open).toBe(false);
    fireEvent.click(summary);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(menu.open).toBe(false);
    expect(summary).toHaveFocus();
    fireEvent.click(summary);
    fireEvent.click(within(screen.getByTestId("wc-cards-1")).getByText(/Sheep Token/));
    expect(screen.getByTestId("counters-minus")).toBeDisabled();
    await act(async () => fireEvent.click(screen.getByTestId("counters-plus")));
    expect(action.mock.calls[0][0]).toEqual({ type: "twin.counters", actorSeat: 0, seat: 1, cardRef: "sheep", delta: 1 });
  });

  it("opens the browser companion from the Activity camera menu", async () => {
    const room = makeRoom(2);
    renderActivityTable(room);
    const openExternal = vi.fn();
    setActivityRuntime({ publicOrigin: "https://app.example", navigate: vi.fn(), openExternal });
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ token: "test", expiresAt: Date.now() + 1000 }));
    await act(async () => fireEvent.click(screen.getByTestId("camera-on-menu")));
    expect(openExternal).toHaveBeenCalledWith(expect.stringContaining("/cam#pair=test&mode=desktop"));
  });

  it("renders 1v1 Focus view by default in Activity, swaps hero/PiP, persists 180° rotation, and switches to Split", () => {
    const room = makeRoom(2);
    renderActivityTable({ ...room, state: { ...room.state, phase: "battle", turnSeat: 0, turn: 2 }, events: [...room.events, { id: "think", seq: (room.events.at(-1)?.seq ?? 0) + 1, at: Date.now(), actorSeat: 1, action: { type: "chain.thinking", on: true } } as unknown as RemoteRoom["events"][number]] });
    // The Thinking counter stays in the top bar after the call-out is gone.
    expect(screen.getByTestId("thinking-chip-1")).toBeInTheDocument();
    expect(screen.getByTestId("command-deck-shell")).toBeInTheDocument();
    expect(screen.getByTestId("cd-stage")).toHaveAttribute("data-cd-layout", "1v1-pip");
    expect(screen.getByTestId("cd-layout-toggle")).toBeInTheDocument();
    expect(screen.getByTestId("lp-pill-0")).toBeInTheDocument();
    expect(screen.getByTestId("lp-pill-1")).toBeInTheDocument();
    expect(screen.getByTestId("log-button")).toBeInTheDocument();
    expect(screen.queryByTestId("cd-holofield-tray")).toBeNull();
    // The switch is off: no button, no hotkey and no board.
    expect(screen.queryByTestId("cd-field-toggle")).toBeNull();
    fireEvent.keyDown(document.body, { key: "w" });
    expect(screen.queryByTestId("classic-field-shell")).toBeNull();
    expect(screen.queryByTestId("field-0")).toBeNull();
    expect(screen.queryByTestId("field-1")).toBeNull();
    expect(screen.getByTestId("seat-1")).toHaveAttribute("data-wc");
    // The Activity popout tells my camera from the opponent's by this mark.
    expect(screen.getByTestId("feed-0")).toHaveAttribute("data-pip-own", "true");
    expect(screen.getByTestId("feed-1")).not.toHaveAttribute("data-pip-own");

    // Battle Phase with no attacker picked: the hint on the opponent's camera opens the damage entry.
    expect(screen.queryByTestId("lp-popover")).toBeNull();
    fireEvent.click(screen.getByTestId("direct-hint-1"));
    expect(screen.getByTestId("lp-popover")).toHaveAttribute("data-seat", "1");
    fireEvent.keyDown(screen.getByTestId("lp-popover"), { key: "Escape" });
    expect(screen.queryByTestId("lp-popover")).toBeNull();

    // Opponent is hero, self (seat 0) is PiP; Swap flips them.
    expect(screen.getByTestId("cd-self-pip")).toHaveAttribute("data-cd-pip", "0");
    // Hints and setup prompts of the small self-view have their own place on the stage.
    expect(screen.getByTestId("cd-stage-hints")).toHaveAttribute("data-corner", "br");
    fireEvent.click(screen.getByTestId("cd-pip-swap"));
    expect(screen.getByTestId("cd-self-pip")).toHaveAttribute("data-cd-pip", "1");

    // 180° rotation persists via saveCameraRotation.
    expect(readCameraRotation(1, "default")).toBe(false);
    fireEvent.click(screen.getByTestId("cd-pip-rotate"));
    expect(readCameraRotation(1, "default")).toBe(true);

    // Switch to 50/50 Split.
    fireEvent.click(screen.getByTestId("cd-layout-split"));
    expect(screen.getByTestId("cd-stage")).toHaveAttribute("data-cd-layout", "1v1-split");
    expect(screen.queryByTestId("cd-self-pip")).toBeNull();
    fireEvent.click(screen.getByTestId("camera-rotate"));
    expect(readCameraRotation(1, "default")).toBe(false);
  });

  it.each([3, 4] as const)("shows the Command Deck for %i seats, with a name, LP and turn mark on each camera", count => {
    const room = makeRoom(count);
    renderActivityTable({ ...room, spectatorCount: 3, state: { ...room.state, turnSeat: 0, turn: 2 } });
    expect(screen.getByTestId("command-deck-shell")).toBeInTheDocument();
    expect(screen.getByTestId("cd-stage")).toHaveAttribute("data-cd-layout", `${count}-way`);
    expect(screen.getAllByTestId(/^seat-\d$/)).toHaveLength(count);
    expect(screen.getAllByTestId(/^lp-pill-\d$/)).toHaveLength(count);
    expect(screen.getByTestId("cd-tile-tag-0")).toHaveTextContent("Turn");
    expect(screen.getByTestId("cd-tile-tag-1")).toHaveTextContent("Next");
    expect(screen.getByTestId("cd-tile-tag-2")).toHaveTextContent("8,000");
    expect(screen.queryByTestId("cd-layout-toggle")).toBeNull();
    expect(screen.queryByTestId("cd-field-toggle")).toBeNull();
    fireEvent.keyDown(document.body, { key: "w" });
    expect(document.querySelector(`.${s.holo}`)).toBeNull();
    const feed = screen.getByTestId("feed-2");
    fireEvent.click(screen.getByTestId("cd-spotlight-1"));
    // Spotlight only moves the tiles: a feed that was mounted stays the same element.
    expect(screen.getByTestId("feed-2")).toBe(feed);
    fireEvent.click(screen.getByTestId("health-chip"));
    expect(screen.getByText("Spectators").parentElement).toHaveTextContent("Spectators3");
    // "You are out" lies over the cameras; it never takes a row of the camera grid.
    cleanup();
    renderActivityTable({ ...room, state: { ...room.state, seats: room.state.seats.map((seat, index) => index === room.mySeat ? { ...seat, eliminated: true } : seat) } });
    expect(screen.getByTestId("out-watching").parentElement).toBe(screen.getByTestId("cd-stage-hints"));
    for (const pill of screen.getAllByTestId(/^lp-pill-\d$/)) expect(pill).toBeDisabled();
    expect(screen.queryByTestId("coin-die-button")).toBeNull();
    expect(screen.queryByTestId(/^camera-token-/)).toBeNull();
    fireEvent.click(screen.getByTestId("bar-more"));
    expect(screen.getByTestId("quit-button")).toBeEnabled();
  });

  it("renders 1-seat Solo Practice full-bleed hero without [Focus|Split]", () => {
    renderActivityTable({ ...makeRoom(1), recordingEnabled: true }, false);
    // A recorded table says so on the deck too, and the card reader has its status place there.
    expect(screen.getByTestId("recording-notice")).toBeInTheDocument();
    expect(screen.getByTestId("cd-stage-hints").querySelector("[data-cd-watcher-status]")).not.toBeNull();
    // A card notice on a phone hides only the hint slot: the recording notice and the status place are outside it.
    expect(screen.getByTestId("cd-hint-slot")).not.toContainElement(screen.getByTestId("recording-notice"));
    expect(screen.getByTestId("cd-hint-slot").querySelector("[data-cd-watcher-status]")).toBeNull();
    expect(screen.getByTestId("cd-stage")).toHaveAttribute("data-cd-layout", "practice");
    expect(screen.queryByTestId("cd-layout-toggle")).toBeNull();
    expect(screen.queryByTestId("cd-self-pip")).toBeNull();
    // The website deck has a way back: in the More menu during a duel, in the top bar after it.
    expect(screen.queryByTestId("table-duels-link")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Duel actions:/ }));
    expect(screen.getByTestId("more-duels-link")).toHaveAttribute("href", "/duels");
    cleanup();
    renderActivityTable({ ...makeRoom(2), status: "ended" }, false);
    expect(screen.getByTestId("table-duels-link")).toHaveAttribute("href", "/duels");
  });

  it.each(["button", "hotkey"])("opens both original 3D boards with the %s and returns to Focus view without remounting cameras", method => {
    flags.virtualField = true;
    vi.useFakeTimers();
    renderActivityTable(makeRoom(2));
    const seats = [screen.getByTestId("seat-0"), screen.getByTestId("seat-1")];
    const feeds = [screen.getByTestId("feed-0"), screen.getByTestId("feed-1")];
    const toggle = () => method === "button" ? fireEvent.click(screen.queryByTestId("cd-field-toggle") ?? screen.getByTestId("view-board")) : fireEvent.keyDown(document.body, { key: "w" });
    toggle();
    expect(screen.getByTestId("cd-stage")).toHaveAttribute("data-field-open", "true");
    expect(screen.getByTestId("classic-field-shell")).toBeInTheDocument();
    expect(screen.queryByTestId("cd-top-hud")).toBeNull();
    expect(screen.getByTestId("remote-table")).not.toHaveAttribute("data-command-deck");
    for (const seat of [0, 1]) {
      expect(screen.getByTestId(`seat-${seat}`)).toBe(seats[seat]);
      expect(screen.getByTestId(`feed-${seat}`)).toBe(feeds[seat]);
      expect(seats[seat]).not.toHaveAttribute("data-wc");
      const wrap = screen.getByTestId(`fwrap-${seat}`);
      const holo = wrap.querySelector(`:scope > .${s.holo}`)!;
      expect(holo).toContainElement(screen.getByTestId(`field-${seat}`));
      expect(holo.querySelectorAll(`:scope > .${s.corner}`)).toHaveLength(4);
      expect(holo.querySelector(`:scope > .${s.fplate}`)).not.toBeNull();
      expect(wrap.querySelector(`:scope > .${s.projector}`)).not.toBeNull();
      expect(seats[seat]).toContainElement(screen.getByTestId(`split-${seat}`));
      expect(seats[seat].querySelector(`.${s.sh}`)).not.toBeNull();
    }
    expect(screen.queryByTestId("cd-holofield-tray")).toBeNull();
    expect(screen.queryByTestId("cd-dock-wrap")).toBeNull();
    toggle();
    expect(screen.getByTestId("cd-stage")).toHaveAttribute("data-field-open", "false");
    expect(screen.getByTestId("cd-stage")).toHaveAttribute("data-cd-layout", "1v1-pip");
    expect(screen.getByTestId("field-0")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(FIELD_TRANSITION_MS));
    for (const seat of [0, 1]) {
      expect(screen.queryByTestId(`field-${seat}`)).toBeNull();
      expect(screen.queryByTestId(`split-${seat}`)).toBeNull();
      expect(screen.getByTestId(`seat-${seat}`)).toBe(seats[seat]);
      expect(screen.getByTestId(`feed-${seat}`)).toBe(feeds[seat]);
      expect(seats[seat]).toHaveAttribute("data-wc");
    }
  });

  it("restores prior split preference and preserves a dragged seam", () => {
    flags.virtualField = true;
    vi.useFakeTimers();
    localStorage.setItem("dd-remote-split:2:0", "0.55");
    writePipPrefs({ ...DEFAULT_PIP_PREFS, layout: "split", corner: "tl", widthPx: 320 });
    renderActivityTable(makeRoom(2));
    fireEvent.click(screen.queryByTestId("cd-field-toggle") ?? screen.getByTestId("view-board"));
    expect(screen.getByTestId("seat-0").style.getPropertyValue("--split")).toBe("0.5500");
    fireEvent.keyDown(document.body, { key: "W" });
    act(() => vi.advanceTimersByTime(FIELD_TRANSITION_MS));
    expect(screen.getByTestId("cd-stage")).toHaveAttribute("data-cd-layout", "1v1-split");
    fireEvent.keyDown(document.body, { key: "w" });
    fireEvent.click(screen.getByTestId("view-board"));
    expect(screen.getByTestId("cd-stage")).toHaveAttribute("data-field-open", "false");
    act(() => vi.advanceTimersByTime(FIELD_TRANSITION_MS));
    expect(screen.getByTestId("cd-stage")).toHaveAttribute("data-cd-layout", "1v1-split");
    expect(readPipPrefs()).toEqual({ ...DEFAULT_PIP_PREFS, layout: "split", corner: "tl", widthPx: 320 });
    expect(screen.queryByTestId("field-0")).toBeNull();
  });

  it("cancels an unfinished close when Field is reopened", () => {
    flags.virtualField = true;
    vi.useFakeTimers();
    renderActivityTable(makeRoom(2));
    fireEvent.click(screen.queryByTestId("cd-field-toggle") ?? screen.getByTestId("view-board"));
    const feed = screen.getByTestId("feed-0");
    fireEvent.click(screen.queryByTestId("cd-field-toggle") ?? screen.getByTestId("view-board"));
    act(() => vi.advanceTimersByTime(100));
    fireEvent.click(screen.queryByTestId("cd-field-toggle") ?? screen.getByTestId("view-board"));
    act(() => vi.advanceTimersByTime(FIELD_TRANSITION_MS));
    expect(screen.getByTestId("feed-0")).toBe(feed);
    expect(screen.getByTestId("field-0")).toBeInTheDocument();
    expect(screen.getByTestId("cd-stage")).toHaveAttribute("data-field-open", "true");
  });

  it("removes the boards immediately when reduced motion is requested", () => {
    flags.virtualField = true;
    vi.stubGlobal("matchMedia", vi.fn((query: string) => ({ matches: query === "(prefers-reduced-motion: reduce)", addEventListener: vi.fn(), removeEventListener: vi.fn() })));
    renderActivityTable(makeRoom(2));
    fireEvent.click(screen.queryByTestId("cd-field-toggle") ?? screen.getByTestId("view-board"));
    expect(screen.getByTestId("field-0")).toBeInTheDocument();
    fireEvent.click(screen.queryByTestId("cd-field-toggle") ?? screen.getByTestId("view-board"));
    expect(screen.queryByTestId("field-0")).toBeNull();
  });

  it.each([1, 2, 3, 4] as const)("ignores legacy field opt-ins on boot for %i seats and gates the toggle to 1v1", count => {
    flags.virtualField = true;
    window.history.replaceState({}, "", "/?field=1");
    localStorage.setItem("dd-duelcam-virtual-field", "1");
    localStorage.setItem("dd-remote-webcam-only:v1:1", "0");
    renderActivityTable(makeRoom(count));
    expect(document.querySelector(`.${s.holo}`)).toBeNull();
    if (count === 2) expect(screen.getByTestId("cd-field-toggle")).toHaveAttribute("aria-pressed", "false");
    else {
      expect(screen.queryByRole("button", { name: "Field" })).toBeNull();
      fireEvent.keyDown(document.body, { key: "w" });
      expect(document.querySelector(`.${s.holo}`)).toBeNull();
      expect(document.querySelector('[data-field-open="true"]')).toBeNull();
    }
  });

  it("keeps guided camera setup off while connected without a local seat feed", () => {
    window.history.replaceState({}, "", "/?guided=1");
    const useHub = videoHub.useVideoHub;
    vi.spyOn(videoHub, "useVideoHub").mockImplementation(() => ({
      ...useHub(), cameraOn: true, sourceFor: () => null,
    }));
    renderActivityTable(makeRoom(1));
    expect(screen.getByTestId("guided-setup-coach")).toHaveTextContent("Camera off");
    expect(screen.getByTestId("guided-camera-on")).toBeEnabled();
  });

  it("does not treat a registered deck card as the guided camera test", () => {
    window.history.replaceState({}, "", "/?guided=1");
    const room = makeRoom(1);
    room.state.seats[0].twin.push({ ref: "registered-card", cardId: 46986414, name: "Dark Magician", zone: "deck", faceUp: false } as typeof room.state.seats[0]["twin"][number]);
    renderActivityTable(room);
    fireEvent.click(screen.getByTestId("guided-next"));
    fireEvent.click(screen.getByTestId("guided-skip-zones"));
    expect(screen.queryByTestId("guided-card-verified")).toBeNull();
    expect(screen.getByTestId("guided-skip-card")).toBeInTheDocument();
  });

  it("falls back to Classic UI when ?ui=classic is set", () => {
    window.history.replaceState({}, "", "/?ui=classic");
    renderActivityTable(makeRoom(2));
    expect(screen.queryByTestId("command-deck-shell")).toBeNull();
    expect(screen.getByTestId("remote-table")).not.toHaveAttribute("data-command-deck");
    fireEvent.keyDown(document.body, { key: "w" });
    expect(screen.queryByTestId("field-1")).toBeNull();
  });

  it("enforces Dueling Domain Brand DNA (obsidian-navy, Sovereign Violet, antique gold; zero cold Cobalt blue)", () => {
    const read = (file: string) => readFileSync(join(__dirname, "../src/components/remote/ui", file), "utf8");
    // theme.module.css is the one token source of every DuelCam window.
    const css = read("theme.module.css");
    expect(read("command-deck/command-deck.module.css")).not.toMatch(/#[0-9a-f]{6}/i);
    expect(css).toContain("#070b15");
    expect(css).toContain("#6d52f5");
    expect(css).toContain("#e8b94f");
    expect(css.toLowerCase()).not.toContain("#3b82f6");
  });
});

it("restarts guided setup in the current practice without creating a room and has no dice control", () => {
  const room = makeRoom(1);
  renderActivityTable(room);
  expect(screen.queryByTestId("guided-setup-coach")).toBeNull();
  expect(screen.queryByRole("button", { name: /coin.*die/i })).toBeNull();
  fireEvent.click(screen.getByTestId("settings-button"));
  fireEvent.click(screen.getByTestId("run-guided-setup"));
  expect(screen.getByTestId("guided-setup-coach")).toBeInTheDocument();
  expect(screen.getByTestId("remote-table")).not.toHaveAttribute("data-open-layer");
  expect(fetch).not.toHaveBeenCalledWith(expect.stringMatching(/\/create/), expect.anything());
});
