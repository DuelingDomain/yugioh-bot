/**
 * Which calibrated zones changed and then came to rest.
 *
 * A "dirty" zone is a scheduling and cropping hint only: it never places, moves, flips or removes a card. The detector
 * and the tracker's ordinary guards stay the only way to change the board. A zone becomes dirty when all of these hold:
 *   1. something moved over it (or it differs after movement),
 *   2. it is quiet again with no hand, blur or moving shadow on it,
 *   3. it shows a different picture than before the movement (exposure and soft shadows do not count), and
 *   4. that new picture holds for DIRTY_SETTLE_MS (or the instant zone watch already timed the stillness).
 * So a hand that passes over, a flickering lamp or camera noise leaves a zone clean.
 */
import { sameFieldAppearance, sameShadedFieldAppearance } from './field-motion';
import type { FieldZone } from './field-zones';

/** The new picture must rest this long (two samples or more). */
export const DIRTY_SETTLE_MS = 60;
/** A whole-frame pass may wait this long (counted again after each detector pass) for one or two changed zones to come to rest. */
export const DIRTY_HOLD_MS = 220;
/** A dirty zone asks for urgent scheduling for at most this long; then its new picture is simply accepted. */
export const DIRTY_URGENT_MS = 1200;

export interface ZoneProbe {
  zone: FieldZone;
  /** The zone's pixels moved since the previous sample. */
  moving: boolean;
  /** Small appearance patch of the middle of the zone (a neighbour's sideways card must not reach it). */
  look: number[] | undefined;
  /** A hand, blur or moving shadow is on the zone. Only asked when the zone looks different (it is not free). */
  blocked: () => boolean;
}

interface ZoneDirt {
  /** The last settled picture of the zone. */
  ref: number[];
  /** Movement was seen since `ref` was taken. */
  disturbed: boolean;
  /** The zone differs from `ref` now. */
  changed: boolean;
  candidate?: { look: number[]; since: number; samples: number };
  dirtyAt?: number;
  passes: number;
  /** Camera time of the frame in which the instant zone watch saw this zone rest on a new picture. */
  hintAt?: number;
}

const unchanged = (a: number[], b: number[]) => sameFieldAppearance(a, b) || sameShadedFieldAppearance(a, b);

export function createDirtyZones() {
  const zones = new Map<FieldZone, ZoneDirt>();
  const clear = (s: ZoneDirt) => { s.candidate = undefined; s.dirtyAt = undefined; s.passes = 0; };
  const accept = (s: ZoneDirt, look: number[]) => { s.ref = look; s.disturbed = false; s.changed = false; s.hintAt = undefined; clear(s); };

  return {
    /** `previousAt`: camera time of the frame that `probe.moving` compares with. */
    observe(probe: ZoneProbe, at: number, previousAt?: number) {
      const { zone, look, moving } = probe;
      if (!look?.length) { zones.delete(zone); return; }
      const s = zones.get(zone);
      if (!s) {
        // The first picture must be a quiet, unobstructed one.
        if (!moving && !probe.blocked()) zones.set(zone, { ref: look, disturbed: false, changed: false, passes: 0 });
        return;
      }
      const same = unchanged(s.ref, look);
      // The previous frame is older than the hint: this motion is the movement the zone watch already saw end.
      const timed = s.hintAt !== undefined && previousAt !== undefined && previousAt < s.hintAt;
      if (moving && !timed) { s.disturbed = true; s.changed = !same; s.hintAt = undefined; clear(s); return; }
      if (same) { accept(s, look); return; }
      // A difference nobody moved into is drifting light: follow it.
      if (!s.disturbed && !s.candidate && s.hintAt === undefined) { accept(s, look); return; }
      // Also for a hinted change this watcher never saw move: it stays a change after the hint is used up.
      s.disturbed = true;
      s.changed = true;
      if (probe.blocked()) { clear(s); return; }
      if (s.candidate && sameFieldAppearance(s.candidate.look, look)) s.candidate.samples++;
      else { clear(s); s.candidate = { look, since: at, samples: 1 }; }
      const candidate = s.candidate!;
      if (s.dirtyAt === undefined && (s.hintAt !== undefined || candidate.samples >= 2 && at - candidate.since >= DIRTY_SETTLE_MS)) s.dirtyAt = at;
      // Bounded: a change nothing can explain (a die, a token) stops asking for work.
      if (s.dirtyAt !== undefined && at - s.dirtyAt > DIRTY_URGENT_MS) accept(s, look);
    },
    /** The instant zone watch saw movement end on a new, hand-free picture (`frameAt`). The next sample here may be dirty at once. */
    hint(zone: FieldZone, frameAt: number) { const s = zones.get(zone); if (s) s.hintAt = frameAt; },
    /** Changed, rested, hand-free zones. */
    dirty(): FieldZone[] { return [...zones].filter(([, s]) => s.dirtyAt !== undefined).map(([zone]) => zone); },
    isDirty(zone: FieldZone | undefined) { return !!zone && zones.get(zone)?.dirtyAt !== undefined; },
    /** Zones that look different but are not yet at rest (a hand, a slide in progress, a second move). */
    pending(): FieldZone[] { return [...zones].filter(([, s]) => s.changed && s.dirtyAt === undefined).map(([zone]) => zone); },
    /** A new picture is resting: sample again soon. */
    settling() { for (const s of zones.values()) if (s.candidate && s.dirtyAt === undefined) return true; return false; },
    urgent(at: number) { for (const s of zones.values()) if (s.dirtyAt !== undefined && at - s.dirtyAt <= DIRTY_URGENT_MS) return true; return false; },
    /** A detector pass has looked at these zones (all of them when omitted). */
    passed(only?: ReadonlySet<FieldZone>) { for (const [zone, s] of zones) if (s.dirtyAt !== undefined && (!only || only.has(zone))) { s.passes++; s.hintAt = undefined; } },
    passes(zone: FieldZone) { return zones.get(zone)?.passes ?? 0; },
    /** The tracker has dealt with this zone: its present picture is the new reference. */
    resolve(zone: FieldZone) { const s = zones.get(zone); if (s?.candidate) accept(s, s.candidate.look); },
    /** The sample stream broke (hidden tab, busy main thread): nothing pending survives. */
    interrupt() { for (const s of zones.values()) { s.disturbed = false; s.changed = false; s.hintAt = undefined; clear(s); } },
    /** Calibration or camera changed: every reference is void. */
    reset() { zones.clear(); },
  };
}
export type DirtyZones = ReturnType<typeof createDirtyZones>;
