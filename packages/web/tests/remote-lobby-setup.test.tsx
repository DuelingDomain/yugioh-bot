// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createFieldCalibration, type MatFitResult } from "@yugidraft/vision";
const mocks = vi.hoisted(() => ({ fit: vi.fn(), detect: vi.fn() }));
vi.mock("@yugidraft/vision", async original => ({ ...await original<typeof import("@yugidraft/vision")>(), fitToMat: mocks.fit }));
vi.mock("swr", () => ({ default: () => ({ data: undefined, mutate: vi.fn() }) }));
vi.mock("../src/components/duel/fonts", () => ({ duelFontClasses: "" }));
vi.mock("../src/components/remote/ui/video-hub", () => ({ useVideoHub: () => ({ manual: () => false, phones: [], sourceFor: () => null, rosterReady: true, health: () => ({ label: "" }) }) }));
vi.mock("../src/components/remote/ui/recognizer", () => ({ cardReaderInstalled: async () => true, detectCards: mocks.detect, prewarmRecognizer: vi.fn(async () => undefined) }));
vi.mock("../src/components/remote/ui/recognition-setting", () => ({ RecognitionSetting: () => null }));
import LobbyCameraPreview from "../src/components/remote/ui/lobby-camera-preview";
import { markDuelcamSetupCompleted, readDuelcamSetup } from "../src/lib/remote/duelcam-setup";
import { saveCamera } from "../src/components/remote/ui/camera-choice";
import { loadFieldCalibrationRecord, saveFieldCalibration } from "../src/lib/remote/use-field-watcher";

const corners = [{ x: .1, y: .2 }, { x: .8, y: .2 }, { x: .8, y: .7 }, { x: .1, y: .7 }] as NonNullable<MatFitResult["corners"]>;
const found = { corners, orientation: { playerSide: "top", mirrored: false }, mirror: false, confidence: "high", reason: "", flags: { colWindowAmbiguous: false, sideByPrior: false, zonesFound: 9, reason: "" }, metrics: {} } as unknown as MatFitResult;
const missed = { ...found, corners: null, confidence: "low", reason: "too-few-zones" } as MatFitResult;
const room = { slug: "t", guildId: "g", mySeat: 0, solo: true, status: "lobby", format: { id: "normal" }, state: { deckChecks: { format: { id: "normal" } } }, seats: [{ seat: 0, userId: 7, displayName: "Me" }] } as any;
const size = { width: 1280, height: 720 };
const asked = vi.fn();
beforeEach(() => {
  localStorage.clear(); sessionStorage.clear(); mocks.detect.mockResolvedValue({ status: "ready", cards: [] });
  localStorage.setItem("dd-zone-overlay:v2:7:own", "1"); // The zone tools show only while the overlay is on.
  const track = { label: "Desk cam", kind: "video", readyState: "live", getSettings: () => ({ deviceId: "cam-a", ...size }), getCapabilities: () => ({}), getConstraints: () => ({}), applyConstraints: async () => undefined, addEventListener: vi.fn(), removeEventListener: vi.fn(), stop: vi.fn() };
  const media = { getVideoTracks: () => [track], getTracks: () => [track] };
  asked.mockResolvedValue(media);
  vi.stubGlobal("navigator", { ...navigator, userAgent: navigator.userAgent, permissions: { query: async () => ({ state: "granted" }) },
    mediaDevices: { getUserMedia: asked, enumerateDevices: async () => [{ kind: "videoinput", deviceId: "cam-a", label: "Desk cam" }], addEventListener: vi.fn(), removeEventListener: vi.fn() } });
  vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ ...size, close: vi.fn() })));
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLVideoElement.prototype, "videoWidth", "get").mockReturnValue(size.width); vi.spyOn(HTMLVideoElement.prototype, "videoHeight", "get").mockReturnValue(size.height);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn(), translate: vi.fn(), rotate: vi.fn() } as any);
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:,x");
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); mocks.fit.mockReset(); asked.mockReset(); });
const open = () => { const setup = vi.fn(); render(<LobbyCameraPreview room={room} mode="webcam" onModeChange={() => {}} onSetup={setup} />); return setup; };

