"use client";

import { useMemo, type CSSProperties, type ReactNode, type SVGProps } from "react";
import type { MatOverlaySkinId } from "@/lib/remote/mat-overlay-skins";
import css from "./pharaoh-overlay.module.css";

/**
 * DuelCam playmat overlay skins (Activity only; the website keeps its plain zone grid).
 * Every mark is drawn in the frame of one projected zone quad (or the outer mat quad) and mapped into the
 * picture by bilinear interpolation, so the marks follow every camera angle, every mat turn and every flip.
 * Local units are the design units of the approved mock-up: a monster zone is 160 x 228, the mat 1472 x 880.
 */

export type Pt = { x: number; y: number };
export interface PharaohCell { cell: { zone: string; label: string; w: number; h: number }; corners: readonly Pt[]; center: Pt }

type RewardSkinId = Exclude<MatOverlaySkinId, "solid-vision" | "shadow-tablet" | "millennium-filigree">;

/** A quad (top-left, top-right, bottom-right, bottom-left in its own frame) and its size in design units. */
interface Frame { q: readonly Pt[]; w: number; h: number; /** True perspective over the quad, as the zones are projected. */ plane?: (u: number, v: number) => Pt }
type Map2 = (x: number, y: number) => Pt;

const ZONE_W = 160, ZONE_H = 228, MAT_W = 1472, MAT_H = 880;
const lerp = (a: Pt, b: Pt, t: number): Pt => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
/** Bilinear point of a quad at design units (px, py); outside points extrapolate along the same edges. */
const bilinear = (f: Frame, px: number, py: number): Pt => { const u = px / f.w, v = py / f.h; return f.plane ? f.plane(u, v) : lerp(lerp(f.q[0], f.q[1], u), lerp(f.q[3], f.q[2], u), v); };
/** Unit square to quad with perspective (Heckbert): the same projection that places the zones through the calibration. */
function perspective([a, b, c, d]: readonly Pt[]): (u: number, v: number) => Pt {
  const sx = a.x - b.x + c.x - d.x, sy = a.y - b.y + c.y - d.y, x1 = b.x - c.x, x2 = d.x - c.x, y1 = b.y - c.y, y2 = d.y - c.y;
  const det = x1 * y2 - x2 * y1, g = det ? (sx * y2 - x2 * sy) / det : 0, h = det ? (x1 * sy - sx * y1) / det : 0;
  return (u, v) => { const w = g * u + h * v + 1; return { x: ((b.x - a.x + g * b.x) * u + (d.x - a.x + h * d.x) * v + a.x) / w, y: ((b.y - a.y + g * b.y) * u + (d.y - a.y + h * d.y) * v + a.y) / w }; };
}

/** Local shape coordinates → design units of a frame: origin (ox, oy), mirror (sx, sy), size k. */
const local = (f: Frame, ox: number, oy: number, sx = 1, sy = 1, k = 1): Map2 => (x, y) => bilinear(f, ox + sx * k * x, oy + sy * k * y);

