"use client";

import { useMemo } from "react";
import type { FieldCalibration, FieldFormat } from "@yugidraft/vision";
import { byAreaDesc, defaultSideFor, displayCalibration, fieldGridCells, projectCell } from "@/lib/remote/zone-grid";
import { useMatCornerGlyphs, useMatOverlayOpacity, useMatOverlaySkin } from "@/lib/remote/mat-overlay-skins";
import { PharaohOverlaySvg } from "./pharaoh-overlay";
import s from "./lobby-camera-preview.module.css";

/**
 * The zone grid over a camera picture, drawn through the saved calibration. Dashed while it is only a guess.
 * `activity` (the DuelCam green room) draws the skinned playmat overlay instead of the plain grid.
 */
export function PreviewGrid({calibration,format,kind,guess=false,large=false,ratio=16/9,activity=false}:{calibration?:FieldCalibration;format:FieldFormat;kind:"webcam"|"phone";guess?:boolean;large?:boolean;ratio?:number;activity?:boolean}){
  const grid=displayCalibration(calibration,defaultSideFor(kind));
  if(activity)return <ActivityPreviewGrid grid={grid} format={format} guess={guess} large={large}/>;
  return <svg className={s.fieldGrid} viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden data-guess={guess||undefined} data-large={large||undefined} data-testid="lobby-cam-grid">
    {byAreaDesc(fieldGridCells(format,grid)).map(cell=>{const {corners,center}=projectCell(cell,grid);return <g key={cell.zone}>
      <polygon data-zone={cell.zone} points={corners.map(p=>`${p.x*1000},${p.y*1000}`).join(' ')}/>
      {/* The picture is stretched to the video's shape; the counter-scale keeps the letters undistorted. */}
      <text transform={`translate(${center.x*1000} ${center.y*1000}) scale(1 ${ratio})`}>{cell.label}</text>
    </g>;})}
  </svg>;
}

function ActivityPreviewGrid({grid,format,guess,large}:{grid:FieldCalibration;format:FieldFormat;guess:boolean;large:boolean}){
  const skin=useMatOverlaySkin(),opacity=useMatOverlayOpacity(),cornerGlyphs=useMatCornerGlyphs();
  const projected=useMemo(()=>byAreaDesc(fieldGridCells(format,grid)).map(cell=>({cell,...projectCell(cell,grid)})),[format,grid]);
  return <PharaohOverlaySvg projected={projected} matCorners={grid.corners} skin={skin} opacity={opacity} cornerGlyphs={cornerGlyphs} guess={guess} units={1000}
    svgProps={{"data-testid":"lobby-cam-grid","data-guess":guess||undefined,"data-large":large||undefined}}/>;
}
