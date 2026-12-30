import { expect, it } from "vitest";
import { remoteFieldTracksSchema } from "@yugidraft/shared/remote";
import { createFieldCalibration, type FieldSnapshot } from "@yugidraft/vision";
import { FieldTrackCache, fieldTrackMessage, idleFieldTrackMessage } from "../src/lib/remote/field-track-cache";

// A mat fit with one row outside the picture: the far corners lie above the top edge.
const offEdge = createFieldCalibration([{ x: .08, y: -.31 }, { x: .94, y: -.28 }, { x: 1.12, y: .93 }, { x: -.07, y: .96 }], { playerSide: "bottom", mirrored: false });
const watching = { status: "watching", tracks: [], piles: [] } as unknown as FieldSnapshot;

it("keeps a zone grid whose corners lie outside the picture", () => {
  expect(remoteFieldTracksSchema.safeParse({ type: "field.tracks", cards: [], calibration: offEdge }).success).toBe(true);
  expect(fieldTrackMessage(watching, new Map(), [], offEdge).calibration?.corners).toEqual(offEdge.corners);
  // The limits of createFieldCalibration still hold, and a card outline stays inside the picture.
  const far = { ...offEdge, corners: offEdge.corners.map((p, i) => i ? p : { x: -.6, y: p.y }) };
  expect(remoteFieldTracksSchema.safeParse({ type: "field.tracks", cards: [], calibration: far }).success).toBe(false);
  const outside = { ref: "a", cardId: 1, quad: [{ x: -.1, y: .1 }, { x: .2, y: .1 }, { x: .2, y: .4 }, { x: -.1, y: .4 }] };
  expect(remoteFieldTracksSchema.safeParse({ type: "field.tracks", cards: [outside] }).success).toBe(false);
});

it("shares the confirmed zone grid when the reader sends no cards (Tap to identify, sync hold)", () => {
  const tap = { ...idleFieldTrackMessage(offEdge), mode: "tap" as const };
  expect(tap).toMatchObject({ type: "field.tracks", cards: [], mode: "tap" });
  expect(tap.calibration?.orientation).toEqual({ playerSide: "bottom", mirrored: false });
  const cache = new FieldTrackCache();
  expect(cache.receive(1, tap)).toBe(true);
  expect(cache.tap(1)).toBe(true);
  expect(cache.calibration(1)?.corners).toEqual(offEdge.corners);
  // No confirmed grid (no side chosen yet): the message stays a plain empty snapshot.
  expect(idleFieldTrackMessage(undefined)).toEqual({ type: "field.tracks", cards: [] });
  expect(idleFieldTrackMessage(createFieldCalibration([{ x: 0, y: 0 }, { x: 1, y: 1 }]))).toEqual({ type: "field.tracks", cards: [] });
});
