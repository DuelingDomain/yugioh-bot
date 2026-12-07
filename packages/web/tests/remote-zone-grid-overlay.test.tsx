// @vitest-environment jsdom
import React from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const hub = vi.hoisted(() => ({ phones: [] as { seat: number; paired: boolean; kind: "phone" | "desktop" }[], trackedCalibration: undefined as unknown }));
vi.mock("../src/components/remote/ui/video-hub", () => ({ useVideoHub: () => hub }));

import { createFieldCalibration } from "@yugidraft/vision";
import { ZoneGridOverlay } from "../src/components/remote/ui/zone-grid";
import { clearZoneGrid, publishZoneGrid } from "../src/lib/remote/zone-grid";

afterEach(() => { cleanup(); act(clearZoneGrid); });
const box = { left: 0, top: 0, width: 640, height: 360 };

it("keeps my zone grid off when it is turned off, also while the zones need calibration", () => {
  publishZoneGrid({ ownSeat: 0, format: "normal", calibrationNeeded: true, tracks: [] });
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
