// @vitest-environment jsdom
import React, { useRef, useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ygoModule, type RemoteActionProposal, type RemoteRoom } from "@yugidraft/shared/remote";
import {
  COMMAND_DECK_UI_KEY,
  VIRTUAL_FIELD_KEY,
  isCommandDeckEnabled,
  isUnderneathFieldEnabled,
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
import { SelfCamPip } from "../src/components/remote/ui/command-deck/SelfCamPip";
import { RemoteTableScreen } from "../src/components/remote/ui/table";
import * as remoteRoom from "../src/components/remote/ui/use-remote-room";
import * as watcher from "../src/components/remote/field-watcher";
import * as scanReview from "../src/components/remote/phone/scan-review";
import * as videoHub from "../src/components/remote/ui/video-hub";
import { setActivityRuntime } from "../src/lib/activity/runtime";
import { readCameraRotation } from "../src/lib/remote/duelcam-setup";
import { SOLO_PRACTICE } from "../src/components/remote/ui/create";
import { tapRoom } from "./tap-room-fixture";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));

beforeEach(() => {
  window.history.replaceState({}, "", "/");
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  setActivityRuntime(null);
  localStorage.clear();
  window.history.replaceState({}, "", "/");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("command-deck-mode rollback & field opt-in gates", () => {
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

  it("keeps Website Classic by default unless ?ui=command-deck is explicitly set", () => {
    expect(isCommandDeckEnabled(false)).toBe(false);
    window.history.replaceState({}, "", "/?ui=command-deck");
    expect(isCommandDeckEnabled(false)).toBe(true);
  });

  it("keeps underneath HoloField off by default and honors ?field=1 or localStorage", () => {
    expect(isUnderneathFieldEnabled()).toBe(false);
    localStorage.setItem(VIRTUAL_FIELD_KEY, "1");
    expect(isUnderneathFieldEnabled()).toBe(true);
    localStorage.clear();
    window.history.replaceState({}, "", "/?field=1");
    expect(isUnderneathFieldEnabled()).toBe(true);
  });
});

describe("pip-state pure math helpers", () => {
  it("clamps width within [180, min(440, stageWidth * 0.34)]", () => {
    expect(clampPipWidth(100, 1280)).toBe(180);
    expect(clampPipWidth(500, 1280)).toBe(435);
    expect(clampPipWidth(500, 1600)).toBe(440);
    expect(clampPipWidth(300, 900)).toBe(300);
    expect(clampPipWidth(400, 900)).toBe(306);
  });

  it("computes safe bounds accounting for top HUD, dock, and open drawer", () => {
    const closed = computePipBounds({ width: 1280, height: 720 }, false, 16);
    expect(closed).toEqual({ left: 16, top: 64, right: 1264, bottom: 704 });
    const open = computePipBounds({ width: 1280, height: 720 }, true, 74);
    expect(open).toEqual({ left: 16, top: 64, right: 924, bottom: 646 });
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
    drawerOpen = false,
  }: {
    initial?: PipPrefs;
    onSplit?: () => void;
    onSwap?: () => void;
    onRotate180?: () => void;
    drawerOpen?: boolean;
  }) {
    const stageRef = useRef<HTMLDivElement>(null);
    const [prefs, setPrefs] = useState<PipPrefs>(initial);
    return (
      <div ref={stageRef} style={{ width: 1280, height: 720 }}>
        <SelfCamPip
          stageRef={stageRef}
          drawerOpen={drawerOpen}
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

  it("keeps an expanded PiP inside a short stage with an open drawer", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 680, height: 300, top: 0, left: 0, right: 680, bottom: 300, x: 0, y: 0, toJSON() {} });
    render(<PipHarness drawerOpen />);
    fireEvent.click(screen.getByRole("button", { name: "Expand picture-in-picture" }));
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

function renderActivityTable(room: RemoteRoom) {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ phones: [], modes: [] })));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { value: () => undefined, configurable: true });
  const action = vi.fn(async (_a: RemoteActionProposal) => room);
  vi.spyOn(remoteRoom, "useRemoteRoom").mockReturnValue({
    room,
    action,
    operation: vi.fn(),
    transaction: vi.fn(),
  } as unknown as remoteRoom.RoomController);
  vi.spyOn(watcher, "AutoFieldWatcher").mockReturnValue(<></>);
  vi.spyOn(scanReview, "PhoneScanReview").mockReturnValue(<></>);
  vi.spyOn(videoHub, "VideoHubProvider").mockImplementation(({ children }) => <>{children}</>);
  setActivityRuntime({ publicOrigin: "https://app.example", navigate: vi.fn(), openExternal: vi.fn() });
  return render(<RemoteTableScreen slug={room.slug} hybridEnabled={false} />);
}

