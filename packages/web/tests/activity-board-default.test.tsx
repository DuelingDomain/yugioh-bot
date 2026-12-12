// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as remoteRoom from "../src/components/remote/ui/use-remote-room";
import * as scanReview from "../src/components/remote/phone/scan-review";
import * as watcher from "../src/components/remote/field-watcher";
import { RemoteTableScreen } from "../src/components/remote/ui/table";
import { setActivityRuntime } from "../src/lib/activity/runtime";
import { publishFieldScan } from "../src/lib/remote/zone-grid";
import { tapRoom } from "./tap-room-fixture";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }) }));
afterEach(() => { cleanup(); setActivityRuntime(null); publishFieldScan({ seat: null, enabled: false, loaded: false, scanning: false, ready: false }); localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function soloTable() {
  const base = tapRoom();
  const room = { ...base, solo: true, lastEventAt: Date.now(), startedAt: Date.now(),
    seats: [base.seats[0], { seat: 1, userId: null, displayName: "Test Bot 1", bot: true, ready: true }] } as typeof base;
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { value: () => undefined, configurable: true });
  const ctl = { room, action: vi.fn(), operation: vi.fn() } as unknown as remoteRoom.RoomController;
  vi.spyOn(remoteRoom, "useRemoteRoom").mockReturnValue(ctl);
  vi.spyOn(watcher, "AutoFieldWatcher").mockReturnValue(<></>);
  vi.spyOn(scanReview, "PhoneScanReview").mockReturnValue(<></>);
  render(<RemoteTableScreen slug={room.slug} hybridEnabled={false} />);
  return screen.getByTestId("seat-1");
}

it("keeps the bot's virtual board on at a website 1v1 table", () => {
  expect(soloTable()).not.toHaveAttribute("data-wc");
});

it("hides the virtual board of every seat in the Activity by default and lets Field (W) or Auto-detect toggle it", () => {
  setActivityRuntime({ publicOrigin: "https://app.example", navigate: vi.fn(), openExternal: vi.fn() });
  // A board choice saved by the old Board switch does not open it.
  localStorage.setItem("dd-remote-webcam-only:v1:1", "0");
  const bot = soloTable();
  expect(bot).toHaveAttribute("data-wc");
  expect(screen.getByTestId("seat-0")).toHaveAttribute("data-wc");
  // The Field (W) button toggles the virtual board on and off.
  const fieldBtn = screen.getByTestId("view-board");
  expect(fieldBtn).toHaveAttribute("aria-pressed", "false");
  fireEvent.keyDown(document.body, { key: "w" });
  expect(bot).not.toHaveAttribute("data-wc");
  fireEvent.click(fieldBtn);
  expect(bot).toHaveAttribute("data-wc");
  // Auto-detect on opens the board; Field (W) can still hide it while Auto-detect stays on.
  const detect = (enabled: boolean) => act(() => publishFieldScan({ seat: 0, enabled, loaded: true, scanning: false, ready: true, setDetection: vi.fn() }));
  detect(false);
  expect(bot).toHaveAttribute("data-wc");
  detect(true);
  expect(bot).not.toHaveAttribute("data-wc");
  expect(screen.getByTestId("seat-0")).not.toHaveAttribute("data-wc");
  fireEvent.click(fieldBtn);
  expect(bot).toHaveAttribute("data-wc");
  detect(false);
  expect(bot).toHaveAttribute("data-wc");
});
