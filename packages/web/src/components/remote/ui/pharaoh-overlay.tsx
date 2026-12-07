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

/** A quad (top-left, top-right, bottom-right, bottom-left in its own frame) and its size in design units. */
interface Frame { q: readonly Pt[]; w: number; h: number }
type Map2 = (x: number, y: number) => Pt;

const ZONE_W = 160, ZONE_H = 228, MAT_W = 1472, MAT_H = 880, GLYPH_SCALE = 2.6;
const lerp = (a: Pt, b: Pt, t: number): Pt => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
/** Bilinear point of a quad at design units (px, py); outside points extrapolate along the same edges. */
const bilinear = (f: Frame, px: number, py: number): Pt => { const u = px / f.w, v = py / f.h; return lerp(lerp(f.q[0], f.q[1], u), lerp(f.q[3], f.q[2], u), v); };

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

const EYE = "M-20,-10Q0,-17 21,-9 M-19,-1Q0,-14 19,-1Q0,8 -19,-1Z M-3,5L-7,15 M5,4Q12,12 16,10Q20,7 16,5";
const ANKH = "M0,-2.5Q-4.2,-3 -3.6,-6.2Q-2.6,-9.4 0,-9.4Q2.6,-9.4 3.6,-6.2Q4.2,-3 0,-2.5Z M-5.2,-1.4H5.2 M0,-2.5V8.5";
const DIAMOND = (r: number) => `M0,${-r}L${r},0L0,${r}L${-r},0Z`;

