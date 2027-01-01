"use client";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { PhoneCamera, initialPhoneState } from "@/lib/remote/phone-capture";
import { PHONE_ZONES, type PhoneZone } from "@/lib/remote/phone-protocol";
import { applyCameraTheme } from "@/lib/remote/duelcam-theme";
import { previewLink, type LinkPreview } from "@/lib/remote/camera-device-client";
import { duelFontClasses } from "@/components/duel/fonts";
import s from "./phone.module.css";
import { ThemedSelect } from "@/components/ui/themed-select";
export function PhoneCameraPage({slug}:{slug:string}){
  const [camera,setCamera]=useState<PhoneCamera|null>(null);const [code,setCode]=useState("");const [zone,setZone]=useState<PhoneZone>("M1");
  const [torch,setTorch]=useState(false);const [locked,setLocked]=useState(false);const video=useRef<HTMLVideoElement>(null);
  const state=useSyncExternalStore(camera?.subscribe??(()=>()=>undefined),camera?.getSnapshot??(()=>initialPhoneState),()=>initialPhoneState);
  // "link": the page opened with a camera link (?pair=) and connects by itself; the code form shows only when that fails.
  // "confirm": a camera link waits for one Start click that names the seat owner and the table, so nobody streams to a stranger's seat by accident.
  // "linkerror": the link could not be read (network, server); Try again reads it again.
  const [opened,setOpened]=useState<"code"|"confirm"|"linkerror"|"link"|"expired">("code");const [linkInfo,setLinkInfo]=useState<LinkPreview|null>(null);
  useEffect(()=>opened==="confirm"?applyCameraTheme(linkInfo?.duelcamThemes):undefined,[opened,linkInfo]);
  const readLink=useCallback((token:string)=>{setOpened("confirm");setLinkInfo(null);void previewLink(slug,token).then(setLinkInfo,error=>setOpened((error as {status?:number}).status===401?"expired":"linkerror"));},[slug]);
  // A phone or tablet has a rear camera; a desktop browser has one camera, so the words say "camera".
  const [handheld,setHandheld]=useState(true);
  // The camera link's token, kept for Try again after an error that is not an expired link (network, server busy).
  const linkToken=useRef<string|undefined>(undefined);
  useEffect(()=>{setHandheld(/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)||(navigator.maxTouchPoints>1&&/Macintosh/.test(navigator.userAgent)));
    const token=new URL(location.href).searchParams.get("pair")??undefined;linkToken.current=token;const cam=new PhoneCamera(slug);setCamera(cam);
    // Connect by itself only on a page the person sees: a prerendered or background page would use up the one-time link.
    // A phone link always waits for the Start click, also in a browser that remembers this player.
    const start=()=>{if(token)readLink(token);else if(sessionStorage.getItem(`remote-phone:${slug}`))void cam.connect();};
    const shown=()=>document.visibilityState==="visible"&&!(document as Document&{prerendering?:boolean}).prerendering;
    let waiting=false;const onShow=()=>{if(waiting&&shown()){waiting=false;document.removeEventListener("visibilitychange",onShow);document.removeEventListener("prerenderingchange",onShow);start();}};
    if(shown())start();else{waiting=true;if(token)setOpened("confirm");document.addEventListener("visibilitychange",onShow);document.addEventListener("prerenderingchange",onShow);}
    return()=>{document.removeEventListener("visibilitychange",onShow);document.removeEventListener("prerenderingchange",onShow);cam.dispose();};},[slug,readLink]);
  useEffect(()=>{const el=video.current;if(!el)return;el.srcObject=state.stream;if(state.stream)void el.play().catch(()=>undefined);return()=>{el.srcObject=null;};},[state.stream]);
  const paired=state.connection==="connected" || state.connection==="reconnecting" || state.connection==="Reconnecting…";
  // Only a refused link (401) is "expired"; another error keeps the link and offers Try again.
  useEffect(()=>{if(opened==="link"&&state.expired)setOpened("expired");},[opened,state.expired]);
  const linkPairing=opened==="link"&&!state.expired;
  const linkFailed=linkPairing&&!!state.error&&!state.busy;
  const camWord=handheld?"Rear camera":"Camera";
  const hint=state.light<25?"Too dark · add a lamp beside the field.":state.sharpness<60?"Too blurry or too far · move closer and hold steady.":"Clear frame · keep the whole field visible.";
  return <main className={`${duelFontClasses} ${s.phone}`} data-testid="phone-camera-page">
    <header className={s.header}><span className={s.gem} aria-hidden="true"/><div><p className={s.eyebrow}>DUELING DOMAIN</p><h1>Field camera</h1></div><span className={s.seat}>{slug}</span></header>
    <div className={s.status} role="status" data-testid="phone-connection"><i data-on={paired}/>{state.connection}{paired?" · camera only":""}</div>
    {!paired && linkPairing && !linkFailed ? <p className={s.help} role="status" data-testid="phone-link-pairing">Connecting with your camera link…</p>:null}
    {!paired && linkFailed ? <button className={s.primary} disabled={!camera||state.busy} data-testid="phone-link-retry" onClick={()=>{let device=false;try{device=!!sessionStorage.getItem(`remote-phone:${slug}`);}catch{/* storage blocked */}
      // The link may already be used up when only the video step failed: then the stored device pass reconnects.
      void camera?.connect(device?undefined:linkToken.current);}}>Try again</button>:null}
    {!paired && opened==="linkerror" ? <><p role="alert" className={s.error}>Could not read the link.</p>
      <button className={s.primary} data-testid="phone-link-read-retry" onClick={()=>{if(linkToken.current)readLink(linkToken.current);}}>Try again</button></>:null}
    {!paired && opened==="confirm" ? <button className={s.primary} disabled={!camera||!linkInfo} data-testid="phone-link-start" onClick={()=>{setOpened("link");void camera?.connect(linkToken.current);}}>
      {linkInfo?`Start camera for ${linkInfo.name}'s seat at table ${linkInfo.table}`:"Reading the link…"}</button>:null}
    {!paired && !linkPairing && opened!=="confirm" && opened!=="linkerror" ? <form className={s.pairForm} onSubmit={e=>{e.preventDefault();void camera?.connect(undefined,code.trim().toUpperCase()||undefined);}}>
      <h2>Connect to your desktop</h2><p>{opened==="expired"?"Link expired. Get a new code on your desktop and enter it here.":"Scan its QR code, or enter the 8-character code here. No sign-in needed."}</p>
      <label>Pairing code<input aria-label="Pairing code" autoCapitalize="characters" autoComplete="off" maxLength={8} placeholder="ABCD2345" value={code} onChange={e=>setCode(e.target.value.toUpperCase())}/></label>
      <button className={s.primary} disabled={!camera||state.busy} data-testid="phone-connect">{state.busy?"Connecting…":"Connect camera"}</button>
    </form>:null}
    {state.error?<p role="alert" className={s.error}>{state.error}</p>:null}
    <section className={s.workspace}>
      <div className={s.preview} data-testid="phone-preview">
        <video ref={video} autoPlay muted playsInline/>
        {!state.stream?<div className={s.rest}><span aria-hidden="true">◇</span><b>{state.mode === "scan"?"Ready when you play a card":"A better angle starts here"}</b><p>{state.mode === "scan"?"The camera wakes for each scan, then rests.":`Your ${handheld?"rear camera":"camera"} preview appears here.`}</p></div>:null}
        <div className={`${s.guide} ${state.mode==="scan"?s.cardGuide:""}`} aria-hidden="true"><i/><i/><i/><i/></div>
        <span className={s.frameLabel}>{state.mode === "scan"?"HOLD ONE FACE-UP CARD INSIDE THE GUIDE":"FIT YOUR WHOLE FIELD IN THE FRAME"}</span>
        {state.resolution?<span className={s.resolution}>{state.resolution}{handheld?" · rear camera preferred":""}</span>:null}
      </div>
      <div className={s.controls}>
        <div className={s.tabs} aria-label="Camera mode"><button aria-pressed={state.mode==="video"} disabled={!paired} onClick={()=>void camera?.setMode("video")}>Field camera</button><button aria-pressed={state.mode==="scan"} disabled={!paired} onClick={()=>void camera?.setMode("scan")} data-testid="phone-scan-mode">Scan mode</button></div>
        <p className={s.help}>{state.mode==="scan"?"No stand? Scan cards as you play. Everyone follows your board twin and log. Live video is off.":"Set your phone above the mat. Use landscape for a wider field. Keep this page open."}</p>
        <p className={s.help} data-testid="phone-mat-only">Point your camera at your play mat, not your face.</p>
        <div className={s.meters}><label>LIGHT <meter min={0} max={100} low={25} value={state.light}/><b>{state.light}%</b></label><label>SHARPNESS <meter min={0} max={600} low={60} value={state.sharpness}/><b>{state.sharpness}</b></label></div>
        <p className={s.hint}>{state.stream?hint:"Move closer for scans. Keep the whole card visible and avoid glare."}</p>
        <ThemedSelect label={camWord} testId="rear-camera" disabled={!paired} value={state.deviceId}
          choices={!state.devices.length?[{value:"",label:`${camWord} (automatic)`}]:state.devices.map((d,i)=>({value:d.deviceId,label:`${/ultra|0[.,]5/.test(d.label.toLowerCase())?"0.5× Ultra-wide · ":""}${d.label||`Camera ${i+1}`}`}))}
          onChange={id=>{setTorch(false);setLocked(false);void camera?.setCamera(id);}} />
        <div className={s.hardware}>
          {state.caps.torch?<button aria-pressed={torch} onClick={()=>{setTorch(!torch);void camera?.constraint({torch:!torch});}}>Torch {torch?"on":"off"}</button>:null}
          {state.caps.focusMode?.includes("manual")||state.caps.exposureMode?.includes("manual")?<button aria-pressed={locked} onClick={()=>{setLocked(!locked);void camera?.lockCamera(!locked);}}>{locked?"Unlock":"Lock"} focus / exposure</button>:null}
          {state.caps.zoom && state.caps.zoom.min<1?<button onClick={()=>void camera?.constraint({zoom:state.caps.zoom!.min})}>0.5× / widest view</button>:null}
        </div>
        <ThemedSelect label="Scan zone" testId="scan-zone" value={zone}
          choices={PHONE_ZONES.map(z=>({value:z,label:z}))} onChange={z=>setZone(z as PhoneZone)} />
        <button className={s.scan} disabled={!paired||!state.ownerReady||state.busy} onPointerDown={event=>{if(event.button===0&&event.isPrimary)void camera?.scan(zone);}} onClick={event=>{if(event.detail===0)void camera?.scan(zone);}} data-testid="phone-scan"><span aria-hidden="true">⌖</span>{state.busy?"Reading card…":"Scan card"}<small>SHARPEST BUFFERED FRAME · READ ON YOUR DESKTOP</small></button>
        {state.busy&&paired?<button className={s.disconnect} onClick={()=>camera?.cancelScan()}>Cancel scan</button>:null}
        <p className={s.note} role="status" data-testid="phone-note">{paired&&!state.ownerReady?"Waiting for your desktop. Keep the table open there.":state.note}</p>
        <p className={s.help}>{state.wake} {state.battery}</p>
        {paired?<button className={s.disconnect} onClick={()=>void camera?.disconnect()}>Disconnect camera</button>:null}
      </div>
    </section>
  </main>;
}
