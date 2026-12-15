"use client";

import { useEffect, useId, useRef } from "react";
import { useCardDetection } from "@/lib/remote/zone-grid";
import { setRecognitionMode } from "./recognition-backend";
import { useRecognitionGpuStatus } from "./recognition-setting";
import { Icon } from "./icons";
import s from "./remote-ui.module.css";

export type SeatControlsProps = {
  /** Virtual field toggle (W). Turns the virtual board on/off independently of Auto-detect. */
  field?: { on: boolean; onToggle: () => void };
  /** My zone overlay on my camera (G). Absent until my zone grid exists. */
  overlay?: { on: boolean; onToggle: () => void };
  onSettings: () => void;
};

/** On: a filled check. Off: an empty ring, so the switch still reads as a switch. */
const Mark = ({ on }: { on: boolean }) => <i className={s.smark} aria-hidden="true">{on ? <Icon name="check" /> : null}</i>;

/**
 * DuelCam: the everyday switches for my own mat, in my seat header right above my camera.
 * Auto-detect (it also opens the virtual board), Overlay (G), GPU / CPU and Settings (,). An On switch is filled violet with a
 * check; an Off switch keeps its border and an empty ring. No gold. On a narrow seat GPU / CPU and Settings move into More.
 */
export function SeatControls({ field, overlay, onSettings }: SeatControlsProps) {
  const detection = useCardDetection();
  const { recognition, onCpu } = useRecognitionGpuStatus();
  const auto = !!detection?.autoDetect;
  const ms = recognition.ms ? ` · ${recognition.ms} ms` : "";
  const engine = () => setRecognitionMode(onCpu ? "gpu" : "cpu");
  const engineLabel = `Card recognition on the ${onCpu ? "CPU" : "GPU"}. Switch to the ${onCpu ? "GPU" : "CPU"}`;
  const menuId = useId(), more = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null);
  // More opens in the top layer (popover), so the seat header cannot cut it; it is placed under its button.
  useEffect(() => {
    const box = menu.current; if (!box) return;
    const place = (event: Event) => {
      if ((event as Event & { newState?: string }).newState !== "open" || !more.current) return;
      const rect = more.current.getBoundingClientRect();
      box.style.top = `${Math.round(rect.bottom + 6)}px`;
      box.style.right = `${Math.max(8, Math.round(window.innerWidth - rect.right))}px`;
    };
    box.addEventListener("beforetoggle", place);
    return () => box.removeEventListener("beforetoggle", place);
  }, []);
  const closeMenu = () => { try { menu.current?.hidePopover?.(); } catch { /* not open */ } };
  return <span className={s.sctl} role="group" aria-label="My mat" data-testid="seat-controls">
    {detection ? <button type="button" className={s.spill} aria-pressed={auto} data-testid="seat-auto-detect" aria-label="Auto-detect"
      title={auto ? "Auto-detect is on. Click to turn it off (Tap to identify)" : "Turn on Auto-detect to automatically read cards on your mat"}
      onClick={() => detection.set(!auto)}>
      <Icon name="scan" /><span className={s.slbl}>Auto-detect</span><Mark on={auto} /></button> : null}
    {field ? <button type="button" className={s.spill} aria-pressed={auto && field.on} aria-disabled={detection && !auto ? "true" : undefined}
      style={detection && !auto ? { opacity: 0.45 } : undefined} data-testid="view-board" aria-label="Virtual field" aria-keyshortcuts="W"
      title={detection && !auto ? "Turn Auto-detect on first to use the virtual field" : field.on ? "Hide the virtual field for a larger camera view (W)" : "Show the virtual field (W)"}
      onClick={field.onToggle}>
      <Icon name="layers" /><span className={s.slbl}>Field</span><kbd>W</kbd><Mark on={auto && field.on} /></button> : null}
    {overlay ? <button type="button" className={s.spill} aria-pressed={overlay.on} data-testid="top-zones-toggle" aria-label="Overlay" aria-keyshortcuts="G"
      title={overlay.on ? "Hide the zone overlay on your camera (G)" : "Show the zone overlay on your camera (G)"} onClick={overlay.onToggle}>
      <Icon name="grid" /><span className={s.slbl}>Overlay</span><kbd>G</kbd><Mark on={overlay.on} /></button> : null}
    <span className={s.sinline}>
      <button type="button" className={s.spill} data-testid="seat-gpu-cpu" data-engine={onCpu ? "cpu" : "gpu"} aria-label={engineLabel}
        title={`Card recognition: ${onCpu ? "CPU" : "GPU"}${ms}. Click to use the ${onCpu ? "GPU" : "CPU"}`} onClick={engine}>
        <i className={s.edot} aria-hidden="true" /><span>{onCpu ? "CPU" : "GPU"}</span>{ms ? <span className={s.sms}>{recognition.ms} ms</span> : null}</button>
      <button type="button" className={`${s.spill} ${s.sgear}`} data-testid="seat-settings" aria-label="Settings" aria-keyshortcuts="," title="Settings: detection, camera and board (,)" onClick={onSettings}>
        <Icon name="gear" /><kbd>,</kbd></button>
    </span>
    <button type="button" ref={more} className={`${s.spill} ${s.smore}`} popoverTarget={menuId} aria-label="More: GPU / CPU and Settings" title="More: GPU / CPU and Settings" data-testid="seat-more">
      <Icon name="dots" /><span className={s.slbl}>More</span></button>
    <div ref={menu} id={menuId} popover="auto" className={s.smenu} role="group" aria-label="More mat switches" data-testid="seat-more-menu">
      <button type="button" data-engine={onCpu ? "cpu" : "gpu"} data-testid="seat-more-gpu-cpu" onClick={() => { engine(); closeMenu(); }}>
        <i className={s.edot} aria-hidden="true" /><span>{`Card recognition: ${onCpu ? "CPU" : "GPU"}${ms}`}</span><em>{`Use ${onCpu ? "GPU" : "CPU"}`}</em></button>
      <button type="button" data-testid="seat-more-settings" onClick={() => { closeMenu(); onSettings(); }}>
        <Icon name="gear" /><span>Settings</span><kbd>,</kbd></button>
    </div>
  </span>;
}