it("detects the zones on the live picture, and one click confirms them and finishes the setup", async () => {
  mocks.fit.mockResolvedValue(found); const setup = open();
  fireEvent.click(await screen.findByTestId("zones-nudge-detect"));
  fireEvent.click(await screen.findByTestId("zones-nudge-confirm"));
  expect(screen.getByTestId("zones-nudge")).toHaveAttribute("data-state", "saved");
  expect(loadFieldCalibrationRecord("g:7:0", "cam-a", "Desk cam", size)).toMatchObject({ placed: true, calibration: { corners } });
  expect(readDuelcamSetup(7)).toMatchObject({ duelcamSetupCompleted: true, playsWithoutZones: false, camera: { deviceId: "cam-a" } });
  expect(setup.mock.lastCall![0]).toMatchObject({ camera: true, cardCheck: false });
});

it("proposes a grid to adjust when no zones are found, and lets the player go on without zones", async () => {
  mocks.fit.mockResolvedValue(missed); open();
  fireEvent.click(await screen.findByTestId("zones-nudge-detect"));
  await screen.findByTestId("zones-nudge-adjust", {}, { timeout: 4000 });
  expect(mocks.fit.mock.calls.map(call => call[1].zoom)).toEqual([1, .7, .5]);
  expect(screen.getByTestId("lobby-cam-grid")).toHaveAttribute("data-guess", "true");
  fireEvent.click(screen.getByTestId("zones-nudge-adjust"));
  expect(screen.getByRole("dialog", { name: "Calibrate field zones" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Cancel calibration" }));
  fireEvent.click(screen.getByTestId("zones-nudge-skip"));
  // Turning the overlay off hides the grid and the zone tools.
  fireEvent.click(screen.getByTestId("lobby-zones-toggle"));
  expect(screen.queryByTestId("lobby-cam-grid")).toBeNull();
  expect(screen.queryByTestId("zones-nudge")).toBeNull();
  expect(loadFieldCalibrationRecord("g:7:0", "cam-a", "Desk cam", size).placed).toBe(false);
  expect(readDuelcamSetup(7)).toMatchObject({ duelcamSetupCompleted: true, playsWithoutZones: true });
});

it("gives a returning player the camera, zones and finished steps, and turns only the view", async () => {
  const grid = createFieldCalibration(corners, { playerSide: "top", mirrored: false });
  saveCamera("cam-a", 7, "Desk cam"); saveFieldCalibration("old:7:1", grid, "cam-a", { label: "Desk cam", placed: true, captureSize: size }); markDuelcamSetupCompleted(7);
  const setup = open();
  await waitFor(() => expect(setup.mock.lastCall![0]).toMatchObject({ camera: true, cardCheck: true, remembered: true }));
  expect(asked.mock.calls[0][0].video.deviceId).toEqual({ exact: "cam-a" });
  expect(screen.getByTestId("zones-nudge")).toHaveAttribute("data-state", "saved");
  fireEvent.click(screen.getByTestId("rotate-feed"));
  expect(screen.getByTestId("lobby-cam-video").style.transform).toBe("rotate(180deg)");
  expect(screen.getByTestId("rotate-feed")).toHaveAttribute("aria-pressed", "true");
  expect(screen.queryByTestId("lobby-zones-view")).toBeNull();
  expect(loadFieldCalibrationRecord("g:7:0", "cam-a", "Desk cam", size).calibration!.corners).toEqual(grid.corners);
  // The editor works on the turned picture and saves in the camera's own picture.
  fireEvent.click(screen.getByTestId("zones-nudge-adjust")); fireEvent.click(screen.getByRole("button", { name: "Save calibration" }));
  const kept = loadFieldCalibrationRecord("g:7:0", "cam-a", "Desk cam", size).calibration!;
  kept.corners.forEach((p, i) => { expect(p.x).toBeCloseTo(grid.corners[i].x); expect(p.y).toBeCloseTo(grid.corners[i].y); });
  expect(kept.orientation).toEqual(grid.orientation);
});
