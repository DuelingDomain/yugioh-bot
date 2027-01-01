// @vitest-environment jsdom
import { createElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const media = vi.hoisted(() => ({ publish: vi.fn(), unpublish: vi.fn(), connect: vi.fn(), disconnect: vi.fn(), events: {} as Record<string, (arg?: unknown) => void>, frames: 0,
  others: new Map<string, { identity: string }>(), published: new Set<unknown>() }));
vi.mock("livekit-client", () => ({
  Room: class {
    events = media.events = {} as typeof media.events;
    state = "connected"; remoteParticipants = media.others;
    on(event: string, handler: (arg?: unknown) => void) {
      this.events[event] = arg => { if (event === "Disconnected") this.state = "disconnected"; handler(arg); };
      return this;
    }
    async connect(url: string) { await media.connect(url); this.state = "connected"; }
    async disconnect(stopTracks?: boolean) { media.disconnect(stopTracks); this.state = "disconnected"; this.events.ConnectionStateChanged?.(); this.events.Disconnected?.(); }
    localParticipant = { publishTrack: media.publish, unpublishTrack: media.unpublish, getTrackPublication: () => media.published.size ? {} : undefined, publishData: async () => undefined,
      engine: { pcManager: { publisher: { pc: { connectionState: "connected" }, removeTrack: () => undefined } } } };
  },
  LocalVideoTrack: class {
    isMuted = false; simulcastCodecs = new Map(); sender = { getStats: async () => new Map([["out", { type: "outbound-rtp", kind: "video", framesEncoded: media.frames }]]) };
    constructor(public mediaStreamTrack: MediaStreamTrack, _constraints: unknown, public isUserProvided: boolean) {}
    stop() { this.mediaStreamTrack.stop(); }
  },
  DisconnectReason: { DUPLICATE_IDENTITY: 2 }, RoomEvent: new Proxy({}, { get: (_, key) => String(key) }), ConnectionState: { Connected: "connected" }, Track: { Source: { Camera: "camera" } },
  VideoPreset: class {}, VideoQuality: { LOW: 0, MEDIUM: 1, HIGH: 2 },
}));
import { DUELCAM_THEME_ATTR, rememberCameraTheme } from "../src/lib/remote/duelcam-theme";
import * as devices from "../src/lib/remote/camera-device-client";
import * as keepAlive from "../src/lib/remote/keep-alive";
import { DesktopCameraPage } from "../src/components/remote/desktop-camera/desktop-camera-page";
import { PhoneCamera, desktopPair } from "../src/lib/remote/phone-capture";

const getUserMedia = vi.fn();
let track: { contentHint: string; readyState: string; getSettings: () => object; stop: () => void };
beforeEach(() => {
  vi.stubGlobal("WebSocket", class { close() {} });
  media.connect.mockReset();
  media.publish.mockReset().mockResolvedValue(undefined); media.unpublish.mockReset().mockResolvedValue(undefined); media.frames = 0; media.published.clear();
  // A website viewer is in the room: the desktop companion sends its LiveKit copy only then.
  media.others.clear(); media.others.set("remote-user-2", { identity: "remote-user-2" });
  track = { contentHint: "", readyState: "live", getSettings: () => ({ width: 1280, height: 720 }), stop: () => undefined };
  getUserMedia.mockReset().mockResolvedValue({ getVideoTracks: () => [track], getTracks: () => [track] });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia, enumerateDevices: async () => [] } });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ url: "ws://local", token: "t", device: "d", userId: 1, seat: 0, guildId: "g", id: "p" })));
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); sessionStorage.clear(); });

async function start(desktop: boolean) {
  const intervals = vi.spyOn(globalThis, "setInterval");
  const camera = new PhoneCamera("t", { desktop });
  await camera.connect("pair");
  const periods = intervals.mock.calls.map(call => call[1]);
  intervals.mockRestore();
  camera.dispose();
  return { periods, video: getUserMedia.mock.calls.at(-1)![0].video };
}

it("keeps ended-track recovery out of LiveKit and stops a late browser grant after disposal", async () => {
  const camera = new PhoneCamera("t", { desktop: true });
  await camera.connect("pair");
  expect(media.publish.mock.calls[0][0].isUserProvided).toBe(true);
  track.readyState = "ended";
  let grant!: (stream: object) => void;
  getUserMedia.mockReturnValueOnce(new Promise(resolve => { grant = resolve; }));
  const restarting = camera.setCamera("");
  await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
  camera.dispose();
  const late = { stop: vi.fn() };
  grant({ getTracks: () => [late] });
  await restarting;
  expect(late.stop).toHaveBeenCalledOnce();
  expect(media.publish).toHaveBeenCalledOnce();
  expect(getUserMedia).toHaveBeenCalledTimes(2);
});

