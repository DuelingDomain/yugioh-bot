// @vitest-environment jsdom
import React from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const media = vi.hoisted(() => ({ options: undefined as unknown, state: "connected", events: {} as Record<string, () => void> }));
vi.mock("livekit-client", () => ({
  Room: class {
    remoteParticipants = new Map();
    constructor(options: unknown) { media.options = options; }
    get state() { return media.state; }
    on(event: string, handler: () => void) { media.events[event] = handler; return this; }
    async connect() { media.state = "connected"; }
    async disconnect() { media.state = "disconnected"; }
    localParticipant = { publishTrack: async () => undefined, unpublishTrack: async () => undefined, getTrackPublication: () => undefined, publishData: async () => undefined };
  },
  LocalVideoTrack: class { constructor(public mediaStreamTrack: MediaStreamTrack) {} stop() { this.mediaStreamTrack.stop(); } },
  RoomEvent: new Proxy({}, { get: (_, key) => String(key) }), ConnectionState: { Connected: "connected", Disconnected: "disconnected" }, Track: { Source: { Camera: "camera" } },
  VideoPreset: class {}, VideoQuality: { LOW: 0, MEDIUM: 1, HIGH: 2 },
}));
vi.mock("@/lib/remote/keep-alive", () => ({ holdWebLock: () => () => undefined, workerInterval: () => () => undefined }));

import { PhoneCamera } from "../src/lib/remote/phone-capture";
import { PhoneCameraPage } from "../src/components/remote/phone/camera-page";

let track: { contentHint: string; readyState: string; muted: boolean; getSettings: () => object; stop: ReturnType<typeof vi.fn> };
const getUserMedia = vi.fn();
const requests: { url: string; body: Record<string, unknown> }[] = [];
let answer: (url: string, body: Record<string, unknown>) => Response;
const credentials = (device: string) => Response.json({ url: "ws://local", token: "t", device, userId: 1, seat: 0, guildId: "g", id: "p" });

beforeEach(() => {
  media.state = "connected"; requests.length = 0;
  track = { contentHint: "", readyState: "live", muted: false, getSettings: () => ({ width: 1920, height: 1080 }), stop: vi.fn() };
  getUserMedia.mockReset().mockResolvedValue({ getVideoTracks: () => [track], getTracks: () => [track] });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia, enumerateDevices: async () => [] } });
  vi.stubGlobal("WebSocket", class { close() {} send() {} });
  vi.stubGlobal("createImageBitmap", async () => ({ close() {} }));
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    requests.push({ url, body });
    return answer(url, body);
  }));
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); sessionStorage.clear(); location.hash = ""; });

it("reads the link from the fragment and says who sees the video and that it is recorded, before Start", async () => {
  history.replaceState(null, "", "/duels/remote/mat/cam#pair=abc");
  answer = () => Response.json({ table: "mat", seat: 0, name: "Yugi", kind: "phone", trusted: false, recorded: true });
  render(<PhoneCameraPage slug="mat" />);
  await waitFor(() => expect(screen.getByTestId("phone-link-start")).toHaveTextContent("Start camera for Yugi's seat at table mat"));
  expect(requests[0].body).toEqual({ preview: "abc" });
  expect(screen.getByTestId("phone-recording-notice")).toHaveTextContent("This game is recorded, with this video.");
  expect(screen.getByTestId("phone-notice")).toHaveTextContent("Players and spectators at this table see this video.");
  expect(getUserMedia).not.toHaveBeenCalled();
});

it("keeps the camera when the table ends, moves to the next table with no new link, and stops when refused", async () => {
  let ended = false, refused = false;
  answer = (url, body) => {
    if (body.preview) return Response.json({ table: "next", seat: 0, name: "Yugi", kind: "phone", trusted: false, recorded: false });
    if (body.follow) return refused ? Response.json({ error: "Removed" }, { status: 401 }) : Response.json({ state: "pair", slug: "next", token: "t2" });
    if (body.device && ended) return Response.json({ error: "Pairing expired" }, { status: 401 });
    return credentials(url.includes("/next/") ? "device-next" : "device-old");
  };
  const camera = new PhoneCamera("old");
  await camera.connect("pair", undefined, true);
  // The server takes the phone out of the room at table end; LiveKit must not stop the camera for that.
  expect(media.options).toMatchObject({ stopLocalTrackOnUnpublish: false });

  ended = true; media.state = "disconnected"; window.dispatchEvent(new Event("online"));
  await waitFor(() => expect(camera.getSnapshot().slug).toBe("next"));
  await waitFor(() => expect(camera.getSnapshot().waiting).toBe(false));
  expect(requests.find(request => request.body.follow)).toEqual({ url: "/api/remote/old/phone/connect", body: { follow: "device-old" } });
  expect(camera.getSnapshot().recorded).toBe(false);
  expect(sessionStorage.getItem("remote-phone:next")).toBe("device-next");
  expect(sessionStorage.getItem("remote-phone:old")).toBeNull();
  expect(getUserMedia).toHaveBeenCalledTimes(1);
  expect(track.stop).not.toHaveBeenCalled();

  refused = true; media.state = "disconnected"; window.dispatchEvent(new Event("online"));
  await waitFor(() => expect(camera.getSnapshot().ended).toBe("removed"));
  expect(track.stop).toHaveBeenCalled();
  expect(sessionStorage.getItem("remote-phone:next")).toBeNull();
  camera.dispose();
});

it("starts the camera again when a lock left it muted", async () => {
  answer = () => credentials("device");
  const camera = new PhoneCamera("mat");
  await camera.connect("pair");
  track.muted = true;
  document.dispatchEvent(new Event("visibilitychange"));
  await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2), { timeout: 4000 });
  camera.dispose();
});
