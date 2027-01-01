"use client";

import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";
import {
  PIP_ASPECT,
  PIP_EXPANDED_MAX_WIDTH,
  clampPipWidth,
  computePipBounds,
  cornerPosition,
  innerResizeCorner,
  snapToNearestCorner,
  type PipPrefs,
  type PipStageRect,
} from "./pip-state";
import cd from "./command-deck.module.css";

const DRAG_DEADZONE_PX = 6;
const DOUBLE_CLICK_MS = 220;

export type SelfCamPipProps = {
  /** The same frame owns a seat in all layouts, so cameras never remount. */
  mode?: "pip" | "hero" | "split" | "classic";
  splitIndex?: number;
  stageRef: RefObject<HTMLElement | null>;
  prefs: PipPrefs;
  onPrefsChange: (next: PipPrefs) => void;
  onSplit: () => void;
  swapped: boolean;
  onSwap: () => void;
  rotated180: boolean;
  onRotate180: () => void;
  isTurn: boolean;
  seat: number;
  label: string;
  /** A spectator: the small camera is not "mine", nothing rotates, and a big camera carries its player's name. */
  viewer?: boolean;
  color?: string;
  children: ReactNode;
};

type Interaction =
  | { kind: "idle" }
  | {
      kind: "arming";
      pointerId: number;
      startX: number;
      startY: number;
      originX: number;
      originY: number;
    }
  | {
      kind: "dragging";
      pointerId: number;
      startX: number;
      startY: number;
      originX: number;
      originY: number;
      lastX: number;
      lastY: number;
      lastT: number;
      vx: number;
      vy: number;
    }
  | {
      kind: "resizing";
      pointerId: number;
      startX: number;
      startWidth: number;
      dirX: 1 | -1;
    };

