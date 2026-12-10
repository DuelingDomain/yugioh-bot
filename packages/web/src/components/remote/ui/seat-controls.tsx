"use client";

import { useCardDetection } from "@/lib/remote/zone-grid";
import { setRecognitionMode } from "./recognition-backend";
import { useRecognitionGpuStatus } from "./recognition-setting";
import { Icon } from "./icons";
import s from "./remote-ui.module.css";

export type SeatControlsProps = {
  /** 1v1 or solo only: the virtual board switch (W). Absent on a 3-way or 4-way table. */
  board?: { on: boolean; onChange: (on: boolean) => void };
  /** My playmat zones (G). Absent until my zone grid exists. */
  zones?: { on: boolean; onToggle: () => void };
  /** Auto-detect turned on: the table also shows the virtual board and the zones. */
  onAutoOn: () => void;
  /** Auto-detect turned off: the table also hides the virtual board and the zones. */
  onAutoOff?: () => void;
  onSettings: () => void;
};

/**
 * DuelCam: the everyday switches for my own mat, in my seat header right above my camera.
 * Auto-detect, Board, Zones, GPU / CPU and Settings. Navy and violet pills, no gold.
 */
export function SeatControls({ board, zones, onAutoOn, onAutoOff, onSettings }: SeatControlsProps) {
  const detection = useCardDetection();
  const { recognition, onCpu } = useRecognitionGpuStatus();
  const auto = !!detection?.autoDetect;
  const ms = recognition.ms ? ` · ${recognition.ms} ms` : "";
  return <span className={s.sctl} role="group" aria-label="My mat" data-testid="seat-controls">
    {detection ? <button type="button" className={s.spill} aria-pressed={auto} data-testid="seat-auto-detect" aria-label="Auto-detect"
      title={auto ? "Auto-detect is on. Click to use Tap to identify and hide the virtual board and zones" : "Turn on Auto-detect. The virtual board and zones turn on too"}
      onClick={() => { const next = !auto; detection.set(next); if (next) onAutoOn(); else onAutoOff?.(); }}>
      <Icon name="scan" /><span className={s.slbl}>Auto-detect</span><i className={s.gdot} aria-hidden="true" /></button> : null}
    {board ? <button type="button" className={s.spill} aria-pressed={board.on} data-testid="view-board" aria-label="Virtual board" aria-keyshortcuts="W"
      title={board.on ? "Hide virtual board (W)" : "Show virtual board (W)"} onClick={() => board.onChange(!board.on)}>
      <Icon name="layers" /><span className={s.slbl}>Board</span><i className={s.gdot} aria-hidden="true" /></button> : null}
    {zones ? <button type="button" className={s.spill} aria-pressed={zones.on} data-testid="top-zones-toggle" aria-label="Playmat zones" aria-keyshortcuts="G"
      title={zones.on ? "Hide playmat zones (G)" : "Show playmat zones (G)"} onClick={zones.onToggle}>
      <Icon name="grid" /><span className={s.slbl}>Zones</span><i className={s.gdot} aria-hidden="true" /></button> : null}
    <button type="button" className={s.spill} data-testid="seat-gpu-cpu" data-engine={onCpu ? "cpu" : "gpu"}
      aria-label={`Card recognition on the ${onCpu ? "CPU" : "GPU"}. Switch to the ${onCpu ? "GPU" : "CPU"}`}
      title={`Card recognition: ${onCpu ? "CPU" : "GPU"}${ms}. Click to use the ${onCpu ? "GPU" : "CPU"}`}
      onClick={() => setRecognitionMode(onCpu ? "gpu" : "cpu")}>
      <i className={s.edot} aria-hidden="true" /><span>{onCpu ? "CPU" : "GPU"}</span>{ms ? <span className={`${s.slbl} ${s.sms}`}>{recognition.ms} ms</span> : null}</button>
    <button type="button" className={`${s.spill} ${s.sgear}`} data-testid="seat-settings" aria-label="Settings" title="Settings: detection, camera and board" onClick={onSettings}>
      <Icon name="gear" /></button>
  </span>;
}
