// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { createFieldCalibration, fieldMatPoint, type PlayerSide } from "@yugidraft/vision";
import { duelcamSetupKey, markDuelcamSetupCompleted, readDuelcamSetup, resetDuelcamSetup, updateDuelcamSetup, useDuelcamSetup } from "../src/lib/remote/duelcam-setup";
import { turnCalibration, useFeedRotation } from "../src/lib/remote/feed-rotation";
import { fieldCalibrationKey, loadFieldCalibrationRecord, saveFieldCalibration } from "../src/lib/remote/use-field-watcher";
import { readSavedCamera, saveCamera, savedCameraIfPresent } from "../src/components/remote/ui/camera-choice";

const grid = (x = .1, playerSide: PlayerSide = "top") => createFieldCalibration([{ x, y: .2 }, { x: .8, y: .2 }, { x: .85, y: .8 }, { x, y: .82 }], { playerSide, mirrored: false });
const wide = { width: 1280, height: 720 }, square = { width: 960, height: 720 };
const devices = (...list: [id: string, label: string][]) => vi.stubGlobal("navigator", { ...navigator, mediaDevices: { enumerateDevices: async () => list.map(([deviceId, label]) => ({ kind: "videoinput", deviceId, label })) } });
beforeEach(() => localStorage.clear());
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it("keeps one player's whole setup and gives nothing to another player", () => {
  saveCamera("cam-a", 7, "Desk cam");
  updateDuelcamSetup(7, { autoDetect: true });
  renderHook(() => useFeedRotation(7, "cam-a", "Desk cam")).result.current.toggle();
  saveFieldCalibration("guild:7:0", grid(), "cam-a", { label: "Desk cam", placed: true, captureSize: wide });
  markDuelcamSetupCompleted(7);
  const setup = readDuelcamSetup(7);
  expect(setup).toMatchObject({ camera: { deviceId: "cam-a", label: "Desk cam" }, autoDetect: true, playsWithoutZones: false, duelcamSetupCompleted: true });
  expect(setup.cameras["cam-a"].rotated180).toBe(true);
  expect(setup.cameras["cam-a"].zones[0].aspect).toBeCloseTo(16 / 9);
  expect(readDuelcamSetup(7)).toBe(setup);
  expect(readDuelcamSetup(8)).toMatchObject({ camera: null, cameras: {}, autoDetect: false, duelcamSetupCompleted: false });
});

it("brings the zones back at another table and server, one set per picture shape", () => {
  saveFieldCalibration("guild:7:0", grid(.1), "cam-a", { label: "Desk cam", placed: true, captureSize: wide });
  saveFieldCalibration("guild:7:0", grid(.2), "cam-a", { label: "Desk cam", placed: true, captureSize: square });
  const load = (size: typeof wide, camera = "cam-a", seat = "other:7:2") => loadFieldCalibrationRecord(seat, camera, "Desk cam", size);
  expect(load(wide)).toMatchObject({ placed: true, aspectChanged: false }); expect(load(wide).calibration!.corners[0].x).toBeCloseTo(.1);
  expect(load(square)).toMatchObject({ placed: true, aspectChanged: false }); expect(load(square).calibration!.corners[0].x).toBeCloseTo(.2);
  // The browser gave the same webcam a new id.
  expect(load(wide, "cam-new").placed).toBe(true);
  // A shape that was never set up asks for a check, and moving the grid there does not confirm it.
  expect(load({ width: 720, height: 1280 }).aspectChanged).toBe(true);
  expect(load(wide, "cam-a", "guild:8:0").calibration).toBeUndefined();
  // Turning a saved side later keeps the zones placed.
  saveFieldCalibration("other:7:2", grid(.1, "bottom"), "cam-a", { label: "Desk cam", captureSize: wide });
  expect(loadFieldCalibrationRecord("guild:7:0", "cam-a", "Desk cam", wide)).toMatchObject({ placed: true, calibration: { orientation: { playerSide: "bottom" } } });
});

