"use client";

import { useContext, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ownMatOf } from "@/lib/remote/auto-piles";
import { turnCalibration, turnPoint } from "@/lib/remote/feed-rotation";
import { useFieldProfile, percentile, PROFILE_SEGMENTS } from "@/lib/remote/field-profile";
import { byAreaDesc, defaultSideFor, fieldGridCells, displayCalibration, projectCell, straddledZones, useZoneGrid, useFieldDebug, useFieldDebugEnabled, useFieldDeveloper, matCornersOf, isPlacedCalibration } from "@/lib/remote/zone-grid";
import { cameraRates, trafficLine, type CameraRate, type CameraTraffic } from "@/lib/remote/video-stats";
import { FieldOrientationSelect } from "../field-orientation";
import { StageHintSlot } from "./command-deck/stage-hint-slot";
import { useVideoHub } from "./video-hub";
import { useRecognitionBackend } from "./recognition-backend";
import { useSendHealth } from "@/lib/remote/send-health-store";
import { useActivityTableSlot } from "@/lib/activity/table-slot";
import { inActivity } from "@/lib/activity/runtime";
import { useMatOverlayChosen, useMatOverlayOpacity, useMatOverlaySkin } from "@/lib/remote/mat-overlay-skins";
import { PharaohOverlaySvg } from "./pharaoh-overlay";
import { fieldZoneLocation, type FieldCalibration, type FieldFormat, type FieldTrack } from "@yugidraft/vision";
import type { TwinCard } from "@yugidraft/shared/remote";
import s from "./remote-ui.module.css";

interface Box { left: number; top: number; width: number; height: number }
const GLOW_MS = 1400;
const inView = (p: { x: number; y: number }) => p.x > .01 && p.x < .99 && p.y > .01 && p.y < .99;

/** Grid zones that hold a card on the seat's board. The board's Pendulum Zones 1 and 2 lie on S1 and S5. */
function boardZones(cells: ReturnType<typeof fieldGridCells>, twin: readonly Pick<TwinCard, "zone" | "slot">[]): string[] {
  return cells.map(cell => cell.zone).filter(zone => {
    if (!/^(M[1-5]|S[1-5]|EMZ[12]|FIELD)$/.test(zone)) return false;
    const at = fieldZoneLocation(zone as Parameters<typeof fieldZoneLocation>[0]), pendulum = zone === "S1" ? 1 : zone === "S5" ? 2 : 0;
    return twin.some(card => card.zone === at.zone && (at.slot === undefined || card.slot === at.slot) || card.zone === "pendulum" && card.slot === pendulum);
  });
}

/**
 * A skeleton playmat over one camera feed: thin outlines and small zone labels, drawn through the saved calibration.
 * It sits on the video's own box, so it follows every resize and every swap of the video with the field.
 * Token placement may draw targets even while the overlay preference is off.
 * Another seat draws only the grid its owner shared.
 * Only show alignment hints for a saved, enabled grid.
 */
