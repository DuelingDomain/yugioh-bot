"use client";
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { inActivity, openOutside, publicOrigin } from "@/lib/activity/runtime";
import type { RemoteRoom } from "@yugidraft/shared/remote";
import { Icon } from "../ui/icons";
import { useVideoHub } from "../ui/video-hub";
import { companionCameraMode, useCompanionCamera } from "../ui/companion-camera";
import { NO_CAMERA_ENABLED } from "../ui/hidden-controls";
import s from "./phone.module.css";
import { useShownDuelcamTheme } from "../ui/duelcam-theme";
import { duelcamThemeLinkPart } from "@/lib/remote/duelcam-theme";

/** The server says whether this viewer may pair a phone as their camera. No answer means no. */
export const phoneCameraAllowed = (room: RemoteRoom) => room.phoneCameraAllowed === true;

/** Outside Discord for a link in the Activity: its frame cannot open a new tab by itself. */
const outside = (url: string) => (event: MouseEvent) => { if (!inActivity()) return; event.preventDefault(); openOutside(url); };

/**
 * The "phone as camera" link of my seat: `issue` makes a new one-use code and shows its QR, `revoke` removes the phone.
 * Render `dialog` where the caller is. `portal`: the caller sits inside a camera frame, so the dialog goes to the table root.
 */
