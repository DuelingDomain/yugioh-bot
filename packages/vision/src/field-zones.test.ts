import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createFieldCalibration,
  fieldCenter,
  fieldMatPoint,
  fieldZoneAt,
  fieldZoneCells,
  flattenFieldCalibration,
  mapFieldZone,
  matRestGeometry,
  onMat,
  scaleZoneRect,
} from './field-zones';
import type { DetectedQuad } from './types';

test('Fix #10a: mapFieldZone computes card center in mat space, matching matRestGeometry under perspective', () => {
  // Oblique perspective mat (narrower top edge, wider bottom edge).
  const calibration = createFieldCalibration(
    [{ x: .26, y: .12 }, { x: .74, y: .12 }, { x: .96, y: .92 }, { x: .04, y: .92 }],
    { playerSide: 'bottom', mirrored: false },
  );
  const cells = fieldZoneCells('normal', 1);
  const m3 = cells.find(c => c.zone === 'M3')!;
  // Place a card whose true mat-space center is just inside M3 near the top edge (EMZ/M3 boundary),
  // where strong perspective shifts the image-space corner average downward/outward relative to mat space.
  // Construct a card centered just above the M3/S3 row boundary inside M3 (y near 2/3 - 0.004).
  const cx = m3.x + m3.w * 0.5;
  const cy = m3.y + m3.h - 0.004; // still inside M3 (y < 2/3)
  const hw = m3.w * 0.42;
  const hh = m3.h * 0.42;
  const matQuad = [
    { x: cx - hw, y: cy - hh },
    { x: cx + hw, y: cy - hh },
    { x: cx + hw, y: cy + hh },
    { x: cx - hw, y: cy + hh },
  ];
  const imageQuad = matQuad.map(p => fieldMatPoint(p, calibration));
  const card: DetectedQuad = { quad: imageQuad, kind: 'face-up', confidence: .95, partial: false };

  // Confirm this fixture actually separates image-space centroid from mat-space centroid!
  const imageSpaceZone = fieldZoneAt(onMat(fieldCenter(card), calibration), calibration, 'normal');
  const matSpaceZone = matRestGeometry(card, calibration, 'normal')!.zone;
  assert.equal(matSpaceZone, 'M3', 'true mat-space center is in M3');
  assert.equal(imageSpaceZone, 'S3', 'image-space corner average drifts across perspective boundary into S3');

  // mapFieldZone must agree with matRestGeometry (mat-space center -> M3).
  assert.equal(mapFieldZone(card, calibration).zone, 'M3');
});

test('Fix #10a: flattenFieldCalibration preserves a moved BANISHED override across custom spacing and fallback', () => {
  const corners = [{ x: .15, y: .12 }, { x: .85, y: .12 }, { x: .85, y: .88 }, { x: .15, y: .88 }];
  const movedBanished = { x: .28, y: .46, w: .18, h: .14 };

  // Custom spacing + moved BANISHED -> migrated grid keeps BANISHED at the same physical picture region.
  const custom = createFieldCalibration(corners, { playerSide: 'bottom', mirrored: false }, 1.15, { BANISHED: movedBanished });
  const migrated = flattenFieldCalibration(custom);
  assert.ok(migrated.zones?.BANISHED, 'migrated calibration preserves BANISHED override');
  assert.equal(migrated.zoneSpacing, 1);

  const oldRect = scaleZoneRect(movedBanished, custom.zoneSpacing);
  const oldCenterMat = { x: oldRect.x + oldRect.w / 2, y: oldRect.y + oldRect.h / 2 };
  const cardQuad = [[-.02, -.02], [.02, -.02], [.02, .02], [-.02, .02]].map(([dx, dy]) =>
    fieldMatPoint({ x: oldCenterMat.x + dx, y: oldCenterMat.y + dy }, custom),
  );
  const card: DetectedQuad = { quad: cardQuad, kind: 'face-down', confidence: .9, partial: false };
  assert.equal(mapFieldZone(card, migrated).zone, 'BANISHED');

  // Fallback branch: when outer box cannot fit even after shrinking (extreme zone override),
  // plain() fallback still preserves the moved BANISHED override.
  const extreme = createFieldCalibration(
    [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }],
    { playerSide: 'bottom', mirrored: false },
    1.2,
    { M1: { x: -.5, y: -.5, w: 2, h: 2 }, BANISHED: movedBanished },
  );
  const fallenBack = flattenFieldCalibration(extreme);
  assert.ok(fallenBack.zones?.BANISHED, 'fallback branch preserves BANISHED override');
});
