// @vitest-environment jsdom
import React from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { RemoteRoom } from "@yugidraft/shared/remote";

// A solo practice table: the camera is local, with no table video.
vi.mock("swr", () => { const mutate = async () => undefined; return { default: () => ({ data: undefined, mutate }) }; });
vi.mock("@/lib/remote/camera-lock", () => ({ optimizeRecognitionCapture: vi.fn(async () => undefined), releaseCameraLock: vi.fn(async () => undefined) }));
vi.mock("@/lib/remote/use-camera-lock", () => ({ useCameraLock: () => undefined }));
vi.mock("@/lib/remote/video", () => ({ RemoteVideo: class {} }));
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
  const track = Object.assign(new EventTarget(), { readyState: "live", stop: vi.fn(), getSettings: () => ({ deviceId: "usb" }) });
  return { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream;
};
const failure = (name: string) => Object.assign(new Error(name), { name });
let cameras: MediaDeviceInfo[] = [];
const getUserMedia = vi.fn<(constraints: MediaStreamConstraints) => Promise<MediaStream>>();
const media = Object.assign(new EventTarget(), { getUserMedia, enumerateDevices: async () => cameras });
const flush = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });

let hub!: ReturnType<typeof videoHub.useVideoHub>;
function mount() {
  function Capture() { hub = videoHub.useVideoHub(); return null; }
  return render(<videoHub.VideoHubProvider room={room}><Capture /></videoHub.VideoHubProvider>);
}

beforeEach(() => {
  cameras = []; getUserMedia.mockReset(); localStorage.clear();
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: media });
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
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