export function ZoneGridOverlay({ seat, box, visible=true, overlayOn=visible, rotated=false, onControlsEnter, spectator, openZones, twin }: { seat: number; box: Box | null; visible?:boolean; overlayOn?:boolean; rotated?:boolean; onControlsEnter?:()=>void;
  /** The seat's board: a zone that holds a card there gets a dimmed label, also on a webcam that this screen does not track. */ twin?: readonly Pick<TwinCard, "zone" | "slot">[];
  /** Zones that take the next click (placing a token or a given card): they are marked on the grid. */ openZones?: readonly string[];
  /** A spectator has no video hub: it passes its own read of the shared calibration and the table format, and the grid fills the camera box. Geometry only. */
  spectator?: { format: FieldFormat; read: () => FieldCalibration | undefined } }) {
  const grid = useZoneGrid();
  const own = !spectator && grid.ownSeat === seat;
  const hub=useVideoHub();
  const readCalibration = spectator?.read ?? hub.trackedCalibration;
  const [remoteCalibration,setRemoteCalibration]=useState<FieldCalibration>();
  useEffect(()=>{
    if(own)return;
    const refresh=()=>{const next=readCalibration?.(seat);setRemoteCalibration(old=>JSON.stringify(old)===JSON.stringify(next)?old:next);};
    refresh();const timer=setInterval(refresh,500);return()=>clearInterval(timer);
  },[own,seat,readCalibration]);
  // Website Tap mode publishes the mat separately from the Auto-detect controls.
  const calibration = own ? grid.calibration ?? ownMatOf(seat) : remoteCalibration;
  // Own feed: the shared rule (zones placed on the mat). Others: any grid the owner shares.
  const calibrated = own ? !!grid.placed : !!calibration;
  const gridFormat = spectator?.format ?? grid.format;
  const cells = useMemo(() => fieldGridCells(gridFormat,calibration?.zoneSpacing,calibration?.zones), [gridFormat,calibration?.zoneSpacing,calibration?.zones]);
  // The guess for a seat with no saved side follows its camera: a webcam faces the player (flipped), a phone is held from the player's side.
  // Another seat used to get the phone guess always, so a webcam seat showed its zones turned the wrong way round.
  const defaultSide = own ? grid.defaultSide : spectator ? defaultSideFor("webcam") : defaultSideFor(hub.phones.some(p => p.seat === seat && p.paired && p.kind !== "desktop") ? "phone" : "webcam");
  const shown = displayCalibration(calibration, defaultSide);
  const viewShown = useMemo(() => rotated ? turnCalibration(shown) : shown, [shown, rotated]);
  const projected = useMemo(() => byAreaDesc(cells).map(cell => ({ cell, ...projectCell(cell, viewShown) })), [cells, viewShown]);
  const matCorners = useMemo(() => matCornersOf(viewShown), [viewShown]);
  const tracks = own ? grid.tracks : [];
  const activity = (!!useActivityTableSlot() || inActivity()) && !spectator;
  const skin = useMatOverlaySkin(), overlayOpacity = useMatOverlayOpacity();
  // The skinned playmat overlay: always in the DuelCam Activity. The website and spectators keep the plain grid
  // unless the viewer chose another style (only the owner can).
  const chosen = useMatOverlayChosen(), skinned = activity || chosen;
  const occupied = useMemo(() => new Set<string>([...tracks.map(track => track.zone), ...(twin ? boardZones(cells, twin) : [])]), [tracks, twin, cells]);
  const hintSlot = useContext(StageHintSlot);
  // The zone where a card was just detected glows for a moment.
  const seen = useRef(new Map<string, string>()); const [glow, setGlow] = useState<Record<string, number>>({});
  useEffect(() => {
    const now = Date.now(); const lit: string[] = [];
    for (const track of tracks) { if (seen.current.get(track.id) !== track.zone) lit.push(track.zone); seen.current.set(track.id, track.zone); }
    const ids = new Set(tracks.map(track => track.id)); for (const id of [...seen.current.keys()]) if (!ids.has(id)) seen.current.delete(id);
    if (lit.length) setGlow(old => ({ ...old, ...Object.fromEntries(lit.map(zone => [zone, now])) }));
  }, [tracks]);
  // The expiry follows the lit zones, not the tracks: a later track update must not cancel it.
  useEffect(() => {
    const lit = Object.values(glow); if (!lit.length) return;
    const timer = setTimeout(() => setGlow(old => Object.fromEntries(Object.entries(old).filter(([, at]) => Date.now() - at < GLOW_MS))), Math.max(0, Math.min(...lit) + GLOW_MS - Date.now()) + 50);
    return () => clearTimeout(timer);
  }, [glow]);

  const hints = useMemo(() => !overlayOn || !calibrated || !calibration ? [] : tracks.flatMap(track => {
    const pair = straddledZones(track.quad, calibration, cells); if (!pair) return [];
    const quad = rotated ? track.quad.map(turnPoint) : track.quad;
    const x = quad.reduce((sum, p) => sum + p.x, 0) / 4, top = Math.min(...quad.map(p => p.y));
    return [{ id: track.id, pair, x, y: top }];
  }).slice(0, 3), [tracks, overlayOn, calibrated, calibration, cells, rotated]);

  if (!box && !spectator) return null;
  const frame: CSSProperties = spectator ? { left: 0, top: 0, width: "100%", height: "100%" } : { left: box!.left, top: box!.top, width: box!.width, height: box!.height };
  const straddle = hints.map(hint => <span key={hint.id} className={s.zghint} style={{ left: `${Math.min(88, Math.max(12, hint.x * 100))}%`, top: `${Math.max(4, hint.y * 100 - 3)}%` }}
    data-testid="zone-straddle" title={`Across ${hint.pair[0]} and ${hint.pair[1]}`}>Move into one zone</span>);
  // Another seat draws its grid only when its owner shared a calibration: a guessed grid would show zones that are not on their mat.
  const drawn = own ? visible : visible && !!calibration;
  if (!drawn) return null;
  if (skinned) return <>
    <PharaohOverlaySvg projected={projected} matCorners={matCorners} skin={skin} opacity={overlayOpacity}
      glow={glow} occupied={occupied} openZones={openZones}
      // Website Tap mode publishes the mat without the "placed" mark.
      guess={!calibrated && !(own && grid.placed === undefined && isPlacedCalibration(calibration))} frame={frame} className={s.zgrid}
      svgProps={{ "data-testid": "zone-grid", "data-calibrated": calibrated, "data-seat": seat }} />
    {straddle.length ? <div className={s.zglabels} style={frame} aria-hidden="true">{straddle}</div> : null}
  </>;
  return <>
    <svg className={s.zgrid} style={frame} viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true" data-testid="zone-grid" data-calibrated={calibrated} data-seat={seat}>
      {projected.map(({ cell, corners }) => <polygon key={cell.zone} data-zone={cell.zone} data-glow={!!glow[cell.zone]} data-open={openZones?.includes(cell.zone) || undefined} className={s.zgcell}
        points={corners.map(p => `${p.x},${p.y}`).join(" ")} />)}
    </svg>
    <div className={s.zglabels} style={frame} aria-hidden="true">
      {projected.filter(({ center }) => inView(center)).map(({ cell, center }) =>
        <span key={cell.zone} style={{ left: `${center.x * 100}%`, top: `${center.y * 100}%` }} data-glow={!!glow[cell.zone]} data-open={openZones?.includes(cell.zone) || undefined}>{cell.label}</span>)}
      {straddle}

    </div>
    {own&&overlayOn&&calibrated&&box&&grid.setCalibration&&!hintSlot?<div className={s.zgcontrols} style={{left:box.left+5,top:box.top+33,padding:3,maxWidth:Math.max(0,box.width-10)}}>
      <FieldOrientationSelect calibration={calibration} defaultSide={defaultSide} onChange={grid.setCalibration} onPointerEnter={onControlsEnter}/>
      {/* Calibrate zones lives in the bar under the feed, one button for both states. */}
    </div>:null}
  </>;
}

