// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const hub = vi.hoisted(() => ({ phones: [] as { seat: number; paired: boolean; kind: "phone" | "desktop" }[], trackedCalibration: undefined as unknown }));
vi.mock("../src/components/remote/ui/video-hub", () => ({ useVideoHub: () => hub }));

import { createFieldCalibration, type FieldCalibration } from "@yugidraft/vision";
import { MatOverlayControls } from "../src/components/remote/ui/mat-overlay-controls";
import { PharaohOverlaySvg, type PharaohCell } from "../src/components/remote/ui/pharaoh-overlay";
import { ZoneGridOverlay } from "../src/components/remote/ui/zone-grid";
import { FieldCalibrationControl } from "../src/components/remote/field-calibration";
import { byAreaDesc, clearZoneGrid, fieldGridCells, projectCell, publishZoneGrid } from "../src/lib/remote/zone-grid";
import { resetMatOverlayPrefsForTest } from "../src/lib/remote/mat-overlay-skins";
import { setActivityRuntime } from "../src/lib/activity/runtime";

afterEach(() => { cleanup(); act(clearZoneGrid); setActivityRuntime(null); localStorage.clear(); resetMatOverlayPrefsForTest(); });

const CORNERS = [{ x: .1, y: .15 }, { x: .9, y: .12 }, { x: .95, y: .9 }, { x: .05, y: .85 }];
const projectedFor = (grid: FieldCalibration): PharaohCell[] => byAreaDesc(fieldGridCells("normal", grid)).map(cell => ({ cell, ...projectCell(cell, grid) }));
const noNaN = (root: ParentNode) => {
  for (const el of root.querySelectorAll("path, polygon")) {
    expect(el.getAttribute("d") ?? "").not.toMatch(/NaN|Infinity/);
    expect(el.getAttribute("points") ?? "").not.toMatch(/NaN|Infinity/);
  }
};

it("MatOverlayControls: opacity and locked skins, no corner glyphs toggle", () => {
  render(<MatOverlayControls />);
  const slider = screen.getByTestId("mat-overlay-opacity");
  fireEvent.change(slider, { target: { value: "50" } });
  expect(screen.getByTestId("mat-overlay-opacity-value")).toHaveTextContent("50%");
  expect(JSON.parse(localStorage.getItem("dd-mat-overlay-opacity:v1")!)).toBe(0.5);
  expect(screen.getByLabelText("Overlay opacity")).toBe(slider);

  expect(screen.queryByTestId("mat-corner-glyphs")).toBeNull();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.getByTestId("mat-overlay-controls").textContent).not.toMatch(/glyph/i);

  for (const id of ["shadow-tablet", "millennium-filigree"]) {
    const button = screen.getByTestId(`mat-overlay-skin-${id}`);
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent("Coming soon");
    fireEvent.click(button);
  }
  expect(screen.getByTestId("mat-overlay-skin-solid-vision")).toHaveAttribute("aria-pressed", "true");
  expect(localStorage.getItem("dd-mat-overlay-skin:v1")).toBeNull();
  expect(screen.getByTestId("mat-overlay-controls").textContent).not.toMatch(/workaround|bypass|unlock/i);
});

