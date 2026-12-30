// @vitest-environment jsdom
import React from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RemoteRoom } from "@yugidraft/shared/remote";

// A solo practice table has a local camera with no table video. A duel table runs the real RemoteVideo controller on the fake LiveKit below.
vi.mock("swr", () => { const mutate = async () => undefined; return { default: () => ({ data: undefined, mutate }) }; });
vi.mock("@/lib/remote/camera-lock", () => ({ optimizeRecognitionCapture: vi.fn(async () => undefined), releaseCameraLock: vi.fn(async () => undefined), keepCameraAuto: vi.fn(async () => undefined) }));
vi.mock("@/lib/remote/use-camera-lock", () => ({ useCameraLock: () => undefined }));
const livekit = vi.hoisted(() => ({ rooms: [] as any[], cameras: [] as any[] }));
vi.mock("livekit-client", () => {
  const capture = async (video: unknown) => (await navigator.mediaDevices.getUserMedia({ video: video as MediaTrackConstraints })).getVideoTracks()[0];
  return {
    ConnectionState: { Disconnected: "disconnected", Connecting: "connecting", Connected: "connected", Reconnecting: "reconnecting" },
    Track: { Source: { Camera: "camera", Microphone: "microphone" }, Kind: { Video: "video", Audio: "audio" } },
    VideoPreset: class {}, VideoQuality: { LOW: 0, MEDIUM: 1, HIGH: 2 }, RoomEvent: new Proxy({}, { get: (_, key) => String(key) }), TrackEvent: { Restarted: "restarted", CpuConstrained: "cpu" },
    Room: class {
      static async getLocalDevices() { return navigator.mediaDevices.enumerateDevices(); }
      state = "disconnected"; remoteParticipants = new Map(); handlers = new Map<string, Function[]>(); connects = 0;
      constructor() { livekit.rooms.push(this); }
      emit(event: string, ...args: unknown[]) { for (const fn of this.handlers.get(event) ?? []) fn(...args); }
      on(event: string, fn: Function) { this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn]); return this; }
      off() { return this; }
      localParticipant = { connectionQuality: "excellent", publishData: vi.fn(async () => {}), publishTrack: vi.fn(async () => {}), unpublishTrack: vi.fn(async () => {}), setMicrophoneEnabled: vi.fn(async () => {}) };
      async connect() { this.connects++; this.state = "connected"; this.emit("ConnectionStateChanged", this.state); }
      async disconnect() { this.state = "disconnected"; this.emit("ConnectionStateChanged", this.state); }
    },
    createLocalVideoTrack: async (options: unknown) => {
      const camera = {
        mediaStreamTrack: await capture(options), isMuted: false, isLocal: true, on: () => undefined, attach: () => undefined, detach: () => undefined,
        stop() { this.mediaStreamTrack.stop(); },
        // As the SDK: the old capture stops before the new one is asked for.
        async restart(constraints?: unknown) { this.mediaStreamTrack.stop(); this.mediaStreamTrack = await capture(constraints ?? true); return this; },
        async restartTrack(constraints?: unknown) { await this.restart(constraints); },
        async mute() { this.mediaStreamTrack.stop(); this.isMuted = true; livekit.rooms.at(-1).emit("TrackMuted"); return this; },
        getDeviceId: async () => camera.mediaStreamTrack.getSettings().deviceId,
      };
      livekit.cameras.push(camera);
      return camera;
    },
  };
});
vi.mock("../src/components/remote/ui/recognizer", () => ({
  cardReaderInstalled: async () => false, detectCards: vi.fn(), prewarmRecognizer: vi.fn(async () => undefined), disposeRecognizer: vi.fn(),
  readerBusy: () => false, makeRecognizeRawFeed: () => vi.fn(), readCard: vi.fn(), readTapCard: vi.fn(), askAi: vi.fn(), recordFeedback: vi.fn(), peekCard: vi.fn(), readBoard: vi.fn(),
}));

import * as videoHub from "../src/components/remote/ui/video-hub";
import { saveCamera } from "../src/components/remote/ui/camera-choice";

const room = {
  slug: "practice", guildId: "g-1", mySeat: 0, createdBy: 16, solo: true, seatCount: 1, status: "active",
  state: { match: { bestOf: 1 } }, seats: [{ seat: 0, userId: 16, bot: false, displayName: "Solo" }],
} as unknown as RemoteRoom;

const webcam = (deviceId: string) => ({ kind: "videoinput", deviceId, label: `Webcam ${deviceId}`, groupId: "" }) as MediaDeviceInfo;
const stream = () => {
  const track = Object.assign(new EventTarget(), { readyState: "live", stop: vi.fn(() => { track.readyState = "ended"; }), getSettings: () => ({ deviceId: "usb" }) });
  return { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream;
};
const failure = (name: string) => Object.assign(new Error(name), { name });
let cameras: MediaDeviceInfo[] = [];
const getUserMedia = vi.fn<(constraints: MediaStreamConstraints) => Promise<MediaStream>>();
const media = Object.assign(new EventTarget(), { getUserMedia, enumerateDevices: async () => cameras });
const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });

let hub!: ReturnType<typeof videoHub.useVideoHub>;
function mount(table: RemoteRoom = room) {
  function Capture() { hub = videoHub.useVideoHub(); return null; }
  return render(<videoHub.VideoHubProvider room={table}><Capture /></videoHub.VideoHubProvider>);
}
const duel = { ...room, slug: "duel", solo: false, seatCount: 2, seats: [...room.seats, { seat: 1, userId: 2, bot: false, displayName: "Rival" }] } as unknown as RemoteRoom;
async function duelWithCamera() {
  cameras = [webcam("usb")];
  getUserMedia.mockImplementation(async () => stream());
  const view = mount(duel);
  await act(async () => { await hub.enableCamera(); });
  return { view, table: livekit.rooms.at(-1), camera: livekit.cameras.at(-1) };
}