export function SelfCamPip({
  mode = "pip",
  splitIndex = 0,
  stageRef,
  prefs,
  onPrefsChange,
  onSplit,
  swapped,
  onSwap,
  rotated180,
  onRotate180,
  isTurn,
  seat,
  label,
  viewer = false,
  color,
  children,
}: SelfCamPipProps) {
  const small = viewer ? "small camera" : "self-view";
  const pipRef = useRef<HTMLDivElement>(null);
  const [stageRect, setStageRect] = useState<PipStageRect>({ width: 1280, height: 720 });
  const [topSafe, setTopSafe] = useState(64);
  const [dock, setDock] = useState({ safe: 82, width: 800 });
  const [expanded, setExpanded] = useState(false);
  const [ghost, setGhost] = useState(false);
  const [dragPos, setDragPos] = useState<{ x: number; y: number } | null>(null);
  const [resizeWidth, setResizeWidth] = useState<number | null>(null);
  const suppressClickRef = useRef(false);
  const interactionRef = useRef<Interaction>({ kind: "idle" });
  const clickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Observe the stage so the floating frame glides cleanly when the window resizes. Drawers overlay it and do not move it.
  // The stage is a parent ref: wait until its mount ref is attached before observing.
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const table = el.closest("[data-command-deck]");
    const hud = table?.querySelector<HTMLElement>('[data-testid="cd-top-hud"]');
    const bar = table?.querySelector<HTMLElement>('[data-testid="cd-dock-wrap"]');
    const measure = () => {
      const rect = el.getBoundingClientRect();
      const width = rect.width || el.clientWidth || 1280;
      const height = rect.height || el.clientHeight || 720;
      const hudRect = hud?.getBoundingClientRect();
      setTopSafe(hudRect?.height ? Math.max(16, hudRect.bottom - rect.top + 10) : 64);
      // The dock is one row on a desktop and two on a phone: keep the self-view above the height it has.
      const barRect = bar?.getBoundingClientRect();
      if (barRect?.height) {
        const next = { safe: Math.round(rect.bottom - barRect.top + 8), width: Math.round(barRect.width) };
        setDock(prev => (prev.safe === next.safe && prev.width === next.width ? prev : next));
      }
      setStageRect(prev => (prev.width === width && prev.height === height ? prev : { width, height }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (hud) ro.observe(hud);
    if (bar) ro.observe(bar);
    return () => ro.disconnect();
  }, [stageRef, mode]);

  // A layout change must not leave a delayed thumbnail click or ghost state behind.
  useEffect(() => {
    if (mode === "pip") return;
    if (clickTimerRef.current) clearTimeout(clickTimerRef.current);
    clickTimerRef.current = null;
    interactionRef.current = { kind: "idle" };
    setExpanded(false); setGhost(false); setDragPos(null); setResizeWidth(null);
  }, [mode]);

  // Clear pending click timer on unmount.
  useEffect(() => () => {
    if (clickTimerRef.current) clearTimeout(clickTimerRef.current);
  }, []);

  // Collapse the expanded self-view on Escape or click outside.
  useEffect(() => {
    if (mode !== "pip" || !expanded) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setExpanded(false);
      }
    };
    const onOutside = (event: PointerEvent) => {
      if (pipRef.current && !pipRef.current.contains(event.target as Node)) {
        setExpanded(false);
      }
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onOutside, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onOutside, true);
    };
  }, [expanded, mode]);

  // Alt-hold X-Ray Ghost Peek.
  useEffect(() => {
    if (mode !== "pip") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Alt") setGhost(true);
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Alt") setGhost(false);
    };
    const onBlur = () => setGhost(false);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [mode]);

  const baseWidth = clampPipWidth(resizeWidth ?? prefs.widthPx, stageRect.width);
  // Expand never makes a hand-resized frame smaller.
  const expandedWidth = Math.max(baseWidth, Math.min(PIP_EXPANDED_MAX_WIDTH, Math.max(320, Math.round(stageRect.width * 0.38))));
  const desiredWidth = expanded ? expandedWidth : baseWidth;
  const dockSafeBottom = desiredWidth + 16 > (stageRect.width - dock.width) / 2 ? dock.safe : 16;
  const bounds = computePipBounds(stageRect, dockSafeBottom);
  bounds.top = topSafe;
  // The HUD and dock can leave less room than the preferred width, especially on a short stage.
  const availableWidth = Math.max(1, Math.min(bounds.right - bounds.left, (bounds.bottom - bounds.top) * PIP_ASPECT));
  const activeWidth = Math.min(availableWidth, expanded && resizeWidth === null ? expandedWidth : baseWidth);
  const activeHeight = Math.round(activeWidth / PIP_ASPECT);
  const snapped = cornerPosition(prefs.corner, activeWidth, activeHeight, bounds);
  const pos = dragPos ?? snapped;
  const resizeCorner = innerResizeCorner(prefs.corner);

  const onBodyPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (mode !== "pip") return;
    if (event.button !== 0 && event.pointerType === "mouse") return;
    if ((event.target as HTMLElement | null)?.closest("[data-pip-control], button, a, input, select, textarea, [role=button]")) return;
    if (expanded && (event.target as HTMLElement)?.closest("[data-pip-cam]")) return;
    suppressClickRef.current = true;
    // Capture at the grip immediately: a fast first move can already be outside the frame.
    // The deadzone still decides whether this gesture is a click or a drag.
    try { event.currentTarget.setPointerCapture?.(event.pointerId); } catch { /* synthetic pointer */ }
    interactionRef.current = {
      kind: "arming",
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: pos.x,
      originY: pos.y,
    };
  };

  const onBodyPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = interactionRef.current;
    if (state.kind === "idle" || state.pointerId !== event.pointerId) return;

    if (state.kind === "resizing") {
      const dx = (event.clientX - state.startX) * state.dirX;
      const nextWidth = clampPipWidth(state.startWidth + dx, stageRect.width);
      setResizeWidth(nextWidth);
      return;
    }

    const dx = event.clientX - state.startX;
    const dy = event.clientY - state.startY;

    if (state.kind === "arming") {
      if (Math.hypot(dx, dy) <= DRAG_DEADZONE_PX) return;
      if (clickTimerRef.current) {
        clearTimeout(clickTimerRef.current);
        clickTimerRef.current = null;
      }
      setExpanded(false);
      try {
        event.currentTarget.setPointerCapture?.(event.pointerId);
      } catch {
        /* jsdom / synthetic pointer */
      }
      interactionRef.current = {
        kind: "dragging",
        pointerId: state.pointerId,
        startX: state.startX,
        startY: state.startY,
        originX: state.originX,
        originY: state.originY,
        lastX: event.clientX,
        lastY: event.clientY,
        lastT: performance.now(),
        vx: 0,
        vy: 0,
      };
      setDragPos({ x: state.originX + dx, y: state.originY + dy });
      return;
    }

    if (state.kind === "dragging") {
      const now = performance.now();
      const dt = Math.max(8, now - state.lastT);
      const vx = (event.clientX - state.lastX) / dt;
      const vy = (event.clientY - state.lastY) / dt;
      state.lastX = event.clientX;
      state.lastY = event.clientY;
      state.lastT = now;
      state.vx = vx;
      state.vy = vy;
      setDragPos({ x: state.originX + dx, y: state.originY + dy });
    }
  };

  const finishInteraction = (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const state = interactionRef.current;
    if (state.kind === "idle" || state.pointerId !== event.pointerId) return;
    interactionRef.current = { kind: "idle" };
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture?.(event.pointerId);
      }
    } catch {
      /* ignore */
    }

    if (state.kind === "resizing") {
      const finalWidth = resizeWidth;
      setResizeWidth(null);
      if (!cancelled && finalWidth !== null && finalWidth !== prefs.widthPx) {
        onPrefsChange({ ...prefs, widthPx: finalWidth });
      }
      return;
    }

    if (state.kind === "dragging") {
      const finalPos = dragPos ?? pos;
      setDragPos(null);
      if (!cancelled) {
        const cx = finalPos.x + activeWidth / 2;
        const cy = finalPos.y + activeHeight / 2;
        const nextCorner = snapToNearestCorner(cx, cy, state.vx, state.vy, bounds);
        if (nextCorner !== prefs.corner) {
          onPrefsChange({ ...prefs, corner: nextCorner });
        }
      }
      return;
    }

    if (state.kind === "arming" && !cancelled) {
      if (clickTimerRef.current) {
        clearTimeout(clickTimerRef.current);
        clickTimerRef.current = null;
        setExpanded(false);
        onSplit();
      } else {
        clickTimerRef.current = setTimeout(() => {
          clickTimerRef.current = null;
          setExpanded(prev => !prev);
        }, DOUBLE_CLICK_MS);
      }
    }
  };

  const onResizePointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (event.button !== 0 && event.pointerType === "mouse") return;
    if (clickTimerRef.current) {
      clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }
    setExpanded(false);
    setResizeWidth(activeWidth);
    const dirX: 1 | -1 = resizeCorner === "tl" || resizeCorner === "bl" ? -1 : 1;
    interactionRef.current = {
      kind: "resizing",
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: activeWidth,
      dirX,
    };
    try {
      pipRef.current?.setPointerCapture?.(event.pointerId);
    } catch {
      /* jsdom */
    }
  };

  const splitWidth = Math.max(1, (stageRect.width - 32) / 2);
  // A phone stacks the two cameras above the dock; side by side they would be two slivers.
  const stacked = stageRect.width < 640;
  const stackHeight = Math.max(1, (stageRect.height - topSafe - dock.safe - 8) / 2);
  const frame = mode === "pip"
    ? { width: activeWidth, height: activeHeight, x: pos.x, y: pos.y }
    : mode === "split"
      ? stacked ? { width: Math.max(1, stageRect.width - 24), height: stackHeight, x: 12, y: topSafe + splitIndex * (stackHeight + 8) } : { width: splitWidth, height: Math.max(1, stageRect.height - topSafe - 10), x: 12 + splitIndex * (splitWidth + 8), y: topSafe }
      : { width: stageRect.width, height: stageRect.height, x: 0, y: 0 };

  return (
    <div
      ref={pipRef}
      className={mode === "classic" ? cd.classicFrame : cd.pipFrame}
      data-dc={mode === "classic" ? undefined : "card"}
      role="region"
      aria-label={mode === "pip" ? `${label} ${small}` : viewer ? `${label}'s camera` : `${label} camera and field`}
      data-testid={mode === "pip" ? "cd-self-pip" : `cd-seat-frame-${seat}`}
      data-cd-frame={mode}
      data-cd-hero={mode === "hero" ? seat : undefined}
      data-cd-split-seat={mode === "split" ? seat : undefined}
      data-cd-pip={mode === "pip" ? seat : undefined}
      data-corner={prefs.corner}
      data-cd-stacked={mode === "split" && stacked ? "" : undefined}
      data-expanded={expanded ? "true" : undefined}
      data-dragging={dragPos !== null ? "true" : undefined}
      data-resizing={resizeWidth !== null ? "true" : undefined}
      data-ghost={ghost ? "true" : undefined}
      data-turn={isTurn ? "true" : undefined}
      style={mode === "classic" ? undefined : {
        width: frame.width,
        height: frame.height,
        transform: `translate3d(${Math.round(frame.x)}px, ${Math.round(frame.y)}px, 0)`,
      }}
      onPointerDownCapture={event => {
        // Card notices and player tools are portaled out of the seat. React still bubbles their events here.
        if (!event.currentTarget.contains(event.target as Node)) return;
        if ((event.target as HTMLElement)?.closest("button, a, input, select, textarea, [data-pip-control]")) {
          if (clickTimerRef.current) clearTimeout(clickTimerRef.current);
          clickTimerRef.current = null;
          suppressClickRef.current = false;
          return;
        }
        suppressClickRef.current = false;
        onBodyPointerDown(event);
        // The thumbnail gesture owns the press; expand first to identify cards on the feed.
        if (interactionRef.current.kind === "arming") event.stopPropagation();
      }}
      onClickCapture={event => {
        if (suppressClickRef.current) {
          suppressClickRef.current = false;
          event.stopPropagation();
        }
      }}
      onPointerMove={onBodyPointerMove}
      onPointerUp={event => finishInteraction(event, false)}
      onPointerCancel={event => finishInteraction(event, true)}
    >
      {mode === "pip" ? <><div className={cd.pipGrip} title={`Drag ${viewer ? "this camera" : "self-view"} to any corner`} aria-label={`Drag ${viewer ? "this camera" : "self-view"} to any corner`} data-testid="cd-pip-grip"><span aria-hidden="true">⠿</span><span>{label}</span></div><div className={cd.pipToolbar} data-pip-control="" data-testid="cd-pip-toolbar">
        <button type="button" className={cd.pipCtrlBtn} data-pip-control=""
          aria-label={`${expanded ? "Collapse" : "Expand"} ${small}`}
          aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>⤢</button>
        <button
          type="button"
          className={cd.pipCtrlBtn}
          data-pip-control=""
          data-testid="cd-pip-swap"
          aria-pressed={swapped}
          title={viewer ? "Swap the two cameras" : swapped ? "Return opponent to main view" : "Swap your camera to main view"}
          onPointerDown={event => event.stopPropagation()}
          onClick={event => {
            event.stopPropagation();
            onSwap();
          }}
        >
          Swap
        </button>
        <button
          type="button"
          className={cd.pipCtrlBtn}
          data-pip-control=""
          data-testid="cd-pip-split"
          title="Switch to 50/50 split view"
          onPointerDown={event => event.stopPropagation()}
          onClick={event => {
            event.stopPropagation();
            setExpanded(false);
            onSplit();
          }}
        >
          Split
        </button>
        {viewer ? null : <button
          type="button"
          className={cd.pipCtrlBtn}
          data-pip-control=""
          data-testid="cd-pip-rotate"
          aria-pressed={rotated180}
          title="Rotate your camera 180° (saved)"
          onPointerDown={event => event.stopPropagation()}
          onClick={event => {
            event.stopPropagation();
            onRotate180();
          }}
        >
          180°
        </button>}
      </div>

      <button
        type="button"
        className={cd.pipResize}
        data-pip-control=""
        data-testid="cd-pip-resize"
        data-resize-corner={resizeCorner}
        aria-label={`Resize ${small}`}
        title={`Drag to resize ${small}`}
        onPointerDown={onResizePointerDown}
      /></> : null}

      {viewer && (mode === "hero" || mode === "split") ? <span className={cd.nameTag} data-testid={`cd-camera-name-${seat}`} data-turn={isTurn ? "true" : undefined}>
        <span className={cd.lpPipDot} style={{ "--c": color } as CSSProperties} />{label}
      </span> : null}
      <div className={cd.pipBody}>{children}</div>
    </div>
  );
}