it("PharaohOverlaySvg: zones, no corner glyphs, state flags, every mat turn and bad corners without NaN", () => {
  for (const playerSide of ["top", "bottom", "left", "right"] as const) {
    const grid = createFieldCalibration(CORNERS, { playerSide, mirrored: false });
    const projected = projectedFor(grid);
    const props = { projected, matCorners: grid.corners, skin: "solid-vision" as const, opacity: .85, units: 1000 };
    const view = render(<PharaohOverlaySvg {...props} glow={{ M1: 1 }} occupied={new Set(["M2"])} />);
    const { container } = view;
    expect(container.querySelectorAll("polygon[data-zone]").length).toBe(projected.length);
    expect(screen.queryByTestId("mat-corner-glyphs-layer")).toBeNull();
    expect(container.querySelector('[data-testid="mat-corner-glyph"]')).toBeNull();
    expect(container.querySelector('polygon[data-zone="M1"]')!.closest("g")).toHaveAttribute("data-glow");
    expect(container.querySelector('polygon[data-zone="M2"]')!.closest("g")).toHaveAttribute("data-occupied");
    noNaN(container);
    view.unmount();
  }

  const zero = { x: 0, y: 0 };
  const bad: PharaohCell[] = [
    { cell: { zone: "M1", label: "M1", w: 0, h: 0 }, corners: [zero, zero, zero, zero], center: zero },
    { cell: { zone: "M2", label: "M2", w: .1, h: .1 }, corners: [], center: zero },
    { cell: { zone: "M3", label: "M3", w: .1, h: .1 }, corners: [zero, { x: NaN, y: 0 }, zero, zero], center: zero },
  ];
  const { container } = render(<PharaohOverlaySvg projected={bad} matCorners={[zero, zero]} skin="solid-vision" opacity={.85} units={1000} />);
  expect(container.querySelector('polygon[data-zone="M2"]')).toBeNull();
  expect(container.querySelector('polygon[data-zone="M3"]')).toBeNull();
  noNaN(container);
});

it("ZoneGridOverlay: plain grid on the website, Pharaoh HUD inside the Activity", () => {
  const box = { left: 0, top: 0, width: 640, height: 360 };
  publishZoneGrid({ ownSeat: 0, format: "normal", calibrationNeeded: false, tracks: [] });
  const web = render(<ZoneGridOverlay seat={0} box={box} />);
  const plain = screen.getByTestId("zone-grid");
  expect(plain).not.toHaveAttribute("data-pharaoh");
  expect(plain.querySelector("polygon[data-zone]")).not.toBeNull();
  web.unmount();

  setActivityRuntime({ publicOrigin: "https://example.test", navigate: () => undefined, openExternal: () => undefined });
  const { container } = render(<ZoneGridOverlay seat={0} box={box} />);
  const hud = screen.getByTestId("zone-grid");
  expect(hud).toHaveAttribute("data-pharaoh");
  expect(hud).toHaveAttribute("data-calibrated");
  expect(hud).toHaveAttribute("data-seat", "0");
  expect(hud.querySelector("polygon[data-zone]")).not.toBeNull();
  noNaN(container);
});

it("FieldCalibrationControl: the DuelCam preview uses the Pharaoh HUD with the player's opacity; the website keeps its plain grid", () => {
  localStorage.setItem("dd-mat-overlay-opacity:v1", "0.5");
  resetMatOverlayPrefsForTest();
  const video = { videoWidth: 1280, videoHeight: 720, readyState: 0, addEventListener: () => undefined, removeEventListener: () => undefined } as unknown as HTMLVideoElement;
  const restore = [vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: () => undefined } as unknown as CanvasRenderingContext2D),
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/jpeg;base64,abc")];
  try {
    const activity = render(<FieldCalibrationControl activity video={video} onSave={() => undefined} onCancel={() => undefined} />);
    const hud = screen.getByRole("img", { name: "Field grid viewed from your seat" });
    expect(hud).toHaveAttribute("data-pharaoh");
    expect(hud.style.getPropertyValue("--overlay-opacity")).toBe("0.5");
    expect(hud.querySelectorAll("polygon[data-zone]").length).toBeGreaterThan(10);
    expect(screen.getByTestId("banished-handle")).toBeInTheDocument();
    noNaN(document.body);
    activity.unmount();

    render(<FieldCalibrationControl video={video} onSave={() => undefined} onCancel={() => undefined} />);
    const plain = screen.getByRole("img", { name: "Field grid viewed from your seat" });
    expect(plain).not.toHaveAttribute("data-pharaoh");
    expect(plain.querySelector("text")).not.toBeNull();
  } finally { for (const spy of restore) spy.mockRestore(); }
});
