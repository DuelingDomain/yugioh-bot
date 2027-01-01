// @vitest-environment jsdom
import React from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const hub = vi.hoisted(() => ({ phones: [] as { seat: number; paired: boolean; kind: "phone" | "desktop" }[], trackedCalibration: undefined as unknown }));
vi.mock("../src/components/remote/ui/video-hub", () => ({ useVideoHub: () => hub }));

import { createFieldCalibration } from "@yugidraft/vision";
import { ZoneGridOverlay } from "../src/components/remote/ui/zone-grid";
import { clearZoneGrid, publishZoneGrid } from "../src/lib/remote/zone-grid";
import { setActivityRuntime } from "../src/lib/activity/runtime";
import { publishOwnMat } from "../src/lib/remote/auto-piles";
import { resetMatOverlayPrefsForTest, setMatOverlayOwner, setMatOverlaySkin } from "../src/lib/remote/mat-overlay-skins";

afterEach(() => { cleanup(); setActivityRuntime(null); act(clearZoneGrid); });
const box = { left: 0, top: 0, width: 640, height: 360 };

it("keeps my zone grid off when it is turned off, also while the zones need calibration", () => {
  publishZoneGrid({ ownSeat: 0, format: "normal", tracks: [] });
  const view = render(<ZoneGridOverlay seat={0} box={box} visible={false} />);
  expect(screen.queryByTestId("zone-grid")).toBeNull();
  view.rerender(<ZoneGridOverlay seat={0} box={box} />);
  expect(screen.getByTestId("zone-grid")).toHaveAttribute("data-calibrated", "false");
});

it("draws a desktop companion seat like a webcam (camera faces the player), not like a phone", () => {
  // No saved side: the grid is turned by the guess for the camera kind.
  const calibration = createFieldCalibration([{ x: 0, y: 0 }, { x: 1, y: 1 }]);
  hub.trackedCalibration = () => calibration;
  const mainZone = (kind?: "phone" | "desktop") => {
    hub.phones = kind ? [{ seat: 1, paired: true, kind }] : [];
    const view = render(<ZoneGridOverlay seat={1} box={box} />);
    const points = view.container.querySelector('polygon[data-zone="M1"]')!.getAttribute("points");
    view.unmount();
    return points;
  };
  expect(mainZone("desktop")).toBe(mainZone());
  expect(mainZone("desktop")).not.toBe(mainZone("phone"));
});

it("rotates zone polygons 180 degrees while keeping zone text labels upright", () => {
  const calibration = createFieldCalibration([{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.9 }], { playerSide: "bottom", mirrored: false });
  publishZoneGrid({ ownSeat: 0, format: "normal", calibration, placed: true, tracks: [] });
  const raw = render(<ZoneGridOverlay seat={0} box={box} rotated={false} />);
  const rawM1 = raw.container.querySelector('polygon[data-zone="M1"]')!.getAttribute("points")!;
  const rawLabel = Array.from(raw.container.querySelectorAll("span")).find(el => el.textContent === "M1")!;
  const rawLeft = parseFloat(rawLabel.style.left);
  const rawTop = parseFloat(rawLabel.style.top);
  raw.unmount();

  const rot = render(<ZoneGridOverlay seat={0} box={box} rotated={true} />);
  const rotM1 = rot.container.querySelector('polygon[data-zone="M1"]')!.getAttribute("points")!;
  const rotLabel = Array.from(rot.container.querySelectorAll("span")).find(el => el.textContent === "M1")!;
  const rotLeft = parseFloat(rotLabel.style.left);
  const rotTop = parseFloat(rotLabel.style.top);

  expect(rotM1).not.toBe(rawM1);
  expect(rotLeft).toBeCloseTo(100 - rawLeft, 1);
  expect(rotTop).toBeCloseTo(100 - rawTop, 1);
  // Labels sit in unrotated HTML so text stays upright and readable.
  expect(rotLabel.style.transform).toBe("");
});

it("draws the owner's chosen style in website Tap mode, and dims the label of a taken zone on another seat", () => {
  const calibration = createFieldCalibration([{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.9 }], { playerSide: "bottom", mirrored: false });
  publishOwnMat(0, calibration);
  publishZoneGrid({ ownSeat: 0, format: "normal", tracks: [] });
  const own = render(<ZoneGridOverlay seat={0} box={box} />);
  // No choice yet: the plain grid, for the owner too.
  act(() => setMatOverlayOwner(true));
  expect(screen.getByTestId("zone-grid")).not.toHaveAttribute("data-skin");
  act(() => setMatOverlaySkin("solid-vision"));
  expect(screen.getByTestId("zone-grid")).toHaveAttribute("data-skin", "solid-vision");
  expect(screen.getByTestId("zone-grid")).not.toHaveAttribute("data-guess");
  own.unmount();

  hub.trackedCalibration = () => calibration;
  const other = render(<ZoneGridOverlay seat={1} box={box} twin={[{ zone: "monster", slot: 2 }]} />);
  expect(other.container.querySelector('[data-zone-label="M2"]')).toHaveAttribute("data-occupied");
  expect(other.container.querySelector('[data-zone-label="M3"]')).not.toHaveAttribute("data-occupied");
  publishOwnMat(0, undefined);
  act(resetMatOverlayPrefsForTest);
  localStorage.clear();
});

it("keeps occupied opponent labels at normal brightness for ordinary Activity viewers", () => {
  setActivityRuntime({ publicOrigin: "https://example.test", navigate: vi.fn(), openExternal: vi.fn() });
  hub.trackedCalibration = () => createFieldCalibration([{ x: 0, y: 0 }, { x: 1, y: 1 }]);
  const other = render(<ZoneGridOverlay seat={1} box={box} twin={[{ zone: "monster", slot: 2 }]} />);
  expect(other.container.querySelector('[data-zone-label="M2"]')).not.toHaveAttribute("data-occupied");
});
