"use client";

import { useCallback, useEffect, useRef, useState } from 'react';
import {useSetGuards,loadSetMemory,saveSetMemory} from './set-card-settings';
import {recordSetDecision} from './set-card-diagnostics';
import { saveTableTapChoice, tableAutoDetect, type TapReason } from './tap-offer';
import { markDuelcamSetupCompleted, readCameraZones, saveCameraZones } from './duelcam-setup';
import type { RemoteDetectionDefault } from '@yugidraft/shared/remote';
import { e2eFieldHook } from './e2e-field-hook';
import { banishedOf, defaultGridCalibration, fieldDebugEnabled, isPlacedCalibration, withBanished } from './zone-grid';
import { attachClipRecorder, detachClipRecorder, clipEvent, clipAction, clipCalibration } from './clip-capture';
import { createFieldCalibration, createFieldWatcher, flattenFieldCalibration, FIELD_ZONE_LAYOUT, fieldZoneCells, ignoreSetRegion, onMat, createFieldIdentityGallery, type FieldZone, type SetCardMemory, type FieldIdentityGallery, type FieldCalibration, type FieldEvent, type FieldSnapshot, type FieldWatcher, type FieldWatcherOptions } from '@yugidraft/vision';

export type CaptureSize = {width:number;height:number};
const initial:FieldSnapshot={status:'stopped',tracks:[],metrics:{detectorMs:0,recognitionMs:0,dutyPercent:0,intervalMs:333,samples:0,skipped:0,placements:0,latencyMs:0,errors:0}};
export interface UseFieldWatcherOptions {
  owner:boolean; active:boolean; seatKey:string; duelKey?:string; sourceKey?:unknown; deviceKey?:string; deviceLabel?:string; captureSize?:CaptureSize;
  create():Promise<FieldWatcherOptions|null>; onEvent(event:FieldEvent):void;
  onVacancy?:FieldWatcherOptions['onFieldVacant'];
  playerId?:number;
  detectionDefault?:RemoteDetectionDefault;
}
/**
 * Camera key of the DuelCam desktop webcam companion. Its pairing id is new at every table, but the webcam and the mat on
 * the desk do not move, so its calibration is remembered per user (every seat, table and Discord server).
 */
