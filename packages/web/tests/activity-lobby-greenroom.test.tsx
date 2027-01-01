// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RemoteRoom } from "@yugidraft/shared/remote";
import type { RoomController } from "../src/components/remote/ui/use-remote-room";

// The lobby renders without a camera, a server or a video hub: one saved deck, no phone, the webcam companion not started.
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("swr", () => ({ default: () => ({ data: { decks: [{ id: 7, name: "Blue-Eyes" }] }, mutate: vi.fn() }) }));
// `companion`: the Activity (Discord blocks the camera). `pair` / `source`: a webcam companion that films my seat.
const companionOpen = vi.hoisted(() => vi.fn());
const camera = vi.hoisted(() => ({ companion: true, pair: undefined as Record<string, unknown> | undefined, source: null as Record<string, unknown> | null }));
vi.mock("../src/components/remote/ui/video-hub", () => ({
  useVideoHub: () => ({ rosterReady: true, manual: () => false, phones: camera.pair ? [camera.pair] : [], sourceFor: () => camera.source, health: () => ({ label: "" }), refreshPhones: vi.fn(), clearPhoneScan: vi.fn(), receivePhone: vi.fn() }),
}));
vi.mock("../src/components/remote/ui/companion-camera", () => ({
  companionCameraMode: () => camera.companion,
  useCompanionCamera: () => ({ pair: camera.pair, source: camera.source, live: !!camera.source, busy: false, error: "", opened: null, setOpened: vi.fn(), open: companionOpen, stop: vi.fn() }),
}));
vi.mock("../src/components/remote/ui/recognizer", () => ({ cardReaderInstalled: async () => false, detectCards: vi.fn(), prewarmRecognizer: vi.fn() }));

import { RemoteLobbyRoom } from "../src/components/remote/ui/lobby";
import { SpectatorLobby } from "../src/components/remote/ui/spectator-lobby";
import { ActivityTableSlotContext, type ActivityTableSlot } from "../src/lib/activity/table-slot";

beforeEach(() => { vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 }))); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const room = {
  slug: "green-room", mySeat: 0, createdBy: 16, solo: false, seatCount: 2, status: "lobby", visibility: "public", bestOf: 3,
  state: { match: { bestOf: 3 }, deckChecks: { format: { id: "normal" } } },
  seats: [{ seat: 0, userId: 16, bot: false, displayName: "Host", ready: false }],
} as unknown as RemoteRoom;
const ctl = { operation: vi.fn(async () => true), busy: false, realtime: "Connected" } as unknown as RoomController;
const slot: ActivityTableSlot = {
  voiceTable: true, Actions: () => <div data-testid="activity-actions" />, openInvite: vi.fn(async () => true),
  setSeatCount: vi.fn(async () => undefined), setVisibility: vi.fn(async () => undefined), rememberWatching: vi.fn(),
  startSoloDemo: vi.fn(async () => undefined),
};
const activityLobby = () => render(<ActivityTableSlotContext.Provider value={slot}><RemoteLobbyRoom room={room} ctl={ctl} /></ActivityTableSlotContext.Provider>);

it("renders the DuelCam green room with the deck and the rules collapsed", async () => {
  activityLobby();
  await act(async () => undefined);
  expect(screen.getByTestId("remote-lobby-room")).toHaveAttribute("data-greenroom");
  expect(screen.getByTestId("activity-video-note")).toHaveTextContent("Video is not recorded or saved.");
  expect(screen.queryByText(/kept with no time limit/)).toBeNull();
  expect(screen.queryByText(/The table keeps a copy of the deck/)).toBeNull();
  // The camera stage starts on the webcam hero, with the dock under it.
  expect(screen.getByTestId("activity-webcam-panel")).toHaveAttribute("data-state", "start");
  expect(screen.getByTestId("activity-use-webcam")).toBeVisible();
  expect(screen.queryByTestId("activity-use-phone")).toBeNull();
  expect(screen.getByTestId("activity-camera-dock")).toBeVisible();
  // The open seat invites through Discord.
  fireEvent.click(screen.getByTestId("activity-seat-invite-1"));
  expect(slot.openInvite).toHaveBeenCalledTimes(1);

  // Deck: one row, collapsed. It opens the saved deck picker and the deck list step.
  expect(screen.queryByTestId("deck-0")).toBeNull();
  expect(screen.queryByTestId("deck-list-step")).toBeNull();
  const deck = screen.getByTestId("activity-deck-toggle");
  expect(deck).toHaveTextContent("Deck: No deck");
  expect(deck).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(deck);
  expect(deck).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByTestId("deck-0")).toBeInTheDocument();
  expect(screen.getByTestId("deck-list-step")).toBeInTheDocument();

  // Rules: a one-line summary that opens the Match rules dialog.
  expect(screen.queryByTestId("room-best-of")).toBeNull();
  const rules = screen.getByTestId("activity-rules-toggle");
  expect(rules).toHaveTextContent("Match rules · Public · Bo3");
  fireEvent.click(rules);
  const dialog = screen.getByTestId("activity-rules-dialog");
  expect(within(dialog).getByTestId("room-best-of")).toBeInTheDocument();
  expect(within(dialog).getByTestId("room-match-time")).toBeInTheDocument();
  expect(within(dialog).getByTestId("apply-rules")).toBeInTheDocument();
  expect(within(dialog).getByRole("radiogroup", { name: "Who may watch" })).toBeInTheDocument();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByTestId("activity-rules-dialog")).toBeNull();

  // Ready and Start stay at the bottom of the panel; there is no separate Leave seat.
  expect(screen.getByTestId("ready")).toBeVisible();
  expect(screen.getByTestId("start")).toBeDisabled();
  // A host alone has nobody to hand the table to, so Spectate says why it is off.
  expect(screen.getByTestId("spectate")).toBeDisabled();
  expect(screen.getByTestId("spectate-hint")).toHaveTextContent("You are the only player.");
});

