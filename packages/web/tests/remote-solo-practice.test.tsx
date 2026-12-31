// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ygoModule, type RemoteActionProposal, type RemoteRoom } from "@yugidraft/shared/remote";
import * as watcher from "../src/components/remote/field-watcher";
import * as scanReview from "../src/components/remote/phone/scan-review";
import * as lobbyParts from "../src/components/remote/ui/lobby-parts";
import { SOLO_PRACTICE } from "../src/components/remote/ui/create";
import { RemoteLobbyRoom } from "../src/components/remote/ui/lobby";
import { cameraRoom, practiceProxyZone } from "../src/components/remote/ui/practice";
import { RemoteTableScreen } from "../src/components/remote/ui/table";
import * as remoteRoom from "../src/components/remote/ui/use-remote-room";
import { markDuelcamSetupCompleted } from "../src/lib/remote/duelcam-setup";
import { applyTap, tapRoom } from "./tap-room-fixture";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), push }) }));
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(String(url).endsWith("/phone") ? { phones: [], modes: [] } : {})));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { value: () => undefined, configurable: true });
});
afterEach(() => { cleanup(); localStorage.clear(); push.mockClear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const practiceRoom = (change: Partial<RemoteRoom> = {}): RemoteRoom => {
  const base = tapRoom();
  return { ...base, ...SOLO_PRACTICE, seats: [base.seats[0]], state: ygoModule.initialState({ seatCount: 1 }), lastEventAt: Date.now(), startedAt: Date.now(), ...change };
};
const proxy: RemoteActionProposal = { type: "twin.place", practiceProxy: true, actorSeat: 0, seat: 0, zone: "monster",
  card: { ref: "proxy-1", cardId: 46986414, name: "Dark Magician", slot: 1, faceUp: true, position: "attack" } };

function table(room: RemoteRoom) {
  const action = vi.fn(async () => room);
  vi.spyOn(remoteRoom, "useRemoteRoom").mockReturnValue({ room, action, transaction: vi.fn(), operation: vi.fn() } as unknown as remoteRoom.RoomController);
  const watch = vi.spyOn(watcher, "AutoFieldWatcher").mockReturnValue(<></>);
  vi.spyOn(scanReview, "PhoneScanReview").mockReturnValue(<></>);
  render(<RemoteTableScreen slug={room.slug} hybridEnabled={false} />);
  return { action, watch };
}

it("shows one seat with no opponent controls and passes the turn to the same player", async () => {
  const { action } = table(practiceRoom());
  expect(screen.getAllByTestId(/^seat-\d$/)).toHaveLength(1);
  expect(screen.getByTestId("remote-table")).toHaveAttribute("data-mode", "1");
  for (const id of ["give-open-0", "direct-hint-0", "think-button", "ok-button", "match-timer", "quit-button", "camera-token-1", "opening-roll"]) expect(screen.queryByTestId(id)).toBeNull();
  expect(screen.getByTestId("your-turn")).toBeInTheDocument();

  const pass = screen.getByTestId("pass-turn");
  expect(pass).toBeEnabled();
  expect(pass).toHaveTextContent("Your turn 2");
  await act(async () => { fireEvent.click(pass); });
  expect(action).toHaveBeenCalledTimes(1);
  expect((action.mock.calls as unknown[][])[0][0]).toMatchObject({ type: "turn.end", actorSeat: 0 });
});

it("ends the practice after a confirmation and goes back", async () => {
  const { action } = table(practiceRoom());
  fireEvent.click(screen.getByTestId("bar-more"));
  const end = screen.getByTestId("surrender-button");
  expect(end).toHaveTextContent("End practice");
  fireEvent.click(end);
  const ask = screen.getByTestId("surrender-confirm");
  expect(ask).toHaveTextContent("End practice?");
  await act(async () => { fireEvent.click(within(ask).getByTestId("surrender-yes")); });
  expect(action).toHaveBeenCalledTimes(1);
  expect((action.mock.calls as unknown[][])[0][0]).toMatchObject({ type: "player.leave", actorSeat: 0 });
  expect(push).toHaveBeenCalledWith("/duels");
});

it("shows an ended practice table without a winner or a result screen", () => {
  const room = applyTap(practiceRoom(), { type: "player.leave", actorSeat: 0 });
  table({ ...room, status: "ended", endedAt: Date.now(), endReason: "game" });
  expect(screen.getByTestId("table-ended")).toHaveTextContent("You ended the practice.");
  expect(screen.queryByTestId("match-leave")).toBeNull();
  expect(screen.queryByTestId("match-show-result")).toBeNull();
});

it("offers Add proxy card, and the camera treats a proxy as a card with no paper copy", () => {
  const room = applyTap(practiceRoom(), proxy);
  const { watch } = table(room);
  fireEvent.click(screen.getByTestId("camera-proxy-0"));
  expect(screen.getByTestId("recognition-tray")).toHaveTextContent("Search for the card to add as a proxy.");

  expect(room.state.seats[0].twin[0]).toMatchObject({ proxy: true, zone: "monster", slot: 1 });
  expect(watch.mock.calls[0][0].room.state.seats[0].twin[0].ownerSeat).toBe(-1);
  // The table itself and a two-seat room keep their own state.
  expect(room.state.seats[0].twin[0].ownerSeat).toBeUndefined();
  const duel = tapRoom();
  expect(cameraRoom(duel)).toBe(duel);
  const twin = room.state.seats[0].twin, info = (type: string, race = "") => ({ id: 1, name: "Card", type, race }) as Parameters<typeof practiceProxyZone>[1];
  expect(practiceProxyZone(twin, info("Effect Monster"))).toEqual({ zone: "monster", slot: 2 });
  expect(practiceProxyZone(twin, info("Trap Card", "Normal"))).toEqual({ zone: "spell-trap", slot: 1 });
  expect(practiceProxyZone(twin, info("Spell Card", "Field"))).toEqual({ zone: "field" });
});

it("starts at once for a returning player, and after the camera setup for a new one", async () => {
  const camera = vi.spyOn(lobbyParts, "CameraStep").mockReturnValue(<p>Camera step</p>);
  const operation = vi.fn(async () => true);
  const ctl = { operation, busy: false, realtime: "Connected" } as unknown as remoteRoom.RoomController;
  const lobby = practiceRoom({ status: "lobby", startedAt: null });
  const first = render(<RemoteLobbyRoom room={lobby} ctl={ctl} />);
  expect(screen.getByTestId("practice-lobby")).toHaveTextContent("Camera step");
  expect(screen.queryByTestId("ready")).toBeNull();
  await act(async () => undefined);
  expect(operation).not.toHaveBeenCalled();
  act(() => markDuelcamSetupCompleted(1));
  await waitFor(() => expect(operation.mock.calls).toEqual([["start"]]));
  first.unmount(); camera.mockClear(); operation.mockClear();

  render(<RemoteLobbyRoom room={lobby} ctl={ctl} />);
  expect(screen.getByTestId("practice-starting")).toBeInTheDocument();
  await waitFor(() => expect(operation.mock.calls).toEqual([["start"]]));
  expect(camera).not.toHaveBeenCalled();
});
