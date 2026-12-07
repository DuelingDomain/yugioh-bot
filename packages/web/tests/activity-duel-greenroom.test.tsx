// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as remoteRoom from "../src/components/remote/ui/use-remote-room";
import * as scanReview from "../src/components/remote/phone/scan-review";
import * as watcher from "../src/components/remote/field-watcher";
import * as videoHub from "../src/components/remote/ui/video-hub";
import { RemoteTableScreen } from "../src/components/remote/ui/table";
import { ActivityActions } from "../src/components/activity/activity-table";
import type { ActivitySession } from "../src/components/activity/activity-shell";
import { ActivityTableSlotContext, type ActivityTableSlot } from "../src/lib/activity/table-slot";
import { setActivityRuntime } from "../src/lib/activity/runtime";
import { publishFieldScan } from "../src/lib/remote/zone-grid";
import { rollRemoteOpening } from "@yugidraft/shared/remote";
import { tapRoom } from "./tap-room-fixture";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
afterEach(() => {
  cleanup(); setActivityRuntime(null); localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  publishFieldScan({ seat: null, enabled: false, loaded: false, scanning: false, ready: false });
});

const openExternal = vi.fn();
const getUserMedia = vi.fn(async () => { throw new Error("blocked"); });

/** A running 1v1 table, seat 0 is mine. `activity` renders it like DuelCam does: runtime + table slot with the real More menu. */
function duel({ activity, source = false, remoteOnly = false, opening = false, pairError }: { activity: boolean; source?: boolean; remoteOnly?: boolean; opening?: boolean; pairError?: string }) {
  const base = tapRoom();
  const rolls = [6, 1];
  const state = opening ? { ...base.state, match: { bestOf: 1, games: [], phase: "duel", opening: rollRemoteOpening(2, Date.now(), () => rolls.shift() ?? 1) } } : base.state;
  const room = { ...base, state, lastEventAt: Date.now(), startedAt: Date.now() } as typeof base;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => !String(url).endsWith("/phone") ? Response.json({})
    : init?.method !== "POST" ? Response.json({ phones: [], modes: [] })
    : pairError ? Response.json({ error: pairError }, { status: 500 }) : Response.json({ token: "pair-token", expiresAt: Date.now() + 120_000 })));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia, enumerateDevices: async () => [] }, configurable: true });
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { value: () => undefined, configurable: true });
  const ctl = { room, action: vi.fn(), operation: vi.fn() } as unknown as remoteRoom.RoomController;
  vi.spyOn(remoteRoom, "useRemoteRoom").mockReturnValue(ctl);
  vi.spyOn(watcher, "AutoFieldWatcher").mockReturnValue(<></>);
  vi.spyOn(scanReview, "PhoneScanReview").mockReturnValue(<></>);
  if (source || remoteOnly) {
    // My own camera is live and Auto-detect is off (Tap mode): the website shows the "Auto-detect off" strip under it.
    let hub!: ReturnType<typeof videoHub.useVideoHub>;
    function Capture() { hub = videoHub.useVideoHub(); return null; }
    render(<Capture />).unmount();
    const own = { attach: () => () => undefined, local: true };
    // remoteOnly: LiveKit is connected receive-only (the opponent's camera), so cameraOn is true but my seat has no source.
    const theirs = { attach: () => () => undefined, local: false };
    vi.spyOn(videoHub, "useVideoHub").mockReturnValue({ ...hub, cameraOn: true, sourceFor: (seat: number) => remoteOnly ? (seat === 1 ? theirs as never : null) : seat === 0 ? own as never : null });
    vi.spyOn(videoHub, "VideoHubProvider").mockImplementation(({ children }) => <>{children}</>);
    if (source) publishFieldScan({ seat: 0, enabled: false, loaded: true, scanning: false, ready: true, setDetection: vi.fn() });
  }
  if (!activity) return render(<RemoteTableScreen slug={room.slug} hybridEnabled={false} />);
  setActivityRuntime({ publicOrigin: "https://app.example", navigate: vi.fn(), openExternal });
  const session = { instanceId: "i-1", channelId: "c-1", guildId: "g-1", user: { id: 1, displayName: "Player 1" }, openExternal, openInvite: async () => true, publicOrigin: "https://app.example" } as ActivitySession;
  const slot: ActivityTableSlot = {
    voiceTable: true,
    Actions: ({ variant, leave }) => <ActivityActions variant={variant} slug={room.slug} voiceTable session={session} leave={leave} />,
    setSeatCount: async () => undefined, setVisibility: async () => undefined, rememberWatching: () => undefined,
  };
  return render(<ActivityTableSlotContext.Provider value={slot}><RemoteTableScreen slug={room.slug} hybridEnabled={false} /></ActivityTableSlotContext.Provider>);
}