it("lets a seated player give up the seat to watch, by button or S, and warns a host first", async () => {
  vi.mocked(ctl.operation).mockClear();
  const two = { ...room, seats: [...room.seats, { seat: 1, userId: 17, bot: false, displayName: "Guest", ready: false }] } as unknown as RemoteRoom;
  const view = (mySeat: number) => <ActivityTableSlotContext.Provider value={slot}><RemoteLobbyRoom room={{ ...two, mySeat }} ctl={ctl} /></ActivityTableSlotContext.Provider>;
  const { rerender } = render(view(1));
  await act(async () => undefined);
  expect(screen.getByTestId("spectate-hint")).toHaveTextContent("Give up your seat and watch.");
  expect(screen.queryByTestId("leave-seat")).toBeNull();
  await act(async () => { fireEvent.keyDown(document.body, { key: "s" }); });
  expect(ctl.operation).toHaveBeenCalledWith("leave", {}, { watch: true });

  // The host hands the table on: the hint names the heir, and S only moves focus to the button.
  vi.mocked(ctl.operation).mockClear();
  rerender(view(0));
  expect(screen.getByTestId("spectate-hint")).toHaveTextContent("Guest becomes the host.");
  await act(async () => { fireEvent.keyDown(document.body, { key: "s" }); });
  expect(ctl.operation).not.toHaveBeenCalled();
  expect(screen.getByTestId("spectate")).toHaveFocus();

  // A reload or a short disconnect keeps the seat: leaving the page sends no "leave" (the voice channel's presence decides).
  window.dispatchEvent(new Event("pagehide"));
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/leave"))).toEqual([]);

  // The website lobby has Spectate for a guest too; a private table says why it cannot.
  cleanup();
  const web = (visibility: string) => <RemoteLobbyRoom room={{ ...two, mySeat: 1, visibility } as RemoteRoom} ctl={ctl} />;
  const page = render(web("public"));
  await act(async () => undefined);
  expect(screen.getByTestId("spectate")).toBeEnabled();
  page.rerender(web("private"));
  expect(screen.getByTestId("spectate")).toBeDisabled();
  expect(screen.getByTestId("spectate-hint")).toHaveTextContent("Private table: no spectators.");
});

it("opens a seated deck with problems at once", async () => {
  const issues = { ...room, seats: [{ ...room.seats[0], deck: { savedDeckId: 7, name: "Blue-Eyes", deck: { main: [1, 2], extra: [], side: [] }, validation: { issues: [{ message: "Too few cards." }] } } }] } as unknown as RemoteRoom;
  render(<ActivityTableSlotContext.Provider value={slot}><RemoteLobbyRoom room={issues} ctl={ctl} /></ActivityTableSlotContext.Provider>);
  await act(async () => undefined);
  expect(screen.getByTestId("activity-deck-toggle")).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("Too few cards.")).toBeVisible();
  expect(screen.getByTestId("ready")).toBeDisabled();
});

