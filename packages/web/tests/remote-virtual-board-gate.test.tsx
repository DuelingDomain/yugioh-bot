// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createFieldCalibration } from "@yugidraft/vision";
import type { RemoteActionProposal } from "@yugidraft/shared/remote";
import * as remoteRoom from "../src/components/remote/ui/use-remote-room";
import * as scanReview from "../src/components/remote/phone/scan-review";
import * as watcher from "../src/components/remote/field-watcher";
import * as videoHub from "../src/components/remote/ui/video-hub";
import * as tokenUi from "../src/components/remote/ui/token-ui";
import * as controlUi from "../src/components/remote/ui/control-ui";
import { RemoteTableScreen } from "../src/components/remote/ui/table";
import { setActivityRuntime } from "../src/lib/activity/runtime";
import { clearZoneGrid, fieldGridCells, projectCell, publishFieldScan, publishZoneGrid } from "../src/lib/remote/zone-grid";
import { tapRoom } from "./tap-room-fixture";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
// The virtual field is switched off for users (VIRTUAL_FIELD_ENABLED). The cases for the field code turn it on.
const flags = vi.hoisted(() => ({ virtualField: false }));
vi.mock("../src/components/remote/ui/hidden-controls", async original => ({ ...await original<object>(), get VIRTUAL_FIELD_ENABLED() { return flags.virtualField; } }));
afterEach(() => {
  flags.virtualField = false;
  cleanup(); setActivityRuntime(null); localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  publishFieldScan({ seat: null, enabled: false, loaded: false, scanning: false, ready: false });
  act(clearZoneGrid);
});

const calibration = createFieldCalibration([{ x: .08, y: .08 }, { x: .92, y: .08 }, { x: .92, y: .92 }, { x: .08, y: .92 }], { playerSide: "bottom", mirrored: false });
const token = { name: "Sheep Token", atk: 0, def: 0, position: "defense" as const, left: 1 };

/** A running 1v1 table, seat 0 is mine. Both cameras are live. `zones` puts a zone grid on both and turns my Auto-detect on. */
function table({ activity, zones = false }: { activity: boolean; zones?: boolean }) {
  const base = tapRoom();
  const room = { ...base, lastEventAt: Date.now(), startedAt: Date.now() };
  room.state.seats[0].twin.push({ ref: "gy1", cardId: 46986414, name: "Dark Magician", zone: "graveyard", faceUp: true, position: "attack" });
  // The opponent announced Auto-detect, so their feed draws the zone grid they share.
  if (zones) room.state.detection = { 1: { mode: "auto" } } as never;
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { value: () => undefined, configurable: true });
  const action = vi.fn(async (_action: RemoteActionProposal) => room);
  vi.spyOn(remoteRoom, "useRemoteRoom").mockReturnValue({ room, action, operation: vi.fn() } as unknown as remoteRoom.RoomController);
  vi.spyOn(watcher, "AutoFieldWatcher").mockReturnValue(<></>);
  vi.spyOn(scanReview, "PhoneScanReview").mockReturnValue(<></>);
  let hub!: ReturnType<typeof videoHub.useVideoHub>;
  function Capture() { hub = videoHub.useVideoHub(); return null; }
  render(<Capture />).unmount();
  const source = (local: boolean) => ({ attach: () => () => undefined, local }) as never;
  const mine = source(true), theirs = source(false);
  vi.spyOn(videoHub, "useVideoHub").mockReturnValue({ ...hub, cameraOn: true, sourceFor: (seat: number) => seat === 0 ? mine : theirs,
    trackedCalibration: () => zones ? calibration : undefined });
  vi.spyOn(videoHub, "VideoHubProvider").mockImplementation(({ children }) => <>{children}</>);
  // The real hooks, with a handle on them: the ways to start placing or giving are tested elsewhere.
  const useTokens = tokenUi.useTokens, useControlChange = controlUi.useControlChange;
  const api = {} as { tokens: ReturnType<typeof useTokens>; control: ReturnType<typeof useControlChange> };
  vi.spyOn(tokenUi, "useTokens").mockImplementation(args => (api.tokens = useTokens(args)));
  vi.spyOn(controlUi, "useControlChange").mockImplementation(args => (api.control = useControlChange(args)));
  if (activity) setActivityRuntime({ publicOrigin: "https://app.example", navigate: vi.fn(), openExternal: vi.fn() });
  detect(zones);
  if (zones) publishZoneGrid({ ownSeat: 0, format: "normal", calibration, placed: true, tracks: [], calibrate: vi.fn(), setCalibration: vi.fn() });
  const view = render(<RemoteTableScreen slug={room.slug} hybridEnabled={false} />);
  for (const seat of [0, 1]) {
    const area = screen.getByTestId(`feed-${seat}`), video = area.querySelector("video")!;
    Object.defineProperties(area, { clientWidth: { value: 1280 }, clientHeight: { value: 720 } });
    Object.defineProperties(video, { videoWidth: { value: 1280 }, videoHeight: { value: 720 }, readyState: { value: 2 } });
    fireEvent.loadedMetadata(video);
  }
  return { api, action, view };
}
const detect = (enabled: boolean) => publishFieldScan({ seat: 0, enabled, loaded: true, scanning: false, ready: true, setDetection: vi.fn() });
const clickZone = (seat: number, zone: string) => {
  const { center } = projectCell(fieldGridCells("normal").find(cell => cell.zone === zone)!, calibration);
  fireEvent.click(screen.getByTestId(`feed-${seat}`), { clientX: center.x * 1280, clientY: center.y * 720 });
};
const openMarks = (seat: number) => [...screen.getByTestId(`feed-${seat}`).querySelectorAll("[data-zone][data-open]")].map(el => el.getAttribute("data-zone")).sort();
const sent = (action: { mock: { calls: unknown[][] } }) => action.mock.calls.map(call => call[0]);
const noBoard = () => {
  expect(document.querySelector('[data-testid^="field-0"],[data-testid^="field-1"],[data-testid^="fwrap-"]')).toBeNull();
  expect(screen.queryByTestId("view-board")).toBeNull();
};