it("publishes the desktop webcam for low delay, with a VP8 fallback, and leaves the phone camera as it was", async () => {
  const desktop = await start(true);
  expect(desktop.video).toMatchObject({ width: { ideal: 1280, max: 1920 }, height: { ideal: 720, max: 1080 }, frameRate: { ideal: 30, max: 30 } });
  expect(track.contentHint).toBe("motion");
  expect(media.publish).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({
    videoCodec: "h264", simulcast: false, videoEncoding: { maxBitrate: 1_800_000, maxFramerate: 30 }, degradationPreference: "maintain-framerate",
  }));
  expect(desktop.periods).not.toContain(200); // No background frame copies.
  expect(desktop.periods).not.toContain(1200); // No light and sharpness meter: the desktop page does not show it.

  media.publish.mockReset().mockRejectedValueOnce(new Error("no H.264 encoder")).mockResolvedValue(undefined);
  await start(true);
  expect(media.publish.mock.calls.map(call => call[1].videoCodec)).toEqual(["h264", "vp8"]);

  media.publish.mockReset().mockResolvedValue(undefined);
  const phone = await start(false);
  expect(media.publish.mock.calls[0][0].isUserProvided).toBe(false);
  expect(phone.video).toMatchObject({ width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 15, max: 24 } });
  expect(track.contentHint).toBe("detail");
  expect(media.publish.mock.calls[0][1]).toMatchObject({ videoCodec: "vp8", videoEncoding: { maxBitrate: 3_000_000, maxFramerate: 15 }, degradationPreference: "maintain-resolution" });
  expect(phone.periods).toEqual(expect.arrayContaining([200, 1200]));
}, 15_000);

it("sends the desktop's LiveKit copy only while a viewer is in the room, and keeps the webcam on", async () => {
  media.publish.mockImplementation(async (camera: unknown) => { media.published.add(camera); });
  media.unpublish.mockImplementation(async (camera: unknown) => { media.published.delete(camera); });
  const stop = vi.spyOn(track, "stop");
  const join = (identity: string) => { media.others.set(identity, { identity }); media.events.ParticipantConnected({ identity }); };
  const leave = (identity: string) => { media.others.delete(identity); media.events.ParticipantDisconnected({ identity }); };
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  media.others.clear(); media.others.set("remote-phone-other", { identity: "remote-phone-other" }); // Another camera watches nothing.
  const camera = new PhoneCamera("t", { desktop: true });
  await camera.connect("pair");
  expect(media.publish).not.toHaveBeenCalled();
  expect(camera.getSnapshot().stream).not.toBeNull();

  join("remote-user-2"); join("remote-spectator-3"); await settle();
  expect(media.publish).toHaveBeenCalledOnce();
  leave("remote-user-2"); await settle();
  expect(media.unpublish).not.toHaveBeenCalled(); // One viewer is still there.
  leave("remote-spectator-3"); await settle();
  expect(media.unpublish).toHaveBeenCalledExactlyOnceWith(media.publish.mock.calls[0][0], false);
  expect(stop).not.toHaveBeenCalled();
  expect(camera.getSnapshot().stream).not.toBeNull();

  join("remote-user-2"); await settle();
  expect(media.publish).toHaveBeenCalledTimes(2);
  expect(media.publish.mock.calls[1][0]).toBe(media.publish.mock.calls[0][0]);
  camera.dispose();

  // A phone always publishes: its behaviour does not change.
  media.publish.mockClear(); media.published.clear(); media.others.clear(); sessionStorage.clear();
  const phone = new PhoneCamera("t");
  await phone.connect("pair");
  expect(media.publish).toHaveBeenCalledOnce();
  phone.dispose();
});