it("gives the DuelCam duel one shared phase track in the dock and a trimmed top bar", () => {
  duel({ activity: true });
  expect(screen.getByTestId("remote-table")).toHaveAttribute("data-activity");
  const dock = screen.getByTestId("rail");
  expect(within(dock).getByTestId("phase-track")).toBeInTheDocument();
  expect(within(dock).getByTestId("phase-main1")).toBeInTheDocument();
  expect(screen.getAllByRole("list", { name: /phases/i })).toHaveLength(1);
  expect(screen.queryByTestId("phase-track-0")).toBeNull();
  expect(screen.queryByTestId("phase-track-1")).toBeNull();
  // No logo link out of a running duel, no "Remote Duel" crumb, no board pill. W still switches the board.
  expect(screen.queryByRole("link", { name: /Leave the table/ })).toBeNull();
  expect(screen.queryByText("Remote Duel")).toBeNull();
  expect(screen.queryByTestId("view-board")).toBeNull();
  expect(within(dock).queryByRole("button", { name: "My field" })).toBeNull();
  const seat = screen.getByTestId("seat-1");
  expect(seat).toHaveAttribute("data-wc");
  fireEvent.keyDown(document.body, { key: "w" });
  expect(seat).not.toHaveAttribute("data-wc");
});

it("hides 'Revealed in hand: None' in DuelCam while nothing is revealed", () => {
  duel({ activity: true });
  for (const seat of [0, 1]) {
    const strip = screen.getByTestId(`hand-strip-${seat}`);
    expect(strip).toHaveAttribute("data-empty");
    expect(within(strip).queryByText("None")).toBeNull();
    expect(within(strip).queryByText(/Revealed/)).toBeNull();
  }
});

it("moves Surrender and Quit match out of the DuelCam dock into More, with the same confirm", async () => {
  duel({ activity: true });
  expect(within(screen.getByTestId("rail")).queryByTestId("surrender-button")).toBeNull();
  expect(within(screen.getByTestId("rail")).queryByTestId("quit-button")).toBeNull();
  fireEvent.click(screen.getByTestId("activity-more"));
  const menu = screen.getByTestId("activity-menu");
  fireEvent.click(within(menu).getByTestId("surrender-button"));
  expect(screen.queryByTestId("activity-menu")).toBeNull();
  await waitFor(() => expect(screen.getByTestId("remote-table")).toHaveAttribute("data-open-layer", "surrender"));
});

it("opens the browser camera companion, not getUserMedia, for 'Turn camera on' in DuelCam", async () => {
  duel({ activity: true });
  const button = screen.getByTestId("camera-on-feed");
  expect(button).toHaveTextContent("Turn camera on");
  await act(async () => { fireEvent.click(button); });
  await waitFor(() => expect(openExternal).toHaveBeenCalledWith(expect.stringContaining("/cam#pair=pair-token&mode=desktop")));
  expect(getUserMedia).not.toHaveBeenCalled();
});

it("does not show the Tap mode strip under my own camera in DuelCam", () => {
  duel({ activity: true, source: true });
  expect(screen.queryByTestId("tap-off-banner")).toBeNull();
});

it("keeps the website duel screen as before", () => {
  duel({ activity: false });
  expect(screen.getByTestId("remote-table")).not.toHaveAttribute("data-activity");
  expect(screen.getByTestId("phase-track-0")).toBeInTheDocument();
  expect(screen.getByTestId("phase-track-1")).toBeInTheDocument();
  expect(screen.queryByTestId("phase-track")).toBeNull();
  expect(screen.getByRole("link", { name: /Leave the table/ })).toBeInTheDocument();
  expect(screen.getByText("Remote Duel")).toBeInTheDocument();
  expect(screen.getByTestId("view-board")).toBeInTheDocument();
  expect(within(screen.getByTestId("rail")).getByTestId("surrender-button")).toBeInTheDocument();
  expect(within(screen.getByTestId("hand-strip-1")).getByText("None")).toBeInTheDocument();
  expect(screen.getByTestId("camera-on-feed")).toBeInTheDocument();
});

it("keeps the Tap mode strip under my own camera on the website", () => {
  duel({ activity: false, source: true });
  expect(screen.getByTestId("tap-off-banner")).toBeInTheDocument();
});

it("keeps the shared DuelCam phase track quiet and locked during the opening roll", () => {
  duel({ activity: true, opening: true });
  const track = within(screen.getByTestId("rail")).getByTestId("phase-track");
  expect(track).toHaveAttribute("aria-label", "Phases");
  expect(track).not.toHaveAttribute("data-turn");
  const boxes = within(track).getAllByRole("button");
  expect(boxes.length).toBeGreaterThan(0);
  for (const box of boxes) expect(box).toHaveAttribute("aria-disabled", "true");
  expect(within(track).queryByRole("button", { current: "step" })).toBeNull();
});

it("keeps 'Turn camera on' on my empty DuelCam feed while LiveKit only receives the opponent's camera", () => {
  duel({ activity: true, remoteOnly: true });
  expect(screen.getByTestId("camera-on-feed")).toHaveTextContent("Turn camera on");
});

it("shows a toast when the DuelCam camera companion cannot open", async () => {
  openExternal.mockClear();
  duel({ activity: true, pairError: "Camera link failed" });
  await act(async () => { fireEvent.click(screen.getByTestId("camera-on-feed")); });
  expect(await screen.findByText("Camera link failed")).toBeInTheDocument();
  expect(openExternal).not.toHaveBeenCalled();
});
