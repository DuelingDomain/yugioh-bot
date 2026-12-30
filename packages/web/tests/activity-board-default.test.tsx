// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url).endsWith("/phone") ? Response.json({ phones: [], modes: [] }) : Response.json({})));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { value: () => undefined, configurable: true });
  const ctl = { room, action: vi.fn(), operation: vi.fn() } as unknown as remoteRoom.RoomController;
  vi.spyOn(remoteRoom, "useRemoteRoom").mockReturnValue(ctl);
  vi.spyOn(watcher, "AutoFieldWatcher").mockReturnValue(<></>);
  vi.spyOn(scanReview, "PhoneScanReview").mockReturnValue(<></>);
  render(<RemoteTableScreen slug={room.slug} hybridEnabled={false} />);
  return screen.getByTestId("seat-1");
}

it("defaults the website 1v1 table to camera-only Command Deck", async () => {
  expect(soloTable()).toHaveAttribute("data-wc");
  expect(screen.getByTestId("command-deck-shell")).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByTestId("field-1")).toBeNull());
});

it("defaults the virtual board off in the Activity and toggles it cleanly with W in 1v1 Command Deck", async () => {
  setActivityRuntime({ publicOrigin: "https://app.example", navigate: vi.fn(), openExternal: vi.fn() });
  // A board choice saved by the old Board switch does not auto-open it on load.
  localStorage.setItem("dd-remote-webcam-only:v1:1", "0");
  const bot = soloTable();
  expect(bot).toHaveAttribute("data-wc");
  expect(screen.getByTestId("seat-0")).toHaveAttribute("data-wc");
  expect(screen.queryByTestId("field-1")).toBeNull();
  act(() => publishFieldScan({ seat: 0, enabled: true, loaded: true, scanning: false, ready: true, setDetection: vi.fn() }));
  // Still off until the player explicitly toggles Field (W).
  expect(screen.queryByTestId("field-1")).toBeNull();
  fireEvent.keyDown(document.body, { key: "w" });
  expect(bot).not.toHaveAttribute("data-wc");
  expect(screen.getByTestId("field-1")).toBeInTheDocument();
  fireEvent.keyDown(document.body, { key: "w" });
  await waitFor(() => expect(bot).toHaveAttribute("data-wc"));
  await waitFor(() => expect(screen.queryByTestId("field-1")).toBeNull());
});