const pts = (quad: readonly { x: number; y: number }[]) => quad.map(p => `${p.x},${p.y}`).join(" ");
const top = (quad: readonly { x: number; y: number }[]) => ({ x: Math.min(...quad.map(p => p.x)), y: Math.min(...quad.map(p => p.y)), b: Math.max(...quad.map(p => p.y)) });
/**
 * Owner debug view on the own feed: raw detector boxes with score and use (cyan = used, red = not used),
 * the motion crop, and every track with its id, state and last decision. Local only.
 */
export function FieldDebugOverlay({ box, rotated = false }: { box: Box | null; rotated?: boolean }) {
  const view = useFieldDebug(), allowed = useFieldDeveloper(), enabled = useFieldDebugEnabled();
  const hub = useVideoHub(), camera = hub.cameraLock?.debug;
  const traffic = useVideoTraffic(hub.trafficStats, allowed && enabled);
  const reader = useRecognitionBackend(), sendHealth = useSendHealth();
  if (!allowed || !enabled || !box || (!view && !camera && !traffic.length)) return null;
  const frame: CSSProperties = { left: box.left, top: box.top, width: box.width, height: box.height };
  const debug = view?.debug, live = view?.tracks.filter(t => !t.removed) ?? [];
  const mapQuad = (quad: readonly { x: number; y: number }[]) => rotated ? quad.map(turnPoint) : [...quad];
  const region = debug?.region ? (rotated ? { x: 1 - debug.region.x - debug.region.w, y: 1 - debug.region.y - debug.region.h, w: debug.region.w, h: debug.region.h } : debug.region) : undefined;
  return <>
    <svg className={s.zgrid} style={{ ...frame, zIndex: 4 }} viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true" data-testid="field-debug">
      {region ? <rect x={region.x} y={region.y} width={region.w} height={region.h} fill="none" stroke="#ffd166" strokeWidth={.002} strokeDasharray=".01 .006" /> : null}
      {debug?.detections.map((d, i) => <polygon key={`d${i}`} points={pts(mapQuad(d.quad))} fill="none" stroke={d.use.startsWith("track") ? "#3fd0ff" : "#ff5a5a"} strokeWidth={.003} />)}
      {live.map(t => <polygon key={t.id} points={pts(mapQuad(t.card.quad))} fill="none" stroke={t.visible ? "#7dff9b" : "#c58bff"} strokeWidth={.002} strokeDasharray=".008 .005" />)}
    </svg>
    <div className={s.zglabels} style={{ ...frame, zIndex: 5 }} aria-hidden="true">
      {debug?.detections.map((d, i) => { const p = top(mapQuad(d.quad)), bad = !d.use.startsWith("track"); return <span key={`d${i}`} className={`${s.zgdbg} ${s.zgraw}`} data-bad={bad} data-wide={bad || d.gap ? "true" : undefined} style={{ left: `${p.x * 100}%`, top: `${p.b * 100}%` }} title={`${d.kind === "face-down" ? "back" : "front"} ${d.confidence.toFixed(2)} · ${d.zone}${d.gap ? " · gap (between cells)" : ""} · ${d.use}`}>
        {d.kind === "face-down" ? "back" : "front"} {d.confidence.toFixed(2).replace(/^0/, "")} {d.zone}{d.gap ? " · gap" : ""}{bad ? ` · ${d.use}` : ""}</span>; })}
      {live.map(t => <TrackLabel key={t.id} t={rotated ? { ...t, card: { ...t.card, quad: mapQuad(t.card.quad) } } : t} reason={debug?.reasons[t.id]} face={view?.faces?.[t.id]} />)}
      <span style={{ left: 8, top: "auto", bottom: 8, position: "absolute", background: "rgb(0 0 0/.8)", color: "#fff", fontSize: 11, padding: "3px 6px", whiteSpace: "normal", maxWidth: "calc(100% - 16px)" }} data-testid="field-debug-status">
        {view ? <>{view.status} · last tick: {debug?.path ?? "—"} · detector {Math.round(view.detectorMs)} ms · every {Math.round(view.intervalMs)} ms · duty {view.dutyPercent.toFixed(0)}%{view.priorityPassMs!==undefined?` · last Set follow-up ${Math.round(view.priorityPassMs)} ms`:''}{view.zoomMs!==undefined?` · zoom ${Math.round(view.zoomMs)} ms`:''} · {debug?.detections.length ?? 0} boxes · {live.length} tracks{view.backend ? ` · ${view.backend}` : ""}{view.error ? ` · error: ${view.error}` : ""}{view.writeError ? ` · last write error: ${view.writeError}` : ""}{debug?.pileScores ? <><br />{`piles: ${Object.entries(debug.pileScores).map(([zone, score]) => `${zone} ${score == null ? "none" : score.toFixed(2)}`).join(" · ")}`}</> : null}{view.gate ? <><br />{`auto-placement: ${view.gate.live ? "live" : `held (${[!view.gate.enabled && "detection off", view.gate.syncHold && "sync hold", view.gate.calibrationNeeded && "calibration needed"].filter(Boolean).join(", ") || "room not active"})`} · placed events held ${view.gate.deferred} · dropped ${view.gate.dropped}`}</> : null}{view.gridShift && (view.gridShift.gap || view.gridShift.outside) ? <><br />{`grid: ${view.gridShift.gap} in a gap · ${view.gridShift.outside} outside${view.gridShift.suspect ? " · shift hint" : ""}`}</> : null}{view.shadow && view.shadow.share >= .01 ? <><br />{`shadow: ${Math.round(view.shadow.share * 100)}%${view.shadow.hold ? " · hold" : ""}`}</> : null}{view.blur && (view.blur.hold || view.blur.ratio < .8 || (view.blur.limit ?? 12) < 12) ? <><br />{`blur: ${view.blur.ratio.toFixed(2)}${view.blur.hold ? " · hold" : ""} · read limit ${(view.blur.limit ?? 12).toFixed(1)}`}</> : null}</> : null}
        {camera ? <>{view ? <br /> : null}{camera}</> : null}</span>
      <FieldProfilePanel />
      {reader.read?<span style={{left:8,bottom:60,position:"absolute",background:"rgb(0 0 0/.82)",color:"#fff",fontSize:11,padding:"3px 6px"}} data-testid="field-debug-reader">
        {`Hybrid · ${reader.read.stage} · ${reader.read.model} · ${Math.round(reader.read.ms)} ms`}
        {[reader.read.first,reader.read.second].map((stage,i)=>stage?<span key={i}>{` · ${i?"second":"first"} ${stage.score.toFixed(3)}/${stage.runnerUp.toFixed(3)} Δ${stage.margin.toFixed(3)} ${Math.round(stage.ms)} ms`}</span>:null)}
        {reader.read.reason?` · ${reader.read.reason}`:""}
      </span>:null}
      {traffic.length ? <span style={{ right: 8, top: 8, position: "absolute", background: "rgb(0 0 0/.82)", color: "#e8f6ff", fontSize: 10, lineHeight: 1.35, padding: "4px 6px", whiteSpace: "pre", fontFamily: "ui-monospace,monospace" }} title="Real WebRTC traffic per camera: RTP payload kbps over the last 2 s, without transport overhead" data-testid="field-debug-traffic">
        {traffic.map(trafficLine).join("\n")}
        {`\nvision ${reader.backend ?? "–"}${reader.ms === null ? "" : ` · ${reader.ms} ms per frame`}${sendHealth.visionSlowed ? "\nVision slowed to keep video smooth" : ""}`}
      </span> : null}
    </div>
  </>;
}

