"use client";

import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { RemoteActionProposal, RemoteEffectOrigin, RemoteRoom } from "@yugidraft/shared/remote";
import { PopupFrame, type PopAt } from "./popup";
import s from "./remote-ui.module.css";
import { ThemedSelect } from "@/components/ui/themed-select";

type Act = (action:RemoteActionProposal)=>Promise<RemoteRoom|null>;
/** Per effect origin: the turn it first showed here, and whether the player skipped it. A search notice closes on its own when the turn changes. */
type Seen = Record<string,{turn:number;skipped?:true}>;
const storeKey=(slug:string)=>`dd-remote-effect-notices:${slug}`;
const loadSeen=(slug:string):Seen=>{try{const value=JSON.parse(sessionStorage.getItem(storeKey(slug)) ?? "{}"); return value && typeof value==="object" ? value : {};}catch{return {};}};
const saveSeen=(slug:string,value:Seen)=>{try{sessionStorage.setItem(storeKey(slug),JSON.stringify(value));}catch{/* no storage */}};

/**
 * Effect notices for the player: the search choice, the next-Set context, the announcement lines and the notes.
 * They sit in the "Card notices" panel of the seat (the notify dock), so nothing floats over the camera.
 */
export function EffectControls({room,act,docks,onOpen}:{room:RemoteRoom;act:Act;docks:Record<number,HTMLElement|null>;onOpen:(id:string)=>void}) {
  const [seen,setSeen]=useState<Seen>(()=>loadSeen(room.slug));
  const tracking=room.state.effectTracking;
  const turn=room.state.turn;
  const handOrigins=tracking?.origins.filter(origin=>origin.destination==="hand") ?? [];
  const unseen=handOrigins.filter(origin=>!seen[origin.id]).map(origin=>origin.id).join("|");
  useEffect(()=>{
    if(!unseen) return;
    setSeen(prev=>{const next={...prev}; for(const id of unseen.split("|")) next[id]??={turn}; saveSeen(room.slug,next); return next;});
  },[unseen,turn,room.slug]);
  if(!tracking) return null;
  const owns=(seat:number)=>room.solo || seat===room.mySeat;
  const dockSeat=(seat:number)=>owns(seat) ? seat : room.mySeat;
  const open=(id:string)=>(seen[id]?.turn ?? turn)===turn && !seen[id]?.skipped;
  const skip=(id:string)=>setSeen(prev=>{const next={...prev,[id]:{turn:prev[id]?.turn ?? turn,skipped:true as const}}; saveSeen(room.slug,next); return next;});
  const bySeat=new Map<number,ReactNode[]>();
  const put=(seat:number,node:ReactNode)=>{const at=dockSeat(seat); bySeat.set(at,[...(bySeat.get(at) ?? []),node]);};
  async function setCard(seat:number) {
    const context=tracking?.contexts[seat]; if(!context) return;
    const monster=context.plan.filters.some(f=>f.kinds.includes("monster") && f.kinds.length===1);
    const zone=monster ? "monster" : "spell-trap";
    const occupied=new Set(room.state.seats[seat].twin.filter(c=>c.zone===zone).map(c=>c.slot));
    const slot=[1,2,3,4,5].find(n=>!occupied.has(n)); if(!slot) return;
    await act({type:"twin.place",actorSeat:seat,seat,zone,card:{ref:crypto.randomUUID(),faceUp:false,position:monster ? "defense" : "attack",slot}});
  }
  const notice=(key:string,text:string,actions?:ReactNode,label?:string)=><div key={key} className={s.effectNotice} role="group" aria-label={label ?? text} data-testid="effect-notice">
    <p role="status">{text}</p>
    {actions ? <div>{actions}</div> : null}
  </div>;
  for(const [seat,context] of Object.entries(tracking.contexts)) if(owns(Number(seat))) put(Number(seat),notice("context:"+seat,`Your next Set comes from ${context.source.name}.`,<>
    <button className={s.btn} type="button" onClick={()=>void setCard(Number(seat))}>Set face-down</button>
    <button className={s.btn} type="button" onClick={()=>void act({type:"effect.context.clear",actorSeat:Number(seat)})}>Clear effect</button>
  </>));
  for(const origin of handOrigins) {
    if(!open(origin.id)) continue;
    const mine=owns(origin.seat);
    const chosen=origin.chosenCardId ? origin.pool?.find(c=>c.cardId===origin.chosenCardId)?.name ?? "Chosen card" : undefined;
    const inHand=!origin.chosenCardId || room.state.seats[origin.seat].twin.some(c=>c.ref===origin.ref && c.zone==="hand");
    if(origin.announcedCard) { put(origin.seat,notice("origin:"+origin.id,`${origin.announcedCard.name} added to hand by ${origin.source.name}`,
      mine && inHand ? <button className={s.btn} type="button" onClick={()=>onOpen(origin.id)}>Open</button> : undefined)); continue; }
    if(!mine || !inHand) continue;
    if(!chosen) put(origin.seat,notice("origin:"+origin.id,`${origin.source.name} added a card to your hand. Which one?`,<>
      <button className={s.btn} type="button" onClick={()=>onOpen(origin.id)}>Choose</button>
      <button className={s.btn} type="button" onClick={()=>skip(origin.id)}>Skip</button>
    </>));
    else put(origin.seat,notice("origin:"+origin.id,`${chosen} is in your hand, from ${origin.source.name}.`,<>
      <button className={s.btn} type="button" onClick={()=>onOpen(origin.id)}>Open</button>
      <button type="button" className={s.btn} onClick={()=>void act({type:"effect.announce",actorSeat:origin.seat,originId:origin.id})}>Announce searched card</button>
      <button className={s.btn} type="button" onClick={()=>skip(origin.id)}>Dismiss</button>
    </>));
  }
  for(const note of tracking.notes) if(!note.dismissed) put(room.mySeat,notice("note:"+note.id,note.message,
    <button type="button" className={s.btn} onClick={()=>void act({type:"effect.note.dismiss",actorSeat:room.mySeat,noteId:note.id})}>Dismiss note</button>));
  return <>{[...bySeat].map(([seat,nodes])=>{const dock=docks[seat]; return dock ? createPortal(nodes,dock,"effect-notices:"+seat) : null;})}</>;
}
export function EffectPicker({origin,showCardsSetFromDeck,at,onPick,onClose,onReveal,onRecognize,onActivate,alternatives,onOrigin}:{origin:RemoteEffectOrigin;showCardsSetFromDeck:boolean;at:PopAt;onPick:(id:number)=>void;onClose:()=>void;onReveal?:()=>void;onRecognize?:()=>void;onActivate?:()=>void;alternatives?:{id:string;label:string}[];onOrigin?:(id:string)=>void}) {
  const label=origin.destination==="set" ? `Face-down · Set by ${origin.source.name}` : `${showCardsSetFromDeck ? "Search" : "Private hand"} · from ${origin.source.name}`;
  return <PopupFrame at={at} layer="effect" label={label} testid="effect-picker" className={s.effectPicker}>
    <h3>{label}</h3>
    {alternatives && alternatives.length>1 ? <ThemedSelect variant="menu" wide prefix="Physical card ·" label="Choose face-down card" value={origin.id} testId="effect-origin"
      choices={alternatives.map(item=>({value:item.id,label:item.label}))} onChange={id=>onOrigin?.(id)} /> : null}
    <p>{showCardsSetFromDeck ? "Only you see these candidates. Your chosen card is shown to all players." : "Only you see these candidates and your choice."}{!showCardsSetFromDeck && origin.destination==="hand" && origin.announceRecommended ? " Reveal the searched card to the table when resolving the effect." : ""}</p>
    {origin.announcedCard ? <p>Shown to all: {origin.announcedCard.name}</p> : <>
      <div className={s.effectCandidates}>{(origin.candidates ?? []).map(candidate=><button className={s.btn} type="button" key={candidate.cardId} onClick={()=>onPick(candidate.cardId)}>{candidate.name} <small>×{candidate.copies}</small></button>)}</div>
      {!origin.candidates?.length ? <p>No matching copies remain in your registered deck. Resolve the physical effect normally.</p> : null}
    </>}
    <div>{onActivate ? <button className={s.btn} type="button" onClick={onActivate}>Activate chosen card</button> : null}{onReveal ? <button className={s.btn} type="button" onClick={onReveal}>Reveal chosen card</button> : null}
      {onRecognize ? <button className={s.btn} type="button" onClick={onRecognize}>{showCardsSetFromDeck ? "Identify shown card" : "Identify revealed card"}</button> : null}
      <button className={s.btn} type="button" onClick={onClose}>Close candidates</button></div>
  </PopupFrame>;
}