export const DESKTOP_COMPANION_CAMERA_KEY="desktop-companion";
/** Camera key of a phone camera. Its pairing id is new at every scan, so all phones of a user share one saved calibration. */
export const PHONE_CAMERA_KEY="phone-camera";
/** Also true for the per-pairing keys saved before the shared one. */
const isPhoneKey=(key:string)=>key===PHONE_CAMERA_KEY||key.startsWith('phone:');
export const fieldCalibrationKey=(seatKey:string,deviceKey?:string)=>`dd-field-watcher:v1:${seatKey}${deviceKey?`:device:${encodeURIComponent(deviceKey)}`:''}`;
interface SavedRecord {enabled?:boolean;calibration?:FieldCalibration;cameraId?:string;cameraLabel?:string;placed?:boolean;captureSize?:CaptureSize;/** Desktop companion records only: the newest one wins across seats and servers. */savedAt?:number}
const parseRecord=(raw:string|null):SavedRecord|undefined=>{
  if(!raw)return undefined;
  try{const value=JSON.parse(raw);return value&&typeof value==='object'&&!Array.isArray(value)?value:undefined;}catch{return undefined;}
};
const seatPrefix=(seatKey:string)=>/^(.+:.+:)\d+$/.exec(seatKey)?.[1];
/** The other seat keys of the same user and guild: the mat and the camera do not change with the seat number. */
function siblingSeatKeys(seatKey:string):string[] {
  const prefix=seatPrefix(seatKey),base=fieldCalibrationKey(prefix??'');
  if(!prefix)return [];
  const seen=new Set<string>();
  for(let i=0;i<localStorage.length;i++){
    const rest=localStorage.key(i)?.startsWith(base)?localStorage.key(i)!.slice(base.length):'';
    const seat=/^(\d+)(:device:.*)?$/.exec(rest)?.[1];
    if(seat&&prefix+seat!==seatKey)seen.add(prefix+seat);
  }
  return [...seen];
}
/** One seat's record for this camera. A new camera id keeps the corners only when it is the same camera by label. */
function pickRecord(seatKey:string,deviceKey?:string,label?:string):SavedRecord|undefined {
  const exact=parseRecord(localStorage.getItem(fieldCalibrationKey(seatKey,deviceKey)));
  if(exact||!deviceKey)return exact;
  // Phone pairings and the desktop companion never inherit a webcam's geometry.
  if(isPhoneKey(deviceKey)||deviceKey===DESKTOP_COMPANION_CAMERA_KEY)return undefined;
  const last=parseRecord(localStorage.getItem(fieldCalibrationKey(seatKey)));
  if(!last||!last.cameraId||last.cameraId===deviceKey)return last;
  if(isPhoneKey(String(last.cameraId))||last.cameraId===DESKTOP_COMPANION_CAMERA_KEY)return undefined;
  if(label&&last.cameraLabel===label)return last;
  // Another camera for the same seat: keep which side the player sits on, but not the other camera's corners.
  const orientation=last.calibration?.orientation;
  if(!orientation)return undefined;
  try{return {enabled:last.enabled,calibration:createFieldCalibration(defaultGridCalibration().corners,orientation),placed:false};}catch{return undefined;}
}
/** The desktop companion keys of this user in every guild. A seat with no user ("local") is never shared. */
function userCompanionSeatKeys(seatKey:string):string[] {
  const userId=/^[^:]+:([^:]+):\d+$/.exec(seatKey)?.[1];
  if(!userId||userId==='local')return [];
  const head=fieldCalibrationKey(''),tail=`:device:${DESKTOP_COMPANION_CAMERA_KEY}`,found:string[]=[];
  for(let i=0;i<localStorage.length;i++){
    const key=localStorage.key(i);
    if(!key?.startsWith(head)||!key.endsWith(tail))continue;
    const other=key.slice(head.length,-tail.length);
    if(/^[^:]+:([^:]+):\d+$/.exec(other)?.[1]===userId)found.push(other);
  }
  return found;
}
/**
 * The newest companion record of this user, so a later change on another seat or server also replaces an older record here.
 * Equal times keep this order: this seat, the other seats of this guild, the other guilds.
 */
function newestCompanionRecord(seatKey:string):SavedRecord|undefined {
  let newest:SavedRecord|undefined;
  for(const key of new Set([seatKey,...siblingSeatKeys(seatKey),...userCompanionSeatKeys(seatKey)])){
    const record=pickRecord(key,DESKTOP_COMPANION_CAMERA_KEY);
    if(record&&(!newest||(record.savedAt??0)>(newest.savedAt??0)))newest=record;
  }
  return newest;
}
/** Later than the record it replaces, also when two saves share one millisecond or the clock moved back. */
const savedAfter=(before:SavedRecord)=>Math.max(Date.now(),(before.savedAt??0)+1);
const aspectOf=(size?:CaptureSize)=>size?.width&&size.height?size.width/size.height:null;
/** The picture has another shape than the one the zones were confirmed on. Unknown sizes count as the same. */
const shapeChanged=(prior?:CaptureSize,now?:CaptureSize)=>{const a=aspectOf(prior),b=aspectOf(now);return a!==null&&b!==null&&Math.abs(b/a-1)>.02;};
/** The signed-in player of a seat key; a seat with no user ("local") has no record of its own. Nor has a single phone pairing. */
const zoneOwner=(seatKey:string,deviceKey?:string)=>{const user=/^[^:]+:([^:]+):\d+$/.exec(seatKey)?.[1];return user&&user!=='local'&&deviceKey&&!deviceKey.startsWith('phone:')?user:undefined;};
/**
 * The player's own record for this camera and picture shape comes first: it holds the last save from any seat, table or server.
 * Records from before it existed are kept per seat and are read after it.
 */
