// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DUELCAM_THEME_ATTR, rememberCameraTheme } from "../src/lib/remote/duelcam-theme";

const camera = vi.hoisted(() => ({ made: 0, dispose: vi.fn(), switchTable: vi.fn() }));
const api = vi.hoisted(() => ({ readDevice: vi.fn(() => null as object | null), followPair: vi.fn(), claimDevice: vi.fn(),
  previewLink: vi.fn(async (_slug: string, _pair: string, _signal: AbortSignal) => ({ table: "voice", seat: 0, name: "Yugi", kind: "desktop", trusted: true, duelcamThemes: true })) }));
vi.mock("@/lib/remote/phone-capture", async original => {
  const real = await original<typeof import("../src/lib/remote/phone-capture")>();
  const stream = { getVideoTracks: () => [{ readyState: "live" }] } as unknown as MediaStream;
  const state = { ...real.initialPhoneState, connection: "connected", stream };
  class PhoneCamera {
    constructor(private slug: string) { camera.made++; }
    get activePair() { return { slug: this.slug, token: `device-${this.slug}` }; }
    subscribe = () => () => undefined; getSnapshot = () => state; dispose = camera.dispose; setCamera = vi.fn();
    connect = async () => { sessionStorage.setItem(`remote-phone:${this.slug}`, `device-${this.slug}`); };
    switchTable = async (next: string, pair: string, moved: () => void) => { camera.switchTable(next, pair); this.slug = next; moved(); sessionStorage.setItem(`remote-phone:${next}`, `device-${next}`); return true; };
  }
  return { ...real, PhoneCamera };
});
vi.mock("@/lib/remote/camera-device-client", async original => ({
  ...await original<typeof import("../src/lib/remote/camera-device-client")>(), ...api,
}));
vi.mock("@/lib/remote/keep-alive", () => ({ holdWebLock: () => () => undefined, workerInterval: (work: () => void) => { const timer = setInterval(work, 20); return () => clearInterval(timer); } }));

import { DesktopCameraPage } from "../src/components/remote/desktop-camera/desktop-camera-page";

beforeEach(() => { vi.stubGlobal("fetch", vi.fn(async () => Response.json({}))); });
afterEach(() => { cleanup(); sessionStorage.clear(); api.previewLink.mockReset(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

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
  // An earlier camera that is not confirmed off shows until a later answer for this table no longer says so.
  api.followPair.mockResolvedValue({ state: "connected", slug: "solo", earlierCamera: "unconfirmed" });
  expect(await screen.findByTestId("earlier-camera-unconfirmed")).toHaveTextContent("The camera is not confirmed off yet.");
  api.followPair.mockResolvedValue({ state: "connected", slug: "solo" });
  await waitFor(() => expect(screen.queryByTestId("earlier-camera-unconfirmed")).toBeNull());
  // A refused follow is not a forgotten PC: the camera page stays as it is.
  api.followPair.mockRejectedValue(Object.assign(new Error("expired"), { status: 401 }));
  const calls = api.followPair.mock.calls.length;
  await waitFor(() => expect(api.followPair.mock.calls.length).toBeGreaterThan(calls + 1));
  expect(screen.getByTestId("desktop-camera-page")).toHaveAttribute("data-state", "connected");
  expect(screen.queryByTestId("desktop-camera-note")).toBeNull();
  // A confirmed Stop covers the earlier camera too.
  api.followPair.mockResolvedValue({ state: "connected", slug: "solo", earlierCamera: "unconfirmed" });
  await screen.findByTestId("earlier-camera-unconfirmed");
  fireEvent.click(screen.getByTestId("desktop-camera-stop"));
  await waitFor(() => expect(screen.queryByTestId("earlier-camera-unconfirmed")).toBeNull());
  expect(screen.getByTestId("desktop-camera-page")).toHaveAttribute("data-state", "stopped");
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

it("restores an unused link, its theme and Start on Back, then keeps the live camera while the tab is hidden", async () => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  history.replaceState(null, "", "/duels/remote/voice/cam#pair=link&theme=reef");
  rememberCameraTheme();
  api.previewLink.mockResolvedValue({ table: "voice", seat: 0, name: "Yugi", kind: "desktop", trusted: false, duelcamThemes: true });
  const preview = render(<DesktopCameraPage slug="voice" />);
  await screen.findByTestId("desktop-camera-confirm");
  expect(location.hash).toBe("");
  preview.unmount();
  render(<DesktopCameraPage slug="voice" />);
  await screen.findByTestId("desktop-camera-confirm");
  const first = api.previewLink.mock.calls.at(-1)![2];
  expect(document.documentElement.getAttribute(DUELCAM_THEME_ATTR)).toBe("reef");
  act(() => { window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true })); });
  expect(first.aborted).toBe(true);
  expect(document.documentElement.hasAttribute(DUELCAM_THEME_ATTR)).toBe(false);
  act(() => { window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })); });
  const start = await screen.findByTestId("desktop-camera-confirm");
  expect(document.documentElement.getAttribute(DUELCAM_THEME_ATTR)).toBe("reef");
  fireEvent.click(start);
  expect(sessionStorage.getItem("dd-cam-preview:voice")).toBeNull();
  expect(api.previewLink).toHaveBeenLastCalledWith("voice", "link", expect.objectContaining({ aborted: false }));
  expect(screen.getByTestId("desktop-camera-stop")).toBeInTheDocument();
  expect(document.documentElement.hasAttribute(DUELCAM_THEME_ATTR)).toBe(false);
  const before = camera.made;
  camera.dispose.mockClear();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  fireEvent(document, new Event("visibilitychange"));
  hidden.mockReturnValue(false);
  fireEvent(document, new Event("visibilitychange"));
  expect(camera.dispose).not.toHaveBeenCalled();
  expect(camera.made).toBe(before);
  expect(screen.getByTestId("desktop-camera-stop")).toBeInTheDocument();
});

it("disposes before the Stop request and stays stopped with a visible warning when it times out", async () => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  history.replaceState(null, "", "/duels/remote/voice/cam");
  sessionStorage.setItem("remote-phone:voice", "device-voice");
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  const stop = vi.fn();
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (url !== "/api/remote/camera-device") return Response.json({});
    stop(JSON.parse(String(init?.body)), init?.signal);
    return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
  });
  camera.dispose.mockClear();
  render(<DesktopCameraPage slug="voice" />);
  fireEvent.click(await screen.findByTestId("desktop-camera-stop"));
  expect(camera.dispose).toHaveBeenCalledBefore(stop);
  expect(stop).toHaveBeenCalledWith({ action: "stop", device: "device-voice" }, deadline.signal);
  expect(timeout).toHaveBeenCalledWith(5000);
  expect(sessionStorage.getItem("remote-phone:voice")).toBeNull();
  expect(sessionStorage.getItem("dd-cam-stopped:voice")).toBe("1");
  expect(screen.getByTestId("desktop-camera-page")).toHaveAttribute("data-state", "stopped");
  await act(async () => deadline.abort());
  expect(screen.getByTestId("desktop-camera-note")).toHaveTextContent("Could not confirm Stop");
  expect(screen.getByTestId("desktop-camera-page")).toHaveAttribute("data-state", "stopped");
});