it("publishes the desktop webcam again as VP8 when H.264 makes no frames", async () => {
  vi.useFakeTimers();
  const codecs = () => media.publish.mock.calls.map(call => call[1].videoCodec);
  const camera = new PhoneCamera("t", { desktop: true });
  await camera.connect("pair");
  await vi.advanceTimersByTimeAsync(5000);
  expect(codecs()).toEqual(["h264"]); // One empty check is not enough.
  await vi.advanceTimersByTimeAsync(5000 + 1500);
  expect(codecs()).toEqual(["h264", "vp8"]);
  // A later publish does not try the broken encoder again.
  await camera.setCamera("");
  expect(codecs()).toEqual(["h264", "vp8", "vp8"]);
  camera.dispose();

  // An encoder that works stays on H.264.
  media.publish.mockClear(); media.frames = 30; sessionStorage.clear();
  const good = new PhoneCamera("t", { desktop: true });
  await good.connect("pair");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(codecs()).toEqual(["h264"]);
  good.dispose();

  // Stopping the camera cancels the check.
  media.publish.mockClear(); media.frames = 0; sessionStorage.clear();
  const stopped = new PhoneCamera("t", { desktop: true });
  await stopped.connect("pair");
  await stopped.stop();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(codecs()).toEqual(["h264"]);
  stopped.dispose();
});

it("reads a fresh desktop frame on each capture, and stays on VP8 after an H.264 publish throws", async () => {
  const bitmaps: { width: number; height: number; close: ReturnType<typeof vi.fn> }[] = [];
  const bitmap = () => ({ width: 1280, height: 720, close: vi.fn() });
  vi.stubGlobal("createImageBitmap", vi.fn(async () => { const made = bitmap(); bitmaps.push(made); return made; }));
  vi.spyOn(HTMLVideoElement.prototype, "videoWidth", "get").mockReturnValue(1280);
  vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(4);
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage, getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }) } as never);
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/jpeg;base64,AAAA");
  media.publish.mockRejectedValueOnce(new Error("no H.264 encoder"));
  const camera = new PhoneCamera("t", { desktop: true });
  await camera.connect("pair");
  const inside = camera as unknown as { ring: { bitmap: object; at: number }[]; capture(id: string, point: { x: number; y: number }): Promise<void> };

  // A frame left in the ring is closed and never read; each click takes its own frame and keeps none.
  const stale = bitmap();
  inside.ring.push({ bitmap: stale, at: performance.now() });
  for (let click = 0; click < 2; click++) {
    drawImage.mockClear();
    await inside.capture(`read-${click}`, { x: 0.5, y: 0.5 });
    expect(bitmaps).toHaveLength(click + 1);
    expect(drawImage.mock.calls.map(call => call[0])).toEqual([bitmaps[click], bitmaps[click]]);
    expect(bitmaps[click].close).toHaveBeenCalledOnce();
    expect(inside.ring).toHaveLength(0);
  }
  expect(stale.close).toHaveBeenCalledOnce();

  await camera.setCamera("");
  expect(media.publish.mock.calls.map(call => call[1].videoCodec)).toEqual(["h264", "vp8", "vp8"]);
  camera.dispose();
});

it("moves a live camera to another table without a webcam restart or an automatic reconnect", async () => {
  vi.useFakeTimers();
  media.connect.mockClear(); media.disconnect.mockClear();
  const stop = vi.spyOn(track, "stop");
  const camera = new PhoneCamera("t", { desktop: true });
  await camera.connect("pair");
  const stream = camera.getSnapshot().stream;
  const urls = () => vi.mocked(fetch).mock.calls.map(call => String(call[0]));

  // A link the server refuses moves nothing: same room, same session, camera still on.
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ error: "Pairing expired" }, { status: 401 }));
  expect(await camera.switchTable("u", "stale")).toBe(false);
  expect(media.disconnect).not.toHaveBeenCalled();
  expect(camera.getSnapshot()).toMatchObject({ stream, expired: false, busy: false, connection: "connected" });
  expect(desktopPair("t")).toMatchObject({ slug: "t", token: "d" });

  expect(await camera.switchTable("u", "fresh")).toBe(true);
  expect(urls().at(-1)).toBe("/api/remote/u/phone/connect");
  // The same webcam track goes into the new room: no new capture, nothing stopped, and LiveKit is told to keep the tracks.
  expect(getUserMedia).toHaveBeenCalledOnce();
  expect(stop).not.toHaveBeenCalled();
  expect(media.disconnect.mock.calls).toEqual([[false]]);
  expect(media.publish).toHaveBeenCalledTimes(2);
  expect(media.publish.mock.calls[1][0]).toBe(media.publish.mock.calls[0][0]);
  expect(camera.getSnapshot()).toMatchObject({ stream, connection: "connected", busy: false, error: "", expired: false });
  expect(desktopPair("u")).toMatchObject({ slug: "u", token: "d" });
  // The intended disconnect schedules no reconnect; renewal runs against the new table.
  await vi.advanceTimersByTimeAsync(10_000);
  expect(media.connect).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(urls().at(-1)).toBe("/api/remote/u/phone/connect");
  // A later unexpected disconnect still reconnects.
  await media.events.Disconnected();
  expect(camera.getSnapshot().connection).toBe("Reconnecting…");
  camera.dispose();
});

