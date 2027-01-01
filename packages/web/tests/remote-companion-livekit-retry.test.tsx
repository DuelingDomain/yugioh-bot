// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConnectionState } from "livekit-client";
import type { RemoteRoom } from "@yugidraft/shared/remote";

// Table video without LiveKit: a fake RemoteVideo whose first receive-only join fails (a network glitch) and whose next one connects.
// `joins` sets how joins end: the first fails and the next connect (default), every join fails, or every join connects.
const video = vi.hoisted(() => ({ instances: [] as unknown[], joins: "first-fails" as "first-fails" | "always-fail" | "ok", roster: undefined as unknown, sent: [] as string[], read: null as null | (() => Promise<unknown>) }));
vi.mock("@/lib/remote/video", () => {
  class RemoteVideo {
    snapshot = { connection: "disconnected", feeds: [], devices: [], cameraId: "", microphone: false, error: "", videoRate: 30 } as Record<string, unknown>;
    listeners = new Set<() => void>();
    rawLocalTrack = undefined;
    phone = { setRoster: vi.fn(), forSeat: () => undefined, answer: vi.fn() };
    vision = { get: () => undefined, subscribe: () => () => undefined };
    calls = 0;
    constructor() { video.instances.push(this); }
    getSnapshot = () => this.snapshot;
    subscribe = (listener: () => void) => { this.listeners.add(listener); return () => this.listeners.delete(listener); };
    patch(next: Record<string, unknown>) { this.snapshot = { ...this.snapshot, ...next }; this.listeners.forEach(listener => listener()); }
    connect = vi.fn(async () => {
      const first = this.calls++ === 0;
      const fails = video.joins === "always-fail" || (video.joins === "first-fails" && first);
      this.patch({ connection: "connecting", error: "" });
      await Promise.resolve();
      this.patch(fails ? { connection: "disconnected", error: "Could not reach table video" } : { connection: "connected" });
    });
    stop = vi.fn(async () => { this.patch({ connection: "disconnected" }); });
    dispose = vi.fn(); setMembers = vi.fn(); setVision = vi.fn(); fail = vi.fn(); suspendCamera = vi.fn(async () => undefined);
    subscribeFieldTracks = () => () => undefined;
  }
  return { RemoteVideo };
});
vi.mock("swr", () => { const mutate = async () => { video.sent.push("roster"); };
  return { default: (key: string | null, fetcher: () => Promise<unknown>) => { if (key?.startsWith("remote-phones:")) video.read = fetcher; return { data: video.roster, mutate }; } }; });
vi.mock("../src/components/remote/ui/recognizer", () => ({
  cardReaderInstalled: async () => false, detectCards: vi.fn(), prewarmRecognizer: vi.fn(async () => undefined), disposeRecognizer: vi.fn(),
  readerBusy: () => false, makeRecognizeRawFeed: () => vi.fn(), readCard: vi.fn(), readTapCard: vi.fn(), askAi: vi.fn(), recordFeedback: vi.fn(), peekCard: vi.fn(), readBoard: vi.fn(),
}));

import * as videoHub from "../src/components/remote/ui/video-hub";
import * as companionCamera from "../src/components/remote/ui/companion-camera";
import LobbyCameraPreview from "../src/components/remote/ui/lobby-camera-preview";
import { setActivityRuntime } from "../src/lib/activity/runtime";

const room = {
  slug: "retry-room", guildId: "g-1", mySeat: 0, createdBy: 16, solo: false, seatCount: 2, status: "lobby", visibility: "public", bestOf: 3,
  state: { match: { bestOf: 3 }, deckChecks: { format: { id: "normal" } } },
  seats: [{ seat: 0, userId: 16, bot: false, displayName: "Host", ready: false }],
} as unknown as RemoteRoom;