const SV = { ivory: "#f6e9c6", cyan: "#53e2ff", violet: "#a58bff", rose: "#f2a3c7", roseIvory: "#ffe1ee" };
const SH = { gold: "#d6b46a", goldHi: "#ead293", ame: "#8f7aff", ameHi: "#c9baff", lilac: "#b9a8ff", obsidian: "rgb(28 20 66 / .62)", obsidianBan: "rgb(64 38 120 / .62)" };
const MF = { gold: "#f3d68a", antique: "#a77d2f", lapis: "#2d6cdf", lapisGlow: "#64a8ff", rose: "#e7a891" };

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
function solidGlyph(f: Frame, x: number, y: number, units: number, i: number): ReactNode {
  const m = local(f, x, y, 1, 1, GLYPH_SCALE);
  return <g key={i} className={css.glyph} data-testid="mat-corner-glyph">
    <P d={ring(18, 36)} map={m} units={units} stroke={SV.cyan} strokeWidth={1.1} fill="none" strokeDasharray="4 4" />
    <P d={ring(12.5)} map={m} units={units} stroke={SV.ivory} strokeWidth={0.9} fill="rgb(3 12 22 / .6)" />
    <P d="M-27,0H-14M14,0H27M0,-27V-14M0,14V27" map={m} units={units} stroke={SV.ivory} strokeWidth={1.1} />
    <P d={EYE} map={local(f, x, y + 1.5 * GLYPH_SCALE, 1, 1, GLYPH_SCALE * 0.38)} units={units} stroke={SV.cyan} strokeWidth={1} fill="none" />
    <P d={ring(1.6, 10, 0, 0.6)} map={m} units={units} fill={SV.ivory} />
  </g>;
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
function tabletGlyph(f: Frame, x: number, y: number, units: number, i: number): ReactNode {
  const m = local(f, x, y, 1, 1, GLYPH_SCALE);
  return <g key={i} className={css.glyph} data-testid="mat-corner-glyph">
    <P d={ring(15)} map={m} units={units} stroke={SH.ame} strokeWidth={1} fill="rgb(12 8 30 / .68)" />
    <P d={ring(19, 36)} map={m} units={units} stroke={SH.gold} strokeWidth={0.7} fill="none" opacity={0.8} />
    <P d="M0,-10L9,6.5H-9Z" map={m} units={units} stroke={SH.goldHi} strokeWidth={1} fill="none" />
    <P d="M-4,1.4Q0,-2 4,1.4Q0,3.4 -4,1.4Z" map={m} units={units} fill={SH.lilac} />
    <P d="M-27,0H-19M19,0H27M0,-27V-19M0,19V27" map={m} units={units} stroke="#a996ff" strokeWidth={1.1} />
    <P d="M0,-21.5L2,-19L0,-16.5L-2,-19Z M0,21.5L2,19L0,16.5L-2,19Z M-21.5,0L-19,2L-16.5,0L-19,-2Z M21.5,0L19,2L16.5,0L19,-2Z" map={m} units={units} fill={SH.ame} />
  </g>;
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
function filigreeGlyph(f: Frame, x: number, y: number, units: number, i: number): ReactNode {
  const m = local(f, x, y, 1, 1, GLYPH_SCALE);
  return <g key={i} className={css.glyph} data-testid="mat-corner-glyph">
    <P d={ring(13)} map={m} units={units} stroke={MF.gold} strokeWidth={1} fill="rgb(6 9 22 / .6)" />
    <P d={ring(17.5, 40)} map={m} units={units} stroke={MF.antique} strokeWidth={1} fill="none" strokeDasharray="1.5 3" opacity={0.8} />
    <P d="M-25,0H-15M15,0H25M0,-25V-15M0,15V25" map={m} units={units} stroke={MF.gold} strokeWidth={1} />
    <P d={EYE} map={local(f, x, y + 1.5 * GLYPH_SCALE, 1, 1, GLYPH_SCALE * 0.42)} units={units} stroke={MF.gold} strokeWidth={1} fill="none" />
    <P d={ring(1.8, 10, 0, 0.7)} map={m} units={units} fill={MF.lapisGlow} />
  </g>;
}
function filigreeMat(f: Frame, units: number): ReactNode {
  return <g className={css.reticle}>{cornersOf(f, 0).map(([x, y, sx, sy], i) =>
    <P key={i} d="M0,48V14H7V7H14V0H48" map={local(f, x, y, sx, sy)} units={units} stroke={MF.gold} strokeWidth={1.2} fill="none" />)}</g>;
}

const SKINS: Record<MatOverlaySkinId, { zone: (art: ZoneArt) => ReactNode; glyph: typeof solidGlyph; mat: typeof solidMat }> = {
  "solid-vision": { zone: solidZone, glyph: solidGlyph, mat: solidMat },
  "shadow-tablet": { zone: tabletZone, glyph: tabletGlyph, mat: tabletMat },
  "millennium-filigree": { zone: filigreeZone, glyph: filigreeGlyph, mat: filigreeMat },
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
  cornerGlyphs: boolean;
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
export function PharaohOverlaySvg({ projected, matCorners, skin, opacity, cornerGlyphs, glow, occupied, openZones, guess = false, units = 1, frame, labels = true, svgProps, className }: PharaohOverlayProps) {
  // The warped geometry depends only on the quads, the skin and the units: opacity, glow, occupied and open zones never re-warp a path.
  const geometry = useMemo(() => {
    const art = SKINS[skin] ?? SKINS["solid-vision"];
    // One design unit per monster zone width: every cell gets its size from the main monster cell, so the sideways Banished cell keeps its shape.
    const ref = projected.find(p => /^M\d$/.test(p.cell.zone))?.cell ?? projected[0]?.cell;
    const scaleX = ref?.w ? ZONE_W / ref.w : 1, scaleY = ref?.h ? ZONE_H / ref.h : 1;
    const mat: Frame | undefined = matCorners?.length === 4 && validQuad(matCorners) ? { q: matCorners, w: MAT_W, h: MAT_H } : undefined;
    const n = (v: number) => Math.round(v * units * 1e4) / 1e4;
    const zones = projected.map(({ cell, corners }) => {
      if (corners.length !== 4 || !validQuad(corners)) return null;
      const f: Frame = { q: corners, w: cell.w * scaleX, h: cell.h * scaleY };
      const kind = kindOf(cell.zone);
      const points = corners.map(p => `${n(p.x)},${n(p.y)}`).join(" ");
      const label = labelPoint(corners);
      return { zone: cell.zone, label: cell.label, kind, points, labelAt: label, art: f.w > 0 && f.h > 0 ? art.zone({ frame: f, units, kind, cx: f.w / 2, cy: f.h / 2 }) : null };
    }).filter(z => z !== null);
    return { zones, mat: mat ? art.mat(mat, units) : null, glyphs: mat ? cornersOf(mat, 0).map(([x, y], i) => art.glyph(mat, x, y, units, i)) : null };
  }, [projected, matCorners, skin, units]);
  const vars = { "--overlay-opacity": String(opacity) } as CSSProperties;
  return <>
    <svg viewBox={`0 0 ${units} ${units}`} preserveAspectRatio="none" aria-hidden="true" className={`${css.svg} ${className ?? ""}`} style={{ ...frame, ...vars }}
      data-skin={skin} data-guess={guess || undefined} data-pharaoh="" {...svgProps}>
      {geometry.mat ? <g className={css.mat}>{geometry.mat}</g> : null}
      {geometry.zones.map(({ zone, kind, points, art }) => {
        const lit = !!glow?.[zone], open = openZones?.includes(zone) || undefined;
        return <g key={zone} className={css.zone} data-kind={kind} data-glow={lit || undefined} data-open={open} data-occupied={occupied?.has(zone) || undefined}>
          <polygon data-zone={zone} data-glow={lit} data-open={open} className={css.cell} vectorEffect="non-scaling-stroke" points={points} />
          {art}
        </g>;
      })}
      {geometry.glyphs && cornerGlyphs ? <g className={css.glyphs} data-testid="mat-corner-glyphs-layer">{geometry.glyphs}</g> : null}
    </svg>
    {labels ? <div className={css.labels} style={{ ...frame, ...vars }} data-skin={skin} data-guess={guess || undefined} aria-hidden="true">
      {geometry.zones.map(({ zone, label, labelAt: p }) => {
        if (!inView(p)) return null;
        return <span key={zone} className={css.label} style={{ left: `${p.x * 100}%`, top: `${p.y * 100}%` }} data-zone-label={zone}
          data-glow={glow?.[zone] ? true : undefined} data-open={openZones?.includes(zone) || undefined} data-occupied={occupied?.has(zone) || undefined}>
          <i aria-hidden="true" />{label}</span>;
      })}
    </div> : null}
  </>;
}
