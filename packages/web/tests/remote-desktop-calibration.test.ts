// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFieldCalibration, type FieldCalibration } from "@yugidraft/vision";
import {
  DESKTOP_COMPANION_CAMERA_KEY as DESKTOP, fieldCalibrationKey, loadFieldCalibration, loadFieldCalibrationRecord,
  saveFieldCalibration, useFieldWatcher,
} from "../src/lib/remote/use-field-watcher";
import { banishedOf, defaultBanished, withBanished } from "../src/lib/remote/zone-grid";

const banished = { ...defaultBanished(), x: defaultBanished().x - 0.05 };
const grid = (inset: number, playerSide: "top" | "bottom" = "top"): FieldCalibration => withBanished(createFieldCalibration(
  [{ x: inset, y: inset }, { x: 1 - inset, y: inset }, { x: 1 - inset, y: 1 - inset }, { x: inset, y: 1 - inset }],
  { playerSide, mirrored: false },
), banished);
const seat = (guild: string, user: string | number, n: number) => `${guild}:${user}:${n}`;
const home = seat("guildA", 42, 0);

beforeEach(() => localStorage.clear());
afterEach(cleanup);

describe("desktop companion calibration", () => {
  it("starts zone tracking only for the owner with a confirmed overlay, and stops on hide", async () => {
    saveFieldCalibration(home, grid(.2), DESKTOP, { placed: true });
    const create = vi.fn(async () => null);
    const hook = renderHook(({ overlay, owner }) => useFieldWatcher({
      overlay, owner, active: true, seatKey: home, playerId: 42, deviceKey: DESKTOP, create, onEvent: vi.fn(),
    }), { initialProps: { overlay: false, owner: true } });
    expect(hook.result.current.enabled).toBe(true);
    expect(hook.result.current.tracking).toBe(false);
    hook.rerender({ overlay: true, owner: false });
    expect(create).not.toHaveBeenCalled();
    await act(async () => hook.rerender({ overlay: true, owner: true }));
    expect(create).toHaveBeenCalledOnce();
    hook.rerender({ overlay: false, owner: true });
    expect(hook.result.current.tracking).toBe(false);
    expect(hook.result.current.placed).toBe(true);
  });

  it("loads the same corners, side and Banished zone on another seat and another guild", () => {
    saveFieldCalibration(home, grid(0.2), DESKTOP, { placed: true });
    const saved = loadFieldCalibrationRecord(home, DESKTOP);
    expect(saved.placed).toBe(true);
    expect(saved.calibration?.corners[0]).toEqual({ x: 0.2, y: 0.2 });
    expect(saved.calibration?.orientation?.playerSide).toBe("top");
    expect(banishedOf(saved.calibration)).toEqual(banished);
    for (const other of [seat("guildA", 42, 1), seat("guildB", 42, 0), seat("guildB", 42, 3)]) {
      expect(loadFieldCalibrationRecord(other, DESKTOP)).toEqual(saved);
    }
  });

  it("never reaches another user, and a seat without a user stays in its guild", () => {
    saveFieldCalibration(home, grid(0.2), DESKTOP, { placed: true });
    expect(loadFieldCalibration(seat("guildA", 99, 0), DESKTOP)).toBeUndefined();
    expect(loadFieldCalibration(seat("guildB", 4, 0), DESKTOP)).toBeUndefined();
    saveFieldCalibration(seat("guildA", "local", 0), grid(0.3), DESKTOP, { placed: true });
    expect(loadFieldCalibration(seat("guildB", "local", 0), DESKTOP)).toBeUndefined();
  });

  it("stays apart from phones and website webcams, both ways", () => {
    saveFieldCalibration(home, grid(0.2), DESKTOP, { placed: true });
    expect(localStorage.getItem(fieldCalibrationKey(home))).toBeNull();
    for (const key of ["phone:uuid-a", "webcam-id", undefined]) expect(loadFieldCalibration(home, key)).toBeUndefined();

    localStorage.clear();
    saveFieldCalibration(home, grid(0.3), "webcam-id", { placed: true });
    saveFieldCalibration(seat("guildA", 42, 1), grid(0.35), "phone:uuid-a", { placed: true });
    expect(loadFieldCalibration(home, DESKTOP)).toBeUndefined();
    expect(loadFieldCalibration(seat("guildB", 42, 0), DESKTOP)).toBeUndefined();

    // A last-camera pointer that names the companion gives a website webcam nothing, not even the side.
    localStorage.clear();
    localStorage.setItem(fieldCalibrationKey(home), JSON.stringify({ calibration: grid(0.2), cameraId: DESKTOP, placed: true }));
    expect(loadFieldCalibration(home, "webcam-id")).toBeUndefined();
  });

  it("lets the newest save win over an older record on this seat, another seat or another guild", () => {
    const places = [home, seat("guildA", 42, 1), seat("guildB", 42, 0)];
    vi.spyOn(Date, "now").mockReturnValue(1000);
    places.forEach((place, i) => {
      saveFieldCalibration(place, grid(0.1 + i * 0.05), DESKTOP, { placed: true });
      for (const reader of places) expect(loadFieldCalibration(reader, DESKTOP)?.corners[0].x).toBeCloseTo(0.1 + i * 0.05);
    });
    // Back on the first seat: its own older record is replaced, also with a clock that did not move.
    saveFieldCalibration(home, grid(0.25, "bottom"), DESKTOP);
    for (const reader of places) expect(loadFieldCalibration(reader, DESKTOP)?.orientation?.playerSide).toBe("bottom");
    vi.restoreAllMocks();
  });

  it("keeps an outdated layout unplaced through direction edits and reload until confirmation", () => {
    localStorage.setItem(fieldCalibrationKey(home, DESKTOP), JSON.stringify({
      calibration: { ...grid(.2), layout: "old" }, cameraId: DESKTOP, placed: true,
    }));
    const mount = () => renderHook(() => useFieldWatcher({
      overlay: true, owner: true, active: false, seatKey: home, deviceKey: DESKTOP, create: async () => null, onEvent: vi.fn(),
    }));
    const first = mount();
    act(() => first.result.current.setCalibration(grid(.2, "bottom")));
    expect(first.result.current.zonesReady).toBe(false);
    first.unmount();
    const next = mount();
    act(() => next.result.current.setCalibration(grid(.2)));
    expect(next.result.current.zonesReady).toBe(false);
    act(() => next.result.current.setCalibration(grid(.2), true));
    expect(next.result.current.zonesReady).toBe(true);
  });

  it("keeps a side flip made at the table for the next table, without the webcam pointer", async () => {
    saveFieldCalibration(home, grid(0.2), DESKTOP, { placed: true });
    const options = { owner: false, active: false, deviceKey: DESKTOP, create: async () => null, onEvent: () => {} };
    const first = renderHook(() => useFieldWatcher({ ...options, seatKey: seat("guildB", 42, 2) }));
    expect(first.result.current.placed).toBe(true);
    await act(async () => first.result.current.setCalibration(grid(0.2, "bottom")));
    expect(localStorage.getItem(fieldCalibrationKey(seat("guildB", 42, 2)))).toBeNull();
    const next = renderHook(() => useFieldWatcher({ ...options, seatKey: home }));
    expect(next.result.current.calibration?.orientation?.playerSide).toBe("bottom");
    expect(next.result.current.placed).toBe(true);
  });
});