// The DuelCam Activity without a camera in the frame: the seat's webcam runs in the browser companion.
beforeEach(() => {
  video.instances.length = 0; video.joins = "first-fails"; video.roster = undefined;
  setActivityRuntime({ publicOrigin: "https://app.example", navigate: vi.fn(), openExternal: vi.fn() });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ devices: [], autoStart: false })));
});
afterEach(() => { cleanup(); setActivityRuntime(null); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it("joins table video receive-only at once in the Activity and tries again with backoff after a failed join", async () => {
  vi.useFakeTimers();
  let hub!: ReturnType<typeof videoHub.useVideoHub>;
  function Capture() { hub = videoHub.useVideoHub(); return null; }
  render(<videoHub.VideoHubProvider room={room}><Capture /></videoHub.VideoHubProvider>);
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const controller = video.instances.at(-1) as { connect: ReturnType<typeof vi.fn> };
  // A table with two seats (not solo) joins too, receive-only.
  expect(controller.connect).toHaveBeenCalledTimes(1);
  expect(controller.connect).toHaveBeenLastCalledWith("", false);
  expect(hub.connection).toBe(ConnectionState.Disconnected);
  expect(hub.error).toBe("Could not reach table video");
  // No new join before 1.5 s, one at 1.5 s.
  await act(async () => { vi.advanceTimersByTime(1_499); });
  expect(controller.connect).toHaveBeenCalledTimes(1);
  await act(async () => { vi.advanceTimersByTime(1); await Promise.resolve(); await Promise.resolve(); });
  expect(controller.connect).toHaveBeenCalledTimes(2);
  expect(controller.connect).toHaveBeenLastCalledWith("", false);
  expect(hub.connection).toBe(ConnectionState.Connected);
  // Connected: no more joins.
  await act(async () => { vi.advanceTimersByTime(20_000); });
  expect(controller.connect).toHaveBeenCalledTimes(2);
});

const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

it("waits longer after each failed join: 1.5 s, 3 s, 6 s, then 8 s at most", async () => {
  vi.useFakeTimers();
  video.joins = "always-fail";
  render(<videoHub.VideoHubProvider room={room}><span /></videoHub.VideoHubProvider>);
  await act(flush);
  const controller = video.instances.at(-1) as { connect: ReturnType<typeof vi.fn> };
  expect(controller.connect).toHaveBeenCalledTimes(1);
  let calls = 1;
  for (const delay of [1_500, 3_000, 6_000, 8_000, 8_000]) {
    await act(async () => { vi.advanceTimersByTime(delay - 1); await flush(); });
    expect(controller.connect).toHaveBeenCalledTimes(calls);
    await act(async () => { vi.advanceTimersByTime(1); await flush(); });
    expect(controller.connect).toHaveBeenCalledTimes(++calls);
  }
});

it("on the website, Stop camera with an opponent's paired phone does not join table video again by itself", async () => {
  vi.useFakeTimers();
  setActivityRuntime(null);
  video.joins = "ok";
  video.roster = { phones: [{ id: 9, seat: 1, kind: "phone", paired: true, mode: "webcam" }], modes: [] };
  let hub!: ReturnType<typeof videoHub.useVideoHub>;
  function Capture() { hub = videoHub.useVideoHub(); return null; }
  render(<videoHub.VideoHubProvider room={room}><Capture /></videoHub.VideoHubProvider>);
  await act(flush);
  const controller = video.instances.at(-1) as { connect: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> };
  // The opponent's phone makes this seat join receive-only.
  expect(controller.connect).toHaveBeenCalledTimes(1);
  expect(controller.connect).toHaveBeenLastCalledWith("", false);
  expect(hub.connection).toBe(ConnectionState.Connected);

  await act(async () => { await hub.disableCamera(); await flush(); });
  expect(controller.stop).toHaveBeenCalledTimes(1);
  expect(hub.connection).toBe(ConnectionState.Disconnected);
  await act(async () => { vi.advanceTimersByTime(30_000); await flush(); });
  expect(controller.connect).toHaveBeenCalledTimes(1);

  // Reconnect (receive-only) is the player's choice again: it joins.
  await act(async () => { await hub.receivePhone(); await flush(); });
  expect(controller.connect).toHaveBeenCalledTimes(2);
  expect(hub.connection).toBe(ConnectionState.Connected);
});

it("tells the DuelCam player when table video joins or is down, and Reconnect joins it again instead of opening the camera page", async () => {
  let hub!: ReturnType<typeof videoHub.useVideoHub>;
  function Capture() { hub = videoHub.useVideoHub(); return null; }
  render(<Capture />).unmount();
  const receivePhone = vi.fn(async () => undefined), refreshPhones = vi.fn(async () => undefined), open = vi.fn(async () => undefined);
  const pair = { id: 5, seat: 0, kind: "desktop", paired: true, mode: "webcam" };
  let current = { ...hub, phones: [pair] as never, connection: ConnectionState.Connecting as ConnectionState, error: "", receivePhone, refreshPhones };
  vi.spyOn(videoHub, "useVideoHub").mockImplementation(() => current);
  vi.spyOn(companionCamera, "useCompanionCamera").mockReturnValue({ pair: pair as never, source: null, live: false, busy: false, error: "", opened: null, setOpened: vi.fn(), open, stop: vi.fn(async () => true) });
  const view = () => <LobbyCameraPreview room={room} mode="webcam" onModeChange={vi.fn()} />;
  const { rerender } = render(view());
  await act(async () => undefined);

  const panel = () => screen.getByTestId("activity-webcam-panel");
  expect(panel()).toHaveAttribute("data-state", "connecting");
  expect(panel()).toHaveTextContent("Connecting to your camera…");
  expect(panel()).toHaveTextContent("Joining table video. Your camera will appear in a moment.");
  expect(panel()).not.toHaveTextContent("No video from your browser");

  current = { ...current, connection: ConnectionState.Disconnected, error: "Could not reach table video" };
  rerender(view());
  await act(async () => undefined);
  expect(panel()).toHaveAttribute("data-state", "lost");
  expect(panel()).toHaveTextContent("Table video disconnected");
  expect(screen.getAllByText("Could not reach table video")).toHaveLength(1);
  expect(screen.getByRole("alert")).toHaveTextContent("Could not reach table video");
  await act(async () => { fireEvent.click(screen.getByTestId("activity-reconnect-webcam")); });
  expect(receivePhone).toHaveBeenCalledTimes(1);
  expect(refreshPhones).toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();

  // Table video is up but no video comes from the browser: the camera page is gone, so Reconnect opens it again.
  current = { ...current, connection: ConnectionState.Connected, error: "" };
  rerender(view());
  await act(async () => undefined);
  expect(panel()).toHaveTextContent("No video from your browser");
  expect(panel()).toHaveTextContent("The camera page is closed or its camera stopped. Press Reconnect.");
  await act(async () => { fireEvent.click(screen.getByTestId("activity-reconnect-webcam")); });
  expect(open).toHaveBeenCalledTimes(1);
  expect(receivePhone).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).not.toMatch(/workaround|bypass|unlock|scrape/i);
});

/** Every camera request of the hub, in order, with each roster read. */
const record = (answer: (url: string, init?: RequestInit) => Response = () => Response.json({ ok: true })) => {
  video.joins = "ok"; video.sent.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (!/\/phone(\/|$)/.test(url)) return Response.json({ devices: [], autoStart: false });
    video.sent.push(`${init?.method} ${url.split("/phone")[1]}${init?.body ? ` ${init.body}` : ""}`);
    return answer(url, init);
  }));
};
const companionPair = { id: "d", seat: 0, userId: 16, kind: "desktop", paired: true, mode: "webcam" };

