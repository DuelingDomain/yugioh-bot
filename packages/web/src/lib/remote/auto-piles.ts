/**
 * Automatic Graveyard and Banished tracking by the camera. Off by default: in paper play the piles are fanned on the mat and read with a
 * click, and the camera's own guesses gave phantom entries and "Left the field" questions. Every automatic pile write and prompt asks here.
 * The pile viewer, the card menu, typed and voice commands do not. `dd-remote-auto-piles` = "1" turns it on in this browser.
 */
import {useSyncExternalStore} from 'react';
import type {RemoteActionProposal,TwinCard} from '@yugidraft/shared/remote';
import {fieldZoneAt,onMat,type FieldCalibration,type FieldFormat} from '@yugidraft/vision';

export const AUTO_PILES_KEY='dd-remote-auto-piles';
let choice:boolean|undefined;
const listeners=new Set<()=>void>();
const stored=()=>{try{return typeof localStorage!=='undefined'&&localStorage.getItem(AUTO_PILES_KEY)==='1';}catch{return false;}};
/** Read once per page, then kept: the watcher asks on every camera event. */
export const autoPilesEnabled=()=>choice??=stored();
/** The player's switch in Settings: it stays in this browser. */
export function saveAutoPiles(on:boolean) {try{localStorage.setItem(AUTO_PILES_KEY,on?'1':'0');}catch{/* not remembered */}setAutoPiles(on);}
/** Tests and tools. `undefined` goes back to the saved choice of this browser. */
export function setAutoPiles(on:boolean|undefined) {choice=on;for(const listener of [...listeners])listener();}
const subscribe=(listener:()=>void)=>{
  const saved=(event:StorageEvent)=>{if(event.key===AUTO_PILES_KEY)setAutoPiles(undefined);};
  listeners.add(listener);window.addEventListener('storage',saved);
  return()=>{listeners.delete(listener);window.removeEventListener('storage',saved);};
};
export const useAutoPiles=()=>useSyncExternalStore(subscribe,autoPilesEnabled,()=>false);

const isPile=(zone:unknown)=>zone==='graveyard'||zone==='banished';
/** A camera write that puts a card in the Graveyard or Banished, names one there or sorts the pile. A player's own write never counts. */
export function cameraPileWrite(action:RemoteActionProposal):boolean {
  if(action.cam?.by!=='camera')return false;
  return action.type==='pile.order'||action.type==='pile.set'||
    ['twin.move','twin.place','twin.detach','card.identified'].includes(action.type)&&isPile((action as {zone?:string}).zone);
}

let ownMat:{seat:number;calibration:FieldCalibration}|undefined;
/** My own saved mat. The table's zone grid hides it in Tap mode on the website, and a pile click still needs it there. */
export function publishOwnMat(seat:number,calibration:FieldCalibration|undefined) {ownMat=calibration&&{seat,calibration};}
export const ownMatOf=(seat:number)=>ownMat?.seat===seat?ownMat.calibration:undefined;

/** The Graveyard or Banished region of a mat under a camera point. It works in Tap mode too, and on any seat whose zone grid is known. */
export function pileRegionAt(point:{x:number;y:number},calibration:FieldCalibration|undefined,format:FieldFormat):'graveyard'|'banished'|undefined {
  if(!calibration?.orientation)return;
  // The nearest cell counts, because a fanned pile spreads past its printed box.
  const zone=fieldZoneAt(onMat(point,calibration),calibration,format);
  return zone==='GY'?'graveyard':zone==='BANISHED'?'banished':undefined;
}

/** A card the camera saw leave waits this long off the field, so that it can come back or become a summon material as itself. */
export const PARKED_CARD_MS=10_000;
/**
 * Parked cards whose wait is over. They leave the board with no pile entry: nobody is asked where they went. `since` keeps when each was
 * first seen parked here, so a card that Undo parks again gets a full wait.
 */
export function parkedCardsDue(twins:readonly TwinCard[],since:Map<string,number>,now:number):TwinCard[] {
  const parked=twins.filter(card=>card.zone==='departing'&&!card.token&&card.ownerSeat===undefined);
  for(const ref of since.keys())if(!parked.some(card=>card.ref===ref))since.delete(ref);
  for(const card of parked)if(!since.has(card.ref))since.set(card.ref,now);
  return parked.filter(card=>now-since.get(card.ref)!>=PARKED_CARD_MS);
}
