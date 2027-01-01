// @vitest-environment jsdom
import React from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const camera = vi.hoisted(() => ({ made: 0, dispose: vi.fn(), switchTable: vi.fn() }));
const api = vi.hoisted(() => ({ readDevice: vi.fn(() => null as object | null), followPair: vi.fn(), claimDevice: vi.fn() }));
vi.mock("@/lib/remote/phone-capture", async original => {
  const real = await original<typeof import("../src/lib/remote/phone-capture")>();
  const stream = { getVideoTracks: () => [{ readyState: "live" }] } as unknown as MediaStream;
  const state = { ...real.initialPhoneState, connection: "connected", stream };
  class PhoneCamera {
    constructor(private slug: string) { camera.made++; }
    subscribe = () => () => undefined; getSnapshot = () => state; dispose = camera.dispose; setCamera = vi.fn();
    connect = async () => { sessionStorage.setItem(`remote-phone:${this.slug}`, `device-${this.slug}`); };
    switchTable = async (next: string, pair: string) => { camera.switchTable(next, pair); sessionStorage.setItem(`remote-phone:${next}`, `device-${next}`); return true; };
  }
  return { ...real, PhoneCamera };
});
vi.mock("@/lib/remote/camera-device-client", () => ({
  ...api, forgetDevice: vi.fn(), readCameraId: () => "", rememberDevice: vi.fn(), saveCameraId: vi.fn(), startDevice: vi.fn(), stopPair: vi.fn(),
  previewLink: async () => ({ table: "voice", seat: 0, name: "Yugi", kind: "desktop", trusted: true }),
}));
vi.mock("@/lib/remote/keep-alive", () => ({ holdWebLock: () => () => undefined, workerInterval: (work: () => void) => { const timer = setInterval(work, 20); return () => clearInterval(timer); } }));

import { DesktopCameraPage } from "../src/components/remote/desktop-camera/desktop-camera-page";

afterEach(() => { cleanup(); sessionStorage.clear(); vi.restoreAllMocks(); });

it("moves a live camera to the next table without Remember this PC, and keeps the same camera session", async () => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  history.replaceState(null, "", "/duels/remote/voice/cam#pair=link");
  api.followPair.mockImplementation(async (token: string) => token === "device-voice" ? { state: "pair", slug: "solo", token: "next-link", expiresAt: Date.now() + 60_000 } : { state: "connected", slug: "solo" });
  render(<DesktopCameraPage slug="voice" />);
  await waitFor(() => expect(camera.switchTable).toHaveBeenCalledWith("solo", "next-link"));
  // The next poll asks with the new table's token.
  await waitFor(() => expect(api.followPair).toHaveBeenCalledWith("device-solo", expect.any(AbortSignal)));
  expect(location.pathname).toBe("/duels/remote/solo/cam");
  expect(sessionStorage.getItem("dd-cam-mode:solo")).toBe("desktop");
  expect(camera.switchTable).toHaveBeenCalledOnce();
  expect(camera.made).toBe(1);
  expect(camera.dispose).not.toHaveBeenCalled();
  expect(api.claimDevice).not.toHaveBeenCalled();
  // A refused follow is not a forgotten PC: the camera page stays as it is.
  api.followPair.mockRejectedValue(Object.assign(new Error("expired"), { status: 401 }));
  const calls = api.followPair.mock.calls.length;
  await waitFor(() => expect(api.followPair.mock.calls.length).toBeGreaterThan(calls + 1));
  expect(screen.getByTestId("desktop-camera-page")).toHaveAttribute("data-state", "connected");
  expect(screen.queryByTestId("desktop-camera-note")).toBeNull();
});

it("aborts a remembered PC claim on unmount and ignores a late pair even if the request resolves", async () => {
  history.replaceState(null, "", "/duels/remote/voice/cam");
  api.readDevice.mockReturnValueOnce({ credential: "remembered" });
  let answer!: (claim: object) => void;
  api.claimDevice.mockReturnValueOnce(new Promise(resolve => { answer = resolve; }));
  const before = camera.made;
  const page = render(<DesktopCameraPage slug="voice" />);
  await waitFor(() => expect(api.claimDevice).toHaveBeenCalledOnce());
  const signal = api.claimDevice.mock.calls[0][2];
  page.unmount();
  expect(signal.aborted).toBe(true);
  await act(async () => answer({ state: "pair", slug: "solo", token: "late" }));
  expect(camera.made).toBe(before);
  expect(location.pathname).toBe("/duels/remote/voice/cam");
});