/** Maps a path of absolute M/L/H/V/Q/Z commands point by point. Curves keep their control points, which is exact enough at this size. */
function warp(d: string, map: Map2, units: number): string {
  const tokens = d.match(/[MLHVQZ]|[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? [];
  const n = (v: number) => Math.round(v * units * 1e4) / 1e4;
  const at = (x: number, y: number) => { const p = map(x, y); return `${n(p.x)},${n(p.y)}`; };
  const out: string[] = []; let cmd = "M", i = 0, cx = 0, cy = 0, startX = 0, startY = 0;
  const num = () => Number(tokens[i++]);
  while (i < tokens.length) {
    if (/^[a-z]$/i.test(tokens[i])) { cmd = tokens[i++].toUpperCase(); if (cmd === "Z") { out.push("Z"); cx = startX; cy = startY; continue; } }
    if (i >= tokens.length) break;
    if (cmd === "M") { cx = num(); cy = num(); startX = cx; startY = cy; out.push(`M${at(cx, cy)}`); cmd = "L"; }
    else if (cmd === "L") { cx = num(); cy = num(); out.push(`L${at(cx, cy)}`); }
    else if (cmd === "H") { cx = num(); out.push(`L${at(cx, cy)}`); }
    else if (cmd === "V") { cy = num(); out.push(`L${at(cx, cy)}`); }
    else if (cmd === "Q") { const qx = num(), qy = num(); cx = num(); cy = num(); out.push(`Q${at(qx, qy)} ${at(cx, cy)}`); }
    else i++;
  }
  return out.join("");
}
/** A circle as a closed polygon path in local units. */
const ring = (r: number, steps = 28, cx = 0, cy = 0) => Array.from({ length: steps }, (_, k) => { const a = k / steps * Math.PI * 2; return `${k ? "L" : "M"}${cx + Math.cos(a) * r},${cy + Math.sin(a) * r}`; }).join("") + "Z";

/** The four corners of a frame with their mirror (L-shapes point inwards), pushed out by `inset` design units. */
const cornersOf = (f: Frame, inset: number): [number, number, number, number][] => [[-inset, -inset, 1, 1], [f.w + inset, -inset, -1, 1], [f.w + inset, f.h + inset, -1, -1], [-inset, f.h + inset, 1, -1]];

const ANKH = "M0,-2.5Q-4.2,-3 -3.6,-6.2Q-2.6,-9.4 0,-9.4Q2.6,-9.4 3.6,-6.2Q4.2,-3 0,-2.5Z M-5.2,-1.4H5.2 M0,-2.5V8.5";
const DIAMOND = (r: number) => `M0,${-r}L${r},0L0,${r}L${-r},0Z`;

const SV = { ivory: "#f6e9c6", cyan: "#53e2ff", violet: "#a58bff", rose: "#f2a3c7", roseIvory: "#ffe1ee" };
const SH = { gold: "#d6b46a", goldHi: "#ead293", ame: "#8f7aff", ameHi: "#c9baff", lilac: "#b9a8ff", obsidian: "rgb(28 20 66 / .62)", obsidianBan: "rgb(64 38 120 / .62)" };
const MF = { gold: "#f3d68a", lapis: "#2d6cdf", lapisGlow: "#64a8ff", rose: "#e7a891" };

interface ZoneArt { frame: Frame; units: number; kind: "emz" | "ban" | "pile" | "zone"; cx: number; cy: number }

/** A path element in one frame. */
const P = ({ d, map, units, ...rest }: { d: string; map: Map2; units: number } & Omit<SVGProps<SVGPathElement>, "d">) => <path d={warp(d, map, units)} vectorEffect="non-scaling-stroke" {...rest} />;

/* ---------- Option C: Solid Vision HUD ---------- */
function solidZone({ frame: f, units, kind }: ZoneArt): ReactNode {
  const ban = kind === "ban", ivory = ban ? SV.roseIvory : SV.ivory, inner = ban ? SV.rose : SV.cyan;
  const mid = (x: number, y: number) => local(f, x, y);
  return <>
    <g className={css.reticle}>
      {cornersOf(f, -6).map(([x, y, sx, sy], i) => <g key={i}>
        <P d="M0,22V0H22" map={local(f, x, y, sx, sy)} units={units} stroke={ivory} strokeWidth={1.3} fill="none" />
        <P d="M4.5,11V4.5H11" map={local(f, x, y, sx, sy)} units={units} stroke={inner} strokeWidth={0.9} fill="none" />
      </g>)}
    </g>
    {/* Small inner ticks at the edge midpoints, along the edge of the card. */}
    <P d="M0,4V10" map={mid(f.w / 2, 0)} units={units} stroke={SV.cyan} strokeWidth={1} opacity={0.6} />
    <P d="M0,-4V-10" map={mid(f.w / 2, f.h)} units={units} stroke={SV.cyan} strokeWidth={1} opacity={0.6} />
    <P d="M4,0H10" map={mid(0, f.h / 2)} units={units} stroke={SV.cyan} strokeWidth={1} opacity={0.6} />
    <P d="M-4,0H-10" map={mid(f.w, f.h / 2)} units={units} stroke={SV.cyan} strokeWidth={1} opacity={0.6} />
    {kind === "emz" ? <g className={css.occfade}>
      {/* Floating link chevrons inside the Extra Monster Zone, pointing out to the eight link arrows. */}
      {[[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]].map(([dx, dy], k) => {
        const r = Math.min(f.w, f.h) * 0.34, len = Math.hypot(dx, dy), px = f.w / 2 + dx / len * r, py = f.h / 2 + dy / len * r * 1.18;
        const a = Math.atan2(dy, dx) + Math.PI / 2, c = Math.cos(a), s = Math.sin(a);
        const pt = (x: number, y: number) => `${x * c - y * s},${x * s + y * c}`;
        return <P key={k} className={css.bob} style={{ animationDelay: `${k * 0.14}s` }} d={`M${pt(-9, 3.5)}L${pt(0, -5)}L${pt(9, 3.5)}L${pt(0, 0.5)}Z`} map={mid(px, py)} units={units} fill={k % 2 ? SV.violet : SV.cyan} opacity={0.9} />;
      })}
      <P d={Array.from({ length: 6 }, (_, k) => { const a = (k * 60 - 90) * Math.PI / 180; return `${k ? "L" : "M"}${Math.cos(a) * 20},${Math.sin(a) * 20}`; }).join("") + "Z"} map={mid(f.w / 2, f.h / 2)} units={units} stroke={SV.cyan} strokeWidth={0.9} fill="none" opacity={0.55} />
      <P d="M0,-7L6,4H-6Z" map={mid(f.w / 2, f.h / 2)} units={units} stroke={SV.ivory} strokeWidth={0.9} fill="none" opacity={0.75} />
    </g> : null}
    {ban ? <g className={css.sigil}>
      {/* Rose-tinted Banished sigil, in the frame of the sideways cell so it lies down with it. */}
      <P d={ring(13)} map={mid(f.w / 2, f.h / 2)} units={units} stroke={SV.rose} strokeWidth={1.1} fill="rgb(40 8 30 / .25)" />
      <P d="M-9,9L9,-9" map={mid(f.w / 2, f.h / 2)} units={units} stroke={SV.rose} strokeWidth={1.1} />
    </g> : null}
  </>;
}
function solidMat(f: Frame, units: number): ReactNode {
  return <g className={css.reticle}>{cornersOf(f, 0).map(([x, y, sx, sy], i) => <g key={i}>
    <P d="M0,56V0H56" map={local(f, x, y, sx, sy)} units={units} stroke={SV.ivory} strokeWidth={1.4} fill="none" />
    <P d="M8,28V8H28" map={local(f, x, y, sx, sy)} units={units} stroke={SV.cyan} strokeWidth={0.9} fill="none" />
  </g>)}</g>;
}

/* ---------- Option B: Shadow Tablet ---------- */
function tabletZone({ frame: f, units, kind }: ZoneArt): ReactNode {
  const o = -7, ban = kind === "ban", m = local(f, 0, 0);
  const ticks: string[] = [];
  for (const q of [0.25, 0.5, 0.75]) {
    const len = q === 0.5 ? 6 : 3.5, x = f.w * q, y = f.h * q, e = -o;
    ticks.push(`M${x},${e}V${e + len}M${x},${f.h - e}V${f.h - e - len}M${e},${y}H${e + len}M${f.w - e},${y}H${f.w - e - len}`);
  }
  return <>
    {/* Beveled obsidian frame around the slot: the card area itself stays clear. */}
    <P d={`M0,0H${f.w}V${f.h}H0Z M${-o},${-o}V${f.h + o}H${f.w + o}V${-o}Z`} map={m} units={units} fill={ban ? SH.obsidianBan : SH.obsidian} fillRule="evenodd" />
    <P d={`M.5,${f.h - 5}V.5H${f.w - 5}`} map={m} units={units} stroke={SH.ameHi} strokeWidth={0.9} fill="none" opacity={0.55} />
    <P d={`M${f.w - .5},5V${f.h - .5}H5`} map={m} units={units} stroke="#000" strokeWidth={1} fill="none" opacity={0.55} />
    <P d={`M${-o},${-o}H${f.w + o}V${f.h + o}H${-o}Z`} map={m} units={units} stroke={SH.gold} strokeWidth={0.85} fill="none" opacity={0.9} />
    <P d={ticks.join("")} map={m} units={units} stroke={SH.goldHi} strokeWidth={0.9} />
    {kind === "emz" ? <g className={css.occfade}>
      <P d={`M10,10H${f.w - 10}V${f.h - 10}H10Z`} map={m} units={units} className={css.march} stroke={SH.ame} strokeWidth={1.1} strokeDasharray="2 6" fill="none" opacity={0.8} />
      <P d={ring(22)} map={local(f, f.w / 2, f.h / 2)} units={units} stroke={SH.goldHi} strokeWidth={0.8} fill="rgb(143 122 255 / .18)" />
      <P d={DIAMOND(8)} map={local(f, f.w / 2, f.h / 2)} units={units} fill={SH.ame} />
    </g> : null}
    {ban ? <P d={(() => { let d = "M0,0"; for (let a = .25; a <= Math.PI * 5; a += .25) d += `L${Math.cos(a) * a * .8},${Math.sin(a) * a * .8}`; return d; })()} map={local(f, f.w / 2, f.h / 2)} units={units} stroke={SH.lilac} strokeWidth={1} fill="none" className={css.sigil} /> : null}
    <g className={css.reticle}>{cornersOf(f, -4).map(([x, y], i) => <g key={i}>
      <P d={DIAMOND(6.5)} map={local(f, x, y)} units={units} fill={SH.ame} />
      <P d={DIAMOND(3)} map={local(f, x, y)} units={units} fill="#120a2e" />
    </g>)}</g>
  </>;
}
function tabletMat(f: Frame, units: number): ReactNode {
  return <g className={css.reticle}>{cornersOf(f, 0).map(([x, y], i) => <g key={i}>
    <P d={DIAMOND(12)} map={local(f, x, y)} units={units} fill="rgb(14 9 34 / .88)" stroke={SH.gold} strokeWidth={0.9} />
    <P d={DIAMOND(7)} map={local(f, x, y)} units={units} fill={SH.ame} />
  </g>)}</g>;
}

/* ---------- Option A: Millennium Filigree ---------- */
function filigreeZone({ frame: f, units, kind }: ZoneArt): ReactNode {
  const ban = kind === "ban", gold = ban ? MF.rose : MF.gold, m = local(f, 0, 0), c = local(f, f.w / 2, f.h / 2);
  const R = Math.min(f.w, f.h) * 0.3;
  return <>
    <P d={`M0,0H${f.w}V${f.h}H0Z`} map={m} units={units} stroke={gold} strokeWidth={0.75} fill="none" opacity={0.6} />
    <g className={css.reticle}>{cornersOf(f, -4).map(([x, y, sx, sy], i) =>
      <P key={i} d="M0,26V9H4.5V4.5H9V0H26" map={local(f, x, y, sx, sy)} units={units} stroke={gold} strokeWidth={1.25} fill="none" />)}</g>
    {[4, f.w - 4].map(x => <g key={x}>
      <P d="M0,-15V15" map={local(f, x, f.h / 2)} units={units} stroke={gold} strokeWidth={0.75} opacity={0.75} />
      <P d="M0,-4L2.6,0L0,4L-2.6,0Z" map={local(f, x, f.h / 2)} units={units} fill={gold} />
    </g>)}
    {kind === "emz" ? <g className={css.occfade}>
      {/* Lapis seed-of-life: six circles round one, with a ring of ticks. */}
      <P d={[ring(R * .42), ...Array.from({ length: 6 }, (_, k) => { const a = k * Math.PI / 3; return ring(R * .42, 22, Math.cos(a) * R * .42, Math.sin(a) * R * .42); })].join(" ")} map={c} units={units} stroke={MF.lapisGlow} strokeWidth={0.8} fill="none" opacity={0.75} />
      <P d={Array.from({ length: 24 }, (_, k) => { const a = k * Math.PI / 12, r2 = R + (k % 2 ? 6 : 10); return `M${Math.cos(a) * (R + 3)},${Math.sin(a) * (R + 3)}L${Math.cos(a) * r2},${Math.sin(a) * r2}`; }).join("")} map={c} units={units} stroke={MF.lapis} strokeWidth={0.7} opacity={0.85} />
    </g> : null}
    {ban ? <g className={css.sigil}>
      <P d={ring(12.5)} map={c} units={units} stroke={MF.rose} strokeWidth={0.9} fill="rgb(8 10 24 / .45)" />
      <P d={ANKH} map={c} units={units} stroke={MF.rose} strokeWidth={1.1} fill="none" />
    </g> : null}
  </>;
}
function filigreeMat(f: Frame, units: number): ReactNode {
  return <g className={css.reticle}>{cornersOf(f, 0).map(([x, y, sx, sy], i) =>
    <P key={i} d="M0,48V14H7V7H14V0H48" map={local(f, x, y, sx, sy)} units={units} stroke={MF.gold} strokeWidth={1.2} fill="none" />)}</g>;
}

/* ---------- The seven reward skins: Ion Drift, Orbital Tide, Razor Wing, River Crown, Thorn Eclipse, Sprout Trail, Frost Paws ----------
 * Ported from the approved design. Their art expects the design's spaced zones, so each zone frame is set in from its
 * cell (`spaced`), and the mat frame reaches past the zone rows so the top and bottom ornaments clear the zones. */
const DARK = "#101621";
type Draw = (d: string, stroke: string, width?: number, fill?: string, opacity?: number, dash?: string) => void;
interface RewardPen {
  f: Frame; a: string; b: string;
  /** Draws in the frame of `map`. */
  at: (map: Map2) => Draw;
}
interface RewardSpec {
  a: string; b: string;
  /** The line along the zone edges. */
  edge: (line: Draw, w: number, h: number, pen: RewardPen) => void;
  /** One corner: `i` runs clockwise from top left, `sy` is -1 on the two bottom corners. Drawn pointing inwards. */
  corner: (d: Draw, i: number, sy: number, pen: RewardPen) => void;
  /** The one larger emblem, in the free area left of the two Extra Monster Zones. */
  emblem: (ink: (d: string, stroke?: string, width?: number, fill?: string, opacity?: number) => void, pen: RewardPen) => void;
  /** Top and bottom mat ornament, its fill and dash, and the gem in its middle. */
  ornament: string; ornamentFill?: string; ornamentDash?: string; gem?: string;
}

const REWARDS: Record<RewardSkinId, RewardSpec> = {
  "ion-drift": {
    a: "#acff38", b: "#edffbd",
    edge: (line, w, h, { a }) => line(`M26 4H${w - 11}L${w - 4} 11V${h - 26}L${w - 26} ${h - 4}H11L4 ${h - 11}V26Z`, a, 1, "none", 0.58),
    corner: (d, i, _sy, { a, b }) => {
      if (i % 2 === 0) {
        d("M0 71V24L24 0H68L58 9H28L9 28V58Z", a, 1, a);
        d("M15 52V29L31 14H47", b, 1.4);
        d("M1 16L16 1H1Z", b, 1, b);
      } else {
        d("M3 55V3H47M10 17V10H30", a, 2);
        d("M12 29L20 21M12 39L20 31M12 49L20 41", b, 2.6);
      }
    },
    emblem: (ink, { f, a, b, at }) => {
      for (let k = 0; k < 3; k++) at(local(f, 84 + k * 54, 133))("M0 55L49 0H93L44 55Z", a, 1, k === 2 ? a : "none", 1 - k * 0.13);
      ink("M-123 42H8L20 30H100L122 8M-54 -40H93", b, 1.6);
    },
    ornament: "M-365 0H-100L-78 13H-28L-14 0H14L28 13H78L100 0H365M-60 5H60",
  },
  "orbital-tide": {
    a: "#7eeeff", b: "#cba3ff",
    edge: (line, w, h, { b }) => line(`M44 6H${w - 44}M44 ${h - 6}H${w - 44}M6 44V${h - 44}M${w - 6} 44V${h - 44}`, b, 1.2, "none", 0.72, "2 5"),
    corner: (d, i, _sy, { a, b }) => {
      d("M2 49Q2 2 49 2", a, 2.2);
      d("M1 30Q14 8 56 12M11 45Q8 17 31 2", b, 1.25);
      d(ring(6, 20, 14, 14), DARK, 1, i % 2 ? a : b);
      d(ring(2.8, 16, 42, 3), a, 1, a);
      d("M4 62Q-6 10 26 3", a, 0.9, "none", 0.8);
    },
    emblem: (ink, { a, b }) => {
      ink(ring(54, 80), b, 1.4);
      ink(ring(75, 80), b, 1, "none", 0.4);
      ink("M-108 46Q-141 18 0 -20Q136 -54 108 -23Q78 14 -62 47Q-92 53 -108 46Z", a, 3);
      ink("M-60 -56Q-85 -16 24 54Q90 96 50 28", b, 2);
      ink(ring(16), a, 2, "#1d4e64");
      ink(ring(7, 20, 68, -34) + ring(4, 20, -56, 4), b, 1, b);
    },
    ornament: "M-250 1Q-120 24 0 4Q120 -14 250 1M-200 0Q0 34 200 0",
    gem: ring(10, 24, 0, 10),
  },
  "razor-wing": {
    a: "#ff6936", b: "#f4e7d9",
    edge: (_line, w, h, { f, a, b, at }) => {
      for (const s of [1, -1]) {
        const d = at(local(f, s === 1 ? 0 : w, 0, s, 1));
        d(`M5 28V${h - 28}`, b, 1.6);
        d(`M11 53V${h - 53}`, a, 2);
      }
    },
    corner: (d, _i, _sy, { a, b }) => {
      d("M1 52V14L14 1H74L58 12H29L13 28V40Z", "#ccd8e4", 1.2, "#43546a");
      d("M13 4H65L53 8H26L5 30V17Z", b, 1, b);
      d("M15 46L15 28L29 15H63L46 20H32Z", a, 1, a);
      d(ring(8, 8, 13, 13), DARK, 1.6, "#738495");
      d(ring(3.3, 8, 13, 13), a, 1, DARK);
    },
    emblem: (ink, { a, b }) => {
      ink("M-137 28L-73 -18L-10 -17L14 -37H93L69 -18H152L78 25H-65Z", b, 2, "#364352");
      ink("M-133 27H66L130 -7L76 30H-133Z", a, 2, a);
      ink("M-114 17L-71 -13H-11L-48 13ZM4 -6L24 -29H70L42 -6Z", b, 1, b);
      ink(ring(29, 12), b, 3, DARK);
      ink(ring(18, 12), a, 4);
      ink(ring(6, 6), b, 2, b);
    },
    ornament: "M-350 0H-83L-66 16H-25L0 32L25 16H66L83 0H350L70 8L53 25H-53L-70 8Z",
    ornamentFill: DARK,
  },
  "river-crown": {
    a: "#52e3ce", b: "#ffc96e",
    edge: (line, w, h, { b }) => line(`M6 6H${w - 6}V${h - 6}H6Z M11 11H${w - 11}V${h - 11}H11Z`, b, 1, "none", 0.85),
    corner: (d, _i, _sy, { a, b }) => {
      d("M2 42V2H42Q12 12 2 42Z", b, 1, "#553823");
      d("M9 9Q26 8 39 3Q30 19 9 9M9 9Q8 26 3 39Q19 30 9 9M9 9Q27 12 30 30Q12 27 9 9Z", b, 1, a);
      d(ring(5, 18, 8, 8), b, 1, b);
      d("M4 44H11V50H4ZM44 4V11H50V4Z", a, 1, a);
    },
    emblem: (ink, { f, a, b, at }) => {
      ink(ring(37, 54, 0, -23), b, 2, b);
      for (const s of [-1, 1]) for (let n = 0; n < 4; n++) {
        const x = 126 - 27 * n, y = 3 - 17 * n;
        at(local(f, 198, 199, s, 1))(`M0 6Q52 ${y - 15} ${x} ${y}Q${x * 0.7} 33 0 6Z`, b, 2, n % 2 ? "#247871" : a);
      }
      ink("M0 51Q-32 13 0 -27Q32 13 0 51Z", b, 2, "#104940");
      ink("M-71 62H71M-41 70H41", b, 2);
    },
    ornament: "M-280 0H-100L-66 13H-30Q0 48 30 13H66L100 0H280M-80 3H80",
  },
  "thorn-eclipse": {
    a: "#ff6397", b: "#efacff",
    edge: (line, w, h, { a }) => line(`M4 54Q19 ${h / 2} 4 ${h - 54} M${w - 4} 54Q${w - 19} ${h / 2} ${w - 4} ${h - 54}`, a, 1.6),
    corner: (d, _i, _sy, { a, b }) => {
      d("M3 67Q22 42 6 24Q-6 -6 24 6Q42 22 67 3M10 34Q35 32 32 10", a, 1.6);
      d("M9 5Q10 22 27 24Q5 31 4 13Z", b, 1, b);
      d("M30 8L49 2L40 12ZM8 30L2 49L12 40ZM24 24L37 37L33 26Z", a, 1, a);
      d(DIAMOND(4), b, 1, b, 0.95);
    },
    emblem: (ink, { f, a, b, at }) => {
      ink(ring(63, 70), a, 1);
      ink(ring(71, 70), b, 1);
      ink("M-22 -53Q-64 37 47 24Q4 90 -44 32Q-78 -12 -22 -53Z", a, 2, a);
      ink("M-122 0L-73 -6L-48 0L-73 6ZM122 0L73 -6L48 0L73 6ZM18 -52L25 -22L45 -14L25 -8L18 16L12 -9L-6 -14L12 -21Z", b, 1, b);
      for (let n = 0; n < 12; n++) at(local(f, 198 + 71 * Math.cos(n * 0.524), 160 + 71 * Math.sin(n * 0.524)))(DIAMOND(4), b, 1, b);
    },
    ornament: "M-250 0Q-100 0 -65 24Q-38 33 0 0Q38 33 65 24Q100 0 250 0M-44 0L0 34L44 0",
  },
  "sprout-trail": {
    a: "#87ef86", b: "#ffe082",
    edge: (line, w, h, { a }) => line(roundedFrame(w, h), a, 2, "none", 0.88, "6 6"),
    corner: (d, i, sy, { a, b }) => {
      if (sy === -1) {
        d("M5 6L3 38L14 15L20 31L24 14L39 26L32 10L54 13L42 4Z", DARK, 1.2, a);
        d("M12 6L8 22M21 7L21 17M28 6L34 14", "#246046", 1.4);
        d("M34 6Q38 23 54 21Q48 6 34 6", b, 1, b);
      } else {
        d("M4 5L17 1L30 9L29 23L16 31L3 22Z", b, 1.5, "#214843");
        d(i === 0 ? "M10 21Q6 9 23 8Q25 25 10 21M10 21L17 15" : "M17 7L10 17H16L14 25L24 13H18Z", i === 0 ? a : b, 1.6, i === 0 ? "none" : b);
      }
    },
    emblem: (ink, { a, b }) => {
      ink("M-110 23Q-100 -39 -23 -25Q-44 32 -110 23ZM110 23Q100 -39 23 -25Q44 32 110 23Z", a, 2, "#246046");
      ink("M-128 39L-47 -9M128 39L47 -9", a, 2);
      ink("M0 -60L52 -30V27L0 61L-52 27V-30Z", b, 4, "#143d32");
      ink("M0 28V-4Q-29 -2 -32 -28Q-4 -30 0 -9Q7 -35 33 -34Q31 -6 5 -4V28Z", a, 2, a);
      ink("M-34 21Q0 1 34 21L0 40Z", b, 1, b);
    },
    ornament: "M-300 0H-60Q0 34 60 0H300",
    ornamentDash: "5 7",
  },
  "frost-paws": {
    a: "#ffc5dc", b: "#95deff",
    edge: (line, w, h, { b }) => line(roundedFrame(w, h), b, 2, "none", 0.88),
    corner: (d, i, sy, { a, b }) => {
      if (sy === 1) {
        d("M3 28Q1 9 5 1L21 9Q29 4 37 7L50 1L49 23Q47 36 26 36Q9 36 3 28Z", DARK, 1.6, i === 0 ? a : b);
        d("M8 7L14 11L8 14ZM45 7L39 11L45 14Z", "#d27297", 1, "#d27297");
        d("M17 19V21M35 19V21M22 24Q24 28 26 24Q28 28 30 24", DARK, 2.5);
        d("M5 21H12M40 21H47", "#fff", 2);
      } else {
        d(ring(7, 16, 16, 14) + ring(3.5, 14, 6, 22) + ring(3.5, 14, 15, 26) + ring(3.5, 14, 25, 22), DARK, 1, a);
        d("M38 3L41 10L48 13L41 16L38 23L35 16L28 13L35 10Z", b, 1, b);
      }
    },
    emblem: (ink, { f, a, b, at }) => {
      ink("M-53 -28L-61 -66L-23 -45Q0 -52 23 -45L61 -66L53 -28Q87 39 0 48Q-88 41 -53 -28Z", b, 3, "#37384e");
      ink("M-26 -6V2M26 -6V2M-9 9Q-6 17 0 10Q7 17 10 9M-78 0L-42 7M78 0L42 7M-75 22H-41M75 22H41", a, 5);
      ink(ring(12, 20, -33, 42) + ring(12, 20, 33, 42), b, 2, a);
      for (const s of [-1, 1]) at(local(f, 198 + 100 * s, 137))("M0 -22L5 -5L19 0L5 6L0 22L-5 6L-19 0L-5 -5Z", b, 1, b);
    },
    ornament: "M-230 0Q-216 20 -202 0Q-188 20 -174 0H-35Q0 34 35 0H174Q188 20 202 0Q216 20 230 0",
  },
};
function roundedFrame(w: number, h: number) { return `M28 7H${w - 28}Q${w - 7} 7 ${w - 7} 28V${h - 28}Q${w - 7} ${h - 7} ${w - 28} ${h - 7}H28Q7 ${h - 7} 7 ${h - 28}V28Q7 7 28 7Z`; }

/** Collects the paths one reward frame draws, in paint order. */
function sheet(spec: RewardSpec, f: Frame, units: number) {
  const paths: ReactNode[] = [];
  const at = (map: Map2): Draw => (d, stroke, width = 1.5, fill = "none", opacity = 1, dash) => {
    paths.push(<P key={paths.length} d={d} map={map} units={units} stroke={stroke} strokeWidth={width} fill={fill} opacity={opacity} strokeDasharray={dash} />);
  };
  return { paths, pen: { f, a: spec.a, b: spec.b, at } satisfies RewardPen };
}
function rewardCorners(spec: RewardSpec, pen: RewardPen, inset: number, size: number) {
  cornersOf(pen.f, inset).forEach(([x, y, sx, sy], i) => spec.corner(pen.at(local(pen.f, x, y, sx, sy, size)), i, sy, pen));
}
function rewardZone(spec: RewardSpec, { frame: f, units, kind }: ZoneArt): ReactNode {
  const { paths, pen } = sheet(spec, f, units);
  spec.edge(pen.at(local(f, 0, 0)), f.w, f.h, pen);
  if (kind === "emz") for (const s of [1, -1]) pen.at(local(f, f.w / 2, s === 1 ? 4 : f.h - 4, 1, s))("M-21 0L0 10L21 0L0 4Z", spec.b, 1, spec.b);
  rewardCorners(spec, pen, -2, 1);
  return <g className={css.reticle}>{paths}</g>;
}
function rewardMat(spec: RewardSpec, f: Frame, units: number): ReactNode {
  const { paths, pen } = sheet(spec, f, units);
  pen.at(local(f, 0, 0))("M12 72V12H1460V868H12Z", spec.a, 1, "none", 0.46);
  const seal = pen.at(local(f, 198, 160));
  spec.emblem((d, stroke = spec.a, width = 2, fill = "none", opacity = 0.94) => seal(d, stroke, width, fill, opacity), pen);
  rewardCorners(spec, pen, -12, 1.65);
  for (const side of [-1, 1]) {
    const d = pen.at(local(f, f.w / 2, side === 1 ? 19 : f.h - 19, 1, side));
    d(spec.ornament, spec.a, 2, spec.ornamentFill ?? "none", 0.9, spec.ornamentDash);
    d(spec.gem ?? "M0 1L12 11L0 21L-12 11Z", spec.b, 1.5, spec.b);
  }
  return <g className={css.reticle}>{paths}</g>;
}
const rewardArt = (spec: RewardSpec): SkinArt => ({ zone: art => rewardZone(spec, art), mat: (f, units) => rewardMat(spec, f, units), spaced: true });

interface SkinArt { zone: (art: ZoneArt) => ReactNode; mat: (f: Frame, units: number) => ReactNode; spaced?: boolean }
const SKINS: Record<MatOverlaySkinId, SkinArt> = {
  "solid-vision": { zone: solidZone, mat: solidMat },
  "shadow-tablet": { zone: tabletZone, mat: tabletMat },
  "millennium-filigree": { zone: filigreeZone, mat: filigreeMat },
  "ion-drift": rewardArt(REWARDS["ion-drift"]),
  "orbital-tide": rewardArt(REWARDS["orbital-tide"]),
  "razor-wing": rewardArt(REWARDS["razor-wing"]),
  "river-crown": rewardArt(REWARDS["river-crown"]),
  "thorn-eclipse": rewardArt(REWARDS["thorn-eclipse"]),
  "sprout-trail": rewardArt(REWARDS["sprout-trail"]),
  "frost-paws": rewardArt(REWARDS["frost-paws"]),
};

/** Which skins are the reward ones, and the corner of one zone as their picker tile (the design's own thumbnail). */
export const isRewardSkin = (skin: MatOverlaySkinId): skin is RewardSkinId => skin in REWARDS;
export function RewardSkinThumb({ skin, className }: { skin: RewardSkinId; className?: string }) {
  const art = useMemo(() => {
    const f: Frame = { q: [{ x: 0, y: 0 }, { x: ZONE_W, y: 0 }, { x: ZONE_W, y: ZONE_H }, { x: 0, y: ZONE_H }], w: ZONE_W, h: ZONE_H };
    return rewardZone(REWARDS[skin], { frame: f, units: 1, kind: "zone", cx: ZONE_W / 2, cy: ZONE_H / 2 });
  }, [skin]);
  return <svg className={className} viewBox="-8 -8 83 83" aria-hidden="true" data-skin={skin}>
    <rect x="-8" y="-8" width="83" height="83" fill="#131821" />
    {art}
  </svg>;
}

/** How far a spaced skin's zone frame sits inside its cell, as a share of a monster cell (the design leaves a gap between zones). */
const GAP_X = 0.06, GAP_Y = 0.05;
/** Where the design's 880-high mat starts and ends against the three zone rows. */
const MAT_TOP = -0.061, MAT_BOTTOM = 1.065;
const inset = (f: Frame, ix: number, iy: number): Frame => {
  const q = [bilinear(f, ix, iy), bilinear(f, f.w - ix, iy), bilinear(f, f.w - ix, f.h - iy), bilinear(f, ix, f.h - iy)];
  return { q, w: f.w - 2 * ix, h: f.h - 2 * iy, plane: perspective(q) };
};

const kindOf = (zone: string): ZoneArt["kind"] => zone.startsWith("EMZ") ? "emz" : zone === "BANISHED" ? "ban" : ["GY", "DECK", "EXTRA"].includes(zone) ? "pile" : "zone";
/** A quad with four finite points; anything else draws nothing, so no path ever holds NaN. */
const validQuad = (q: readonly Pt[]) => q.length === 4 && q.every(p => Number.isFinite(p?.x) && Number.isFinite(p?.y));
/** The label sits just inside the zone edge that is on top in the picture, clear of the card centre. */
function labelPoint(corners: readonly Pt[]): Pt {
  const f: Frame = { q: corners, w: 1, h: 1 };
  const topEdge = bilinear(f, .5, 0).y <= bilinear(f, .5, 1).y;
  return bilinear(f, .5, topEdge ? .12 : .88);
}
const inView = (p: Pt) => p.x > .01 && p.x < .99 && p.y > .01 && p.y < .99;

export interface PharaohOverlayProps {
  projected: readonly PharaohCell[];
  /** The outer mat corners in the picture, clockwise from top left (the calibration's corners). */
  matCorners?: readonly Pt[];
  skin: MatOverlaySkinId;
  /** 0.3 to 1: the whole overlay (lines and labels). */
  opacity: number;
  /** Zones lit for a moment (a card was just seen there). */
  glow?: Record<string, number>;
  /** Zones that hold a tracked card: their label and inner art step back. */
  occupied?: ReadonlySet<string>;
  /** Zones that take the next click. */
  openZones?: readonly string[];
  /** The grid is only a first guess (not calibrated yet). */
  guess?: boolean;
  /** Coordinate scale of the SVG (1 for a 0..1 viewBox, 1000 for 0..1000). */
  units?: number;
  /** Position of the SVG and the label layer (defaults to the full parent). */
  frame?: CSSProperties;
  /** The zone labels as HTML (never stretched); off when the host draws its own. */
  labels?: boolean;
  /** Attributes of the root SVG, such as the host's test id and state flags. */
  svgProps?: Record<string, string | number | boolean | undefined>;
  className?: string;
}

/** The skinned overlay: one SVG (cell polygons keep `data-zone`) and a label layer. */
export function PharaohOverlaySvg({ projected, matCorners, skin, opacity, glow, occupied, openZones, guess = false, units = 1, frame, labels = true, svgProps, className }: PharaohOverlayProps) {
  // The warped geometry depends only on the quads, the skin and the units: opacity, glow, occupied and open zones never re-warp a path.
  const geometry = useMemo(() => {
    const art = SKINS[skin] ?? SKINS["solid-vision"];
    // One design unit per monster zone width: every cell gets its size from the main monster cell, so the sideways Banished cell keeps its shape.
    const ref = projected.find(p => /^M\d$/.test(p.cell.zone))?.cell ?? projected[0]?.cell;
    // A spaced skin draws in a frame set in from each cell by the same distance, so the design's gaps show between zones.
    const gapX = art.spaced && ref ? ref.w * GAP_X : 0, gapY = art.spaced && ref ? ref.h * GAP_Y : 0;
    const scaleX = ref?.w ? ZONE_W / (ref.w - 2 * gapX) : 1, scaleY = ref?.h ? ZONE_H / (ref.h - 2 * gapY) : 1;
    let mat: Frame | undefined;
    if (matCorners?.length === 4 && validQuad(matCorners)) {
      let q = matCorners;
      if (art.spaced) {
        const grid: Frame = { q: matCorners, w: 1, h: 1, plane: perspective(matCorners) };
        q = [bilinear(grid, 0, MAT_TOP), bilinear(grid, 1, MAT_TOP), bilinear(grid, 1, MAT_BOTTOM), bilinear(grid, 0, MAT_BOTTOM)];
      }
      mat = { q, w: MAT_W, h: MAT_H, ...(art.spaced ? { plane: perspective(q) } : {}) };
    }
    const n = (v: number) => Math.round(v * units * 1e4) / 1e4;
    const zones = projected.map(({ cell, corners }) => {
      if (corners.length !== 4 || !validQuad(corners)) return null;
      const inner: Frame = art.spaced ? inset({ q: corners, w: cell.w, h: cell.h, plane: perspective(corners) }, gapX, gapY) : { q: corners, w: cell.w, h: cell.h };
      const f: Frame = { ...inner, w: inner.w * scaleX, h: inner.h * scaleY };
      const kind = kindOf(cell.zone);
      const points = corners.map(p => `${n(p.x)},${n(p.y)}`).join(" ");
      // At the edge in every skin: a zone with no tracked card may still hold a real one.
      return { zone: cell.zone, label: cell.label, kind, points, labelAt: labelPoint(corners), art: f.w > 0 && f.h > 0 ? art.zone({ frame: f, units, kind, cx: f.w / 2, cy: f.h / 2 }) : null };
    }).filter(z => z !== null);
    return { zones, mat: mat ? art.mat(mat, units) : null };
  }, [projected, matCorners, skin, units]);
  const vars = { "--overlay-opacity": String(opacity) } as CSSProperties;
  return <>
    <svg viewBox={`0 0 ${units} ${units}`} preserveAspectRatio="none" aria-hidden="true" className={`${css.svg} ${className ?? ""}`} style={{ ...frame, ...vars }}
      data-skin={skin} data-reward={isRewardSkin(skin) || undefined} data-guess={guess || undefined} data-pharaoh="" {...svgProps}>
      {geometry.mat ? <g className={css.mat}>{geometry.mat}</g> : null}
      {geometry.zones.map(({ zone, kind, points, art }) => {
        const lit = !!glow?.[zone], open = openZones?.includes(zone) || undefined;
        return <g key={zone} className={css.zone} data-kind={kind} data-glow={lit || undefined} data-open={open} data-occupied={occupied?.has(zone) || undefined}>
          <polygon data-zone={zone} data-glow={lit} data-open={open} className={css.cell} vectorEffect="non-scaling-stroke" points={points} />
          {art}
        </g>;
      })}
    </svg>
    {labels ? <div className={css.labels} style={{ ...frame, ...vars }} data-skin={skin} data-reward={isRewardSkin(skin) || undefined} data-guess={guess || undefined} aria-hidden="true">
      {geometry.zones.map(({ zone, label, labelAt: p }) => {
        if (!inView(p)) return null;
        return <span key={zone} className={css.label} style={{ left: `${p.x * 100}%`, top: `${p.y * 100}%` }} data-zone-label={zone}
          data-glow={glow?.[zone] ? true : undefined} data-open={openZones?.includes(zone) || undefined} data-occupied={occupied?.has(zone) || undefined}>
          <i aria-hidden="true" />{label}</span>;
      })}
    </div> : null}
  </>;
}
