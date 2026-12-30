export type PipCorner = "br" | "bl" | "tr" | "tl";
export type PipLayout = "pip" | "split";

export interface PipPrefs {
  corner: PipCorner;
  widthPx: number;
  layout: PipLayout;
}

export interface PipStageRect {
  width: number;
  height: number;
}

export interface PipBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export const PIP_STORAGE_KEY = "dd-command-deck-pip:v1";
export const PIP_ASPECT = 16 / 9;
export const PIP_MIN_WIDTH = 200;
export const PIP_MAX_WIDTH = 700;
/** Cap for the click-to-expand size. A larger hand-resized width wins over it. */
export const PIP_EXPANDED_MAX_WIDTH = 624;
export const PIP_DEFAULT_WIDTH = 260;

export const DEFAULT_PIP_PREFS: PipPrefs = {
  corner: "br",
  widthPx: PIP_DEFAULT_WIDTH,
  layout: "pip",
};

const VALID_CORNERS = new Set<PipCorner>(["br", "bl", "tr", "tl"]);
const VALID_LAYOUTS = new Set<PipLayout>(["pip", "split"]);

export function readPipPrefs(): PipPrefs {
  if (typeof window === "undefined") return { ...DEFAULT_PIP_PREFS };
  try {
    const raw = window.localStorage.getItem(PIP_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PIP_PREFS };
    const parsed = JSON.parse(raw) as Partial<PipPrefs>;
    const corner = parsed.corner && VALID_CORNERS.has(parsed.corner) ? parsed.corner : DEFAULT_PIP_PREFS.corner;
    const layout = parsed.layout && VALID_LAYOUTS.has(parsed.layout) ? parsed.layout : DEFAULT_PIP_PREFS.layout;
    const widthPx = typeof parsed.widthPx === "number" && Number.isFinite(parsed.widthPx)
      ? Math.max(PIP_MIN_WIDTH, Math.min(PIP_MAX_WIDTH, Math.round(parsed.widthPx)))
      : DEFAULT_PIP_PREFS.widthPx;
    return { corner, widthPx, layout };
  } catch {
    return { ...DEFAULT_PIP_PREFS };
  }
}

export function writePipPrefs(prefs: PipPrefs): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(PIP_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    /* storage blocked */
  }
}

/** Clamps PiP width to `[200, min(700, stageWidth - 32)]` (always keeping `min <= max`). */
export function clampPipWidth(widthPx: number, stageWidth: number): number {
  const maxByStage = stageWidth > 0 ? Math.floor(stageWidth - 32) : PIP_MAX_WIDTH;
  const max = Math.max(PIP_MIN_WIDTH, Math.min(PIP_MAX_WIDTH, maxByStage));
  return Math.max(PIP_MIN_WIDTH, Math.min(max, Math.round(widthPx)));
}

/** Computes safe-area snap bounds inside the stage container, clearing top HUD and dock. Drawers overlay the frame; they do not move it. */
export function computePipBounds(
  stageRect: PipStageRect,
  dockSafeBottom: number,
): PipBounds {
  const inset = 16;
  const topSafe = 64;
  const left = inset;
  const top = topSafe;
  const right = Math.max(left, stageRect.width - inset);
  const bottom = Math.max(top, stageRect.height - Math.max(inset, dockSafeBottom));
  return { left, top, right, bottom };
}

/** Velocity-projected nearest-corner snap (`vx`/`vy` in px/ms, projected 140 ms ahead). */
export function snapToNearestCorner(
  x: number,
  y: number,
  vx: number,
  vy: number,
  bounds: PipBounds,
): PipCorner {
  const px = x + vx * 140;
  const py = y + vy * 140;
  const targets: readonly { corner: PipCorner; cx: number; cy: number }[] = [
    { corner: "tl", cx: bounds.left, cy: bounds.top },
    { corner: "tr", cx: bounds.right, cy: bounds.top },
    { corner: "bl", cx: bounds.left, cy: bounds.bottom },
    { corner: "br", cx: bounds.right, cy: bounds.bottom },
  ];
  let best: PipCorner = "br";
  let bestDist = Infinity;
  for (const target of targets) {
    const dist = Math.hypot(px - target.cx, py - target.cy);
    if (dist < bestDist) {
      bestDist = dist;
      best = target.corner;
    }
  }
  return best;
}

/** Computes top-left `(x, y)` coordinates for a floating frame of `widthPx × heightPx` anchored to `corner` within `bounds`. */
export function cornerPosition(
  corner: PipCorner,
  widthPx: number,
  heightPx: number,
  bounds: PipBounds,
): { x: number; y: number } {
  const maxX = Math.max(bounds.left, bounds.right - widthPx);
  const maxY = Math.max(bounds.top, bounds.bottom - heightPx);
  const x = corner === "tl" || corner === "bl" ? bounds.left : maxX;
  const y = corner === "tl" || corner === "tr" ? bounds.top : maxY;
  return { x, y };
}

/** Inner corner facing the viewport center for the aspect-locked diagonal resize handle. */
export function innerResizeCorner(corner: PipCorner): PipCorner {
  switch (corner) {
    case "br": return "tl";
    case "bl": return "tr";
    case "tr": return "bl";
    case "tl": return "br";
  }
}
