import { LocalVideoTrack, Room, RoomEvent, Track, ConnectionState, DisconnectReason } from "livekit-client";
import { canEncodeH264, discard, watchEncoder } from "./video-profile";
import { PHONE_TOPIC, MAX_JPEG_CHARS, CHUNK_CHARS, phoneMessageSchema, type PhoneMessage, type PhoneZone, type PhoneCrop } from "./phone-protocol";
import { WsVideoPublisher, type WsVideoPublisherState } from "./ws-video-publisher";
import { followNextTable, previewLink } from "./camera-device-client";
import { applyCameraTheme } from "./duelcam-theme";

/** LiveKit (website viewers) or the `/remote-video` WebSocket relay (Discord Activities, which have no WebRTC). */
type Transport="livekit"|"ws";
/** The relay takes at most 100 DATA messages per second from a camera: a long capture pauses after this many chunks. */
const WS_CHUNKS_PER_SECOND=80;
/** After its table ends, the phone page keeps the camera and asks this long for the player's next table. */
export const FOLLOW_MS=10*60_000;
const FOLLOW_EVERY_MS=3000;
const RENEW_MS=20_000;
/** The phone camera: after the person's start, this many automatic tries in a row. One that ran `CALM_MS` counts anew. */
const REVIVALS=3,CALM_MS=10_000;
const STOPPED="The camera stopped. Tap Try again.";
/** Time limits: no awaited step may hang. `LEAVE`: how long a room has to confirm that it is left. */
const REQUEST_MS=8000,ACQUIRE_MS=60_000,PLAY_MS=10_000,PUBLISH_MS=15_000,JOIN_MS=15_000,LEAVE_MS=2000,SEND_MS=3000,FRAME_MS=3000,SETTLE_MS=2000;
/** The message of a step that took longer than its limit. */
const SLOW="No answer. Try again.";
const aborted=()=>new DOMException("Camera session stopped","AbortError");
/** `work` with a time limit, abandoned when `signal` aborts. A result that arrives after that goes to `discard`. */
function bounded<T>(work:Promise<T>,ms:number,signal?:AbortSignal,discard?:(value:T)=>void,late=SLOW):Promise<T>{
  return new Promise((resolve,reject)=>{
    let done=false;
    const finish=()=>{done=true;clearTimeout(timer);signal?.removeEventListener("abort",stop);};
    const fail=(error:unknown)=>{if(done)return;finish();reject(error);};
    const stop=()=>fail(aborted());
    const timer=setTimeout(()=>fail(new Error(late)),ms);
    if(signal?.aborted)stop();else signal?.addEventListener("abort",stop,{once:true});
    work.then(value=>{if(done){discard?.(value);return;}finish();resolve(value);},fail);
  });
}
/** One generation of the connection: ending it aborts every request and cancels every timer made through it. */
class Generation {
  private abort=new AbortController();
  get signal(){return this.abort.signal;}
  get ended(){return this.abort.signal.aborted;}
  end(){this.abort.abort();}
  /** A timer that dies with the generation. Returns its cancel. */
  after(ms:number,work:()=>void):()=>void{
    if(this.ended)return()=>undefined;
    const cancel=()=>{clearTimeout(timer);this.signal.removeEventListener("abort",cancel);};
    const timer=setTimeout(()=>{cancel();work();},ms);
    this.signal.addEventListener("abort",cancel,{once:true});
    return cancel;
  }
  /** Resolves after `ms`, or at once when the generation ends. */
  pause(ms:number){
    return new Promise<void>(resolve=>{
      if(this.ended)return resolve();
      const done=()=>{clearTimeout(timer);this.signal.removeEventListener("abort",done);resolve();};
      const timer=setTimeout(done,ms);this.signal.addEventListener("abort",done,{once:true});
    });
  }
  /** One request with a hard time limit, also when `fetch` itself never settles. */
  async request<T>(work:(signal:AbortSignal)=>Promise<T>):Promise<T>{
    if(this.ended)throw aborted();
    const one=new AbortController();
    try{return await bounded(work(one.signal),REQUEST_MS,this.signal,undefined,"No connection. Check Wi-Fi.");}
    catch(e){one.abort();throw e;}
  }
}
/**
 * Where the connection is. `ending`: the table ended and its room is being left. `waiting`: nothing is sent, the phone asks
 * for the next table. A publish runs only in `joining`, `live` and `switching`.
 */
type Phase="idle"|"joining"|"live"|"switching"|"ending"|"waiting";
/** A server answer that another attempt cannot change. */
const refused=(status?:number)=>status!==undefined && status>=400 && status<500 && status!==429;
/** Drops the stored device pass of a table. */
export function forgetPhonePass(slug:string){sessionStorage.removeItem(`remote-phone:${slug}`);sessionStorage.removeItem(`remote-phone:${slug}:recorded`);}
type Credentials={duelcamThemes?:boolean;url:string;token:string;device:string;userId:number;seat:number;guildId:string;id:string};
export type CameraCapabilities=MediaTrackCapabilities & {torch?:boolean;focusMode?:string[];exposureMode?:string[];focusDistance?:{min:number;max:number};exposureTime?:{min:number;max:number};zoom?:{min:number;max:number}};
/** Why the camera did not start: `busy` = another app holds it (Windows lets one app use a webcam), `denied` = blocked, `none` = no camera. */
export type CameraProblem=""|"busy"|"denied"|"none";
export function cameraProblemOf(error:unknown):CameraProblem{const name=error instanceof Error?error.name:"";return name==="NotReadableError"||name==="TrackStartError"?"busy":name==="NotAllowedError"||name==="SecurityError"?"denied":name==="NotFoundError"||name==="DevicesNotFoundError"?"none":"";}
export type PhoneCameraState={connection:string;error:string;problem:CameraProblem;/** The server refused the pairing (401): the link or code is no longer valid. */ expired:boolean;replaced?:boolean;ownerReady:boolean;mode:"video"|"scan";stream:MediaStream|null;devices:MediaDeviceInfo[];deviceId:string;caps:CameraCapabilities;note:string;busy:boolean;sharpness:number;light:number;resolution:string;wake:string;battery:string;/** The browser has the camera request open (it may be showing its permission question). */ asking?:boolean;
  /** Phone page: the table ended. The camera stays on, nothing is sent, and the page asks for the next table. */ waiting?:boolean;
  /** Why the wait ended with no next table: the time ran out, or the server refused (the phone was removed). */ ended?:"timeout"|"removed";
  /** This camera picture could be recorded; undefined: not known. */ recorded?:boolean;
  /** The table the camera is on now, when it moved to another one. */ slug?:string;
  /** A session runs (or retries): there is something to stop. */ active?:boolean;
  /** The phone refused to play the video by itself: the person taps to start it. */ tap?:boolean};