it("releases the camera theme on disconnect, expiry and disposal", async () => {
  vi.useFakeTimers();
  history.replaceState(null, "", "/cam#pair=link&theme=reef");
  rememberCameraTheme();
  vi.mocked(fetch).mockImplementation(async () => Response.json({
    url: "ws://local", token: "t", device: "d", userId: 1, seat: 0, guildId: "g", id: "p", duelcamThemes: true,
  }));
  const camera = new PhoneCamera("t", { desktop: true });
  const theme = () => document.documentElement.getAttribute(DUELCAM_THEME_ATTR);
  try {
    await camera.connect("pair");
    expect(theme()).toBe("reef");
    await camera.disconnect();
    expect(theme()).toBeNull();
    await camera.connect("pair");
    expect(theme()).toBe("reef");
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 404 }));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(theme()).toBeNull();
    await camera.connect("pair");
    expect(theme()).toBe("reef");
  } finally { camera.dispose(); }
  expect(theme()).toBeNull();
});

function resumePage() {
  history.replaceState(null, "", "/duels/remote/t/cam");
  return render(createElement(DesktopCameraPage, { slug: "t" }));
}

it("can stop at the permission prompt and during Remember even if enumeration never resolves", async () => {
  sessionStorage.setItem("remote-phone:t", "d");
  getUserMedia.mockReturnValueOnce(new Promise(() => {}));
  const page = resumePage();
  await waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
  expect(screen.getByTestId("desktop-camera-stop")).toBeEnabled();
  fireEvent.keyDown(document, { key: "s" });
  expect(screen.getByTestId("desktop-camera-page")).toHaveAttribute("data-state", "stopped");
  page.unmount();

  sessionStorage.clear();
  sessionStorage.setItem("remote-phone:t", "d");
  const stop = vi.spyOn(track, "stop");
  vi.spyOn(navigator.mediaDevices, "enumerateDevices").mockReturnValue(new Promise(() => {}));
  resumePage();
  await waitFor(() => expect(screen.getByTestId("desktop-camera-page")).toHaveAttribute("data-state", "connected"));
  vi.mocked(fetch).mockReturnValueOnce(new Promise(() => {}));
  fireEvent.click(screen.getByTestId("desktop-camera-remember"));
  expect(screen.getByTestId("desktop-camera-remember")).toBeDisabled();
  fireEvent.click(screen.getByTestId("desktop-camera-stop"));
  expect(stop).toHaveBeenCalledOnce();
  expect(screen.getByTestId("desktop-camera-page")).toHaveAttribute("data-state", "stopped");
});

function relayClose(camera: PhoneCamera, code: number) {
  (camera as unknown as { onWsState(state: string, code: number): void }).onWsState("stopped", code);
}

it("ignores the departing relay's refusal during redemption but honors the new relay's refusal during join", async () => {
  const camera = new PhoneCamera("t", { desktop: true });
  await camera.connect("pair");
  let accept!: (response: Response) => void;
  vi.mocked(fetch).mockReturnValueOnce(new Promise(resolve => { accept = resolve; }));
  let joined!: () => void;
  media.connect.mockClear().mockReturnValueOnce(new Promise<void>(resolve => { joined = resolve; }));
  const move = camera.switchTable("u", "next");
  relayClose(camera, 4403);
  expect(camera.getSnapshot().stream).not.toBeNull();
  accept(Response.json({ url: "ws://next", device: "new" }));
  await vi.waitFor(() => expect(media.connect).toHaveBeenCalledWith("ws://next"));
  expect(camera.activePair).toEqual({ slug: "u", token: "new" });
  relayClose(camera, 4403);
  await vi.waitFor(() => expect(camera.getSnapshot().expired).toBe(true));
  expect(camera.getSnapshot().stream).toBeNull();
  camera.dispose();
  joined();
  expect(await move).toBe(false);
});

