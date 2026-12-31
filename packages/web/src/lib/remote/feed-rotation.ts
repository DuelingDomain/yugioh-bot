"use client";

import { useMemo, useSyncExternalStore, type CSSProperties } from "react";
import { DEFAULT_FIELD_ORIENTATION, type FieldCalibration, type PlayerSide } from "@yugidraft/vision";
import { readCameraRotation, saveCameraRotation, subscribeDuelcamSetup, type SetupUser } from "./duelcam-setup";

type Point = { x: number; y: number };
/** A picture point (0..1) after a half turn. The same call goes both ways. */
export const turnPoint = ({ x, y }: Point): Point => ({ x: 1 - x, y: 1 - y });
const OPPOSITE: Record<PlayerSide, PlayerSide> = { top: "bottom", bottom: "top", left: "right", right: "left" };
export const oppositeSide = (side: PlayerSide): PlayerSide => OPPOSITE[side];
/** Four picture corners, clockwise from the top left, as they are in the turned picture: again clockwise from its top left. */
export const turnCorners = <T extends readonly Point[]>(corners: T): T => corners.map((_, i) => turnPoint(corners[(i + 2) % 4])) as unknown as T;
/**
 * The same zones on the same mat, written for the turned picture. The same call goes both ways.
 * Saved zones always belong to the camera's own picture: turn them to draw or edit, and turn them back to save.
 * Legacy records with no `orientation` default to `DEFAULT_FIELD_ORIENTATION` before flipping so corners and side stay consistent.
 */
export function turnCalibration(grid: FieldCalibration): FieldCalibration {
  const orientation = grid.orientation ?? DEFAULT_FIELD_ORIENTATION;
  return { ...grid, corners: turnCorners(grid.corners), orientation: { ...orientation, playerSide: oppositeSide(orientation.playerSide) } };
}

const TURNED: CSSProperties = { transform: "rotate(180deg)" };
/**
 * "This camera's picture is upside down for me": a display setting per player and camera. The sent video, the card reader and the saved
 * zones keep the camera's own picture.
 * - `style` goes on the <video>, or on one box that holds the video and all overlays.
 * - `point` maps a pointer position (0..1 of the picture as shown) to the camera's picture, and back.
 * - `grid` maps a calibration the same way, for overlays that are not inside the turned box (their text then stays upright).
 */
export function useFeedRotation(user: SetupUser, cameraKey: string | undefined, label?: string) {
  const rotated = useSyncExternalStore(subscribeDuelcamSetup, () => readCameraRotation(user, cameraKey, label), () => false);
  return useMemo(() => ({
    rotated,
    setRotated: (on: boolean) => saveCameraRotation(user, cameraKey, on, label),
    toggle: () => saveCameraRotation(user, cameraKey, !readCameraRotation(user, cameraKey, label), label),
    style: rotated ? TURNED : undefined,
    point: (at: Point): Point => rotated ? turnPoint(at) : at,
    grid: (value: FieldCalibration): FieldCalibration => rotated ? turnCalibration(value) : value,
    side: (value: PlayerSide): PlayerSide => rotated ? oppositeSide(value) : value,
  }), [rotated, user, cameraKey, label]);
}
export type FeedRotation = ReturnType<typeof useFeedRotation>;