beforeEach(() => {
  cameras = []; getUserMedia.mockReset(); localStorage.clear(); livekit.rooms.length = 0; livekit.cameras.length = 0;
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: media });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(String(url).includes("/livekit") ? { seat: 0, room: "remote-duel", url: "ws://local", token: "test" } : {})));
  vi.stubGlobal("RTCPeerConnection", class {});
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); Reflect.deleteProperty(navigator, "mediaDevices"); });

it("lists a webcam plugged in after the table opened, and turns off a camera that is unplugged", async () => {
  getUserMedia.mockRejectedValue(failure("NotFoundError"));
  const view = mount();
  await act(async () => { await hub.enableCamera(); });
  expect(hub.error).toBe("No webcam found. Plug in a webcam, then turn the camera on again.");
  expect(hub.cameraOn).toBe(false);

  cameras = [webcam("usb")];
  media.dispatchEvent(new Event("devicechange")); await flush();
  expect(hub.devices.map(device => device.deviceId)).toEqual(["usb"]);
  expect(hub.error).toBe("");

  const opened = stream();
  getUserMedia.mockResolvedValue(opened);
  await act(async () => { await hub.enableCamera(); });
  expect(hub.cameraOn).toBe(true);
  cameras = [];
  await act(async () => { opened.getVideoTracks()[0].dispatchEvent(new Event("ended")); });
  media.dispatchEvent(new Event("devicechange")); await flush();
  expect(hub.cameraOn).toBe(false);
  expect(hub.devices).toEqual([]);
  expect(hub.error).toMatch(/unplugged/);
  view.unmount();
});

it("opens another picture when the saved camera is gone and the field size is refused", async () => {
  saveCamera("old", 16);
  cameras = [webcam("usb")];
  getUserMedia.mockRejectedValueOnce(failure("NotFoundError")).mockRejectedValueOnce(failure("OverconstrainedError")).mockResolvedValue(stream());
  mount();
  await act(async () => { await hub.enableCamera(); });
  const asked = getUserMedia.mock.calls.map(([constraints]) => constraints.video);
  expect(asked).toEqual([
    expect.objectContaining({ deviceId: { exact: "old" } }),
    expect.objectContaining({ width: { ideal: 1920 } }),
    true,
  ]);
  expect(hub.cameraOn).toBe(true);
  expect(hub.error).toBe("");
  expect(hub.devices.map(device => device.deviceId)).toEqual(["usb"]);
});

it("offers Turn camera on after a duel webcam is unplugged, and recovers on replug without leaving the table", async () => {
  const { table, camera } = await duelWithCamera();
  expect(hub.cameraOn).toBe(true);
  expect(hub.sourceFor(0)).not.toBeNull();

  cameras = [];
  getUserMedia.mockRejectedValue(failure("NotFoundError"));
  // LocalParticipant on an ended track: restart it, and mute it when the restart fails.
  await act(async () => {
    camera.mediaStreamTrack.stop();
    await camera.restartTrack().catch(() => camera.mute());
  });
  await flush();
  expect(hub.connection).toBe("connected");
  expect(hub.cameraOn).toBe(false);
  expect(hub.sourceFor(0)).toBeNull();
  expect(hub.health(0).label).toBe("Camera off");
  expect(hub.error).toMatch(/unplugged/);
  expect(table.localParticipant.unpublishTrack).toHaveBeenCalledWith(camera);

  // Too early: still no webcam. The table video stays up.
  await act(async () => { await hub.enableCamera(); });
  expect(hub.error).toMatch(/No webcam found/);
  expect(hub.connection).toBe("connected");
  expect(hub.cameraOn).toBe(false);

  cameras = [webcam("usb")];
  media.dispatchEvent(new Event("devicechange")); await flush();
  getUserMedia.mockImplementation(async () => stream());
  await act(async () => { await hub.enableCamera(); });
  expect(hub.cameraOn).toBe(true);
  expect(hub.sourceFor(0)).not.toBeNull();
  expect(hub.error).toBe("");
  expect(table.localParticipant.publishTrack).toHaveBeenCalledTimes(2);
  expect(table.connects).toBe(1);
});

it("treats a muted, ended duel camera as off and starts the picked camera, but not while a camera switch is running", async () => {
  const { table, camera } = await duelWithCamera();
  // A camera switch stops the old capture before the new one opens: that is not a lost camera.
  let open!: (media: MediaStream) => void;
  getUserMedia.mockImplementationOnce(() => new Promise<MediaStream>(resolve => { open = resolve; }));
  let switching!: Promise<void>;
  await act(async () => { switching = hub.selectCamera("usb"); });
  await act(async () => { table.emit("TrackMuted"); });
  expect(hub.cameraOn).toBe(true);
  await act(async () => { open(stream()); await switching; });

  // No restart at all (for example, the permission was taken away): the SDK only mutes.
  await act(async () => { await camera.mute(); });
  expect(hub.cameraOn).toBe(false);
  expect(hub.captureLost).toBe(true);

  await act(async () => { await hub.selectCamera("usb"); });
  expect(hub.cameraOn).toBe(true);
  expect(hub.captureLost).toBe(false);
  expect(table.connects).toBe(1);
});
