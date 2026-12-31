"use client";

import {useEffect,useRef,useState} from 'react';
import {createFieldCalibration,proposeMatGrid,type FieldCalibration,type MatFitResult,type PlayerSide} from '@yugidraft/vision';
import table from './ui/remote-ui.module.css';
import {searchMatZones,type MatSearchMiss} from '@/lib/remote/mat-search';

const attempted=new WeakSet<HTMLVideoElement>();
const MISSED:Record<MatSearchMiss,string>={
  dark:'The picture is too dark. Add light, then try again.',
  partial:'Show the whole mat width, including Deck and GY.',
  none:'No printed zones found.',
};
const sameGrid=(a:FieldCalibration,b:FieldCalibration)=>a.orientation?.playerSide===b.orientation?.playerSide&&a.orientation?.mirrored===b.orientation?.mirrored
  &&a.corners.every((p,i)=>Math.hypot(p.x-b.corners[i].x,p.y-b.corners[i].y)<1e-8);
interface Props {
  video:HTMLVideoElement|null; auto:boolean; defaultSide?:PlayerSide; disabled?:boolean; calibration?:FieldCalibration;
  /** The name of the dialog's Save button, used in the notes. */ saveLabel?:string;
  /** The player turned this camera by 180 degrees: the search and every grid here are in the turned view. */ rotated?:boolean;
  /** Nothing is placed yet: when no zones are found, put a mat-shaped start grid in the middle, as long as the grid was not touched. */ propose?:boolean;
  onApply(grid:FieldCalibration):void; onBusy(value:boolean):void; onCapture(frame:HTMLCanvasElement):void;
}
/** One automatic attempt per camera element on first setup; subsequent fits are explicit. Pixels never leave this device. */
export function FitToMatControl(props:Props) {
  const latest=useRef(props);latest.current=props;
  const request=useRef<AbortController|null>(null),lastApplied=useRef<FieldCalibration|null>(null),opened=useRef(props.calibration);
  const [busy,setBusy]=useState(false),[note,setNote]=useState(''),[fit,setFit]=useState<MatFitResult|null>(null),[flipped,setFlipped]=useState(false);
  /** The grid in the picture is the start proposal: say so until the player moves it. */
  const [proposed,setProposed]=useState(false);
  function release(controller:AbortController){
    if(request.current!==controller)return;
    request.current=null;setBusy(false);latest.current.onBusy(false);
  }
  async function run(){
    const {video,disabled,onBusy}=latest.current;
    if(request.current||disabled||!video?.videoWidth||video.readyState<2)return;
    const controller=new AbortController();request.current=controller;
    setBusy(true);onBusy(true);setNote('Looking for printed zones…');setFit(null);setFlipped(false);setProposed(false);
    try{
      const prior=latest.current.calibration?.orientation;
      const found=await searchMatZones(video,{signal:controller.signal,side:prior?.playerSide??latest.current.defaultSide??'bottom',mirrored:prior?.mirrored,rotated:latest.current.rotated});
      if('miss' in found){
        const {propose,calibration,defaultSide,onApply,onCapture}=latest.current;
        const untouched=!calibration||!!opened.current&&sameGrid(calibration,opened.current);
        if(propose&&untouched&&found.miss!=='dark'){
          const grid=proposeMatGrid(video.videoWidth/video.videoHeight,calibration?.orientation??{playerSide:defaultSide??'bottom',mirrored:false});
          lastApplied.current=grid;opened.current=grid;if(found.frame)onCapture(found.frame);onApply(grid);setProposed(true);
        }
        setNote(`${MISSED[found.miss]} ${found.miss==='dark'?'You can also drag the grid onto your mat yourself.':'Adjust me: drag the grid onto your mat.'}`);return;
      }
      const {grid,fit:result,frame}=found;
      lastApplied.current=grid;latest.current.onCapture(frame);latest.current.onApply(grid);setFit(result);
      const preview=result.confidence==='low'?'Best-guess preview. Adjust the grid if needed.':'Preview fitted to printed zones.';
      const save=latest.current.saveLabel??'Save calibration';
      const confirm=result.flags.sideByPrior?`Your side is unsure. Check M1 and S5, use Flip if reversed, then ${save}.`:`Check the grid, then ${save} to keep it.`;
      setNote(`${preview} ${confirm}`);
    }catch{/* Stopped by the player, or the dialog closed. */}
    finally{release(controller);}
  }
  /** The player can always take over: the search never holds the grid. */
  function stop(){
    const controller=request.current;if(!controller)return;
    controller.abort();release(controller);setNote('Drag the grid onto your mat.');
  }
  const runRef=useRef(run);runRef.current=run;
  useEffect(()=>{
    const video=props.video;
    if(!video)return;
    const tryAuto=()=>{
      if(!latest.current.auto||attempted.has(video)||video.readyState<2||!video.videoWidth||latest.current.disabled)return;
      attempted.add(video);void runRef.current();
    };
    // Defer until after mount: React Strict Mode can clean up and replay this effect.
    const timer=setTimeout(tryAuto,0);video.addEventListener('loadeddata',tryAuto);
    return ()=>{
      clearTimeout(timer);video.removeEventListener('loadeddata',tryAuto);
      if(request.current){request.current.abort();request.current=null;attempted.delete(video);setBusy(false);latest.current.onBusy(false);}
    };
  },[props.video,props.auto]);
  // Derive this during render: a delayed effect from an earlier render could clear a newly flipped fit.
  const current=props.calibration,applied=lastApplied.current;
  const manuallyChanged=(!!fit||proposed)&&!!current&&!!applied&&!sameGrid(current,applied);
  function flip(){
    if(manuallyChanged||!fit?.corners||!fit.flipped)return;
    const next=!flipped,grid=next?fit.flipped:{corners:fit.corners,orientation:fit.orientation};
    const calibration=createFieldCalibration(grid.corners,grid.orientation);lastApplied.current=calibration;
    latest.current.onApply(calibration);setFlipped(next);
  }
  return <div data-testid="fit-to-mat" data-proposed={proposed&&!manuallyChanged||undefined} aria-busy={busy}>
    {busy?<button type="button" className={table.btn} onClick={stop}>Stop, place it myself</button>
      :<button type="button" className={table.btn} disabled={props.disabled||!props.video} onClick={()=>void run()}>Fit to my mat</button>}
    {!manuallyChanged&&fit?.flags.sideByPrior&&fit.flipped?<button type="button" className={table.btn} disabled={props.disabled||busy} aria-pressed={flipped} onClick={flip}>Flip</button>:null}
    <p role="status" aria-live="polite">{manuallyChanged?`Grid adjusted. ${props.saveLabel??'Save calibration'} to keep your changes.`:note}</p>
  </div>;
}