it("opens and closes the dock's Mat tips and Advanced popovers", async () => {
  activityLobby();
  await act(async () => undefined);
  const tips = screen.getByTestId("activity-mat-tips");
  fireEvent.click(tips);
  expect(screen.getByTestId("activity-mat-tips-pop")).toHaveTextContent("Point at your play mat, not your face");
  expect(tips).toHaveAttribute("aria-expanded", "true");
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByTestId("activity-mat-tips-pop")).toBeNull();

  fireEvent.click(screen.getByTestId("activity-advanced"));
  const advanced = screen.getByTestId("activity-advanced-pop");
  expect(within(advanced).getByText("Auto-detect cards")).toBeInTheDocument();
  // Only one popover at a time.
  fireEvent.click(screen.getByTestId("activity-mat-tips"));
  expect(screen.queryByTestId("activity-advanced-pop")).toBeNull();
  expect(screen.getByTestId("activity-mat-tips-pop")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Close Mat tips" }));
  expect(screen.queryByTestId("activity-mat-tips-pop")).toBeNull();
  const text = screen.getByTestId("remote-lobby-room").textContent ?? "";
  expect(text).not.toMatch(/workaround|bypass|unlock/i);
});

it("keeps Advanced open while a pick is made in a themed select list on the body", async () => {
  activityLobby();
  await act(async () => undefined);
  fireEvent.click(screen.getByTestId("activity-advanced"));
  expect(screen.getByTestId("activity-advanced-pop")).toBeInTheDocument();
  // ThemedSelect portals its list to the body, outside the popover.
  const layer = document.createElement("div");
  layer.setAttribute("data-themed-select-layer", "");
  const option = document.createElement("button");
  layer.appendChild(option); document.body.appendChild(layer);
  fireEvent.pointerDown(option);
  expect(screen.getByTestId("activity-advanced-pop")).toBeInTheDocument();
  layer.remove();
  // A real outside click still closes it.
  fireEvent.pointerDown(document.body);
  expect(screen.queryByTestId("activity-advanced-pop")).toBeNull();
});

it("ignores the W and P hotkeys while a dialog or dock popover is open", async () => {
  companionOpen.mockClear();
  activityLobby();
  await act(async () => undefined);
  const fetchMock = vi.mocked(fetch);
  const phoneCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/phone")).length;
  const press = async (key: string) => { await act(async () => { fireEvent.keyDown(document.body, { key }); }); };

  fireEvent.click(screen.getByTestId("activity-rules-toggle"));
  expect(screen.getByTestId("activity-rules-dialog")).toBeInTheDocument();
  await press("w"); await press("p");
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.queryByTestId("activity-rules-dialog")).toBeNull();

  for (const id of ["activity-mat-tips", "activity-advanced"]) {
    fireEvent.click(screen.getByTestId(id));
    expect(screen.getByTestId(`${id}-pop`)).toBeInTheDocument();
    await press("w"); await press("p");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId(`${id}-pop`)).toBeNull();
  }
  expect(companionOpen).not.toHaveBeenCalled();
  expect(phoneCalls()).toBe(0);

  // With nothing open the W hotkey works; P does nothing: the room answer here allows no phone.
  await press("w");
  expect(companionOpen).toHaveBeenCalledTimes(1);
  await press("p");
  expect(phoneCalls()).toBe(0);
});

