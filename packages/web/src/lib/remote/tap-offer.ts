
import type { RemoteDetectionDefault } from '@yugidraft/shared/remote';

/** Auto-detect is the default. "switch" is a saved switch to Tap. */
export type TapChoice='switch'|'keep';
export type TapReason='slow'|'player';
const key=(name: 'offer'|'reason', player?:number)=>`dd-remote-tap-${name}:v1:${player??'local'}`;
// Sustained detector slowness belongs to this browser, independently of each table's mode.
const slowDeviceKey='dd-remote-slow-device:v1';
const unsaved=new Map<string,string|null>();
function read(key:string) {
  if(unsaved.has(key))return unsaved.get(key);
  try{return localStorage.getItem(key);}catch{return null;}
}
function write(key:string,value:string|null) {
  try {
    if(value===null)localStorage.removeItem(key);else localStorage.setItem(key,value);
    unsaved.delete(key);
  }catch{unsaved.set(key,value);}
}

export function autoDetectOptedIn(player?:number) {
  const playerKey=key('offer',player);
  let choice=read(playerKey);
  if(player!==undefined){
    const legacyKey='dd-remote-tap-offer:v1';
    const legacyChoice=read(legacyKey);
    if(legacyChoice!==null){
      if(choice===null&&(legacyChoice==='keep'||legacyChoice==='switch')){
        write(playerKey,legacyChoice);
        choice=legacyChoice;
      }
      if(!unsaved.has(playerKey))write(legacyKey,null);
    }
  }
  // The old slow-device offer also saved 'switch' for an explicit opt-out.
  return choice!=='switch';
}
export function saveTapChoice(choice:TapChoice,player?:number,reason:TapReason='player') {
  if(choice==='keep')write(slowDeviceKey,null);
  else if(reason==='slow')write(slowDeviceKey,'1');
  write(key('offer',player),choice);
  write(key('reason',player),choice==='switch'?(reason==='slow'?'slow-v2':reason):null);
}
const tableKey=(duelKey:string,player?:number)=>`dd-remote-table-detection:v1:${duelKey}:${player??'local'}`;
const fixedMode=(start?:RemoteDetectionDefault)=>start==='auto'||start==='tap';

function tableChoice(duelKey:string,player?:number) {
  try{return sessionStorage.getItem(tableKey(duelKey,player));}catch{return null;}
}
export function tableAutoDetect(start?:RemoteDetectionDefault,player?:number,duelKey?:string) {
  if(!fixedMode(start))return autoDetectOptedIn(player)&&!slowFallbackActive(player);
  const choice=duelKey&&tableChoice(duelKey,player);
  if(choice==='keep'||choice==='switch'||choice==='slow-v2')return choice==='keep';
  return start==='auto'&&!slowFallbackActive(player);
}
export function saveTableTapChoice(choice:TapChoice,player?:number,reason?:TapReason,start?:RemoteDetectionDefault,duelKey?:string) {
  if(!fixedMode(start))saveTapChoice(choice,player,reason);
  else if(duelKey){
    if(choice==='switch'&&reason==='slow')write(slowDeviceKey,'1');
    try {sessionStorage.setItem(tableKey(duelKey,player),choice==='switch'&&reason==='slow'?'slow-v2':choice);}catch{/* The in-memory switch still works. */}
  }
}
export function slowFallbackActive(player?:number,start?:RemoteDetectionDefault,duelKey?:string) {
  const choice=fixedMode(start)&&duelKey?tableChoice(duelKey,player):null;
  if(choice==='keep')return false;
  return choice==='slow-v2'||read(slowDeviceKey)==='1'||read(key('reason',player))==='slow-v2';
}
export function readTapReason(player?:number,start?:RemoteDetectionDefault,duelKey?:string):TapReason|null {
  if(slowFallbackActive(player,start,duelKey))return 'slow';
  if(fixedMode(start))return duelKey&&tableChoice(duelKey,player)==='switch'?'player':null;
  if(read(key('offer',player))!=='switch')return null;
  const reason=read(key('reason',player));
  return reason==='slow-v2'||reason==='slow'?'slow':reason==='player'?reason:null;
}
/** The same rule as the field pacer's weak device. */
export const isWeakDevice=(device:{cores:number;memoryGb?:number})=>device.cores<=2||(device.memoryGb!==undefined&&device.memoryGb<4);

const SLOW_PASS_MS=1500,SUSTAINED_MS=20_000,KEEP_MS=40_000,MIN_PASSES=3;
/**
 * The median detector pass stays over 1500 ms for 20 s.
 * A still scene runs a pass only every 8 to 15 s, so the passes kept reach back further than the 20 s.
 */
export function createSlowWatch() {
  let passes:{at:number;ms:number}[]=[],lastSample=-1;
  return {
    see(at:number,metrics:{detectorMs:number;samples:number}) {
      if(metrics.samples!==lastSample&&metrics.detectorMs>0){lastSample=metrics.samples;passes.push({at,ms:metrics.detectorMs});}
      passes=passes.filter(pass=>at-pass.at<=KEEP_MS);
    },
    slow(at:number) {
      if(passes.length<MIN_PASSES||at-passes[0].at<SUSTAINED_MS)return false;
      const sorted=passes.map(pass=>pass.ms).sort((a,b)=>a-b);
      return sorted[Math.floor(sorted.length/2)]>SLOW_PASS_MS;
    },
  };
}