it("with no phone, a webcam start and a companion Stop send the same requests as before the phone feature", async () => {
  video.roster = { phones: [], modes: [] };
  record();
  let hub!: ReturnType<typeof videoHub.useVideoHub>, companion!: ReturnType<typeof companionCamera.useCompanionCamera>;
  function Capture() { hub = videoHub.useVideoHub(); companion = companionCamera.useCompanionCamera(room); return null; }
  const view = () => <videoHub.VideoHubProvider room={room}><Capture /></videoHub.VideoHubProvider>;
  const { rerender } = render(view());
  await act(flush);
  video.sent.length = 0;
  await act(async () => { await hub.enableCamera(); await flush(); });
  expect(video.sent).toEqual(['PATCH  {"mode":"webcam"}', "roster"]);

  video.roster = { phones: [companionPair], modes: [] };
  rerender(view());
  await act(flush);
  video.sent.length = 0;
  await act(async () => { await hub.useWebcam(); await flush(); });
  expect(video.sent).toEqual(["DELETE ", 'PATCH  {"mode":"webcam"}', "roster"]);
  video.sent.length = 0;
  await act(async () => { await companion.stop(); await flush(); });
  expect(video.sent).toEqual(['PATCH  {"mode":"off"}', "roster"]);
});

it("holds an unconfirmed removal only at its own table, and retries it on its own route", async () => {
  const pending = { id: "p", seat: 0, userId: 16, kind: "phone", paired: true, mode: "video" };
  video.roster = { phones: [], modes: [], unremoved: [{ ...pending, slug: "older-table" }] };
  record();
  let hub!: ReturnType<typeof videoHub.useVideoHub>;
  function Capture() { hub = videoHub.useVideoHub(); return null; }
  const view = () => <videoHub.VideoHubProvider room={room}><Capture /></videoHub.VideoHubProvider>;
  const { rerender } = render(view());
  await act(flush);
  expect(hub.phones).toEqual([]);
  expect(screen.getByTestId("camera-off-unconfirmed")).toHaveTextContent("The camera at table older-table is not confirmed off yet.");
  video.sent.length = 0;
  await act(async () => { await hub.enableCamera(); await flush(); });
  expect(video.sent).toContain('PATCH  {"mode":"webcam"}');

  video.roster = { phones: [], modes: [], unremoved: [{ ...pending, slug: room.slug }] };
  rerender(view());
  await act(flush);
  expect(hub.phones).toHaveLength(1);
  expect(screen.getByTestId("camera-off-unconfirmed")).toHaveTextContent("The camera is not confirmed off yet.");
  video.sent.length = 0;
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Try again" })); await flush(); });
  expect(video.sent[0]).toBe("POST /confirm-removal {}");

  // A new link that says so warns at once; only a later successful roster read without local removals takes it back.
  let companion!: ReturnType<typeof companionCamera.useCompanionCamera>;
  function Companion() { companion = companionCamera.useCompanionCamera(room); return null; }
  cleanup(); video.roster = { phones: [], modes: [] };
  let roster: () => Response = () => new Response("down", { status: 503 });
  record((url, init) => init?.method === "POST" ? Response.json({ token: "t", expiresAt: Date.now() + 60_000, earlierCamera: "unconfirmed" }) : roster());
  const withCompanion = () => <videoHub.VideoHubProvider room={room}><Companion /></videoHub.VideoHubProvider>;
  const page = render(withCompanion());
  await act(flush);
  expect(screen.queryByTestId("camera-off-unconfirmed")).toBeNull();
  await act(async () => { await companion.open(); await flush(); });
  const warning = () => screen.queryByTestId("camera-off-unconfirmed")?.textContent;
  expect(warning()).toContain("The camera is not confirmed off yet.");
  const read = () => act(async () => {
    video.roster = await video.read!().catch(() => video.roster);
    page.rerender(withCompanion());
    await flush();
  });
  await read();
  expect(warning()).toContain("The camera is not confirmed off yet.");
  roster = () => Response.json({ phones: [], modes: [], unremoved: [{ ...pending, slug: room.slug }] });
  await read();
  expect(warning()).toContain("The camera is not confirmed off yet.");
  roster = () => Response.json({ phones: [], modes: [], unremoved: [{ ...pending, slug: "older-table" }] });
  await read();
  expect(warning()).toContain("The camera at table older-table is not confirmed off yet.");
  roster = () => Response.json({ phones: [], modes: [] });
  await read();
  expect(warning()).toBeUndefined();
});