export const initialPhoneState:PhoneCameraState={connection:"Not paired",error:"",problem:"",expired:false,ownerReady:false,mode:"video",stream:null,devices:[],deviceId:"",caps:{},note:"",busy:false,sharpness:0,light:0,resolution:"",wake:"",battery:""};
/** Small sampled center-crop meter; a framing hint, never a claim that a card was detected. */
export function frameQuality(source:CanvasImageSource,width:number,height:number,point?:{x:number;y:number}) {
  const w=point?64:160,h=point?64:120;
  const canvas=document.createElement("canvas");canvas.width=w;canvas.height=h;
  const ctx=canvas.getContext("2d",{willReadFrequently:true})!;
  const side=Math.min(width,height)*(point ? .55 : 1),x=Math.max(0,Math.min(width-side,(point?.x??.5)*width-side/2)),y=Math.max(0,Math.min(height-side,(point?.y??.5)*height-side/2));
  ctx.drawImage(source,x,y,side,side,0,0,w,h);
  const {data}=ctx.getImageData(0,0,w,h);const gray=new Float32Array(w*h);let light=0;
  for(let i=0;i<gray.length;i++){gray[i]=data[i*4]*.299+data[i*4+1]*.587+data[i*4+2]*.114;light+=gray[i];}
  let sum=0,squared=0,n=0;
  for(let y=1;y<h-1;y++)for(let x=1;x<w-1;x++){const i=y*w+x;const v=4*gray[i]-gray[i-1]-gray[i+1]-gray[i-w]-gray[i+w];sum+=v;squared+=v*v;n++;}
  return {sharpness:Math.round(squared/n-(sum/n)**2),light:Math.round(light/gray.length/255*100)};
}
// A reload can still have the departing URL while LiveKit joins the destination.
type DesktopPair={slug:string;token:string;from?:string;replaced?:boolean};
const desktopKey="dd-cam-pair";
export function desktopPair(slug:string):DesktopPair|undefined{
  try{
    const pair=JSON.parse(sessionStorage.getItem(desktopKey)??"null") as DesktopPair|null;
    if(pair && (pair.slug===slug || pair.from===slug))return pair;
    const token=sessionStorage.getItem(`remote-phone:${slug}`); // Tabs opened before desktop pairs were stored together.
    if(token)return {slug,token};
  }catch{/* Storage unavailable. */}
}
export function clearDesktopPair(slug:string){
  sessionStorage.removeItem(desktopKey);
  sessionStorage.removeItem(`remote-phone:${slug}`);
}
export class PhoneCamera {
  private room:Room;
  private releaseTheme?:()=>void;
  // Only the relay decides who is replaced. After a duplicate identity, do not fight for LiveKit until this camera owns the relay.
  private duplicate=false;
  /** A move is asking the server: a refusal of the old table's relay counts only if the move fails. */
  private departing?:{refusal?:number};
  /** Camera starts of the phone page since the person asked, and whether a retry is due. */
  private opens=0;private cancelCalm?:()=>void;private retrying=false;
  /** The waiting retry starts the camera: a camera start that works makes it useless. */
  private retriesCamera=false;
  /** Set while the video waits for a tap: `true` plays it, `false` gives up. */
  private playback?:(play:boolean)=>void;
  private phase:Phase="idle";
  /** Table work (requests, timers): a connect, a move, a table end and a stop each start a new one. */
  private generation=new Generation();
  /** Camera work: the webcam stays over a table change, so only a stop ends it. */
  private life=new Generation();
  /** Camera and publish steps run one at a time, in order. Leaving a room, the relay and requests never wait for it. */
  private queue:Promise<unknown>=Promise.resolve();
  /** The copy of the camera that LiveKit sends. Stopping it stops the sending at once; the camera itself stays on. */
  private outgoing?:LocalVideoTrack;
  /** The generation whose LiveKit join is open, and the one whose follow request is open. */
  private joining?:Generation;private asking?:Generation;
  private followToken="";private cancelPoll?:()=>void;private cancelRetry?:()=>void;private cancelRenewal?:()=>void;private cancelDeadline?:()=>void;private cancelRepublish?:()=>void;private cancelHeal?:()=>void;
  /** Failed attempts since the page last was connected: each waits longer for the next. */
  private failures=0;
  /** The camera started once in this session: a lock or another app can take it, and the page starts it again. */
  private started=false;private renewalError="";
  private credentials?:Credentials;private camera?:LocalVideoTrack;private video?:HTMLVideoElement;
  private state=initialPhoneState;private listeners=new Set<()=>void>();private closed=false;private meter?:ReturnType<typeof setInterval>;
  private wake?:WakeLockSentinel;private battery?:EventTarget;private batteryUpdate?:()=>void;
  private storageKey:string;
  private stopEncoderWatch?:()=>void;
  /** H.264 failed here (the publish threw, or it made no frames): later publishes go straight to VP8. */
  private h264Broken=false;
  private activeScan?:string;
  private ring:{bitmap:ImageBitmap;at:number}[]=[];
  private ringTimer?:ReturnType<typeof setInterval>;
  private buffering?:Promise<void>;
  /** Second video path next to LiveKit. Either one alone keeps the camera live. */
  private wsPublisher?:WsVideoPublisher;
  /** The owner's DuelCam view is open, per transport; `ownerReady` is true when either is. */
  private lkOwnerReady=false;private wsOwnerReady=false;
  /** The transport where the owner last said `ready`: scans and cancels go there only, so the desktop reads a scan once. */
  private ownerVia?:Transport;
  /** The desktop read that is running; never rejects. */
  private reading?:Promise<unknown>;
  private pruneRing(now=performance.now()) {
    while(this.ring.length && (this.ring.length>6 || now-this.ring[0].at>1000))this.ring.shift()!.bitmap.close();
  }
  private bufferFrame():Promise<void> {
    if(this.buffering)return this.buffering;
    const video=this.video;
    if(!video?.videoWidth || video.readyState<2)return Promise.resolve();
    this.buffering=(async()=>{
      const bitmap=await bounded(createImageBitmap(video),FRAME_MS,undefined,late=>late.close());
      if(this.closed || video!==this.video){bitmap.close();return;}
      const at=performance.now();this.ring.push({bitmap,at});this.pruneRing(at);
    })().finally(()=>{this.buffering=undefined;});
    return this.buffering;
  }
  /** `desktop`: a computer webcam (the DuelCam companion): no rear-camera preference, no battery tips. `deviceId`: the camera to try first. */
  constructor(private slug:string,private options:{desktop?:boolean;deviceId?:string}={}){
    this.storageKey=`remote-phone:${slug}`;
    this.room=this.makeRoom();
    const recorded=sessionStorage.getItem(`${this.storageKey}:recorded`);
    this.state={...initialPhoneState,deviceId:options.deviceId??"",recorded:recorded===null?undefined:recorded==="1",mode:"video"};
    window.addEventListener("online",this.online);document.addEventListener("visibilitychange",this.visible);
    if(!options.desktop)window.addEventListener("pageshow",this.visible);
  }
  /** Each table gets its own room object: an old room that does not answer can never carry the next table's picture. */
  private makeRoom(){
    // The page stops its own tracks: LiveKit must not stop them when it unpublishes or disconnects.
    const room=new Room({adaptiveStream:false,dynacast:false,stopLocalTrackOnUnpublish:false});
    room.on(RoomEvent.DataReceived,(bytes,participant,_kind,topic,_encryption,identity)=>{
      if(room!==this.room)return;
      const isOwner=participant?this.owner(participant):!!this.credentials && identity===`remote-user-${this.credentials.userId}`;
      if(topic!==PHONE_TOPIC || bytes.byteLength>12_000 || !isOwner) return;
      try{this.onPhoneMessage(JSON.parse(new TextDecoder().decode(bytes)),"livekit");}catch{/* Malformed packets are ignored. */}
    });
    room.on(RoomEvent.ParticipantConnected,()=>{
      if(room!==this.room)return;
      void this.status();
      if(this.options.desktop && this.state.mode==="video" && this.camera && this.lkConnected() && this.hasLiveKitViewer())void this.publish().catch(()=>undefined);
    });
    room.on(RoomEvent.ParticipantDisconnected,p=>{
      if(room!==this.room)return;
      if(this.options.desktop && this.camera && !this.hasLiveKitViewer())void this.unpublishIdle().catch(()=>undefined);
      if(!this.owner(p))return;
      this.lkOwnerReady=false;if(this.ownerVia==="livekit")this.ownerVia=undefined;
      if(!this.wsOwnerReady){this.cancelScan();this.patch({ownerReady:false,note:"Your PC left the table. Open it there again."});}
    });
    room.on(RoomEvent.ConnectionStateChanged,connection=>{
      if(room!==this.room || !this.sending())return;
      this.patch({connection:this.wsPublisher?.connected?ConnectionState.Connected:connection});
      if(connection === ConnectionState.Connected){
        this.duplicate=false;void this.status();
        // A camera change while LiveKit was down skipped the publish: publish now (nothing happens when it is published).
        if(this.state.mode==="video" && this.camera)void this.publish().catch(()=>undefined);
      }
    });
    room.on(RoomEvent.Disconnected,reason=>{
      if(room!==this.room || !this.sending() || this.closed || !this.credentials)return;
      if(this.options.desktop && reason!==undefined && (
        reason===DisconnectReason.PARTICIPANT_REMOVED || reason===DisconnectReason.ROOM_DELETED || reason===DisconnectReason.ROOM_CLOSED)){
        void this.expire();return;
      }
      if(reason!==undefined && reason===DisconnectReason.DUPLICATE_IDENTITY){
        // Phone: a newer page of this seat took the room, so this one is replaced.
        if(!this.options.desktop){void this.replaced();return;}
        this.duplicate=true;
        // With neither transport, release the webcam after the relay handshake fails or times out.
        // A later relay acceptance can still win and restart capture through reconnect().
        const generation=this.generation;
        void this.wsPublisher?.whenConnected().then(accepted=>{
          if(!accepted && !generation.ended && this.duplicate && !this.wsPublisher?.connected)this.dropCamera();
        });
      }
      this.lkOwnerReady=false;if(this.ownerVia==="livekit")this.ownerVia=undefined;
      this.patch({connection:this.wsPublisher?.connected?ConnectionState.Connected:"Reconnecting…",ownerReady:this.wsOwnerReady});
      this.scheduleReconnect(2000);
    });
    return room;
  }
  /** Leaves the room and takes a new one. True: the old room confirmed in time. */
  private async leaveRoom(){
    const old=this.room;this.room=this.makeRoom();
    // `false`: LiveKit stops the local tracks on disconnect by default.
    try{await bounded(old.disconnect(false),LEAVE_MS);return true;}catch{return false;}
  }
  /** Stops the outgoing copy of the camera: nothing goes out on it after this. */
  private cut(copy=this.outgoing){
    if(copy===this.outgoing){this.stopEncoderWatch?.();this.stopEncoderWatch=undefined;this.outgoing=undefined;}
    copy?.stop();return copy;
  }
  /** Turns the webcam off now and abandons every camera step. */
  private dropCamera(){this.life.end();this.life=new Generation();this.queue=Promise.resolve();this.releaseCamera();}
  subscribe=(listener:()=>void)=>{this.listeners.add(listener);return()=>{this.listeners.delete(listener);};};
  getSnapshot=()=>this.state;
  // The relay can already be on the next table while switchTable is still joining LiveKit.
  get activePair(){return this.credentials && {slug:this.slug,token:this.credentials.device};}
  /** The link to the table is weak: it reconnects, or the relay video is at its lowest quality step. */
  get slow(){return /reconnect/i.test(this.state.connection)||!!this.wsPublisher?.strained;}
  private patch(value:Partial<PhoneCameraState>){
    if(this.closed)return;
    const next={...this.state,...value};
    next.active=this.phase!=="idle" || this.retrying || !!this.credentials;
    // "connected" is a claim: a transport is up and, in video mode, the camera runs.
    if(next.connection===ConnectionState.Connected && !(this.linked() && (next.mode!=="video" || next.stream)))
      next.connection=this.phase==="joining" && this.state.connection!==ConnectionState.Connected?this.state.connection:"Reconnecting…";
    if(next.connection===ConnectionState.Connected && this.state.connection!==ConnectionState.Connected){this.failures=0;if(value.error===undefined)next.error="";}
    this.state=next;for(const fn of this.listeners)fn();
  }
  private linked(){return this.lkConnected() || !!this.wsPublisher?.connected;}
  /**
   * Phone page: the next attempt, 2 s doubling to 30 s. It dies with the generation (a retry by hand, Stop, a refused pass),
   * and a camera retry also with a camera that started meanwhile. The desktop page waits for its Try again.
   */
  private retryLater(work:()=>unknown,camera=false){
    this.cancelHeal?.();
    if(this.options.desktop)return;
    this.retrying=true;this.retriesCamera=camera;
    const cancel=this.generation.after(Math.min(30_000,2000*2**Math.min(this.failures++,4)),()=>{this.retrying=false;void work();});
    this.cancelHeal=()=>{this.retrying=false;cancel();};
  }
  /** A table that takes this camera's status and labels: not while it moves, ends or waits. */
  private sending(){return this.phase==="joining"||this.phase==="live";}
  private owner(p:{identity:string;metadata?:string}){
    try{const m=JSON.parse(p.metadata??"");return this.credentials && p.identity===`remote-user-${this.credentials.userId}` && m.userId===this.credentials.userId && m.seat===this.credentials.seat && m.guildId===this.credentials.guildId && m.tableId===this.slug;}catch{return false;}
  }
  /** One `remote.phone.v1` message from the owner, over either transport (the relay forwards only the owner's and its own). */
  private onPhoneMessage(raw:unknown,via:Transport){
    const m=phoneMessageSchema.safeParse(raw);if(!m.success)return;
    if(m.data.type === "ready"){if(via==="ws")this.wsOwnerReady=true;else this.lkOwnerReady=true;this.ownerVia=via;this.patch({ownerReady:true});}
    if(m.data.type === "capture") void this.capture(m.data.id,{x:m.data.x,y:m.data.y},via).catch(e=>this.patch({busy:false,error:e instanceof Error?e.message:"Capture failed"}));
    if(m.data.type === "answer" && m.data.id===this.activeScan) {
      if(m.data.done!==false){this.cancelDeadline?.();this.activeScan=undefined;}
      this.patch({busy:m.data.done===false,note:m.data.note});
    }
  }
  /** Opens the relay session for these credentials (or moves the live one to them). */
  private startWs(c:Credentials){
    this.wsPublisher??=new WsVideoPublisher({onPhoneMessage:payload=>this.onPhoneMessage(payload,"ws"),onState:(state,code)=>this.onWsState(state,code)});
    this.wsPublisher.start(c.device,this.state.mode);
    this.feedWs();
  }
  /** The relay encodes the camera only in video mode; scan mode sends no picture. */
  private feedWs(){this.wsPublisher?.setStream(this.state.stream?this.video??null:null,this.state.mode);}
  private onWsState(state:WsVideoPublisherState,code?:number){
    if(state!=="live"){this.wsOwnerReady=false;if(this.ownerVia==="ws")this.ownerVia=undefined;}
    if((code===4403 || code===4409) && this.credentials){
      // Until redemption finishes, this socket belongs to the departing table.
      if(this.departing){this.departing.refusal=code;return;}
      if(code===4409){void this.replaced();return;}
      // A revoked desktop publisher must also end its LiveKit copy.
      if(this.options.desktop){void this.expire();return;}
    }
    if(this.closed || !this.credentials || !this.sending())return;
    // connect sets its own label when it finishes, but a running camera shows at once that it is sent.
    const label=this.phase==="joining" && !this.state.stream?{}:{connection:this.connectionLabel()};
    this.patch({...label,ownerReady:this.lkOwnerReady||this.wsOwnerReady});
    if(state==="live"){void this.status();if(this.duplicate)void this.reconnect();}
    // The relay revoked the phone's pair (table end): check now, not at the next renewal.
    if(code===4403)void this.exchange(this.generation,{device:this.credentials.device}).catch(()=>undefined);
  }
  /** "connected" while either transport carries the camera. */
  private connectionLabel():string{
    if(this.room.state===ConnectionState.Connected || this.wsPublisher?.connected)return ConnectionState.Connected;
    return this.room.state===ConnectionState.Disconnected?"Reconnecting…":this.room.state;
  }
  private lkConnected(){return this.room.state===ConnectionState.Connected;}
  /** Someone in the room who can watch this camera over WebRTC: any participant that is not a camera companion. */
  private hasLiveKitViewer(){
    for(const p of this.room.remoteParticipants.values())if(!p.identity.startsWith("remote-phone-"))return true;
    return false;
  }
  /** Where the owner listens now; undefined: not known, send on every open transport. */
  private ownerTransport():Transport|undefined{
    const ready=(t:Transport)=>t==="ws"?this.wsOwnerReady && !!this.wsPublisher?.connected:this.lkOwnerReady && this.lkConnected();
    if(this.ownerVia && ready(this.ownerVia))return this.ownerVia;
    return ready("livekit")?"livekit":ready("ws")?"ws":undefined;
  }
  private enqueue<T>(work:()=>Promise<T>):Promise<T>{const next=this.queue.then(work);this.queue=next.catch(()=>undefined);return next;}
  /** A queued step that is dropped when its generation ended before its turn. */
  private step(generation:Generation,work:()=>Promise<void>){return this.enqueue(async()=>{if(!generation.ended && !this.closed)await work();});}
  private begin(phase:Phase){this.cancelScan();this.generation.end();this.generation=new Generation();this.retrying=false;this.phase=phase;return this.generation;}
  private post(slug:string,body:object,generation:Generation){
    return generation.request(async signal=>{
      const response=await fetch(`/api/remote/${encodeURIComponent(slug)}/phone/connect`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body),cache:"no-store",signal});
      // A success that is not JSON is no success (a proxy or error page).
      const value=await response.json().catch(()=>{if(response.ok)throw new Error("No answer. Try again.");return {};}) as Record<string,unknown>;
      return {ok:response.ok,status:response.status,value};
    });
  }
  /** The desktop pair is spent (refused, table over), or another camera replaced it. */
  private async expire(replaced=false){
    try{
      if(replaced)sessionStorage.setItem(desktopKey,JSON.stringify({...this.activePair,replaced:true}));
      else if(this.options.desktop)clearDesktopPair(this.slug);
      else forgetPhonePass(this.slug);
    }catch{/* Still release the camera. */}
    const left=this.end();
    this.patch({error:"Pairing expired. Get a new code.",expired:true,replaced});
    await left;
  }
  /** Another camera took this seat: this one ends and asks for nothing more. */
  private async replaced(){
    if(this.options.desktop)return this.expire(true);
    // A reload of this page must not take the seat back: only a new scan does.
    forgetPhonePass(this.slug);
    const left=this.end();
    this.patch({replaced:true,error:"Another camera is now live for this seat."});
    await left;
  }
  /** The stored scoped capability of this table. */
  private stored(){return this.options.desktop?desktopPair(this.slug)?.token??null:sessionStorage.getItem(this.storageKey);}
  private async exchange(generation:Generation,body:{pair?:string;code?:string;device?:string|null}){
    const {ok,status,value}=await this.post(this.slug,body,generation);
    if(generation.ended)throw aborted();
    if(!ok){
      const message=typeof value.error==="string"?value.error:"Pairing failed",device=typeof body.device==="string"?body.device:"";
      // The move to the next table replaces this pass: its refusal means nothing now.
      if(this.phase==="switching" && device)throw aborted();
      if(this.options.desktop){
        if(status===401 || status===404){await this.expire();throw Object.assign(new Error("Pairing expired. Get a new code."),{status});}
      }else{
        // The phone page's own pass was refused: the table probably ended. Keep the camera and ask for the next one.
        if(status===401 && device){this.waitForNext(device);throw aborted();}
        // Final: nothing asks again. 404 on the stored pass: this camera is not allowed any more.
        if(status===401 || (status===404 && device)){
          forgetPhonePass(this.slug);void this.end();
          this.patch({error:status===401?message:"This camera was disconnected.",expired:true,...(status===404?{ended:"removed" as const}:{})});
        }
      }
      throw Object.assign(new Error(message),{status});
    }
    const c=value as unknown as Credentials;
    this.credentials=c;
    if(this.options.desktop){
      sessionStorage.setItem(desktopKey,JSON.stringify(this.activePair));
      sessionStorage.removeItem(this.storageKey);
    }else sessionStorage.setItem(this.storageKey,c.device);
    this.releaseTheme?.();this.releaseTheme=applyCameraTheme(c.duelcamThemes);
    // A renewed device token is used for the relay's next reconnect; a live relay socket stays open.
    this.wsPublisher?.updateAuth(c.device,this.state.mode);
    return c;
  }
  /**
   * The person's connect: a new link, a code, a reload or Try again. The camera and retry budgets start anew.
   * `recorded`: what the link preview said about the table of this new link.
   */
  connect(pair?:string,code?:string,recorded?:boolean){this.opens=0;this.failures=0;return this.join(pair,code,recorded);}
  private async join(pair?:string,code?:string,recorded?:boolean){
    // A retry by hand may replace an attempt that hangs, once that attempt no longer holds an unused link.
    const hanging=this.phase==="joining";
    if(this.closed || this.reading || this.phase==="switching" || (hanging && !this.credentials))return;
    // A new link and a replaced attempt start clean: nothing of the older session stays.
    if(hanging || ((pair||code) && this.state.active))void this.end();
    if(pair||code){
      if(!this.options.desktop)sessionStorage.removeItem(this.storageKey);
      this.setRecorded(recorded);
    }
    const generation=this.begin("joining");this.duplicate=false;
    this.patch({busy:true,error:"",problem:"",expired:false,replaced:false,ended:undefined,waiting:false,connection:pair||code?"Pairing…":"Reconnecting…"});
    try{
      // A fresh QR replaces a previous device capability; reloads resume with the stored scoped capability.
      const device=this.stored();
      if(!pair && !code && !device)throw new Error("Type the code from your PC.");
      const c=await this.exchange(generation,pair?{pair}:code?{code}:{device});
      history.replaceState(null,"",location.pathname);
      if(generation.ended)return;
      // LiveKit (website viewers) and the relay (Discord Activities) join side by side; proceed as soon as either connects.
      this.startWs(c);
      let roomError:unknown;
      const lk=bounded(this.room.connect(c.url,c.token,{autoSubscribe:false}),JOIN_MS,generation.signal).then(()=>true,e=>{roomError=e;return false;});
      const ws=this.wsPublisher!.whenConnected();
      const ready=await bounded(new Promise<{joined:boolean;relayed:boolean}>(resolve=>{
        let lkDone=false,wsDone=false,joined=false,relayed=false,settled=false;
        const done=()=>{if(!settled){settled=true;resolve({joined,relayed});}};
        void lk.then(ok=>{lkDone=true;joined=ok;if(ok||wsDone)done();});
        void ws.then(ok=>{wsDone=true;relayed=ok;if(ok||lkDone)done();});
      }),JOIN_MS+1000,generation.signal);
      if(!ready.joined && !ready.relayed){
        this.dropRelay();
        throw roomError instanceof Error?roomError:new Error("Could not connect");
      }
      // From here the table's end is noticed, also while the camera question is still open.
      this.startRenewal(generation);
      if(this.state.mode==="video"){
        // A duplicate identity can release the camera meanwhile. That ends this request only: the relay comes back.
        const life=this.life;
        await this.step(life,()=>this.startCamera()).catch(e=>{if(!life.ended)throw e;});if(generation.ended)return;
        // Nor does it keep the page on "Pairing…".
        // A slow publish retries by itself and is not an error of the camera.
        if(ready.joined)await Promise.race([this.publish().catch(e=>{if(!generation.ended && (e as Error).message!==SLOW){this.cameraFailed(e);this.republishLater();}}),generation.pause(SETTLE_MS)]);
      }
      if(generation.ended)return;
      void this.status();void this.acquireWake();if(!this.options.desktop)void this.batteryHint();
      this.phase="live";
      // If the relay connected before LiveKit finished, publish once LiveKit lands or retry if it fails.
      if(!ready.joined){
        void lk.then(async ok=>{
          if(generation.ended || this.closed)return;
          if(ok){if(this.state.mode==="video" && this.camera)await this.publish().catch(()=>undefined);void this.status();}
          else this.scheduleReconnect(3000);
        });
      }
      this.patch({connection:this.connectionLabel()});
    }catch(e){
      if(generation.ended || this.closed)return;
      const error=e instanceof Error?e.message:"Could not connect",problem=cameraProblemOf(e),status=(e as {status?:number}).status;
      // A refusal of the server is final: only the person can change it.
      if(refused(status)){void this.end();this.patch({error,connection:"Not paired"});return;}
      this.phase=this.credentials?"live":"idle";
      const linked=!!this.credentials && this.linked(),known=!!this.stored();
      // A join that is still open must not come alive later by itself: the next attempt starts clean.
      if(!linked){this.dropRelay();void this.leaveRoom();}
      // A blocked or missing camera needs the person; anything else is tried again.
      const again=!this.options.desktop && problem!=="denied" && problem!=="none" && (linked?!this.spent:known || !!pair || !!code);
      if(again)this.retryLater(()=>linked?this.revive():known?this.join():this.join(pair,code,recorded),linked);
      this.patch({error,problem,connection:linked || (known && again)?"Reconnecting…":"Not paired"});
    }
    finally{if(this.generation===generation)this.patch({busy:false});}
  }
  /** One renewal at a time: the next is timed after the last one answered. */
  private startRenewal(generation:Generation){
    this.cancelRenewal?.();
    this.cancelRenewal=generation.after(RENEW_MS,()=>void this.exchange(generation,{device:this.credentials?.device}).then(()=>{
      // A renewal that works again clears its own old error only.
      if(this.renewalError && this.state.error===this.renewalError)this.patch({error:""});this.renewalError="";
      void this.status();
    }).catch(e=>{if(!generation.ended && (e as Error).name!=="AbortError"){this.renewalError=e.message;this.patch({error:e.message});}})
      .finally(()=>{if(!generation.ended)this.startRenewal(generation);}));
  }
  /**
   * Moves the live camera to another table of the same player. The webcam keeps running (no new getUserMedia, no black
   * preview); only the room changes. False: nothing moved (busy, stopped, or the new link did not work) and the camera stays
   * where it is. True: the camera belongs to the new table now; if its room is not joined yet, it keeps trying.
   */
  async switchTable(nextSlug:string,pair:string,moved?:()=>void,recorded?:boolean):Promise<boolean>{
    const waiting=this.phase==="waiting";
    if(this.closed || this.reading || !(waiting || (this.phase==="live" && this.credentials)))return false;
    // Nothing of the old table changes until the server accepts the new link: a refusal leaves publish, watch and timers as they are.
    const before=this.generation;
    if(!waiting){this.phase="switching";this.cancelRenewal?.();this.departing={};}
    this.patch({busy:true});
    let c:Credentials;
    try{
      const {ok,status,value}=await this.post(nextSlug,{pair},before);
      if(before.ended)return false;
      if(!ok){if(waiting && status===404){await this.endWaiting("removed");return false;}throw new Error("Link refused");}
      c=value as unknown as Credentials;
    }catch{
      if(before.ended)return false;
      const refusal=this.departing?.refusal;this.departing=undefined;
      if(!waiting){
        this.phase="live";
        // The old table's relay refused this pair while the move ran, and there is no new one.
        if(refusal===4409){await this.replaced();return false;}
        if(refusal && this.options.desktop){await this.expire();return false;}
        this.startRenewal(before);
        if(!this.lkConnected())this.scheduleReconnect(2000);
        // LiveKit events were not followed during the move: publish again if nothing is published.
        else if(!this.outgoing && this.state.mode==="video")void this.publish().catch(()=>undefined);
      }
      this.patch({busy:false,connection:waiting?"Waiting":this.connectionLabel()});
      return false;
    }
    this.departing=undefined;this.duplicate=false;
    const generation=this.begin("switching");
    // One table only: the old table's copy stops as the relay moves. The new room gets a new copy of the same webcam.
    this.cut();
    // One write for the desktop: a reload during the join resumes on the new table, from either address.
    if(this.options.desktop)sessionStorage.setItem(desktopKey,JSON.stringify({from:this.slug,slug:nextSlug,token:c.device}));
    else{sessionStorage.removeItem(this.storageKey);sessionStorage.setItem(`remote-phone:${nextSlug}`,c.device);}
    this.releaseTheme?.();this.releaseTheme=applyCameraTheme(c.duelcamThemes);
    this.slug=nextSlug;this.storageKey=`remote-phone:${nextSlug}`;this.credentials=c;
    moved?.();
    sessionStorage.setItem(`${this.storageKey}:mode`,this.state.mode);
    this.lkOwnerReady=false;this.wsOwnerReady=false;this.ownerVia=undefined;
    this.patch({ownerReady:false,error:"",problem:"",expired:false,note:"",slug:nextSlug});
    // Before any picture goes to the new table: the page stops saying "nothing is sent" and shows that table's notice.
    if(waiting){this.setRecorded(recorded);this.patch({waiting:false,connection:"Pairing…"});}
    // The relay moves at once: it waits for no queue and no LiveKit.
    this.startWs(c);this.feedWs();
    void this.leaveRoom();
    this.phase="live";this.startRenewal(generation);
    this.patch({busy:false,connection:this.connectionLabel()});
    // A slow room or publish does not hold the caller (the desktop page's Stop waits for this move).
    await Promise.race([this.reconnect(c),generation.pause(SETTLE_MS)]);
    return !generation.ended;
  }
  private scheduleReconnect(ms:number){this.cancelRetry?.();this.cancelRetry=this.generation.after(ms,()=>void this.reconnect());}
  /** The one way back into the room. `fresh`: the credentials of the table the camera just moved to. */
  private async reconnect(fresh?:Credentials){
    const generation=this.generation;
    if(this.closed || !this.credentials || this.phase==="ending" || this.phase==="waiting" || (!fresh && this.lkConnected()))return;
    // Only the relay settles a duplicate identity: its "live" calls again.
    if(this.duplicate && !this.wsPublisher?.connected)return;
    // Another step runs: come back later.
    if(this.phase!=="live" || this.joining===generation){this.scheduleReconnect(2000);return;}
    this.joining=generation;const room=this.room;
    try{
      const c=fresh??await this.exchange(generation,{device:this.credentials.device});
      // The camera (and with it the relay) does not wait for LiveKit.
      const camera=this.state.mode==="video"?this.step(this.life,async()=>{await this.startCamera();this.feedWs();this.startSampling();}).catch(e=>{if(!generation.ended)this.cameraFailed(e);}):undefined;
      await bounded(room.connect(c.url,c.token,{autoSubscribe:false}),JOIN_MS,generation.signal);
      this.duplicate=false;
      await camera;
      if(this.state.mode==="video")await this.publish().catch(()=>{if(!generation.ended)this.republishLater();});
      void this.status();if(!this.options.desktop)void this.acquireWake();
    }
    catch(e){
      if(generation.ended || this.closed)return;
      if(refused((e as {status?:number}).status)){void this.end();this.patch({error:(e as Error).message,connection:"Not paired"});return;}
      // While the relay carries the camera, a LiveKit outage needs no action from the player.
      if(!this.wsPublisher?.connected)this.patch({error:e instanceof Error?e.message:"Reconnecting…"});
      // Half way into the room: leave it and try again.
      void room.disconnect(false).catch(()=>undefined);this.scheduleReconnect(3000);
    }
    finally{
      if(this.joining===generation)this.joining=undefined;
      if(!generation.ended)this.patch({connection:this.connectionLabel(),ownerReady:this.lkOwnerReady||this.wsOwnerReady});
    }
  }
  private online=()=>{if(this.phase==="waiting")void this.askNext(this.generation);else void this.reconnect();};
  private visible=()=>{
    if(document.visibilityState !== "visible")return;
    void this.acquireWake();
    if(this.phase==="waiting")void this.askNext(this.generation);
    if(this.options.desktop){if(this.camera?.mediaStreamTrack.readyState === "ended")void this.setCamera(this.state.deviceId);void this.reconnect();return;}
    void this.repair();void this.reconnect();
  };
  /**
   * After a lock or a visit to another app a phone can give back a camera that ended, is muted or shows one still frame
   * (iOS Safari). Play the video again; a camera that does not move after that starts again.
   */
  private repair():Promise<unknown>{
    // A still read uses the frames of this camera: the repair runs after it.
    if(this.reading)return this.reading.then(()=>this.repair());
    const life=this.life;
    return this.step(life,async()=>{
      if(this.reading){void this.repair();return;}
      if(!this.credentials || this.state.mode!=="video")return;
      const camera=this.camera,video=this.video;
      if(camera?.mediaStreamTrack.readyState==="live" && video){
        // Not awaited: on a stalled stream play() can stay open for ever.
        void video.play()?.catch(()=>undefined);
        const at=video.currentTime;await life.pause(1500);
        if(life.ended || document.visibilityState!=="visible")return;
        const track=camera.mediaStreamTrack;
        if(track.readyState==="live" && !track.muted && !video.paused && video.currentTime!==at)return;
      }else if(!camera && (!this.started || this.spent || this.state.problem==="denied"))return;
      this.patch({error:"",problem:""});
      await this.restartCamera(this.state.deviceId);
    }).catch(e=>this.cameraFailed(e));
  }
  /** The phone page used its automatic camera starts: only the person starts it now. The desktop page has its own tick. */
  private get spent(){return !this.options.desktop && this.opens>REVIVALS;}
  private cameraFailed(e:unknown){
    if((e as Error)?.name==="AbortError" || !this.credentials)return;
    const problem=cameraProblemOf(e);
    this.patch({error:e instanceof Error?e.message:"Camera unavailable",problem});
    if(problem!=="denied" && problem!=="none" && !this.spent)this.retryLater(()=>this.revive(),true);
  }
  /** The system took the phone's camera (a call, another app): all outputs stop at once; it starts again while in front. */
  private lost(){
    void this.stopCamera();
    if(this.spent)this.patch({error:STOPPED});
    else if(document.visibilityState==="visible")this.revive();
  }
  private revive(){
    if(this.state.mode!=="video")return;
    void this.step(this.life,async()=>{
      // Another path started the camera meanwhile: leave it alone.
      if(this.camera?.mediaStreamTrack.readyState==="live")return;
      this.patch({error:"",problem:""});
      await this.restartCamera(this.state.deviceId);
    }).catch(e=>this.cameraFailed(e));
  }
  /** Only inside a queued step. */
  private async restartCamera(deviceId:string){
    // No await in between: startCamera takes the lifetime now, not after a slow unpublish.
    const off=this.stopCamera();
    await Promise.all([off,this.startCamera(deviceId)]);
    if(this.state.mode==="video" && this.lkConnected())await this.publishNow();
  }
  private setRecorded(recorded:boolean|undefined){
    if(recorded===undefined)sessionStorage.removeItem(`${this.storageKey}:recorded`);else sessionStorage.setItem(`${this.storageKey}:recorded`,recorded?"1":"0");
    this.patch({recorded});
  }
  /** Stops the relay at once. */
  private dropRelay(){this.stopEncoderWatch?.();this.stopEncoderWatch=undefined;const relay=this.wsPublisher;this.wsPublisher=undefined;relay?.dispose();}
  /** The table of this phone ended: stop sending, keep the camera on, and ask for the player's next table. */
  private waitForNext(device:string){
    if(this.closed || this.phase==="ending" || this.phase==="waiting")return;
    const generation=this.begin("ending");
    this.lkOwnerReady=false;this.wsOwnerReady=false;this.ownerVia=undefined;this.followToken=device;
    // The limit holds also while a request or the teardown hangs.
    generation.after(FOLLOW_MS,()=>void this.endWaiting("timeout"));
    this.patch({ownerReady:false,error:"",problem:"",expired:false,note:"",busy:false,connection:"Stopping…"});
    // Nothing more is sent from here: the relay closes and the outgoing copy stops, whatever the queue or the room do.
    this.dropRelay();this.cut();this.stopSampling();
    void this.leaveRoom().then(left=>{
      if(generation.ended)return;
      // The room did not confirm that it is left: the camera goes off too.
      if(!left)this.dropCamera();
      this.phase="waiting";this.patch({waiting:true,recorded:undefined,connection:"Waiting"});
      void this.askNext(generation);
    });
  }
  private async askNext(generation:Generation){
    if(generation.ended || this.phase!=="waiting" || this.asking===generation)return;
    this.cancelPoll?.();this.asking=generation;let next=FOLLOW_EVERY_MS;
    try{
      const answer=await generation.request(signal=>followNextTable(this.slug,this.followToken,signal));
      if(generation.ended)return;
      if(answer.state==="pair"){
        const preview=await generation.request(signal=>previewLink(answer.slug,answer.token,signal)).catch(()=>null);
        // The camera keeps running: only the room changes. A reloaded page has none yet, and starts one.
        if(generation.ended || await this.switchTable(answer.slug,answer.token,undefined,preview?.recorded))return;
      }
    }catch(e){
      if(generation.ended)return;
      // Only a refused pass (401) or a feature that is off (404) is final. Anything else is asked again until the time runs out.
      const status=(e as {status?:number}).status;
      if(status===401 || status===404){await this.endWaiting("removed");return;}
      next=5000;
    }finally{if(this.asking===generation)this.asking=undefined;}
    this.cancelPoll=generation.after(next,()=>void this.askNext(generation));
  }
  private async endWaiting(ended:"timeout"|"removed"){
    await this.disconnect();
    this.patch({ended,expired:true});
  }
  private async acquireWake(){
    if(!this.credentials || document.visibilityState!=="visible")return;
    try{if(!this.wake || this.wake.released){this.wake=await navigator.wakeLock.request("screen");if(this.closed||!this.credentials){await this.wake.release();return;}this.wake.addEventListener("release",()=>this.patch({wake:"Keep this page open to keep the camera awake."}),{once:true});}this.patch({wake:"Screen stays awake"});}
    catch{this.patch({wake:"Keep this page open and your screen unlocked."});}
  }
  private async batteryHint(){
    const nav=navigator as Navigator & {getBattery?:()=>Promise<EventTarget & {level:number;charging:boolean}>};
    if(!nav.getBattery)return;
    const battery=await nav.getBattery();if(this.closed)return;this.battery=battery;
    this.batteryUpdate=()=>this.patch({battery:`Battery ${Math.round(battery.level*100)}%${battery.charging?", charging":""}.${battery.level<.2&&!battery.charging?" Plug in a charger.":""}`});
    battery.addEventListener("levelchange",this.batteryUpdate);battery.addEventListener("chargingchange",this.batteryUpdate);this.batteryUpdate();
  }
  /** The only place that opens the camera. Only inside a queued step. */
  private async startCamera(deviceId=this.state.deviceId){
    // Taken before any await: a Stop during one of them ends this start.
    const life=this.life,gone=()=>life.ended||this.closed;
    if(this.camera?.mediaStreamTrack.readyState === "live")return;
    if(!this.credentials||gone())throw new Error("Connect the camera first");
    // An ended camera leaves its copy and its hidden video element behind.
    this.releaseCamera();
    if(this.spent){this.patch({error:STOPPED});return;}
    this.opens++;
    // A computer webcam favours low delay (720p, 30 fps); a phone favours card detail.
    const size=this.options.desktop
      ?{width:{ideal:1280,max:1920},height:{ideal:720,max:1080},frameRate:{ideal:30,max:30}}
      :{width:{ideal:1920,max:1920},height:{ideal:1080,max:1080},frameRate:{ideal:15,max:24}};
    const any=this.options.desktop?{}:{facingMode:{ideal:"environment"}};
    // A stop does not wait for an open permission question: a late stream is stopped.
    const open=(video:MediaTrackConstraints)=>bounded(navigator.mediaDevices.getUserMedia({video,audio:false}),ACQUIRE_MS,life.signal,late=>late.getTracks().forEach(t=>t.stop()),"The camera did not answer. Try again.");
    // A remembered camera can be unplugged: then the default camera. A blocked or busy camera still fails.
    this.patch({asking:true});
    const stream=await open({...(deviceId?{deviceId:{exact:deviceId}}:any),...size}).catch(e=>{
      if(life.ended||!deviceId||!["NotFoundError","OverconstrainedError"].includes((e as Error).name))throw e;
      return open({...any,...size});}).finally(()=>this.patch({asking:false}));
    if(gone()){stream.getTracks().forEach(t=>t.stop());return;}
    const track=stream.getVideoTracks()[0];track.contentHint=this.options.desktop?"motion":"detail";
    // `true` (user provided): LiveKit never opens a camera by itself. This page recovers an ended one, for all outputs at once.
    const camera=new LocalVideoTrack(track,undefined,true);this.camera=camera;this.started=true;
    // Before any further await: a camera can end while it starts.
    if(!this.options.desktop)track.addEventListener?.("ended",()=>{if(this.camera===camera)this.lost();});
    try{
      const video=document.createElement("video");this.video=video;video.muted=true;video.playsInline=true;video.setAttribute("aria-hidden","true");
      // Attach visually off-screen so Firefox (which has no MediaStreamTrackProcessor and reads from this <video>)
      // never pauses decoding or drops frames on a detached element when the tab is behind Discord.
      Object.assign(video.style,{position:"fixed",left:"-9999px",top:"0",width:"1px",height:"1px",opacity:"0.001",pointerEvents:"none"});
      document.body?.appendChild(video);
      video.srcObject=stream;const playing=Promise.resolve(video.play());
      // Without a main-thread MediaStreamTrackProcessor (iPhone) the relay reads this element: it must play. The desktop
      // page requires that always.
      const needed=this.options.desktop || typeof (globalThis as {MediaStreamTrackProcessor?:unknown}).MediaStreamTrackProcessor!=="function";
      // Resolves when this camera is released, or when a tap of the person plays the video.
      const tapped=new Promise<void>(resolve=>{
        // `play()` runs inside the tap itself: only then does the phone allow it.
        this.playback=play=>{if(play)void Promise.resolve(video.play()).then(()=>resolve(),()=>undefined);else resolve();};
      });
      const limit=(work:Promise<unknown>,ms:number)=>bounded(Promise.race([work,tapped]),ms,life.signal,undefined,"The camera did not start. Try again.");
      try{await limit(needed?playing:Promise.race([playing.catch(()=>undefined),life.pause(1500)]),PLAY_MS);}
      catch(e){
        // A phone can refuse or never finish play() without a tap (Low Power Mode): that is not a blocked camera.
        if(this.options.desktop || life.ended)throw e;
        this.patch({tap:true});
        await limit(tapped,FOLLOW_MS);
      }
      finally{this.playback=undefined;this.patch({tap:false});}
      // A Stop or the end of this camera released it meanwhile.
      if(gone() || this.camera!==camera)return;
      if(!this.options.desktop && track.readyState==="ended"){this.lost();return;}
      const settings=track.getSettings();const caps=track.getCapabilities?.()??{};
      // A camera that runs for a while has its tries again, as after the person's own start.
      this.cancelCalm?.();this.cancelCalm=life.after(CALM_MS,()=>{this.opens=1;});
      // The page shows the camera (with its Stop button) before anything of it is sent.
      const sent=(this.sending() || this.phase==="switching") && (this.lkConnected() || this.wsPublisher?.connected);
      if(this.retriesCamera)this.cancelHeal?.();
      // An older camera problem is over.
      this.patch({...(this.state.problem?{problem:"" as const,error:""}:{}),stream,caps,deviceId:settings.deviceId??deviceId,resolution:`${settings.width??video.videoWidth} × ${settings.height??video.videoHeight}`,...(sent?{connection:ConnectionState.Connected}:{})});
      this.feedWs();this.startSampling();
      // Device labels can wait for a visible document: publishing and Stop never wait for them.
      void Promise.resolve(navigator.mediaDevices.enumerateDevices?.()).then(devices=>{
        if(devices && !life.ended && this.camera===camera)this.patch({devices:devices.filter(d=>d.kind==="videoinput")});
      }).catch(()=>undefined);
    }catch(e){
      // A start that did not complete leaves no camera behind: the page could not show it or stop it.
      if(this.camera===camera)this.releaseCamera();
      throw e;
    }
  }
  /** The person tapped to start the video. */
  playVideo(){this.playback?.(true);}
  private stopSampling(){
    if(this.meter)clearInterval(this.meter);this.meter=undefined;
    if(this.ringTimer)clearInterval(this.ringTimer);this.ringTimer=undefined;
    this.ring.splice(0).forEach(f=>f.bitmap.close());
  }
  /** Frame copies and the light and sharpness meters: phone page only, and not while it waits for a table. */
  private startSampling(){
    this.stopSampling();
    // The desktop copies no frames in the background (each copy stalls the main thread): `capture` takes one when a read asks.
    if(this.options.desktop || this.phase==="ending" || this.phase==="waiting" || !this.video)return;
    void this.bufferFrame().catch(()=>undefined);
    this.ringTimer=setInterval(()=>void this.bufferFrame().catch(()=>undefined),200);
    // Only the phone page shows the meters, and each sample is a canvas readback.
    this.meter=setInterval(()=>{if(this.video?.videoWidth)this.patch(frameQuality(this.video,this.video.videoWidth,this.video.videoHeight));},1200);
  }
  private publish(){return this.enqueue(()=>this.publishNow());}
  private mayPublish(){return this.phase==="joining"||this.phase==="live"||this.phase==="switching";}
  private republishLater(){this.cancelRepublish?.();this.cancelRepublish=this.generation.after(3000,()=>{if(this.phase==="live" && this.lkConnected() && this.state.mode==="video")void this.publish().catch(()=>undefined);});}
  /** Takes the companion's LiveKit copy down when the last viewer left. The webcam and the relay keep running. */
  private unpublishIdle(){
    return this.enqueue(async()=>{
      const camera=this.camera,participant=this.room.localParticipant;
      // A viewer can come back while an earlier publish step still runs.
      if(!camera || this.hasLiveKitViewer())return;
      this.stopEncoderWatch?.();this.stopEncoderWatch=undefined;
      if(this.outgoing && participant.getTrackPublication(Track.Source.Camera))await bounded(participant.unpublishTrack(this.outgoing,false),LEAVE_MS,this.generation.signal).catch(()=>undefined);
    });
  }
  private async publishNow(){
    const camera=this.camera,participant=this.room.localParticipant,generation=this.generation;
    // No video leaves for a table that ended, or from a camera that the page does not show.
    if(!this.mayPublish() || !this.state.stream || !camera)return;
    const publication=participant.getTrackPublication(Track.Source.Camera);
    if(publication && (!publication.track || publication.track===this.outgoing))return;
    // The companion also sends over the relay: without a LiveKit viewer, this second encode and upload only slows a weak PC or link.
    if(this.options.desktop && !this.hasLiveKitViewer())return;
    // A late publication of an abandoned copy goes first.
    if(publication?.track)await bounded(participant.unpublishTrack(publication.track as LocalVideoTrack,false),LEAVE_MS,generation.signal);
    if(this.outgoing?.mediaStreamTrack.readyState==="ended")this.cut();
    if(!this.outgoing){
      const track=camera.mediaStreamTrack.clone();track.contentHint=camera.mediaStreamTrack.contentHint;
      // `true`: LiveKit never opens the camera by itself for this copy.
      this.outgoing=new LocalVideoTrack(track,undefined,true);
    }
    const copy=this.outgoing;
    // A publish that is abandoned or slow stops its copy, and is taken off if it still arrives.
    const late=()=>void participant.unpublishTrack(copy,false).catch(()=>undefined).then(()=>{if(!generation.ended)this.republishLater();});
    const publish=(options:NonNullable<Parameters<typeof participant.publishTrack>[1]>)=>bounded(participant.publishTrack(copy,options),PUBLISH_MS,generation.signal,late).catch(e=>{
      const slow=(e as Error).message===SLOW;
      if(generation.ended || slow)this.cut(copy);
      // A slow publish is tried again with a new copy; H.264 that did not answer goes on as VP8.
      if(slow && !generation.ended){if(options.videoCodec==="h264")this.h264Broken=true;this.republishLater();}
      throw e;
    });
    const base={name:"field-cam",source:Track.Source.Camera,simulcast:false};
    if(!this.options.desktop){await publish({...base,videoCodec:"vp8",videoEncoding:{maxBitrate:3_000_000,maxFramerate:15},degradationPreference:"maintain-resolution"});return;}
    // Low delay: hardware H.264 where the browser has it, and frame rate before resolution. The VP8 backup keeps the same cap.
    const videoEncoding={maxBitrate:1_800_000,maxFramerate:30};
    const options=(videoCodec:"h264"|"vp8")=>({...base,videoCodec,videoEncoding,degradationPreference:"maintain-framerate" as const,
      backupCodec:videoCodec==="vp8"?false as const:{codec:"vp8" as const,encoding:videoEncoding}});
    const codec=!this.h264Broken && canEncodeH264()?"h264":"vp8";
    this.stopEncoderWatch?.();this.stopEncoderWatch=undefined;
    const gone=()=>this.closed || generation.ended || this.outgoing!==copy || !this.mayPublish();
    const asVp8=async()=>{
      // `discard` waits 1.5 s by itself, after its unpublish.
      await bounded(discard(participant,copy),LEAVE_MS+1500,generation.signal);
      if(gone())return;
      await publish(options("vp8"));
      // The camera was stopped while this publish ran: take the dead track off again.
      if(gone())await participant.unpublishTrack(copy).catch(()=>undefined);
    };
    try{await publish(options(codec));}
    catch(e){
      if(codec==="vp8" || gone())throw e;
      await asVp8();
      // VP8 worked where H.264 threw: do not try H.264 again.
      if(!gone())this.h264Broken=true;
      return;
    }
    if(codec!=="h264" || gone())return;
    // Some browsers take H.264 and then encode nothing: after two empty 5 s checks, publish again as VP8.
    this.stopEncoderWatch=watchEncoder(participant,copy,codec,{
      closed:gone,connected:()=>this.room.state===ConnectionState.Connected,rate:()=>30,run:work=>this.enqueue(()=>bounded(work(),PUBLISH_MS+2*LEAVE_MS,generation.signal)),
      fallback:asVp8,republished:()=>{this.h264Broken=true;},
      failed:()=>this.patch({error:"Video could not be sent. Choose the camera again."}),
    });
  }
  private async stopCamera(){
    // The webcam goes off first; taking the copy off the room can take a while.
    const copy=this.cut(),participant=this.room.localParticipant;
    this.releaseCamera();
    if(copy && participant.getTrackPublication(Track.Source.Camera))await bounded(participant.unpublishTrack(copy),LEAVE_MS,this.life.signal).catch(()=>undefined);
  }
  /** Turns the webcam off at once: nothing can be sent after this. */
  private releaseCamera(){
    this.playback?.(false);this.cancelCalm?.();this.stopSampling();this.wsPublisher?.setStream(null,this.state.mode);this.cut();
    const camera=this.camera;this.camera=undefined;camera?.stop();
    if(this.video){this.video.pause();this.video.srcObject=null;this.video.remove();this.video=undefined;}
    this.patch({stream:null});
  }
  // LiveKit publishes only while joined (and, on the desktop, watched); a later join publishes the camera (ConnectionStateChanged,
  // ParticipantConnected). The relay gets it from startCamera.
  /** The person chose a camera (the desktop page also restarts an ended one here). */
  async setCamera(deviceId:string){
    if(!this.credentials)return;
    this.opens=0;this.failures=0;this.patch({error:"",problem:""});
    try{await this.step(this.life,()=>this.restartCamera(deviceId));}catch(e){this.cameraFailed(e);}
  }
  async setMode(mode:"video"|"scan"){
    sessionStorage.setItem(`${this.storageKey}:mode`,mode);
    this.opens=0;this.patch({mode,error:""});
    try{
      await this.step(this.life,async()=>{if(mode === "scan")await this.stopCamera();else{await this.startCamera();this.feedWs();if(this.lkConnected())await this.publishNow();}});
      void this.status();
    }catch(e){this.patch({error:e instanceof Error?e.message:"Mode unavailable"});}
  }
  async constraint(values:Record<string,unknown>){
    try{await this.camera!.mediaStreamTrack.applyConstraints({advanced:[values as MediaTrackConstraintSet]});this.patch({note:"Camera setting applied"});}
    catch{this.patch({note:"This browser could not apply that camera setting."});}
  }
  async lockCamera(locked:boolean){
    const caps=this.state.caps;const settings=this.camera?.mediaStreamTrack.getSettings() as (MediaTrackSettings & {focusDistance?:number;exposureTime?:number})|undefined;
    const values:Record<string,unknown>={};
    if(caps.focusMode?.includes(locked?"manual":"continuous")){values.focusMode=locked?"manual":"continuous";if(locked&&settings?.focusDistance!==undefined)values.focusDistance=settings.focusDistance;}
    if(caps.exposureMode?.includes(locked?"manual":"continuous")){values.exposureMode=locked?"manual":"continuous";if(locked&&settings?.exposureTime!==undefined)values.exposureTime=settings.exposureTime;}
    await this.constraint(values);
  }
  /**
   * To the owner's DuelCam view. `via`: the transport that asked (capture answers), else where the owner said `ready`,
   * else every open transport. Resolves when at least one transport took the message.
   */
  private send(message:PhoneMessage,via:Transport|undefined=this.ownerTransport()){
    if(!this.credentials)return Promise.reject(new Error("Pair first"));
    const sends:Promise<unknown>[]=[];
    if(via!=="livekit" && this.wsPublisher?.connected)
      sends.push(this.wsPublisher.sendData(PHONE_TOPIC,message)?Promise.resolve():Promise.reject(new Error("Camera link busy")));
    if(via!=="ws" && this.lkConnected())
      sends.push(bounded(this.room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(message)),{reliable:true,topic:PHONE_TOPIC,destinationIdentities:[`remote-user-${this.credentials.userId}`]}),SEND_MS));
    if(!sends.length)return Promise.reject(new Error("Desktop disconnected"));
    return Promise.any(sends);
  }
  private async status(){
    if(this.phase==="ending" || this.phase==="waiting")return;
    const message={type:"status",mode:this.state.mode};
    // The relay also switches this camera's mode from this message (scan pictures go to the owner only).
    this.wsPublisher?.sendData(PHONE_TOPIC,message);
    if(!this.lkConnected())return;
    await bounded(this.room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(message)),{reliable:true,topic:PHONE_TOPIC}),SEND_MS,this.generation.signal).catch(()=>undefined);
  }
  async scan(zone:PhoneZone){
    if(this.state.busy)return;
    if(!(this.lkConnected() || this.wsPublisher?.connected) || !this.state.ownerReady){this.patch({note:"Open this table on your desktop to read a scan."});return;}
    const id=crypto.randomUUID();this.activeScan=id;
    this.cancelDeadline?.();
    this.cancelDeadline=this.generation.after(65_000,()=>{this.cancelScan();this.patch({note:"No answer from the desktop. Reconnect it and try again."});});
    this.patch({busy:true,error:"",note:"Reading the sharpest available frame…"});
    try{await this.send({type:"scan",id,zone});}
    catch{this.patch({busy:false,error:"Desktop disconnected. Try again."});}
  }
  cancelScan(){const id=this.activeScan;this.activeScan=undefined;this.cancelDeadline?.();if(id)void this.send({type:"cancel",id}).catch(()=>undefined);this.patch({busy:false});}
  /** `via`: the transport that asked; the frame goes back there only. */
  private capture(id:string,point:{x:number;y:number},via?:Transport):Promise<void>{
    // A LiveKit retry does not block reads: the relay may be the transport that asked.
    if(this.reading || this.phase==="joining" || this.phase==="switching")return this.send({type:"cancel",id},via).then(()=>undefined,()=>undefined);
    const read=this.readStill(id,point,via);
    const done=read.finally(()=>{this.reading=undefined;});
    this.reading=done.catch(()=>undefined);
    return done;
  }
  private async readStill(id:string,point:{x:number;y:number},via?:Transport){
    const generation=this.generation,valid=()=>{if(this.closed || generation.ended)throw aborted();};
    const started=performance.now();
    try{
      await this.step(this.life,()=>this.startCamera());valid();
      // The desktop keeps no background frames: drop any left from the click before, so this read uses a fresh one.
      if(this.options.desktop)this.ring.splice(0).forEach(f=>f.bitmap.close());
      await bounded(this.bufferFrame(),FRAME_MS,generation.signal);valid();this.pruneRing();
      const frames=this.ring;
      if(!frames.length)throw new Error("No camera frame");
      const scores=frames.map(f=>frameQuality(f.bitmap,f.bitmap.width,f.bitmap.height,point).sharpness);
      const selected=scores.lastIndexOf(Math.max(...scores)),best=frames[selected];
      const frameAgeMs=performance.now()-best.at;
      const sourceWidth=best.bitmap.width,sourceHeight=best.bitmap.height;
      // Preserve sensor pixels, with enough context for the detector around a field card.
      // Scan framing is taller; its camera can have been released between requests.
      const short=Math.min(sourceWidth,sourceHeight);
      const width=Math.max(16,Math.round(short*.85)),height=Math.max(16,Math.min(sourceHeight,Math.round(short*(this.state.mode==="scan"?1.25:.85))));
      const crop:PhoneCrop={left:Math.max(0,Math.min(sourceWidth-width,Math.round(point.x*sourceWidth-width/2))),top:Math.max(0,Math.min(sourceHeight-height,Math.round(point.y*sourceHeight-height/2))),sourceWidth,sourceHeight};
      const canvas=document.createElement("canvas");canvas.width=width;canvas.height=height;
      canvas.getContext("2d")!.drawImage(best.bitmap,crop.left,crop.top,width,height,0,0,width,height);
      const captureMs=performance.now()-started,encodeStarted=performance.now();
      // toBlob may wait for an idle task on a busy/background phone. This bounded crop
      // encodes immediately, avoiding that scheduler delay on the request's critical path.
      const encode=(quality:number)=>canvas.toDataURL("image/jpeg",quality).split(",")[1];
      let jpeg=encode(.9);if(jpeg.length>MAX_JPEG_CHARS)jpeg=encode(.72);
      if(jpeg.length>MAX_JPEG_CHARS)throw new Error("Still too large; choose a lower camera resolution");
      const timing={captureMs,encodeMs:performance.now()-encodeStarted},count=Math.ceil(jpeg.length/CHUNK_CHARS);
      for(let index=0;index<count;index++){
        if(via!=="livekit" && index>0 && index%WS_CHUNKS_PER_SECOND===0)await generation.pause(1050);
        valid();await this.send({type:"frame",id,index,count,data:jpeg.slice(index*CHUNK_CHARS,(index+1)*CHUNK_CHARS),width,height,crop,timing},via);
      }
      this.patch({note:`Sharpest of ${scores.length} buffered frames sent · ${width} × ${height}`,sharpness:scores[selected]});
      // Diagnostics contain only timings, quality, coordinates and size; never pixels or card identity.
      window.dispatchEvent(new CustomEvent("remote-phone-capture",{detail:{id,ms:performance.now()-started,...timing,sendMs:performance.now()-encodeStarted-timing.encodeMs,scores,selected,width,height,crop,point,frameAgeMs,bytes:Math.round(jpeg.length*.75)}}));
    }catch(e){await this.send({type:"cancel",id},via).catch(()=>undefined);throw e;}
    finally{
      // No full-size bitmap stays in memory between desktop reads.
      if(this.options.desktop)this.ring.splice(0).forEach(f=>f.bitmap.close());
      if(this.state.mode === "scan")await this.step(this.life,()=>this.stopCamera());
    }
  }
  async disconnect(){if(this.options.desktop)clearDesktopPair(this.slug);else forgetPhonePass(this.slug);await this.stop();}
  /**
   * The one end of a session: Stop, replacement, expiry, a refused pass, a new link and dispose. The lifetimes end first and at
   * once: no request, timer, camera start, publish or renewal of this session runs after that. Resolves when the room was
   * told, or did not answer in time.
   */
  private async end(){
    this.begin("idle");
    this.credentials=undefined;this.started=false;this.duplicate=false;this.departing=undefined;
    this.lkOwnerReady=false;this.wsOwnerReady=false;this.ownerVia=undefined;
    this.dropCamera();this.dropRelay();
    this.releaseTheme?.();this.releaseTheme=undefined;
    const left=this.leaveRoom();
    void this.wake?.release().catch(()=>undefined);
    this.patch({connection:"Disconnected",busy:false,ownerReady:false,waiting:false,error:"",problem:""});
    await left;
  }
  async stop(){await this.end();}
  dispose(){this.closed=true;void this.end();window.removeEventListener("online",this.online);document.removeEventListener("visibilitychange",this.visible);window.removeEventListener("pageshow",this.visible);if(this.batteryUpdate){this.battery?.removeEventListener("levelchange",this.batteryUpdate);this.battery?.removeEventListener("chargingchange",this.batteryUpdate);}this.listeners.clear();}
}