function readSaved(seatKey:string,deviceKey?:string,label?:string,size?:CaptureSize):SavedRecord {
  try {
    const user=zoneOwner(seatKey,deviceKey),aspect=aspectOf(size);
    const mine=(options:{aspect?:number|null;byLabel?:boolean})=>user&&deviceKey?readCameraZones(user,deviceKey,{label,...options})?.record as SavedRecord|undefined:undefined;
    const exact=mine({aspect});if(exact)return exact;
    let value:SavedRecord|undefined;
    if(deviceKey===DESKTOP_COMPANION_CAMERA_KEY)value=newestCompanionRecord(seatKey);
    else {
      value=pickRecord(seatKey,deviceKey,label);
      if(!value)for(const other of siblingSeatKeys(seatKey)){value=pickRecord(other,deviceKey,label);if(value)break;}
    }
    if(value&&isPlaced(value,value.calibration)&&!shapeChanged(value.captureSize,size))return value;
    // The browser gave this webcam a new id, or these zones were made on another picture shape (the player checks them again).
    return mine({aspect,byLabel:true})??value??mine({byLabel:true})??{};
  }catch{return {};}
}
/** Every save also goes to the player's own record. Edits on a picture shape that was never confirmed stay out of it. */
function rememberZones(seatKey:string,deviceKey:string|undefined,record:SavedRecord,size:CaptureSize|undefined,confirmed:boolean) {
  const user=zoneOwner(seatKey,deviceKey);
  if(!user||!deviceKey||!confirmed&&shapeChanged(record.captureSize,size))return;
  saveCameraZones(user,deviceKey,{aspect:aspectOf(record.captureSize??size),label:record.cameraLabel,record});
}
/** A record made before the saved flag counts as placed when its corners left the first guess. */
const isPlaced=(saved:SavedRecord,calibration?:FieldCalibration)=>saved.placed??isPlacedCalibration(calibration);
/**
 * Lobby and table share the same seat + camera record, including orientation and whether the field was placed.
 * The calibration is remembered per user and camera: a saved record is reused without asking; only a camera with no record asks.
 * Records saved with per-zone edits or a zone spacing come back as the whole-field fit of their outer box.
 */
