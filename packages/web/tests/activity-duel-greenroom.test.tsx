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
import { clearZoneGrid, publishFieldScan, publishZoneGrid, readGridPref, writeGridPref } from "../src/lib/remote/zone-grid";
import { createFieldCalibration } from "@yugidraft/vision";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { rollRemoteOpening } from "@yugidraft/shared/remote";
import { tapRoom } from "./tap-room-fixture";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
afterEach(() => {
  cleanup(); setActivityRuntime(null); localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  publishFieldScan({ seat: null, enabled: false, loaded: false, scanning: false, ready: false });
  act(clearZoneGrid);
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
  // No logo link out of a running duel, no "Remote Duel" crumb. Field (W) toggles the virtual board independently.
  expect(screen.queryByRole("link", { name: /Leave the table/ })).toBeNull();
  expect(screen.queryByText("Remote Duel")).toBeNull();
  expect(within(dock).queryByRole("button", { name: "My field" })).toBeNull();
  const fieldBtn = screen.getByTestId("view-board");
  expect(fieldBtn).toHaveAttribute("aria-pressed", "false");
  const seat = screen.getByTestId("seat-1");
  expect(seat).toHaveAttribute("data-wc");
  // Field (W) requires Auto-detect to be enabled first.
  fireEvent.keyDown(document.body, { key: "w" });
  expect(seat).toHaveAttribute("data-wc");
  fireEvent.click(fieldBtn);
  expect(seat).toHaveAttribute("data-wc");
});

it("opens the DuelCam virtual field and my overlay with Auto-detect, webcam-first (64 %), and closes them again with Auto-detect off", () => {
  duel({ activity: true, source: true });
  const detect = (enabled: boolean) => act(() => publishFieldScan({ seat: 0, enabled, loaded: true, scanning: false, ready: true, setDetection: vi.fn() }));
  // A stored board choice from the old Board switch does not open the board.
  localStorage.setItem("dd-remote-webcam-only:v1:1", "0");
  act(() => writeGridPref(true, true, 1));
  const seat = screen.getByTestId("seat-1");
  expect(seat).toHaveAttribute("data-wc");
  detect(true);
  expect(readGridPref(true, 1)).toBe(true);
  expect(seat).not.toHaveAttribute("data-wc");
  // A camera or phone change hides the detection for a moment: the board stays open and the overlay is not touched.
  act(() => publishFieldScan({ seat: null, enabled: false, loaded: false, scanning: false, ready: false }));
  detect(true);
  expect(seat).not.toHaveAttribute("data-wc");
  expect(seat).toHaveAttribute("data-split");
  expect(Number(seat.style.getPropertyValue("--split"))).toBeCloseTo(0.64, 2);
  // Enlarge field is hidden in DuelCam; Field (W) toggles the virtual field off while Auto-detect stays on.
  expect(screen.queryByTestId("view-toggle-1")).toBeNull();
  // Auto-detect off: the board closes and the overlay goes back to on, as it was before Auto-detect.
  detect(false);
  expect(seat).toHaveAttribute("data-wc");
  expect(readGridPref(true, 1)).toBe(true);
  // With the overlay off before Auto-detect: on turns it on, off turns it off again.
  act(() => writeGridPref(true, false, 1));
  detect(true);
  expect(readGridPref(true, 1)).toBe(true);
  detect(false);
  expect(readGridPref(true, 1)).toBe(false);
});