it("starts with no virtual board in the Activity and opens it only with the explicit 1v1 toggle", async () => {
  flags.virtualField = true;
  localStorage.setItem("dd-remote-webcam-only:v1:1", "0");
  localStorage.setItem("dd-remote-view:1:2:0", "field");
  const { api } = table({ activity: true });
  noBoard();
  fireEvent.keyDown(document.body, { key: "w" });
  expect(screen.getByTestId("cd-stage")).toHaveAttribute("data-field-open", "true");
  expect(screen.getByTestId("field-1")).toBeInTheDocument();
  fireEvent.keyDown(document.body, { key: "w" });
  await vi.waitFor(noBoard);
  act(() => detect(true)); noBoard();
  act(() => { api.tokens.start(token); }); noBoard();
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(screen.queryByTestId("token-bar")).toBeNull();
  act(() => { api.control.giveCard(55063751, "Gameciel, the Sea Turtle Kaiju"); }); noBoard();
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(screen.queryByTestId("give-bar")).toBeNull();
  fireEvent.click(screen.getByTestId("settings-button"));
  expect(screen.queryByTestId("board-row")).toBeNull();
  expect(screen.getByTestId("cd-field-toggle")).toHaveAttribute("aria-keyshortcuts", "W");
});

it("toggles the website grid by button and G with Tap mode and no Auto-detect controls", () => {
  table({ activity: false });
  act(() => publishZoneGrid({ ownSeat: 0, format: "normal", tracks: [] }));
  const mine = within(screen.getByTestId("feed-0"));
  fireEvent.click(screen.getByTestId("top-zones-toggle"));
  expect(mine.getByTestId("zone-grid")).toBeInTheDocument();
  fireEvent.keyDown(document.body, { key: "g" });
  expect(mine.queryByTestId("zone-grid")).toBeNull();
});

it("has pile buttons on each seat in the Activity that open the pile viewer and the Deck menu", () => {
  table({ activity: true });
  const mine = within(screen.getByTestId("wc-piles-0")), theirs = within(screen.getByTestId("wc-piles-1"));
  expect(mine.getAllByRole("button").map(el => el.getAttribute("aria-label"))).toEqual(["Player 1 Graveyard: 1 card. Open", "Player 1 Banished: 0 cards. Open",
    "Player 1 Deck: 0 cards the table holds. Open", "Player 1 Extra Deck: 0 cards the table holds. Open"]);
  expect(screen.getByTestId("wc-piles-0").textContent).not.toMatch(/cards/i);
  fireEvent.click(mine.getByRole("button", { name: /Graveyard/ }));
  expect(screen.getByTestId("pile-viewer")).toHaveAttribute("data-zone", "graveyard");
  expect(screen.getAllByTestId("pile-card")).toHaveLength(1);
  fireEvent.click(screen.getByTestId("pile-close"));
  // An empty pile still opens: that is the way to Add card.
  fireEvent.click(mine.getByRole("button", { name: /Banished/ }));
  expect(screen.getByTestId("pile-add")).toBeInTheDocument();
  fireEvent.click(screen.getByTestId("pile-close"));
  fireEvent.click(mine.getByRole("button", { name: /1 Deck/ }));
  expect(screen.getByTestId("deck-menu")).toBeInTheDocument();
  fireEvent.click(screen.getByTestId("deck-menu-view"));
  expect(screen.getByTestId("pile-viewer")).toHaveAttribute("data-zone", "deck");
  fireEvent.click(screen.getByTestId("pile-close"));
  // An opponent's Deck is private.
  const locked = theirs.getByRole("button", { name: /2 Deck/ });
  expect(locked).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(theirs.getByRole("button", { name: /Graveyard/ }));
  expect(screen.getByTestId("pile-viewer")).toHaveAttribute("data-seat", "1");
});