it("gives a lone DuelCam player Solo practice, the fan-made disclaimer and Privacy and Terms", async () => {
  activityLobby();
  await act(async () => undefined);
  const demo = screen.getByTestId("lobby-solo-demo");
  expect(demo).toHaveTextContent("Solo practice");
  // Right under Ready and Start, in the same action panel.
  expect(screen.getByTestId("start").compareDocumentPosition(demo) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await act(async () => { fireEvent.click(demo); });
  expect(slot.startSoloDemo).toHaveBeenCalledTimes(1);
  const footer = screen.getByTestId("activity-lobby-footer");
  expect(footer).toHaveTextContent("Dueling Domain is an unofficial fan-made tabletop companion. Not affiliated with or endorsed by Konami, Discord, or YGOPRODeck.");
  expect(within(footer).getByRole("link", { name: "Privacy" })).toHaveAttribute("href", "https://duelingdomain.com/privacy");
  expect(within(footer).getByRole("link", { name: "Terms" })).toHaveAttribute("href", "https://duelingdomain.com/terms");
  // The virtual board hint is hidden while VIRTUAL_FIELD_ENABLED is false.
  expect(screen.queryByTestId("activity-no-camera-hint")).toBeNull();
  const page = screen.getByTestId("remote-lobby-room");
  expect(page.textContent).not.toMatch(/workaround|bypass|unlock|scrape|Discord does not let/i);
  expect(page.textContent).not.toMatch(/Solo test/);
  for (const button of page.querySelectorAll("button")) expect(button.className).not.toMatch(/gold/i);
});

it("hides Solo practice once another player sits down", async () => {
  const full = { ...room, seats: [...room.seats, { seat: 1, userId: 17, bot: false, displayName: "Guest", ready: false }] } as unknown as RemoteRoom;
  render(<ActivityTableSlotContext.Provider value={slot}><RemoteLobbyRoom room={full} ctl={ctl} /></ActivityTableSlotContext.Provider>);
  await act(async () => undefined);
  expect(screen.queryByTestId("lobby-solo-demo")).toBeNull();
  expect(screen.getByTestId("activity-lobby-footer")).toBeInTheDocument();
});

it("gives the website the same screen, with its own links and notice", async () => {
  render(<RemoteLobbyRoom room={room} ctl={ctl} />);
  await act(async () => undefined);
  expect(screen.getByTestId("remote-lobby-room")).toHaveAttribute("data-greenroom");
  expect(screen.getByTestId("activity-camera-dock")).toBeVisible();
  expect(screen.getByTestId("lobby-seat-cam-1")).toBeInTheDocument();
  expect(screen.getByTestId("copy-invite")).toBeVisible();
  expect(screen.getByText("Remote match history and board-state replays are kept with no time limit by default. Video is not recorded.")).toBeVisible();
  // Deck and rules open from the same rows as in the Activity.
  fireEvent.click(screen.getByTestId("activity-deck-toggle"));
  expect(screen.getByTestId("deck-list-step")).toBeInTheDocument();
  fireEvent.click(screen.getByTestId("activity-rules-toggle"));
  expect(screen.getByTestId("apply-rules")).toBeInTheDocument();
  // No Discord parts.
  expect(screen.queryByTestId("activity-video-note")).toBeNull();
  expect(screen.queryByTestId("activity-seat-invite-1")).toBeNull();
  expect(screen.queryByTestId("lobby-solo-demo")).toBeNull();
  expect(screen.queryByTestId("activity-lobby-footer")).toBeNull();
});

it("shows a live webcam companion on the website, and offers Share camera when it stops", async () => {
  const getUserMedia = vi.fn();
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { mediaDevices: { getUserMedia } }));
  Object.assign(camera, { companion: false, pair: { id: "p", seat: 0, kind: "desktop", paired: true, mode: "video" }, source: { local: false, attach: () => () => undefined } });
  try {
    const view = render(<RemoteLobbyRoom room={room} ctl={ctl} />);
    await act(async () => undefined);
    expect(screen.getByTestId("activity-webcam-panel")).toHaveAttribute("data-state", "live");
    expect(screen.getByTestId("activity-stop-webcam")).toHaveTextContent("Stop camera window");
    expect(screen.queryByTestId("lobby-cam-start")).toBeNull();
    Object.assign(camera, { pair: undefined, source: null });
    view.rerender(<RemoteLobbyRoom room={{ ...room }} ctl={ctl} />);
    await act(async () => undefined);
    expect(screen.getByTestId("lobby-cam-start")).toHaveTextContent("Share camera");
    expect(getUserMedia).not.toHaveBeenCalled();
  } finally { Object.assign(camera, { companion: true, pair: undefined, source: null }); }
});

it("lets the voice-table host close the table from the header, after a confirmation", async () => {
  vi.mocked(ctl.operation).mockClear();
  activityLobby();
  await act(async () => undefined);
  fireEvent.click(screen.getByTestId("close-table"));
  expect(ctl.operation).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(screen.getByTestId("close-confirm-yes")); });
  expect(ctl.operation).toHaveBeenCalledWith("close");
});

it("shows a spectator every seat, live camera slots, the table facts and both ways in", async () => {
  const watched = { ...room, mySeat: -1, visibility: "public", format: undefined, spectatorCount: 2 } as unknown as RemoteRoom;
  render(<SpectatorLobby ctl={ctl} room={watched} video={null} />);
  await act(async () => undefined);
  expect(screen.getByTestId("spectator-facts")).toHaveTextContent("1v1");
  expect(screen.getByTestId("spectator-facts")).toHaveTextContent("2 watching");
  expect(screen.getByTestId("spectator-code")).toHaveTextContent("green-room");
  expect(screen.getByTestId("spectator-cam-grid")).toBeInTheDocument();
  expect(screen.getByTestId("spectator-cam-0")).toHaveTextContent("Setting up camera…");
  expect(screen.getByTestId("spectator-cam-1")).toHaveTextContent("Open seat");
  const host = screen.getByTestId("spectator-seat-0");
  expect(within(host).getByTestId("spectator-host-crown")).toBeInTheDocument();
  expect(host).toHaveTextContent("Not ready");
  expect(screen.getByTestId("spectator-seat-1")).toHaveTextContent("Open seat");
  expect(screen.getByTestId("spectator-join-seat")).toHaveTextContent("Take seat · 1 open");
  expect(screen.getByTestId("spectator-new-table")).toBeInTheDocument();
  expect(screen.getByTestId("spectator-my-tables")).toHaveAttribute("href", "/duels");
});
