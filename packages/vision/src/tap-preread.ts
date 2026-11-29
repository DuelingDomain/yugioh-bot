import { isCovered } from './board';
import { clearFieldBackground, fieldAppearanceDistance, sameRotatedFieldAppearance, type FieldAnalysis } from './field-motion';
import { matRestGeometry, quadIou, type FieldCalibration, type FieldFormat } from './field-zones';
import { hitTestQuad } from './scene';
import type { DetectedQuad, Point } from './types';

const REST_MS = 120;
const SCENE_NOISE_CELLS = 2;
const sameLook = (a?: number[], b?: number[]) => fieldAppearanceDistance(a, b) < .006;
const handFree = (frame: FieldAnalysis, card: DetectedQuad) =>
  (frame.touched?.(card) ?? 0) <= .035 && frame.edgeGrip?.(card) !== 'grip';

/** Looks only where a player already tied an actual paper card to a shared ref. */
export function tapFieldPresence(frame: FieldAnalysis, card: DetectedQuad, look: number[], halo?: number[]): 'present' | 'clear' | 'changed' | undefined {
  if (frame.motion(card) > .025 || !handFree(frame, card)) return;
  const next = frame.appearance?.(card);
  if (!next?.length) return;
  if (sameRotatedFieldAppearance(look, next)) return 'present';
  const ring = frame.halo?.(card);
  // Compare with the original mat as well so a cover across the entire spot cannot supply its own background.
  const bare = clearFieldBackground(next, ring);
  if (frame.edgeGrip?.(card) !== 'near' && (frame.skinNear?.(card) ?? 0) <= .035 &&
    bare && clearFieldBackground(next, halo)) return 'clear';
  // A flip, replacement or uncertain removal can still open the destination chip.
  if (bare || fieldAppearanceDistance(halo, ring) < .012) return 'changed';
}

type Identity = { cardId: number; name: string };
type Track = {
  card: DetectedQuad;
  look: number[];
  blockedLook?: number[];
  stillSince?: number;
  ready: boolean;
  attempted: boolean;
  identity?: Identity;
};

/** Browser-local names for current face-up field tracks. Each new front gets one speculative read. */
export function createTapPreread(calibration: FieldCalibration | undefined, format: FieldFormat) {
  let tracks: Track[] = [];
  let sceneStillSince: number | undefined;
  const currentFront = (track: Track, frame: FieldAnalysis) => {
    if (!track.ready || frame.motion(track.card) > .025 || !handFree(frame, track.card)) return false;
    const look = frame.appearance?.(track.card);
    if (look?.length && !sameLook(track.look, look)) track.identity = undefined;
    return sameLook(track.look, look) && !sameLook(track.blockedLook, look);
  };

  const publicFront = (card: DetectedQuad, outlines: DetectedQuad[]) => {
    if (card.kind !== 'face-up' || card.confidence < .7 || card.partial || card.covered || card.kept || isCovered(card, outlines)) return false;
    if (!calibration?.orientation) return true;
    const rest = matRestGeometry(card, calibration, format);
    return !!rest && /^(?:[MS][1-5]|EMZ[12]|FIELD)$/.test(rest.zone) && rest.size <= 1.2 &&
      rest.cellShare >= .5 && rest.tilt <= 14 && rest.sides >= .78;
  };

  return {
    sample(frame: FieldAnalysis, at: number, outlines?: DetectedQuad[]) {
      if (outlines) {
        const unmatched = new Set(tracks);
        tracks = outlines.flatMap(card => {
          if (!publicFront(card, outlines)) return [];
          const look = frame.appearance?.(card);
          if (!look?.length) return [];
          const previous = [...unmatched].find(track => quadIou(track.card, card) >= .65 && sameLook(track.look, look));
          if (!previous) return [{ card, look, ready:false, attempted:false }];
          unmatched.delete(previous);
          previous.card = card;
          return [previous];
        });
      }
      let changed = false;
      for (const track of tracks) {
        const look = frame.appearance?.(track.card);
        const clear = handFree(frame, track.card);
        // A motionless hand can become part of the analyzer's background. Wait for its pixels to leave.
        if (!clear) track.blockedLook = look;
        const resting = clear && frame.motion(track.card) <= .025 && !sameLook(track.blockedLook, look);
        const same = resting && sameLook(track.look, look);
        if (resting && look?.length && !same) {
          track.identity = undefined;
          changed = true;
        }
        track.stillSince = same ? track.stillSince ?? at : undefined;
        track.ready = track.stillSince !== undefined && at - track.stillSince >= REST_MS;
      }
      const { scene } = frame;
      // The first frame differs from the empty reference. Wait for stillness before
      // discovery, then wait for a change from the last successfully scanned frame.
      sceneStillSince = scene && scene.moving <= SCENE_NOISE_CELLS ? sceneStillSince ?? at : undefined;
      return sceneStillSince !== undefined && at - sceneStillSince >= REST_MS &&
        (changed || (scene?.sinceMark ?? 0) > SCENE_NOISE_CELLS);
    },
    next: (tracked = (_card: DetectedQuad) => false) => tracks.find(track => track.ready && !track.attempted && !tracked(track.card)),
    currentFront,
    finish(track: Track, identity?: Identity) {
      track.attempted = true;
      track.identity = identity;
    },
    hit(point: Point, frame: FieldAnalysis) {
      const track = tracks[hitTestQuad(tracks.map(track => track.card), point)];
      if (track?.identity && currentFront(track, frame)) return track;
    },
  };
}