function relaySockets() {
  const sockets: { onclose(event: { code: number }): void; onmessage(event: { data: string }): void }[] = [];
  vi.stubGlobal("WebSocket", class {
    readyState = 1;
    onclose!: (event: { code: number }) => void;
    onmessage!: (event: { data: string }) => void;
    constructor() { sockets.push(this); }
    close() {}
  });
  return sockets;
}

it("keeps the relay winner live across opposite replacement events and lets the other page restart explicitly", async () => {
  let poll!: () => void;
  vi.spyOn(keepAlive, "workerInterval").mockImplementation((tick, ms) => {
    if (ms === 3000) poll = tick;
    return () => undefined;
  });
  vi.spyOn(devices, "readDevice").mockReturnValue({ credential: "remembered", id: "id", label: "PC" });
  const claim = vi.spyOn(devices, "claimDevice").mockResolvedValue({ state: "connected", slug: "t" });
  const sockets = relaySockets();
  sessionStorage.setItem("remote-phone:t", "d");
  resumePage();
  await screen.findByTestId("desktop-camera-keep-open");
  const stopped = vi.spyOn(track, "stop");
  const other = new PhoneCamera("t", { desktop: true });
  const winner = { ...track, stop: vi.fn() };
  getUserMedia.mockResolvedValueOnce({ getVideoTracks: () => [winner], getTracks: () => [winner] });
  await other.connect();
  const original = other.getSnapshot().stream;
  media.connect.mockClear();
  await act(async () => {
    media.events.Disconnected(2);
    sockets[0].onclose({ code: 4409 });
  });
  fireEvent(window, new Event("online"));
  expect(media.connect).not.toHaveBeenCalled();
  sockets[1].onmessage({ data: JSON.stringify({ type: "auth", ok: true }) });
  await vi.waitFor(() => expect(media.connect).toHaveBeenCalledOnce());
  expect(other.getSnapshot()).toMatchObject({ replaced: false, stream: original, connection: "connected" });
  expect(winner.stop).not.toHaveBeenCalled();
  expect(stopped).toHaveBeenCalledOnce();
  expect(screen.getByTestId("desktop-camera-page")).toHaveAttribute("data-state", "elsewhere");
  fireEvent.click(screen.getByTestId("desktop-camera-start"));
  await screen.findByTestId("desktop-camera-keep-open");
  expect(getUserMedia).toHaveBeenCalledTimes(3);
  await act(async () => sockets[2].onclose({ code: 4409 }));
  expect(screen.getByTestId("desktop-camera-page")).toHaveAttribute("data-state", "elsewhere");
  other.dispose();
  claim.mockResolvedValue({ state: "pair", slug: "next", token: "next-link", expiresAt: Date.now() + 60_000 });
  await act(async () => poll());
  await screen.findByTestId("desktop-camera-keep-open");
  expect(location.pathname).toBe("/duels/remote/next/cam");
});

it("resumes the destination token on reload while its LiveKit join is pending", async () => {
  const camera = new PhoneCamera("t", { desktop: true });
  await camera.connect("pair");
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({ url: "ws://next", device: "new" }));
  let joined!: () => void;
  media.connect.mockClear().mockReturnValueOnce(new Promise<void>(resolve => { joined = resolve; }));
  const move = camera.switchTable("u", "next");
  await vi.waitFor(() => expect(media.connect).toHaveBeenCalledWith("ws://next"));
  camera.dispose();
  joined();
  await move;
  vi.mocked(fetch).mockClear();
  resumePage();
  await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/remote/u/phone/connect", expect.objectContaining({ body: JSON.stringify({ device: "new" }) })));
  expect(location.pathname).toBe("/duels/remote/u/cam");
});

it("restarts the desktop on late relay acceptance while LiveKit is still down", async () => {
  vi.useFakeTimers();
  const sockets = relaySockets();
  const camera = new PhoneCamera("t", { desktop: true });
  try {
    await camera.connect("pair");
    media.events.Disconnected(2);
    sockets[0].onclose({ code: 1006 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(camera.getSnapshot().stream).toBeNull();
    media.connect.mockRejectedValue(new Error("LiveKit down"));
    sockets[1].onmessage({ data: JSON.stringify({ type: "auth", ok: true }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(camera.getSnapshot().stream).not.toBeNull();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
  } finally { camera.dispose(); }
});
