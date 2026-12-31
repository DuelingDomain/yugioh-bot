"use client";

import { useEffect, useRef, useState } from "react";
import { Check, LoaderCircle, RotateCw, ScanLine } from "lucide-react";
import { proposeMatGrid, type FieldCalibration, type PlayerSide } from "@yugidraft/vision";
import { cx, SheetButton } from "@/components/duel/sheet-ui";
import type { FeedRotation } from "@/lib/remote/feed-rotation";
import { searchMatZones, type MatSearchMiss } from "@/lib/remote/mat-search";
import s from "./zones-nudge.module.css";

const MISSED: Record<MatSearchMiss, string> = {
  dark: "The picture is too dark. Add light, then try again.",
  partial: "Only part of the mat is in view. Show its full width, or adjust the grid.",
  none: "No printed zones found. Adjust the grid to your mat.",
};
type Phase = "ask" | "looking" | "found" | "dark" | "missed";

/**
 * The one zones step of the lobby: Detect zones, see the grid on the live picture, confirm. It asks; it never blocks.
 * Every state has a way on without zones. `draft` is the grid on the picture that is not saved yet; the parent draws it.
 * Grids here belong to the camera's own picture; `rotation` only sets how the search looks at it.
 */
export function ZonesNudge({ video, side, saved, check = false, skipped, rotation, draft, onDraft, onConfirm, onAdjust, onSkip, compact = false }: {
  video: () => HTMLVideoElement | null; /** The likely side of the player in the camera's own picture. */ side: PlayerSide;
  /** Zones are saved for this camera and picture shape. */ saved: boolean; /** Saved zones that must be checked again. */ check?: boolean; /** The player goes on without zones. */ skipped: boolean;
  rotation: FeedRotation; draft: FieldCalibration | null; onDraft: (grid: FieldCalibration | null) => void;
  onConfirm: (grid: FieldCalibration) => void; /** Open the full editor, on the draft when there is one. */ onAdjust: () => void; onSkip: () => void; /** One row, for the DuelCam dock. */ compact?: boolean;
}) {
  const [phase, setPhase] = useState<Phase>("ask"), [miss, setMiss] = useState<MatSearchMiss>("none"), [sure, setSure] = useState(true);
  const search = useRef<AbortController | null>(null);
  useEffect(() => () => search.current?.abort(), []);
  const stop = () => { search.current?.abort(); search.current = null; };
  async function detect() {
    const element = video();
    if (search.current || !element?.videoWidth) return;
    const controller = search.current = new AbortController();
    setPhase("looking"); onDraft(null);
    try {
      const shownSide = rotation.side(side);
      const result = await searchMatZones(element, { side: shownSide, rotated: rotation.rotated, signal: controller.signal });
      if ("grid" in result) { onDraft(rotation.grid(result.grid)); setSure(result.fit.confidence === "high" && !result.fit.flags.sideByPrior); setPhase("found"); return; }
      setMiss(result.miss);
      if (result.miss === "dark") { setPhase("dark"); return; }
      onDraft(rotation.grid(proposeMatGrid(element.videoWidth / element.videoHeight, { playerSide: shownSide, mirrored: false }))); setPhase("missed");
    } catch { /* Stopped by the player or closed. */ }
    finally { if (search.current === controller) search.current = null; }
  }
  const skip = () => { stop(); onDraft(null); setPhase("ask"); onSkip(); };
  const adjust = () => { stop(); setPhase("ask"); onAdjust(); };
  // The draft is gone (saved or cancelled in the editor): the result line goes with it.
  const now: Phase = (phase === "found" || phase === "missed") && !draft ? "ask" : phase;
  const state = now !== "ask" ? now : saved ? "saved" : check ? "check" : skipped ? "skipped" : "ask";
  const again = <SheetButton size="sm" kind="secondary" className={s.button} onClick={() => void detect()} data-testid="zones-nudge-again"><RotateCw size={14} strokeWidth={1.8} aria-hidden /> Try again</SheetButton>;
  const without = <SheetButton size="sm" kind="quiet" className={s.button} onClick={skip} data-testid="zones-nudge-skip">Continue without zones</SheetButton>;
  const adjustButton = (kind: "primary" | "secondary") => <SheetButton size="sm" kind={kind} className={s.button} onClick={adjust} data-testid="zones-nudge-adjust">{kind === "primary" ? "Adjust grid" : "Adjust"}</SheetButton>;
  const detectButton = (kind: "primary" | "secondary") => <SheetButton size="sm" kind={kind} className={s.button} onClick={() => void detect()} data-testid="zones-nudge-detect"><ScanLine size={15} strokeWidth={1.8} aria-hidden /> Detect zones</SheetButton>;
  const text = state === "looking" ? "Looking for your zones…" : state === "found" ? sure ? "Zones found. Do they fit your mat?" : "Best guess. Do the zones fit your mat?"
    : state === "dark" || state === "missed" ? MISSED[miss] : state === "saved" ? "Zones saved" : state === "check" ? "Check your saved zones." : state === "skipped" ? "Playing without zones" : "Line up the zones with your mat (optional).";
  return <div className={cx(s.nudge, compact && s.compact)} data-testid="zones-nudge" data-state={state}>
    <p className={s.text} role="status" aria-live="polite">
      {state === "looking" ? <LoaderCircle size={15} className={s.spin} aria-hidden /> : state === "saved" || state === "found" ? <Check size={15} strokeWidth={2} aria-hidden /> : null}{text}</p>
    <div className={s.actions}>
      {state === "looking" ? <SheetButton size="sm" kind="secondary" className={s.button} onClick={() => { stop(); setPhase("ask"); }}>Stop</SheetButton>
        : state === "found" ? <><SheetButton size="sm" kind="primary" className={s.button} onClick={() => { if (draft) onConfirm(draft); setPhase("ask"); }} data-testid="zones-nudge-confirm">Looks right</SheetButton>{adjustButton("secondary")}{without}</>
        : state === "missed" ? <>{adjustButton("primary")}{again}{without}</>
        : state === "dark" ? <>{again}{adjustButton("secondary")}{without}</>
        : state === "saved" ? adjustButton("secondary")
        : state === "check" ? <>{adjustButton("primary")}{detectButton("secondary")}{without}</>
        : state === "skipped" ? detectButton("secondary")
        : <>{detectButton("primary")}{without}</>}
    </div>
  </div>;
}