/** Samples the WebRTC counters of every camera every 2 s while the owner Debug view is on. */
function useVideoTraffic(read: () => Promise<CameraTraffic[]>, on: boolean): CameraRate[] {
  const [rates, setRates] = useState<CameraRate[]>([]);
  const latest = useRef(read); latest.current = read;
  useEffect(() => {
    if (!on) { setRates([]); return; }
    const before = new Map<string, CameraTraffic>();
    let stopped = false;
    const sample = async () => { try { const next = await latest.current(); if (!stopped) setRates(cameraRates(before, next)); } catch { /* No stats this tick. */ } };
    void sample(); const timer = setInterval(() => void sample(), 2000);
    return () => { stopped = true; clearInterval(timer); };
  }, [on]);
  return rates;
}

const STATE_SHORT: Record<FieldTrack["state"], string> = { candidate: "cand", identified: "id", prompt: "ask", dismissed: "off" };
/** One short line above the track box: `#c-74 M3 · id · up`. The reason is in the tooltip and shows when the label is clicked open. */
function TrackLabel({ t, reason, face }: { t: FieldTrack; reason?: string; face?: string }) {
  const [open, setOpen] = useState(false);
  const p = top(t.card.quad), line = `#${t.id.slice(-4)} ${t.zone} · ${STATE_SHORT[t.state]} · ${t.faceDown ? "down" : "up"}${t.under ? " · under" : t.visible === false ? " · hid" : ""}${face ? ` · ${face}` : ""}`;
  return <span className={s.zgdbg} data-hidden={t.visible === false} data-open={open} data-wide={t.state === "candidate" && reason ? "true" : undefined} style={{ left: `${p.x * 100}%`, top: `${p.y * 100}%` }} title={`${line}${t.cardId ? ` · card ${t.cardId}` : ""}${reason ? ` — ${reason}` : ""}`}
    onClick={() => setOpen(v => !v)}>{line}{open ? `${t.cardId ? ` · card ${t.cardId}` : ""} — ${reason || "…"}` : t.state === "candidate" && reason ? ` — ${reason}` : ""}</span>;
}