describe("Command Deck integration in RemoteTableScreen", () => {
  it("renders 1v1 PiP by default in Activity, swaps hero/PiP, persists 180° rotation, and switches to Split", () => {
    renderActivityTable(makeRoom(2));
    expect(screen.getByTestId("command-deck-shell")).toBeInTheDocument();
    expect(screen.getByTestId("cd-stage")).toHaveAttribute("data-cd-layout", "1v1-pip");
    expect(screen.getByTestId("cd-layout-toggle")).toBeInTheDocument();
    expect(screen.getByTestId("lp-pill-0")).toBeInTheDocument();
    expect(screen.getByTestId("lp-pill-1")).toBeInTheDocument();
    expect(screen.getByTestId("log-button")).toBeInTheDocument();
    expect(screen.queryByTestId("cd-holofield-tray")).toBeNull();
    expect(screen.queryByTestId("cd-field-toggle")).toBeNull();

    // Opponent is hero, self (seat 0) is PiP; Swap flips them.
    expect(screen.getByTestId("cd-self-pip")).toHaveAttribute("data-cd-pip", "0");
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
  });

  it("renders 3-Way simultaneous grid with wings and 1-click Spotlight without [PiP|Split]", () => {
    renderActivityTable(makeRoom(3));
    expect(screen.getByTestId("cd-stage")).toHaveAttribute("data-cd-layout", "3-way");
    expect(screen.queryByTestId("cd-layout-toggle")).toBeNull();
    expect(screen.getByTestId("cd-3way-top")).toBeInTheDocument();
    expect(screen.getByTestId("cd-3way-bottom")).toBeInTheDocument();
    expect(screen.getByTestId("cd-3way-wing-left")).toBeInTheDocument();
    expect(screen.getByTestId("cd-3way-wing-right")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("cd-spotlight-1"));
    expect(screen.getByTestId("cd-stage")).toHaveAttribute("data-cd-spotlight", "true");
    expect(screen.getByTestId("cd-spotlight-strip")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByTestId("cd-stage")).not.toHaveAttribute("data-cd-spotlight");
  });

  it("automatically spotlights a seat in a narrow multi-seat pane", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 680, height: 500, top: 0, left: 0, right: 680, bottom: 500, x: 0, y: 0, toJSON() {} });
    renderActivityTable(makeRoom(4));
    expect(screen.getByTestId("cd-stage")).toHaveAttribute("data-cd-spotlight", "true");
    expect(screen.getByTestId("cd-spotlight-strip").children).toHaveLength(3);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByTestId("cd-stage")).not.toHaveAttribute("data-cd-spotlight");
  });

  it("renders 4-Way 2x2 simultaneous grid with Spotlight and no [PiP|Split]", () => {
    renderActivityTable(makeRoom(4));
    expect(screen.getByTestId("cd-stage")).toHaveAttribute("data-cd-layout", "4-way");
    expect(screen.queryByTestId("cd-layout-toggle")).toBeNull();
    expect(screen.getAllByTestId(/^seat-\d$/)).toHaveLength(4);
    fireEvent.click(screen.getByTestId("cd-spotlight-2"));
    expect(screen.getByTestId("cd-stage")).toHaveAttribute("data-cd-spotlight", "true");
  });

  it("renders 1-seat Solo Practice full-bleed hero without [PiP|Split]", () => {
    renderActivityTable(makeRoom(1));
    expect(screen.getByTestId("cd-stage")).toHaveAttribute("data-cd-layout", "practice");
    expect(screen.queryByTestId("cd-layout-toggle")).toBeNull();
    expect(screen.queryByTestId("cd-self-pip")).toBeNull();
  });

  it("docks horizontal HoloField underneath when opted in via localStorage and toggles cleanly", () => {
    localStorage.setItem(VIRTUAL_FIELD_KEY, "1");
    renderActivityTable(makeRoom(2));
    expect(screen.getByTestId("cd-field-toggle")).toBeInTheDocument();
    expect(screen.getByTestId("cd-holofield-tray")).toBeInTheDocument();
    expect(screen.getByTestId("field-0")).toBeInTheDocument();
    expect(screen.getByTestId("field-1")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("cd-holofield-close"));
    expect(screen.queryByTestId("cd-holofield-tray")).toBeNull();
    fireEvent.click(screen.getByTestId("cd-field-toggle"));
    expect(screen.getByTestId("cd-holofield-tray")).toBeInTheDocument();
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
  });

  it("enforces Dueling Domain Brand DNA (obsidian-navy, Sovereign Violet, antique gold; zero cold Cobalt blue)", () => {
    const css = readFileSync(
      join(__dirname, "../src/components/remote/ui/command-deck/command-deck.module.css"),
      "utf8",
    );
    expect(css).toContain("#070b15");
    expect(css).toContain("#6d52f5");
    expect(css).toContain("#e8b94f");
    expect(css.toLowerCase()).not.toContain("#3b82f6");
  });
});