export function loadFieldCalibrationRecord(seatKey:string,deviceKey?:string,label?:string,captureSize?:CaptureSize):{calibration?:FieldCalibration;placed:boolean;layoutChanged:boolean;aspectChanged?:boolean} {
  try {
    const saved=readSaved(seatKey,deviceKey,label,captureSize);
    const calibration=saved.calibration?flattenFieldCalibration(createFieldCalibration(saved.calibration.corners,saved.calibration.orientation,saved.calibration.zoneSpacing,saved.calibration.zones) ):undefined;
    // A record confirmed under an older zone layout lines its zones up differently: it stays unconfirmed until the player checks it again.
    const confirmed=!!calibration?.orientation&&isPlaced(saved,calibration),current=saved.calibration?.layout===FIELD_ZONE_LAYOUT;
    const aspectChanged=shapeChanged(saved.captureSize,captureSize);
    return {calibration,placed:confirmed&&current&&!aspectChanged,layoutChanged:confirmed&&!current,aspectChanged};
  }catch{return {placed:false,layoutChanged:false};}
}
export function loadFieldCalibration(seatKey:string,deviceKey?:string,label?:string):FieldCalibration|undefined {
  return loadFieldCalibrationRecord(seatKey,deviceKey,label).calibration;
}
/** `placed` marks a save from the calibration dialog; a side flip leaves it as it was. */
export function saveFieldCalibration(seatKey:string,grid:FieldCalibration,cameraId?:string,meta:{label?:string;placed?:boolean;captureSize?:CaptureSize}={}) {
  try {
    const before=readSaved(seatKey,cameraId,meta.label,meta.captureSize);
    const placed=meta.placed??isPlaced(before,before.calibration);
    // Only a confirmed save carries the current layout mark; edits to an older record keep it marked as old until "Looks good".
    const confirmed=meta.placed===true||before.calibration?.layout===FIELD_ZONE_LAYOUT;
    // The Banished zone the player moved is kept with the grid; no other per-zone edit is saved.
    const calibration={...withBanished(createFieldCalibration(grid.corners,grid.orientation),banishedOf(grid)),...(confirmed?{}:{layout:undefined})};
    const value={...before,calibration,cameraId,cameraLabel:meta.label??before.cameraLabel,placed,captureSize:meta.placed===true?meta.captureSize??before.captureSize:before.captureSize,...(cameraId===DESKTOP_COMPANION_CAMERA_KEY?{savedAt:savedAfter(before)}:{})};
    localStorage.setItem(fieldCalibrationKey(seatKey,cameraId),JSON.stringify(value));
    // Retain the last-camera pointer for older clients and the lobby summary.
    // A phone and the companion stay apart from the website webcam fallback.
    if(cameraId&&!isPhoneKey(cameraId)&&cameraId!==DESKTOP_COMPANION_CAMERA_KEY)localStorage.setItem(fieldCalibrationKey(seatKey),JSON.stringify(value));
    rememberZones(seatKey,cameraId,value,meta.captureSize,meta.placed===true);
  }catch{/* Memory-only fallback. */}
}
/** A snapshot without what changes on every tick (timings, noise in the debug numbers). Debug always re-renders. */
export const fieldSnapshotKey=(s:FieldSnapshot)=>JSON.stringify({...s,metrics:undefined,debug:undefined,lastFieldActivityAtByZone:undefined,fieldActive:undefined,blur:s.blur?.hold,shadow:s.shadow?.hold});
/** Owner only. Preferences/calibration survive sessions; frames stay local; the caller may share identified public tracks. */
export function useFieldWatcher(options:UseFieldWatcherOptions) {
  const latest=useRef(options);latest.current=options;
  const watcher=useRef<FieldWatcher|null>(null);
  const {guards}=useSetGuards();
  const guardsRef=useRef(guards);guardsRef.current=guards;
  const setMemory=useRef<{key:string;value:SetCardMemory}|null>(null);
  const setKey=`dd-field-set-memory:v1:${options.seatKey}:${options.duelKey??'lab'}:${options.deviceKey??'camera'}`;
  useEffect(()=>{watcher.current?.setGuards(guards);},[guards]);
  const gallery=useRef<{key:string;value:FieldIdentityGallery}|null>(null);
  const galleryKey=`dd-field-gallery:v1:${options.seatKey}:${options.duelKey??'lab'}`;
  const [enabled,setOn]=useState(false),[loaded,setLoaded]=useState('');
  const [calibration,setGrid]=useState<FieldCalibration|undefined>();
  const [placed,setPlaced]=useState(false),[aspectChanged,setAspectChanged]=useState(false);
  const placedRef=useRef(placed);placedRef.current=placed;
  const gridRef=useRef(calibration);gridRef.current=calibration;
  const [snapshot,setSnapshot]=useState<FieldSnapshot>(initial);
  /** The badge only says "Watcher unavailable": log each distinct reason once. */
  const warned=useRef(new Set<string>());
  const warnError=useCallback((message:string|undefined,cause?:unknown)=>{if(!message||warned.current.has(message))return;warned.current.add(message);console.warn('[remote field] watcher error:',message,...(cause===undefined?[]:[cause]));},[]);
  const storageKey=fieldCalibrationKey(options.seatKey,options.deviceKey);
  const hasCalibration=!!calibration?.orientation;
  // Ready = a side is saved AND the zones were placed on the mat (the lobby reads the same rule).
  const calibrationNeeded=options.owner&&options.active&&enabled&&loaded===storageKey&&!(hasCalibration&&placed);
  useEffect(()=>{
    const record=loadFieldCalibrationRecord(options.seatKey,options.deviceKey,options.deviceLabel,options.captureSize);
    setOn(tableAutoDetect(options.detectionDefault,options.playerId,options.duelKey));
    setGrid(record.calibration);setPlaced(record.placed);setAspectChanged(!!record.aspectChanged);
    setLoaded(storageKey);
  },[storageKey,options.seatKey,options.deviceKey,options.deviceLabel,options.captureSize?.width,options.captureSize?.height,options.playerId,options.duelKey,options.detectionDefault]);
  const save=useCallback((grid?:FieldCalibration,isPlacedNow=placedRef.current,confirmSize=false)=>{try{const before=readSaved(options.seatKey,options.deviceKey,options.deviceLabel,options.captureSize);const record={...before,calibration:grid,cameraId:options.deviceKey,cameraLabel:options.deviceLabel,placed:isPlacedNow,captureSize:confirmSize?options.captureSize??before.captureSize:before.captureSize,...(options.deviceKey===DESKTOP_COMPANION_CAMERA_KEY?{savedAt:savedAfter(before)}:{})},value=JSON.stringify(record);localStorage.setItem(storageKey,value);
    // Same last-camera pointer the lobby writes, so a flip made at the table shows in the lobby and the reverse.
    if(options.deviceKey&&!isPhoneKey(options.deviceKey)&&options.deviceKey!==DESKTOP_COMPANION_CAMERA_KEY)localStorage.setItem(fieldCalibrationKey(options.seatKey),value);
    rememberZones(options.seatKey,options.deviceKey,record,options.captureSize,confirmSize);}catch{/* Memory-only fallback. */}},[storageKey,options.deviceKey,options.deviceLabel,options.seatKey,options.captureSize?.width,options.captureSize?.height]);
  const setEnabled=useCallback((on:boolean,reason?:TapReason)=>{
    setOn(on);
    saveTableTapChoice(on?'keep':'switch',options.playerId,reason,options.detectionDefault,options.duelKey);
  },[options.playerId,options.detectionDefault,options.duelKey]);
  // `placed` is true from the calibration dialog; a side flip keeps it, and a grid moved off the first guess counts too.
  const setCalibration=useCallback((grid?:FieldCalibration,markPlaced?:boolean)=>{
    const next=!!grid&&(markPlaced??(!aspectChanged&&(placedRef.current||isPlacedCalibration(grid))));
    if(markPlaced===true)setAspectChanged(false);
    gridRef.current=grid;setGrid(grid);setPlaced(next);placedRef.current=next;watcher.current?.setCalibration(grid);clipCalibration(grid);save(grid,next,markPlaced===true);
    // Zones confirmed at the table finish the setup, as in the lobby.
    if(markPlaced===true&&latest.current.owner)markDuelcamSetupCompleted(latest.current.playerId);
  },[save,aspectChanged]);
  useEffect(()=>{
    if(!options.owner||!options.active||!enabled||loaded!==storageKey){setSnapshot(initial);return;}
    let cancelled=false,reader:FieldWatcher|null=null;
    // E2E stacks only: a test stands in for the camera reader (see e2e-field-hook.ts).
    {const fake=e2eFieldHook?(window as unknown as {__e2eFieldWatcher?:FieldWatcher}).__e2eFieldWatcher:undefined;if(fake){watcher.current=fake;return()=>{if(watcher.current===fake)watcher.current=null;};}}
    void latest.current.create().then(async config=>{
      if(cancelled)return;
      if(!config){warnError('Card reader assets are unavailable on this deployment.');setSnapshot({...initial,status:'error',error:'Card reader assets are unavailable on this deployment.'});return;}
      if(gallery.current?.key!==galleryKey){
        let saved:unknown=[];try{saved=JSON.parse(sessionStorage.getItem(galleryKey)??'[]');}catch{/* Memory-only in private mode. */}
        const value=createFieldIdentityGallery(saved,()=>{try{sessionStorage.setItem(galleryKey,JSON.stringify(value.entries()));}catch{/* Memory-only fallback. */}});
        gallery.current={key:galleryKey,value};
      }
      // Preload confirmed appearances and the seat deck while calibration is
      // open, before the first watcher sample can request recognition.
      if(!gridRef.current?.orientation){
        await config.recognizer.prepare?.({priors:config.getPriors?.(),sessionGallery:gallery.current.value.entries().flatMap(entry=>entry.cardId&&entry.embedding.values.length===config.profile.embedding.dim?[{cardId:entry.cardId,embedding:entry.embedding}]:[]).slice(-512)});
        return;
      }
      // Developer accounts only: the "Save last 30 s" ring records this watcher's frames, detections and reads (clip-capture.ts).
      const recorded=attachClipRecorder(config,{room:options.duelKey,seat:Number(/\d+$/.exec(options.seatKey)?.[0]),format:config.format,priors:()=>config.getPriors?.(),calibration:()=>gridRef.current});
      if(setMemory.current?.key!==setKey)setMemory.current={key:setKey,value:loadSetMemory(setKey)};
      const memory=setMemory.current.value;
      reader=createFieldWatcher({...recorded,...(latest.current.onVacancy?{onFieldVacant:(track,at)=>{if(!cancelled)latest.current.onVacancy?.(track,at);}}:{}),calibration:gridRef.current,gallery:gallery.current.value,setGuards:guardsRef.current,setCardMemory:memory,onSetMemoryChange:()=>saveSetMemory(setKey,memory),onSetDecision:decision=>recordSetDecision(options.duelKey??'lab',decision)});watcher.current=reader;
      reader.subscribe(event=>{if(!cancelled){latest.current.onEvent(event);clipEvent(event);}});
      // A still watcher ticks several times a second with nothing new: re-render only on a real change, or once a second.
      let lastKey='',lastAt=0;
      reader.subscribeState(()=>{
        if(cancelled)return;
        const next=reader!.getSnapshot(),key=fieldSnapshotKey(next),at=performance.now();
        if(key===lastKey&&at-lastAt<1000&&!fieldDebugEnabled()&&!next.tracks.some(t=>t.state==='candidate'))return;
        lastKey=key;lastAt=at;if(next.error)warnError(next.error);setSnapshot(next);
      });reader.start();
    }).catch(error=>{if(!cancelled){warnError(error instanceof Error?error.message:'Card watcher unavailable',error);setSnapshot({...initial,status:'error',error:error instanceof Error?error.message:'Card watcher unavailable'});}});
    return()=>{cancelled=true;reader?.dispose();detachClipRecorder();if(watcher.current===reader)watcher.current=null;};
    // Calibration updates the running watcher without resetting physical IDs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[options.owner,options.active,options.sourceKey,enabled,loaded,storageKey,hasCalibration,galleryKey]);
  return {placed,aspectChanged,getTracks:useCallback(()=>watcher.current?.getSnapshot().tracks??[],[]),getTrack:useCallback((id:string)=>watcher.current?.getSnapshot().tracks.find(t=>t.id===id),[]),enabled,/** The saved detection mode is read: `enabled` is not the player's mode before this. */ settingsLoaded:loaded===storageKey,setEnabled,calibration,setCalibration,calibrationNeeded,snapshot,
    finishInstantPreview:useCallback((id:string)=>watcher.current?.finishInstantPreview?.(id),[]),
    isRemoved:useCallback((id:string)=>watcher.current?.getSnapshot().tracks.some(t=>t.id===id&&t.removed)??false,[]),
    confirm:useCallback((id:string,cardId?:string,ref?:string,human=true)=>{clipAction('confirm',{trackId:id,cardId,ref,human,zone:watcher.current?.getSnapshot().tracks.find(t=>t.id===id)?.zone});return watcher.current?.confirm(id,cardId,ref,human);},[]),
    acceptSet:useCallback((id:string)=>watcher.current?.acceptSet(id)??false,[]),
    notACard:useCallback((id:string,zone?:FieldZone,quad?:readonly {x:number;y:number}[])=>{
      clipAction('note',{notACard:id});if(watcher.current)return watcher.current.notACard(id);if(!guardsRef.current.ignore)return;
      // The correction popup is also usable with Auto-detect off. Keep its physical cell for the next watcher.
      const grid=gridRef.current,cell=fieldZoneCells(undefined,grid?.zoneSpacing,grid?.zones).find(c=>c.zone===zone);
      const region=quad?.map(point=>onMat(point,grid))??(cell&&[{x:cell.x,y:cell.y},{x:cell.x+cell.w,y:cell.y},{x:cell.x+cell.w,y:cell.y+cell.h},{x:cell.x,y:cell.y+cell.h}]);
      if(!region)return;
      if(setMemory.current?.key!==setKey)setMemory.current={key:setKey,value:loadSetMemory(setKey)};
      ignoreSetRegion(setMemory.current.value,region,[]);
      saveSetMemory(setKey,setMemory.current.value);
    },[setKey]),
    dismiss:useCallback((id:string)=>{clipAction('dismiss',{trackId:id});return watcher.current?.dismiss(id);},[]),
    forget:useCallback((id:string,options?:Parameters<FieldWatcher['forget']>[1])=>{clipAction('forget',{trackId:id,...options});return watcher.current?.forget(id,options);},[]),
    resetBaselines:useCallback(()=>watcher.current?.resetBaselines(),[]),
    /** Live watcher snapshot (the React `snapshot` can be one render behind). */
    getSnapshot:useCallback((options?:Parameters<FieldWatcher['getSnapshot']>[0])=>watcher.current?.getSnapshot(options),[]),
    scanNow:useCallback((options?:{gentle?:boolean})=>watcher.current?.scanNow(options),[])};
}