it("still reads the camera, zones and detection mode saved before", () => {
  localStorage.setItem("dd-remote-camera:v1", "old-cam");
  localStorage.setItem("dd-remote-tap-offer:v1:7", "keep");
  localStorage.setItem(fieldCalibrationKey("guild:7:0", "old-cam"), JSON.stringify({ calibration: grid(.15), placed: true, cameraId: "old-cam", captureSize: wide }));
  expect(readDuelcamSetup(7)).toMatchObject({ camera: { deviceId: "old-cam" }, autoDetect: true, duelcamSetupCompleted: false });
  expect(loadFieldCalibrationRecord("guild:7:1", "old-cam", undefined, wide)).toMatchObject({ placed: true });
  // A cleared choice does not fall back to the old key.
  saveCamera("", 7); expect(readSavedCamera(7)).toBe("");
});

it("shows the setup again after a reset, with every setting kept", () => {
  saveCamera("cam-a", 7, "Desk cam"); updateDuelcamSetup(7, { autoDetect: true }); markDuelcamSetupCompleted(7, { withoutZones: true });
  const { result } = renderHook(() => useDuelcamSetup(7));
  expect(result.current.setup).toMatchObject({ duelcamSetupCompleted: true, playsWithoutZones: true });
  act(() => result.current.reset());
  expect(result.current.setup).toMatchObject({ camera: { deviceId: "cam-a" }, autoDetect: true, playsWithoutZones: false, duelcamSetupCompleted: false });
  act(() => result.current.complete()); expect(result.current.setup.duelcamSetupCompleted).toBe(true);
  act(() => { localStorage.setItem(duelcamSetupKey(7), "{broken"); window.dispatchEvent(new StorageEvent("storage", { key: duelcamSetupKey(7) })); });
  expect(result.current.setup.duelcamSetupCompleted).toBe(false);
  // Storage blocked: the choice holds on this page.
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
  resetDuelcamSetup(9); markDuelcamSetupCompleted(9); expect(readDuelcamSetup(9).duelcamSetupCompleted).toBe(true);
});

it("finds the saved webcam by its name after its id changed", async () => {
  saveCamera("cam-a", 7, "Desk cam");
  devices(["x", "Other"], ["cam-b", "Desk cam"]); expect(await savedCameraIfPresent(7)).toBe("cam-b");
  devices(["x", "Other"]); expect(await savedCameraIfPresent(7)).toBeUndefined();
});

it.each(["top", "bottom", "left", "right"] as const)("turns a %s-side grid with the picture and back, so every zone stays on its card", side => {
  for (const mirrored of [false, true]) {
    const saved = createFieldCalibration(grid().corners, { playerSide: side, mirrored }), turned = turnCalibration(saved);
    for (const at of [{ x: .1, y: .1 }, { x: .9, y: .1 }, { x: .4, y: .8 }]) {
      const real = fieldMatPoint(at, saved), shown = fieldMatPoint(at, turned);
      expect(shown.x).toBeCloseTo(1 - real.x); expect(shown.y).toBeCloseTo(1 - real.y);
    }
    expect(turnCalibration(turned).corners).toEqual(saved.corners.map(p => ({ x: expect.closeTo(p.x), y: expect.closeTo(p.y) })));
    expect(turnCalibration(turned).orientation).toEqual(saved.orientation);
  }
});

it("turns a legacy calibration with missing orientation deterministically without half-flipping", () => {
  const legacy = createFieldCalibration(grid().corners);
  expect(legacy.orientation).toBeUndefined();
  const turned = turnCalibration(legacy);
  expect(turned.orientation).toEqual({ playerSide: "top", mirrored: false });
  for (const at of [{ x: .1, y: .1 }, { x: .9, y: .1 }, { x: .4, y: .8 }]) {
    const real = fieldMatPoint(at, legacy), shown = fieldMatPoint(at, turned);
    expect(shown.x).toBeCloseTo(1 - real.x);
    expect(shown.y).toBeCloseTo(1 - real.y);
  }
  const roundTrip = turnCalibration(turned);
  for (const at of [{ x: .1, y: .1 }, { x: .4, y: .8 }]) {
    const real = fieldMatPoint(at, legacy), back = fieldMatPoint(at, roundTrip);
    expect(back.x).toBeCloseTo(real.x);
    expect(back.y).toBeCloseTo(real.y);
  }
});