const HOLDS: [string, string][] = [["hand", "hand"], ["still", "still"], ["sharp", "sharp"], ["read slot", "slot"], ["publish gate", "publish"]];
const ms = (v: number | undefined) => v === undefined || !Number.isFinite(v) ? "–" : String(Math.round(v));
/** Placement profile (owner debug): last event per stage plus rolling p50/p90 over the last 50 placements. */
function FieldProfilePanel() {
  const { last, rows } = useFieldProfile();
  if (!last) return null;
  const d = last.detail, stat = (pick: (r: (typeof rows)[number]) => number | undefined) => { const v = rows.map(pick).filter((x): x is number => x !== undefined && Number.isFinite(x)); return `${ms(percentile(v, .5))}/${ms(percentile(v, .9))}`; };
  const detail: [string, string][] = [
    ["frame grab", "capture"], ["read clone", "readClone"], ["det preprocess", "detector.preprocess"], ["det inference", "detector.run"], ["det decode", "detector.decode"], ["det post", "detector.post"], ["det pixels", "detector.pixels"], ["det queue", "detector.queue"], ["det transfer", "detector.transfer"],
    ["read queue", "queue"], ["read pixels", "pixels"], ["warp", "warp"], ["emb preprocess", "embedPreprocess"], ["emb inference", "embedRun"], ["search", "search"], ["encode", "encode"], ["read transfer", "transfer"],
  ];
  return <span style={{ left: 8, top: 8, position: "absolute", background: "rgb(0 0 0/.82)", color: "#e8f6ff", fontSize: 10, lineHeight: 1.3, padding: "4px 6px", whiteSpace: "pre", fontFamily: "ui-monospace,monospace" }} data-testid="field-debug-profile">
    {`last ${last.type} ${ms(last.totalMs)} ms   (p50/p90 of ${rows.length})\n`}
    {PROFILE_SEGMENTS.map(k => `${k.padEnd(7)}${ms(last.segments[k]).padStart(6)}  ${stat(r => r.segments[k]).padStart(11)}`).join("\n")}
    {last.stages && last.emitToSavedMs !== undefined ? `\nsince emit ${Object.entries(last.stages).map(([k, v]) => `${k} ${ms(v)}`).join(" · ")}${last.slow ? `\nSLOW ${last.slow === 2 ? ">2 s" : ">1 s"} · longest step ${last.worst}` : ""}` : ""}
    {`\n${"total".padEnd(7)}${ms(last.totalMs).padStart(6)}  ${stat(r => r.totalMs).padStart(11)}\n`}
    {detail.map(([name, key]) => `${name.padEnd(15)}${ms(d[key]).padStart(5)}  ${stat(r => r.detail[key]).padStart(9)}`).join("\n")}
    {`\npreclean: on, cast=${d.precleanGainR === undefined ? "–" : [d.precleanGainR, d.precleanGainG, d.precleanGainB].map(v => (v ?? 1).toFixed(2)).join(",")}, glare=${d.precleanGlare === undefined ? "–" : d.precleanGlare.toFixed(1)}% (${d.precleanGlareBlobs ?? 0} blobs), shadow=${d.precleanShadow === undefined ? "–" : d.precleanShadow.toFixed(0)}%, used=${d.precleanUsed === undefined ? "–" : d.precleanUsed ? "clean" : "raw"}${d.precleanMs === undefined ? "" : ` (${d.precleanMs.toFixed(1)} ms)`}`}
    {last.trace ? `\ncard ${last.id.split(":").at(-2)}: down→stable ${ms(last.trace.stable)} → read ${ms(last.trace.readStart)}-${ms(last.trace.readEnd)} (${ms(d.readMs)} ms, ${d.embedCount ?? 0} crops, ${last.trace.source ?? "–"}/${last.trace.tier ?? "–"})\n  → publish ${ms(last.trace.publish)}\nheld: ${HOLDS.map(([name, key]) => `${name} ${ms(d[`hold.${key}`] ?? 0)}`).join(" · ")}` : null}
    {`\nreads ${d["n.reads"] ?? 0} · dropped ${d["n.readsDropped"] ?? 0} · embeds ${d.embedCount ?? 0} · det passes ${d["n.detects"] ?? 0} · face resets ${d["n.faceResets"] ?? 0}`}
  </span>;
}