it("toggles my playmat zones from my DuelCam seat header in Tap mode, with G too", () => {
  duel({ activity: true, source: true });
  expect(screen.queryByTestId("top-zones-toggle")).toBeNull();
  const calibration = createFieldCalibration([{ x: .1, y: .15 }, { x: .9, y: .12 }, { x: .95, y: .9 }, { x: .05, y: .85 }], { playerSide: "bottom", mirrored: false });
  act(() => publishZoneGrid({ ownSeat: 0, format: "normal", calibration, placed: true, tracks: [], calibrate: vi.fn(), setCalibration: vi.fn() }));
  const zones = screen.getByTestId("top-zones-toggle");
  expect(screen.getByTestId("seat-0").querySelector("header")).toContainElement(zones);
  expect(zones).toHaveAttribute("aria-pressed", "true");
  expect(zones).toHaveAttribute("title", "Hide the zone overlay on your camera (G)");
  expect(zones).toHaveTextContent("Overlay");
  fireEvent.click(zones);
  expect(zones).toHaveAttribute("aria-pressed", "false");
  expect(zones).toHaveAttribute("title", "Show the zone overlay on your camera (G)");
  expect(readGridPref(true, 1)).toBe(false);
  fireEvent.keyDown(document.body, { key: "g" });
  expect(zones).toHaveAttribute("aria-pressed", "true");
  // Plain words and no gold on the DuelCam top bar switches.
  const bar = zones.closest("header")!;
  expect(bar.textContent).not.toMatch(/workaround|bypass|unlock/i);
  const css = readFileSync(join(__dirname, "../src/components/remote/ui/remote-ui.module.css"), "utf8");
  const rules = css.split("\n").filter(line => /\.(gtog|gdot|sctl|spill|edot|vtog)\b/.test(line) && (!/\.vtog\b/.test(line) || line.includes("data-activity")));
  expect(rules.length).toBeGreaterThan(0);
  for (const rule of rules) expect(rule).not.toMatch(/gold|232 185 79|#e8b94f|#f3ca75/i);
});

it("shows no hand strip and no pile counts in DuelCam while nothing is revealed", () => {
  duel({ activity: true });
  for (const seat of [0, 1]) {
    expect(screen.queryByTestId(`hand-count-${seat}`)).toBeNull();
    expect(screen.queryByTestId(`wc-piles-${seat}`)).toBeNull();
  }
  // Both seats end with their LP (no hand row), so the two LP bars line up. Give card moves into my LP row.
  expect(screen.queryByTestId("hand-strip-0")).toBeNull();
  expect(screen.queryByTestId("hand-strip-1")).toBeNull();
  const give = screen.getByTestId("give-open-0");
  expect(screen.getByTestId("lp-0")).toContainElement(give);
  expect(screen.queryByTestId("give-open-1")).toBeNull();
  expect(give).toHaveAttribute("aria-pressed", "false");
  fireEvent.click(give);
  expect(screen.getByText("Give a card to an opponent")).toBeInTheDocument();
  expect(screen.queryByText("None")).toBeNull();
});

it("puts my mat switches in my DuelCam seat header and the opponent's Hide and Report in theirs", () => {
  duel({ activity: true, source: true });
  const mine = screen.getByTestId("seat-0").querySelector("header")!;
  const auto = within(mine).getByTestId("seat-auto-detect");
  expect(auto).toHaveAttribute("aria-pressed", "false");
  expect(within(mine).getByTestId("seat-gpu-cpu")).toBeInTheDocument();
  expect(within(mine).getByTestId("seat-settings")).toBeInTheDocument();
  // Field (W) lives in the header alongside Auto-detect so players can toggle the virtual field independently.
  expect(within(mine).getByTestId("view-board")).toHaveAttribute("aria-pressed", "false");
  const setDetection = vi.fn();
  act(() => publishFieldScan({ seat: 0, enabled: false, loaded: true, scanning: false, ready: true, setDetection }));
  fireEvent.click(auto);
  expect(setDetection).toHaveBeenCalledWith(true);
  // Off goes through the same switch; the table follows the detection state.
  const setOff = vi.fn();
  act(() => publishFieldScan({ seat: 0, enabled: true, loaded: true, scanning: false, ready: true, setDetection: setOff }));
  fireEvent.click(auto);
  expect(setOff).toHaveBeenCalledWith(false);
  fireEvent.click(within(mine).getByTestId("seat-settings"));
  expect(screen.getByTestId("remote-table")).toHaveAttribute("data-open-layer", "log");
  // The opponent's Hide and Report: in their header, no row under their camera.
  const theirs = screen.getByTestId("seat-1");
  const safety = within(theirs.querySelector("header")!).getByTestId("camera-safety-1");
  expect(within(safety).getByTestId("camera-hide-1")).toHaveAttribute("aria-keyshortcuts", "X");
  expect(within(safety).getByTestId("camera-report-1")).toBeInTheDocument();
  expect(theirs.querySelector("[data-safety-row]")).toBeNull();
  // Hide in the header still hides the camera.
  fireEvent.click(within(safety).getByTestId("camera-hide-1"));
  expect(within(safety).getByTestId("camera-hide-1")).toHaveAttribute("aria-pressed", "true");
  expect(mine.textContent).not.toMatch(/workaround|bypass|unlock/i);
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

it("never mounts the recognition feedback setting in a DuelCam duel", async () => {
  duel({ activity: true });
  await act(async () => undefined);
  expect(screen.queryByTestId("feedback-consent")).toBeNull();
  expect(document.querySelector('a[href="/settings/account"]')).toBeNull();
  const calls = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
  expect(calls.some(url => url.includes("/api/remote-vision/feedback"))).toBe(false);
  expect(calls.some(url => url.endsWith("/recording"))).toBe(false);
  expect(screen.getByTestId("remote-table").textContent).not.toMatch(/workaround|bypass|unlock|scrape/i);
});

it("keeps the DuelCam duel More menu short: table code with Copy, Open on Dueling Domain, Surrender, Privacy, Terms and the fan-made note", async () => {
  openExternal.mockClear();
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  duel({ activity: true });
  fireEvent.click(screen.getByTestId("activity-more"));
  const menu = screen.getByTestId("activity-menu");
  const slug = within(menu).getByTestId("activity-table-code").textContent?.match(/tap-\d+/)?.[0] ?? "";
  expect(slug).toMatch(/^tap-\d+$/);
  const link = `https://app.example/duels/remote/${slug}`;
  const copy = within(menu).getByTestId("activity-copy-code");
  await act(async () => { fireEvent.click(copy); });
  expect(writeText).toHaveBeenCalledWith(link);
  expect(copy).toHaveTextContent("Copied");
  expect(within(menu).getByTestId("surrender-button")).toHaveTextContent("Surrender");
  expect(within(menu).getByTestId("activity-privacy")).toBeInTheDocument();
  expect(within(menu).getByTestId("activity-terms")).toBeInTheDocument();
  expect(within(menu).getByTestId("activity-menu-disclaimer")).toHaveTextContent(/unofficial fan-made/i);
  // No new solo demo, join by code or lists in a running duel.
  expect(within(menu).queryByTestId("activity-solo")).toBeNull();
  expect(within(menu).queryByTestId("activity-join-code")).toBeNull();
  expect(menu.textContent).not.toMatch(/My tables and history|This voice channel|workaround|bypass|unlock|scrape/i);
  fireEvent.click(within(menu).getByTestId("activity-open-site"));
  expect(openExternal).toHaveBeenCalledWith(link);
  expect(screen.queryByTestId("activity-menu")).toBeNull();
});

it("groups the DuelCam 1v1 Settings into Camera Source, Playmat Setup and Overlay HUD, without the seat header switches", () => {
  duel({ activity: true, source: true });
  fireEvent.click(screen.getByTestId("settings-button"));
  const cards = screen.getByTestId("settings-cards");
  expect(within(cards).getByTestId("settings-card-camera")).toHaveTextContent("Camera Source");
  expect(within(screen.getByTestId("settings-card-camera")).getByTestId("phone-pairing")).toHaveTextContent(/Webcam.*Phone.*Manual/);
  expect(within(cards).getByTestId("settings-card-playmat")).toHaveTextContent("Playmat Setup");
  expect(within(screen.getByTestId("settings-card-playmat")).getByTestId("zone-grid-adjust")).toHaveTextContent("Set up zones");
  expect(within(cards).getByTestId("settings-card-overlay")).toHaveTextContent("Overlay HUD");
  expect(within(screen.getByTestId("settings-card-overlay")).getByTestId("mat-overlay-opacity")).toBeInTheDocument();
  // Auto-detect, Board, Zones and the camera switch are one click away in my seat header: not here again.
  for (const id of ["camera-switch", "board-switch", "board-row", "card-detection", "zone-grid-toggle", "zone-grid-row", "settings-search"]) expect(screen.queryByTestId(id)).toBeNull();
  expect(cards.textContent).not.toMatch(/workaround|bypass|unlock|scrape/i);
  const css = readFileSync(join(__dirname, "../src/components/remote/ui/table-drawer.module.css"), "utf8");
  for (const rule of css.split("\n").filter(line => /\.(bento|bentoBtn|linkBtn)\b/.test(line))) expect(rule).not.toMatch(/gold|#e8b94f|232 185 79/i);
});

it("keeps the website Settings drawer as before", () => {
  duel({ activity: false, source: true });
  fireEvent.click(screen.getByTestId("settings-button"));
  expect(screen.queryByTestId("settings-cards")).toBeNull();
  expect(screen.getByTestId("settings-search")).toBeInTheDocument();
  expect(screen.getByTestId("camera-switch")).toBeInTheDocument();
  expect(screen.getByTestId("board-switch")).toBeInTheDocument();
  expect(screen.getByTestId("card-detection")).toBeInTheDocument();
  expect(within(screen.getByTestId("camera-source")).getByTestId("phone-pairing")).toHaveTextContent("No camera (manual)");
});

it("keeps the website duel screen as before", () => {
  duel({ activity: false });
  expect(screen.getByTestId("remote-table")).not.toHaveAttribute("data-activity");
  expect(screen.getByTestId("phase-track-0")).toBeInTheDocument();
  expect(screen.getByTestId("phase-track-1")).toBeInTheDocument();
  expect(screen.queryByTestId("phase-track")).toBeNull();
  expect(screen.getByRole("link", { name: /Leave the table/ })).toBeInTheDocument();
  expect(screen.getByText("Remote Duel")).toBeInTheDocument();
  expect(screen.getByTestId("view-board")).toHaveTextContent("Virtual board");
  expect(screen.queryByTestId("top-zones-toggle")).toBeNull();
  expect(within(screen.getByTestId("rail")).getByTestId("surrender-button")).toBeInTheDocument();
  expect(within(screen.getByTestId("hand-strip-1")).getByText("None")).toBeInTheDocument();
  expect(screen.getByTestId("camera-on-feed")).toBeInTheDocument();
  expect(screen.queryByTestId("seat-controls")).toBeNull();
  expect(screen.getByTestId("seat-1").querySelector("[data-safety-row]")).toBeInTheDocument();
  expect(screen.getByTestId("feedback-consent")).toBeInTheDocument();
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