it("picks a zone on the camera's zone grid for a token and for a given card, in a 1v1 Activity table", async () => {
  const { api, action } = table({ activity: true, zones: true });
  expect(openMarks(0)).toEqual([]);
  act(() => { api.tokens.start(token); });
  expect(new Set(openMarks(0))).toEqual(new Set(["M1", "M2", "M3", "M4", "M5"]));
  await act(async () => { clickZone(0, "M4"); });
  await vi.waitFor(() => expect(sent(action)).toContainEqual(expect.objectContaining({ type: "twin.place", seat: 0, zone: "monster", card: expect.objectContaining({ slot: 4, name: "Sheep Token" }) })));
  action.mockClear();
  fireEvent.keyDown(document.body, { key: "Escape" });
  act(() => { api.control.giveCard(55063751, "Gameciel, the Sea Turtle Kaiju"); });
  expect(openMarks(0)).toEqual([]);
  expect(new Set(openMarks(1))).toEqual(new Set(["M1", "M2", "M3", "M4", "M5"]));
  await act(async () => { clickZone(1, "M2"); });
  expect(sent(action)).toContainEqual(expect.objectContaining({ type: "twin.place", seat: 1, give: true, card: expect.objectContaining({ slot: 2, cardId: 55063751 }) }));
});

it("picks a zone with the zone buttons when the camera has no zone grid", async () => {
  const { api, action } = table({ activity: true });
  act(() => { api.tokens.start(token); });
  expect(openMarks(0)).toEqual([]);
  // My field first; the other field is one click away.
  fireEvent.click(screen.getByTestId("token-field-1"));
  expect(screen.getByTestId("token-slot-1-m1")).toBeInTheDocument();
  fireEvent.click(screen.getByTestId("token-field-0"));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Monster Zone 5" })); });
  await vi.waitFor(() => expect(sent(action)).toContainEqual(expect.objectContaining({ type: "twin.place", seat: 0, card: expect.objectContaining({ slot: 5 }) })));
  action.mockClear();
  fireEvent.keyDown(document.body, { key: "Escape" });
  act(() => { api.control.giveCard(55063751, "Gameciel, the Sea Turtle Kaiju"); });
  await act(async () => { fireEvent.click(screen.getByTestId("give-slot-1-m3")); });
  expect(sent(action)).toContainEqual(expect.objectContaining({ type: "twin.place", seat: 1, give: true, card: expect.objectContaining({ slot: 3 }) }));
});

it.each([true, false])("keeps the virtual board on the website Classic fallback only while the switch is on (%s)", on => {
  flags.virtualField = on;
  localStorage.setItem("dd-duelcam-ui", "classic");
  const { api } = table({ activity: false });
  const seat = screen.getByTestId("seat-1");
  if (!on) {
    // Off: no board, no button, no hotkey. A token takes its zone from the placing bar.
    noBoard();
    fireEvent.keyDown(document.body, { key: "w" });
    expect(seat).toHaveAttribute("data-wc");
    act(() => { api.tokens.start(token); });
    noBoard();
    expect(screen.getByTestId("token-zones")).toBeInTheDocument();
    return;
  }
  expect(screen.getByTestId("field-1")).toBeInTheDocument();
  expect(seat).toHaveAttribute("data-wc");
  fireEvent.keyDown(document.body, { key: "w" });
  expect(seat).not.toHaveAttribute("data-wc");
  fireEvent.click(screen.getByTestId("view-board"));
  expect(seat).toHaveAttribute("data-wc");
  // Placing a token opens the board, and its free zones take the click. The bar has no zone buttons there.
  act(() => { api.tokens.start(token); });
  expect(seat).not.toHaveAttribute("data-wc");
  expect(screen.getByTestId("field-0").querySelectorAll("[data-token-slot]")).toHaveLength(5);
  expect(screen.queryByTestId("token-zones")).toBeNull();
});