export function usePhonePair(room: RemoteRoom, { portal = false }: { portal?: boolean } = {}) {
  const hub=useVideoHub();const [open,setOpen]=useState(false);const [pair,setPair]=useState<{code:string;token:string;expiresAt:number}|null>(null);
  const [qr,setQr]=useState("");const [error,setError]=useState("");const [busy,setBusy]=useState(false);const [now,setNow]=useState(Date.now());
  const dialogRef=useRef<HTMLDivElement>(null);
  const phone=hub.phones.find(p=>p.seat===room.mySeat&&p.kind!=="desktop");
  /** The pair that was there when the code was asked: only a newer one closes the QR. */
  const replaced=useRef<string|undefined>(undefined);
  const theme=useShownDuelcamTheme();
  const url=pair&&typeof location!=="undefined"?`${publicOrigin()}/duels/remote/${room.slug}/cam#pair=${encodeURIComponent(pair.token)}${duelcamThemeLinkPart(theme)}`:"";
  useEffect(()=>{if(!url){setQr("");return;}let live=true;void import("qrcode").then(q=>q.toDataURL(url,{width:260,margin:2,errorCorrectionLevel:"L"})).then(value=>{if(live)setQr(value);}).catch(()=>setError("Could not draw the QR. Open the camera link or use the short code."));return()=>{live=false;};},[url]);
  useEffect(()=>{if(!open)return;const timer=setInterval(()=>setNow(Date.now()),1000);const before=document.activeElement as HTMLElement|null;
    dialogRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const key=(e:KeyboardEvent)=>{if(e.key==="Escape")setOpen(false);if(e.key==="Tab"){const items=dialogRef.current?.querySelectorAll<HTMLElement>("button,a[href],input");if(!items?.length)return;const first=items[0],last=items[items.length-1];if(e.shiftKey&&document.activeElement===first){e.preventDefault();last.focus();}else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first.focus();}}};document.addEventListener("keydown",key);return()=>{clearInterval(timer);document.removeEventListener("keydown",key);before?.focus();};},[open]);
  useEffect(()=>{if(phone?.paired&&phone.id!==replaced.current){setOpen(false);setPair(null);}},[phone?.paired,phone?.id]);
  async function issue(){if(!phoneCameraAllowed(room))return;setBusy(true);setError("");replaced.current=phone?.id;try{const response=await fetch(`/api/remote/${room.slug}/phone`,{method:"POST",headers:{"content-type":"application/json"},body:"{}"});const data=await response.json();if(!response.ok)throw new Error(data.error);setPair(data);setNow(Date.now());setOpen(true);await hub.refreshPhones();}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
  async function revoke(){setBusy(true);setError("");try{const response=await fetch(`/api/remote/${room.slug}/phone`,{method:"DELETE"});if(!response.ok)throw new Error((await response.json()).error);setPair(null);setOpen(false);hub.clearPhoneScan("Phone pairing revoked");await hub.refreshPhones();}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
  const page=`${publicOrigin()}/duels/remote/${room.slug}/cam`;
  // In Discord a link goes through Discord's own link dialog, so it opens the page without the token: the code is typed there.
  const linkUrl=inActivity()?page:url;
  const view=open&&pair?<div className={s.veil} onPointerDown={e=>{if(e.target===e.currentTarget)setOpen(false);}}><div ref={dialogRef} className={s.dialog} role="dialog" aria-modal="true" aria-labelledby="phone-pair-title" data-testid="phone-pair-dialog">
      <h2 id="phone-pair-title">Your phone is the camera</h2><p>Scan this QR with your phone. Keep this table open on your desktop for card recognition.</p>
      {qr?<img src={qr} alt="QR code to connect your phone camera" data-testid="phone-qr"/>:<p>Drawing QR…</p>}
      <div className={s.code} data-testid="phone-pair-code">{pair.code}</div>
      <p>Or open <a href={`/duels/remote/${room.slug}/cam`} target="_blank" rel="noreferrer" onClick={outside(page)}>the phone camera page</a> and enter this code.</p>
      <p role="status">{now<pair.expiresAt?`One use · expires in ${Math.max(0,Math.ceil((pair.expiresAt-now)/1000))} seconds` : "Code expired. Get a new one."}</p>
      <a href={linkUrl} data-testid="phone-pair-url" target="_blank" rel="noreferrer" onClick={outside(linkUrl)}>Open camera link</a>
      <footer><button type="button" onClick={()=>setOpen(false)}>Close</button><button type="button" disabled={busy} onClick={()=>void revoke()}>Revoke</button><button type="button" className={s.primary} disabled={busy} onClick={()=>void issue()}>New code</button></footer>
    </div></div>:null;
  // The portal wrapper keeps the dialog's own styles; it adds no box.
  const dialog=view&&portal?createPortal(<div className={s.pairing} style={{display:"contents"}} onClick={e=>e.stopPropagation()}>{view}</div>,document.querySelector('[data-testid="remote-table"]')??document.body):view;
  return {phone,open,busy,error,issue,revoke,dialog};
}

/** `short` (DuelCam Settings card): one-word labels Webcam | Phone | Manual and Stop; the card header shows the status. Names and testids stay. */
export function PhonePairing({room,short=false}:{room:RemoteRoom;short?:boolean}){
  const hub=useVideoHub();const [error,setError]=useState("");const [working,setBusy]=useState(false);
  // DuelCam Activity: Discord blocks the camera, so "webcam" is the browser companion (a desktop pair), not a phone.
  const [companion]=useState(companionCameraMode);const browser=useCompanionCamera(room);
  const pairing=usePhonePair(room);const phone=pairing.phone;const busy=working||pairing.busy;
  const allowed=phoneCameraAllowed(room);
  const pairLabel=phone?.paired?"Re-pair phone":"Use phone as camera";
  async function manual(){setBusy(true);setError("");try{const response=await fetch(`/api/remote/${room.slug}/phone`,{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({mode:"manual"})});if(!response.ok)throw new Error((await response.json()).error);await hub.disableCamera();await hub.refreshPhones();if(!room.solo)await hub.receivePhone();}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
  const mode=NO_CAMERA_ENABLED&&hub.manual(room.mySeat)?"manual":phone?"phone":"webcam";
  const webcamLabel=companion?"Webcam (browser)":"Use webcam";
  const pick=(id:string,label:string,icon:"cam"|"phone"|"hand",on:()=>void,extra?:Record<string,string>,shown=label)=><button type="button" role="radio" aria-checked={mode===id} className={`${s.cbtn} ${s.mode} ${mode===id?s.modeOn:""}`} disabled={busy||room.status==="ended"} onClick={on} aria-label={label} title={label} {...extra}><Icon name={icon} /><span data-lbl>{shown}</span></button>;
  return <div className={s.pairing} data-testid="phone-pairing" data-short={short||undefined} onClick={e=>e.stopPropagation()}>
    <div className={s.modes} role="radiogroup" aria-label="Camera source">
      {pick("webcam",webcamLabel,"cam",companion?()=>{if(!browser.pair)void browser.open();}:()=>{setBusy(true);setError("");void hub.useWebcam().finally(()=>setBusy(false));},{"data-testid":"webcam-camera"},short?"Webcam":webcamLabel)}
      {allowed?<button type="button" role="radio" aria-checked={mode==="phone"} className={`${s.cbtn} ${s.mode} ${mode==="phone"?s.modeOn:""}`} disabled={busy||room.status==="ended"} onClick={()=>void pairing.issue()} data-testid="pair-phone" aria-label={pairLabel} title={pairLabel}><Icon name="phone" /><span data-lbl>{short?"Phone":pairLabel}</span></button>:null}
      {NO_CAMERA_ENABLED?pick("manual","No camera (manual)","hand",()=>void manual(),{"data-testid":"manual-camera"},short?"Manual":"No camera (manual)"):null}
    </div>
    {phone?<button type="button" className={s.cbtn} disabled={busy} onClick={()=>void pairing.revoke()} data-testid="revoke-phone" aria-label="Revoke phone" title="Revoke phone"><Icon name="x" /><span data-lbl>Revoke phone</span></button>:null}
    {phone?.paired&&!short?<span className={s.paired}>Phone paired</span>:null}
    {companion&&browser.pair?<>
      <button type="button" className={s.cbtn} disabled={busy||browser.busy} onClick={()=>void browser.open()} data-testid="browser-webcam-reconnect" aria-label="Reconnect webcam" title="Reconnect webcam"><Icon name="cam" /><span data-lbl>Reconnect</span></button>
      <button type="button" className={s.cbtn} disabled={busy||browser.busy} onClick={()=>void browser.stop()} data-testid="browser-webcam-stop" aria-label="Stop camera" title="Stop camera"><Icon name="x" /><span data-lbl>{short?"Stop":"Stop camera"}</span></button>
      {short?null:<span className={s.paired}>{browser.live?"Webcam (browser) connected":browser.pair.paired?"Camera lost":"Waiting for your browser…"}</span>}
    </>:null}
    {browser.error?<span role="alert">{browser.error}</span>:null}
    {error||pairing.error?<span role="alert">{error||pairing.error}</span>:null}
    {pairing.dialog}
  </div>;
}
