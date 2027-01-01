import { LocalVideoTrack, Room, RoomEvent, Track, ConnectionState } from "livekit-client";
import { canEncodeH264, discard, watchEncoder } from "./video-profile";
import { PHONE_TOPIC, MAX_JPEG_CHARS, CHUNK_CHARS, phoneMessageSchema, type PhoneMessage, type PhoneZone, type PhoneCrop } from "./phone-protocol";
import { WsVideoPublisher, type WsVideoPublisherState } from "./ws-video-publisher";
import { followNextTable, previewLink } from "./camera-device-client";

/** LiveKit (website viewers) or the `/remote-video` WebSocket relay (Discord Activities, which have no WebRTC). */
type Transport="livekit"|"ws";
/** The relay takes at most 100 DATA messages per second from a camera: a long capture pauses after this many chunks. */
const WS_CHUNKS_PER_SECOND=80;
/** After its table ends, the phone page keeps the camera and asks this long for the player's next table. */
export const FOLLOW_MS=10*60_000;
const FOLLOW_EVERY_MS=3000;
/** No request of the follow (ask, preview, redeem) may hang longer than this. */
const FOLLOW_REQUEST_MS=8000;
const pause=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
type Credentials={url:string;token:string;device:string;userId:number;seat:number;guildId:string;id:string};
export type CameraCapabilities=MediaTrackCapabilities & {torch?:boolean;focusMode?:string[];exposureMode?:string[];focusDistance?:{min:number;max:number};exposureTime?:{min:number;max:number};zoom?:{min:number;max:number}};
/** Why the camera did not start: `busy` = another app holds it (Windows lets one app use a webcam), `denied` = blocked, `none` = no camera. */
export type CameraProblem=""|"busy"|"denied"|"none";
export function cameraProblemOf(error:unknown):CameraProblem{const name=error instanceof Error?error.name:"";return name==="NotReadableError"||name==="TrackStartError"?"busy":name==="NotAllowedError"||name==="SecurityError"?"denied":name==="NotFoundError"||name==="DevicesNotFoundError"?"none":"";}
export type PhoneCameraState={connection:string;error:string;problem:CameraProblem;/** The server refused the pairing (401): the link or code is no longer valid. */ expired:boolean;ownerReady:boolean;mode:"video"|"scan";stream:MediaStream|null;devices:MediaDeviceInfo[];deviceId:string;caps:CameraCapabilities;note:string;busy:boolean;sharpness:number;light:number;resolution:string;wake:string;battery:string;/** The browser has the camera request open (it may be showing its permission question). */ asking?:boolean;
  /** Phone page: the table ended. The camera stays on, nothing is sent, and the page asks for the next table. */ waiting?:boolean;
  /** Why the wait ended with no next table: the time ran out, or the server refused (the phone was removed). */ ended?:"timeout"|"removed";
  /** This camera picture could be recorded; undefined: not known. */ recorded?:boolean;
  /** The table the camera is on now, when it moved to another one. */ slug?:string};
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
export class PhoneCamera {
  private room:Room;
  private waitGeneration=0;private followToken="";private followUntil=0;private followTimer?:ReturnType<typeof setTimeout>;/** The wait whose request is open; 0: none. */ private following=0;private followDeadline?:ReturnType<typeof setTimeout>;
  /** The camera started once in this session: a lock or another app can take it, and the page starts it again. */
  private started=false;private repairing=false;private renewalError="";
  private credentials?:Credentials;private camera?:LocalVideoTrack;private video?:HTMLVideoElement;
  private state=initialPhoneState;private listeners=new Set<()=>void>();private closed=false;private working=false;private renewal?:ReturnType<typeof setInterval>;private meter?:ReturnType<typeof setInterval>;private retry?:ReturnType<typeof setTimeout>;
  private wake?:WakeLockSentinel;private battery?:EventTarget;private batteryUpdate?:()=>void;private generation=0;
  private storageKey:string;
  private sessionGeneration=0;
  private publishQueue:Promise<unknown>=Promise.resolve();
  private stopEncoderWatch?:()=>void;
  /** H.264 failed here (the publish threw, or it made no frames): later publishes go straight to VP8. */
  private h264Broken=false;
  private exchanges=new Set<AbortController>();
  private activeScan?:string;
  /** `switchTable` leaves one room for the next on purpose: no reconnect, and the page keeps showing the live camera. */
  private switching=false;
  private scanDeadline?:ReturnType<typeof setTimeout>;
  private ring:{bitmap:ImageBitmap;at:number}[]=[];
  private ringTimer?:ReturnType<typeof setInterval>;
  private buffering?:Promise<void>;
  /** Second video path next to LiveKit. Either one alone keeps the camera live. */
  private wsPublisher?:WsVideoPublisher;
  /** The owner's DuelCam view is open, per transport; `ownerReady` is true when either is. */
  private lkOwnerReady=false;private wsOwnerReady=false;
  /** The transport where the owner last said `ready`: scans and cancels go there only, so the desktop reads a scan once. */
  private ownerVia?:Transport;
  /** A desktop read is running. Separate from `working`, so a LiveKit retry does not refuse reads that arrive over the relay. */
  private capturing=false;private reconnecting=false;
  private pruneRing(now=performance.now()) {
    while(this.ring.length && (this.ring.length>6 || now-this.ring[0].at>1000))this.ring.shift()!.bitmap.close();
  }
  private bufferFrame():Promise<void> {
    if(this.buffering)return this.buffering;
    const video=this.video,gen=this.generation;
    if(!video?.videoWidth || video.readyState<2)return Promise.resolve();
    this.buffering=(async()=>{
      const bitmap=await createImageBitmap(video);
      if(this.closed || gen!==this.generation){bitmap.close();return;}
      const at=performance.now();this.ring.push({bitmap,at});this.pruneRing(at);
    })().finally(()=>{this.buffering=undefined;});
    return this.buffering;
  }
  /** `desktop`: a computer webcam (the DuelCam companion): no rear-camera preference, no battery tips. `deviceId`: the camera to try first. */
  constructor(private slug:string,private options:{desktop?:boolean;deviceId?:string}={}){
    this.storageKey=`remote-phone:${slug}`;
    // The phone keeps its camera when the server removes it at table end (LiveKit stops local tracks by default).
    this.room=new Room({adaptiveStream:false,dynacast:false,...(options.desktop?{}:{stopLocalTrackOnUnpublish:false})});
    const recorded=sessionStorage.getItem(`${this.storageKey}:recorded`);
    this.state={...initialPhoneState,deviceId:options.deviceId??"",recorded:recorded===null?undefined:recorded==="1",mode:"video"};
    this.room.on(RoomEvent.DataReceived,(bytes,participant,_kind,topic,_encryption,identity)=>{
      const isOwner=participant?this.owner(participant):!!this.credentials && identity===`remote-user-${this.credentials.userId}`;
      if(topic!==PHONE_TOPIC || bytes.byteLength>12_000 || !isOwner) return;
      try{this.onPhoneMessage(JSON.parse(new TextDecoder().decode(bytes)),"livekit");}catch{/* Malformed packets are ignored. */}
    });
    this.room.on(RoomEvent.ParticipantConnected,()=>{
      void this.status();
      if(this.options.desktop && this.state.mode==="video" && this.camera && this.lkConnected() && this.hasLiveKitViewer())void this.publish().catch(()=>undefined);
    });
    this.room.on(RoomEvent.ParticipantDisconnected,p=>{
      if(this.options.desktop && this.camera && !this.hasLiveKitViewer())void this.unpublishIdle().catch(()=>undefined);
      if(!this.owner(p))return;
      this.lkOwnerReady=false;if(this.ownerVia==="livekit")this.ownerVia=undefined;
      if(!this.wsOwnerReady){this.cancelScan();this.patch({ownerReady:false,note:"Your PC left the table. Open it there again."});}
    });
    this.room.on(RoomEvent.ConnectionStateChanged,connection=>{
      if(this.switching || this.state.waiting)return;
      this.patch({connection:this.wsPublisher?.connected?ConnectionState.Connected:connection});
      if(connection === ConnectionState.Connected){
        void this.status();
        // A camera change while LiveKit was down skipped the publish: publish now (nothing happens when it is published).
        if(this.state.mode==="video" && this.camera)void this.publish().catch(()=>undefined);
      }
    });
    this.room.on(RoomEvent.Disconnected,()=>{
      if(this.switching || this.state.waiting || this.closed || !this.credentials)return;
      this.lkOwnerReady=false;if(this.ownerVia==="livekit")this.ownerVia=undefined;
      this.patch({connection:this.wsPublisher?.connected?ConnectionState.Connected:"Reconnecting…",ownerReady:this.wsOwnerReady});
      if(this.retry)clearTimeout(this.retry);this.retry=setTimeout(()=>void this.reconnect(),2000);
    });
    window.addEventListener("online",this.online);document.addEventListener("visibilitychange",this.visible);
    if(!options.desktop)window.addEventListener("pageshow",this.visible);
  }
  subscribe=(listener:()=>void)=>{this.listeners.add(listener);return()=>{this.listeners.delete(listener);};};
  getSnapshot=()=>this.state;
  /** The link to the table is weak: it reconnects, or the relay video is at its lowest quality step. */
  get slow(){return /reconnect/i.test(this.state.connection)||!!this.wsPublisher?.strained;}
  private patch(value:Partial<PhoneCameraState>){if(this.closed)return;this.state={...this.state,...value};for(const fn of this.listeners)fn();}
  private owner(p:{identity:string;metadata?:string}){
    try{const m=JSON.parse(p.metadata??"");return this.credentials && p.identity===`remote-user-${this.credentials.userId}` && m.userId===this.credentials.userId && m.seat===this.credentials.seat && m.guildId===this.credentials.guildId && m.tableId===this.slug;}catch{return false;}
  }
  /** One `remote.phone.v1` message from the owner, over either transport (the relay forwards only the owner's and its own). */
  private onPhoneMessage(raw:unknown,via:Transport){
    const m=phoneMessageSchema.safeParse(raw);if(!m.success)return;
    if(m.data.type === "ready"){if(via==="ws")this.wsOwnerReady=true;else this.lkOwnerReady=true;this.ownerVia=via;this.patch({ownerReady:true});}
    if(m.data.type === "capture") void this.capture(m.data.id,{x:m.data.x,y:m.data.y},via).catch(e=>this.patch({busy:false,error:e instanceof Error?e.message:"Capture failed"}));
    if(m.data.type === "answer" && m.data.id===this.activeScan) {
      if(m.data.done!==false){if(this.scanDeadline)clearTimeout(this.scanDeadline);this.activeScan=undefined;}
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
  private feedWs(){this.wsPublisher?.setStream(this.video??null,this.state.mode);}
  private onWsState(state:WsVideoPublisherState,code?:number){
    if(state!=="live"){this.wsOwnerReady=false;if(this.ownerVia==="ws")this.ownerVia=undefined;}
    if(this.closed || !this.credentials || this.switching || this.state.waiting)return;
    // connect/switchTable set their own label when they finish.
    const label=this.working && !this.reconnecting?{}:{connection:this.connectionLabel()};
    this.patch({...label,ownerReady:this.lkOwnerReady||this.wsOwnerReady,...(code===4409?{note:"Another camera is now live for this seat."}:{})});
    if(state==="live")void this.status();
    // The relay revoked this pair (table end): check now, not at the next renewal.
    if(code===4403 && !this.options.desktop)void this.exchange({device:this.credentials.device}).catch(()=>undefined);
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
  private valid(gen:number){if(this.closed||gen!==this.sessionGeneration)throw new DOMException("Camera session stopped","AbortError");}
  private async exchange(body:object,gen=this.sessionGeneration){
    const abort=new AbortController();this.exchanges.add(abort);
    try{
      const response=await fetch(`/api/remote/${encodeURIComponent(this.slug)}/phone/connect`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body),cache:"no-store",signal:abort.signal});
      const value=await response.json();this.valid(gen);
      if(!response.ok){if(response.status===401){
        // The phone page's own pass was refused: the table probably ended. Keep the camera and ask for the next one.
        const device=(body as {device?:unknown}).device;
        if(!this.options.desktop && typeof device==="string"){this.waitForNext(device);throw new DOMException("Table ended","AbortError");}
        sessionStorage.removeItem(this.storageKey);await this.stop();this.patch({error:value.error??"Pairing expired. Get a new code.",expired:true});}throw new Error(value.error??"Pairing failed");}
      this.credentials=value;sessionStorage.setItem(this.storageKey,value.device);
      // A renewed device token is used for the relay's next reconnect; a live relay socket stays open.
      this.wsPublisher?.updateAuth(value.device,this.state.mode);
      return value as Credentials;
    }finally{this.exchanges.delete(abort);}
  }
  /** `recorded`: what the link preview said about the table of this new link. */
  async connect(pair?:string,code?:string,recorded?:boolean){
    if(this.working || this.capturing || this.closed)return;const gen=++this.sessionGeneration;this.working=true;
    this.stopFollow();
    if(pair||code){
      if(!this.options.desktop){if(this.renewal)clearInterval(this.renewal);if(this.retry)clearTimeout(this.retry);this.credentials=undefined;sessionStorage.removeItem(this.storageKey);}
      this.setRecorded(recorded);
    }
    this.patch({busy:true,error:"",problem:"",expired:false,ended:undefined,waiting:false,connection:"Pairing…"});
    try{
      // A fresh QR replaces a previous device capability; reloads resume with the stored scoped capability.
      const device=sessionStorage.getItem(this.storageKey);
      const c=await this.exchange(pair?{pair}:code?{code}:{device},gen);
      history.replaceState(null,"",location.pathname);
      this.valid(gen);
      // LiveKit (website viewers) and the relay (Discord Activities) join side by side; proceed as soon as either connects.
      this.startWs(c);
      let roomError:unknown;
      const lk=this.room.connect(c.url,c.token,{autoSubscribe:false}).then(()=>true,e=>{roomError=e;return false;});
      const ws=this.wsPublisher!.whenConnected();
      const ready=await new Promise<{joined:boolean;relayed:boolean}>(resolve=>{
        let lkDone=false,wsDone=false,joined=false,relayed=false,settled=false;
        const done=()=>{if(!settled){settled=true;resolve({joined,relayed});}};
        void lk.then(ok=>{lkDone=true;joined=ok;if(ok||wsDone)done();});
        void ws.then(ok=>{wsDone=true;relayed=ok;if(ok||lkDone)done();});
      });
      this.valid(gen);
      if(!ready.joined && !ready.relayed){
        this.wsPublisher?.dispose();this.wsPublisher=undefined;
        throw roomError instanceof Error?roomError:new Error("Could not connect");
      }
      if(this.state.mode==="video"){await this.startCamera();this.valid(gen);if(ready.joined)await this.publish();}
      await this.status();
      this.valid(gen);await this.acquireWake();this.valid(gen);if(!this.options.desktop)void this.batteryHint();
      this.startRenewal();
      // If the relay connected before LiveKit finished, publish once LiveKit lands or retry if it fails.
      if(!ready.joined){
        void lk.then(async ok=>{
          if(gen!==this.sessionGeneration || this.closed)return;
          if(ok){if(this.state.mode==="video" && this.camera)await this.publish().catch(()=>undefined);await this.status();}
          else{if(this.retry)clearTimeout(this.retry);this.retry=setTimeout(()=>void this.reconnect(),3000);}
        });
      }
      this.patch({connection:this.connectionLabel()});
    }catch(e){if(gen===this.sessionGeneration&&!this.closed)this.patch({error:e instanceof Error?e.message:"Could not connect",problem:cameraProblemOf(e),...(this.credentials?{connection:this.connectionLabel()}:{})});}
    finally{this.working=false;this.patch({busy:false});}
  }
  private startRenewal(){
    if(this.renewal)clearInterval(this.renewal);
    this.renewal=setInterval(()=>void this.exchange({device:this.credentials?.device}).then(()=>{
      // A renewal that works again clears its own old error only.
      if(this.renewalError && this.state.error===this.renewalError)this.patch({error:""});this.renewalError="";
      return this.status();
    }).catch(e=>{if((e as Error).name!=="AbortError"){this.renewalError=e.message;this.patch({error:e.message});}}),20_000);
  }
  /**
   * Moves the live camera to another table of the same player. The webcam keeps running (no new getUserMedia, no black
   * preview); only the room changes. False: nothing moved (busy, stopped, or the new link did not work) and the camera stays
   * where it is. True: the camera belongs to the new table now; if its room is not joined yet, it keeps trying.
   */
  async switchTable(nextSlug:string,pair:string,recorded?:boolean):Promise<boolean>{
    if(this.working || this.capturing || this.closed || (!this.credentials && !this.state.waiting))return false;
    const gen=++this.sessionGeneration;this.working=true;this.switching=true;const previous=this.credentials;
    const current=()=>!this.closed && gen===this.sessionGeneration;
    try{
      this.cancelScan();this.patch({busy:true});
      if(this.renewal)clearInterval(this.renewal);if(this.retry)clearTimeout(this.retry);
      for(const abort of this.exchanges)abort.abort();this.exchanges.clear();
      // The new link first: the old room and its session stay untouched until the server accepts it.
      const abort=new AbortController();this.exchanges.add(abort);
      let c:Credentials;
      const limit=setTimeout(()=>abort.abort(),FOLLOW_REQUEST_MS);
      try{
        const response=await fetch(`/api/remote/${encodeURIComponent(nextSlug)}/phone/connect`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({pair}),cache:"no-store",signal:abort.signal});
        if(!response.ok)return false;
        c=await response.json() as Credentials;
      }catch{return false;}
      finally{clearTimeout(limit);this.exchanges.delete(abort);}
      if(!current())return false;
      sessionStorage.removeItem(this.storageKey);
      this.slug=nextSlug;this.storageKey=`remote-phone:${nextSlug}`;this.credentials=c;
      sessionStorage.setItem(this.storageKey,c.device);sessionStorage.setItem(`${this.storageKey}:mode`,this.state.mode);
      this.lkOwnerReady=false;this.wsOwnerReady=false;this.ownerVia=undefined;
      this.patch({ownerReady:false,error:"",problem:"",expired:false,note:"",slug:nextSlug});
      // Before any picture goes to the new table: the page stops saying "nothing is sent" and shows that table's notice.
      if(this.state.waiting){this.stopFollow();this.setRecorded(recorded);this.patch({waiting:false,connection:"Pairing…"});this.startSampling();}
      // The relay moves first and on its own: a LiveKit failure below does not stop the Discord video.
      if(this.wsPublisher)this.wsPublisher.switchSession(c.device,this.state.mode);else this.startWs(c);
      this.feedWs();
      try{
        this.stopEncoderWatch?.();this.stopEncoderWatch=undefined;
        await this.queued(async()=>{
          const camera=this.camera,participant=this.room.localParticipant;
          if(camera && participant.getTrackPublication(Track.Source.Camera))await participant.unpublishTrack(camera,false).catch(()=>undefined);
        });
        this.valid(gen);
        // `false`: LiveKit stops the local tracks on disconnect by default.
        await this.room.disconnect(false);this.valid(gen);
        await this.room.connect(c.url,c.token,{autoSubscribe:false});this.valid(gen);
        // `startCamera` does nothing while the track is live.
        if(this.state.mode==="video"){await this.startCamera();this.valid(gen);await this.publish();}
        await this.status();
        if(!this.options.desktop)await this.acquireWake();
      }catch{
        // Half way into the new room (or disposed while connecting): leave it; a live switch retries below.
        await this.room.disconnect(this.closed).catch(()=>undefined);
      }
      return current();
    }finally{
      this.switching=false;this.working=false;
      // A waiting phone that did not move stays as it is: its old pass is dead.
      if(current() && this.credentials && !(this.state.waiting && this.credentials===previous)){
        this.startRenewal();
        const joined=this.lkConnected();
        if(!joined)this.retry=setTimeout(()=>void this.reconnect(),2000);
        this.patch({connection:this.connectionLabel(),ownerReady:this.lkOwnerReady||this.wsOwnerReady});
      }
      this.patch({busy:false});
    }
  }
  private async reconnect(){
    if(this.closed || this.working || !this.credentials || this.state.waiting || this.room.state===ConnectionState.Connected)return;
    this.working=true;this.reconnecting=true;const gen=this.sessionGeneration;
    try{const c=await this.exchange({device:this.credentials.device});this.valid(gen);await this.room.connect(c.url,c.token,{autoSubscribe:false});this.valid(gen);if(this.state.mode === "video"){await this.startCamera();this.valid(gen);await this.publish();}}
    catch(e){
      if(gen!==this.sessionGeneration || this.closed)return;
      // While the relay carries the camera, a LiveKit outage needs no action from the player; a camera problem still does.
      const problem=cameraProblemOf(e);
      if(problem || !this.wsPublisher?.connected)this.patch({error:e instanceof Error?e.message:"Reconnecting…",problem});
      if(this.credentials){if(this.retry)clearTimeout(this.retry);this.retry=setTimeout(()=>void this.reconnect(),3000);}
    }
    finally{this.working=false;this.reconnecting=false;}
  }
  private online=()=>{if(this.state.waiting)void this.askNext(this.waitGeneration);else void this.reconnect();};
  private visible=()=>{
    if(document.visibilityState !== "visible")return;
    void this.acquireWake();
    if(this.state.waiting)void this.askNext(this.waitGeneration);
    if(this.options.desktop){if(this.camera?.mediaStreamTrack.readyState === "ended")void this.setCamera(this.state.deviceId);void this.reconnect();return;}
    void this.repair().then(()=>this.reconnect());
  };
  /**
   * After a lock or a visit to another app a phone can give back a camera that ended, is muted or shows one still frame
   * (iOS Safari). Play the video again; a camera that does not move after that starts again.
   */
  private async repair(){
    // A reconnect does not block this: it would keep a muted camera, whose track still reads as live.
    if(this.repairing || this.closed || (this.working && !this.reconnecting) || this.capturing || !this.credentials || this.state.mode!=="video")return;
    this.repairing=true;
    try{
      const camera=this.camera,video=this.video;
      if(camera?.mediaStreamTrack.readyState==="live" && video){
        // Not awaited: on a stalled stream play() can stay open for ever.
        void video.play()?.catch(()=>undefined);
        const at=video.currentTime;await pause(1500);
        if(this.closed || this.camera!==camera || document.visibilityState!=="visible")return;
        const track=camera.mediaStreamTrack;
        if(track.readyState==="live" && !track.muted && !video.paused && video.currentTime!==at)return;
      }else if(!camera && (!this.started || this.state.problem==="denied"))return;
      await this.setCamera(this.state.deviceId);
    }finally{this.repairing=false;}
  }
  private setRecorded(recorded:boolean|undefined){
    if(recorded===undefined)sessionStorage.removeItem(`${this.storageKey}:recorded`);else sessionStorage.setItem(`${this.storageKey}:recorded`,recorded?"1":"0");
    this.patch({recorded});
  }
  /** The table of this phone ended: stop sending, keep the camera on, and ask for the player's next table. */
  private waitForNext(device:string){
    if(this.closed || this.state.waiting)return;
    ++this.sessionGeneration;const wait=++this.waitGeneration;
    this.cancelScan();for(const abort of this.exchanges)abort.abort();this.exchanges.clear();
    if(this.renewal)clearInterval(this.renewal);if(this.retry)clearTimeout(this.retry);
    this.lkOwnerReady=false;this.wsOwnerReady=false;this.ownerVia=undefined;
    this.patch({waiting:true,ownerReady:false,error:"",problem:"",expired:false,note:"",recorded:undefined,connection:"Waiting"});
    const relay=this.wsPublisher;this.wsPublisher=undefined;relay?.dispose();
    this.stopEncoderWatch?.();this.stopEncoderWatch=undefined;
    void this.queued(async()=>{
      const camera=this.camera,participant=this.room.localParticipant;
      if(camera && participant.getTrackPublication(Track.Source.Camera))await participant.unpublishTrack(camera,false).catch(()=>undefined);
      await this.room.disconnect(false);
    }).catch(()=>undefined);
    this.stopSampling();
    this.followToken=device;this.followUntil=Date.now()+FOLLOW_MS;
    // The limit holds also while a request hangs.
    this.followDeadline=setTimeout(()=>void this.endWaiting("timeout"),FOLLOW_MS);
    void this.askNext(wait);
  }
  private stopFollow(){++this.waitGeneration;if(this.followTimer)clearTimeout(this.followTimer);this.followTimer=undefined;if(this.followDeadline)clearTimeout(this.followDeadline);this.followDeadline=undefined;}
  private async askNext(wait:number){
    if(wait!==this.waitGeneration || this.closed || this.following===wait)return;
    if(this.followTimer)clearTimeout(this.followTimer);
    this.following=wait;let next=FOLLOW_EVERY_MS;
    try{
      const answer=await followNextTable(this.slug,this.followToken,AbortSignal.timeout(FOLLOW_REQUEST_MS));
      if(wait!==this.waitGeneration || this.closed)return;
      if(answer.state==="pair" && await this.moveTo(answer.slug,answer.token,wait))return;
    }catch(e){
      // Only a refused pass (401) or a feature that is off (404) is final. Anything else is asked again until the time runs out.
      const status=(e as {status?:number}).status;
      if(wait===this.waitGeneration && (status===401 || status===404)){await this.endWaiting("removed");return;}
      next=5000;
    }finally{if(this.following===wait)this.following=0;}
    if(wait!==this.waitGeneration || this.closed)return;
    if(Date.now()>=this.followUntil){await this.endWaiting("timeout");return;}
    this.followTimer=setTimeout(()=>void this.askNext(wait),next);
  }
  /** True: the camera moved, or this wait is over. False (also after a network error): ask again. */
  private async moveTo(slug:string,pair:string,wait:number):Promise<boolean>{
    const preview=await previewLink(slug,pair,AbortSignal.timeout(FOLLOW_REQUEST_MS)).catch(()=>null);
    if(wait!==this.waitGeneration || this.closed)return true;
    // The camera keeps running: only the room changes. A reloaded page has none yet, and starts one.
    return await this.switchTable(slug,pair,preview?.recorded);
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
  private async startCamera(deviceId=this.state.deviceId){
    if(this.camera?.mediaStreamTrack.readyState === "live")return;
    if(!this.credentials||this.closed)throw new Error("Connect the camera first");
    // A camera that ended leaves its hidden video element behind: clear it first.
    if(this.camera || this.video)await this.stopCamera();
    const gen=++this.generation;
    // A computer webcam favours low delay (720p, 30 fps); a phone favours card detail.
    const size=this.options.desktop
      ?{width:{ideal:1280,max:1920},height:{ideal:720,max:1080},frameRate:{ideal:30,max:30}}
      :{width:{ideal:1920,max:1920},height:{ideal:1080,max:1080},frameRate:{ideal:15,max:24}};
    const any=this.options.desktop?{}:{facingMode:{ideal:"environment"}};
    // A remembered camera can be unplugged: then the default camera. A blocked or busy camera still fails.
    this.patch({asking:true});
    const stream=await navigator.mediaDevices.getUserMedia({video:{...(deviceId?{deviceId:{exact:deviceId}}:any),...size},audio:false}).catch(e=>{
      if(!deviceId||!["NotFoundError","OverconstrainedError"].includes((e as Error).name))throw e;
      return navigator.mediaDevices.getUserMedia({video:{...any,...size},audio:false});}).finally(()=>this.patch({asking:false}));
    if(this.closed || !this.credentials || gen!==this.generation){stream.getTracks().forEach(t=>t.stop());return;}
    const track=stream.getVideoTracks()[0];track.contentHint=this.options.desktop?"motion":"detail";const camera=new LocalVideoTrack(track,undefined,false);this.camera=camera;
    const video=document.createElement("video");this.video=video;video.muted=true;video.playsInline=true;video.setAttribute("aria-hidden","true");
    // Attach visually off-screen so Firefox (which has no MediaStreamTrackProcessor and reads from this <video>)
    // never pauses decoding or drops frames on a detached element when the tab is behind Discord.
    Object.assign(video.style,{position:"fixed",left:"-9999px",top:"0",width:"1px",height:"1px",opacity:"0.001",pointerEvents:"none"});
    document.body?.appendChild(video);
    // A phone can refuse or never finish to play the hidden element (Low Power Mode); that is not a blocked camera.
    video.srcObject=stream;const playing=video.play();await (this.options.desktop?playing:Promise.race([playing?.catch(()=>undefined),pause(1500)]));
    if(this.closed || gen!==this.generation){video.pause();video.srcObject=null;video.remove();if(this.video===video)this.video=undefined;if(this.camera===camera)this.camera=undefined;stream.getTracks().forEach(t=>t.stop());return;}
    this.feedWs();this.started=true;
    // The system took the camera while the page is in front (a call, another app): start it again once.
    if(!this.options.desktop)track.addEventListener?.("ended",()=>{if(this.camera?.mediaStreamTrack===track && document.visibilityState==="visible")void this.repair();});
    const settings=track.getSettings();const caps=track.getCapabilities?.()??{};
    this.patch({stream,caps,deviceId:settings.deviceId??deviceId,resolution:`${settings.width??this.video.videoWidth} × ${settings.height??this.video.videoHeight}`,devices:(await navigator.mediaDevices.enumerateDevices()).filter(d=>d.kind==="videoinput")});
    this.startSampling();
  }
  private stopSampling(){
    if(this.meter)clearInterval(this.meter);this.meter=undefined;
    if(this.ringTimer)clearInterval(this.ringTimer);this.ringTimer=undefined;
    this.ring.splice(0).forEach(f=>f.bitmap.close());
  }
  /** Frame copies and the light and sharpness meters: phone page only, and not while it waits for a table. */
  private startSampling(){
    this.stopSampling();
    // The desktop copies no frames in the background (each copy stalls the main thread): `capture` takes one when a read asks.
    if(this.options.desktop || this.state.waiting || !this.video)return;
    void this.bufferFrame().catch(()=>undefined);
    this.ringTimer=setInterval(()=>void this.bufferFrame().catch(()=>undefined),200);
    // Only the phone page shows the meters, and each sample is a canvas readback.
    this.meter=setInterval(()=>{if(this.video?.videoWidth)this.patch(frameQuality(this.video,this.video.videoWidth,this.video.videoHeight));},1200);
  }
  /** Publish steps run one after the other, so the encoder fallback and a camera or mode change never publish twice. */
  private queued<T>(work:()=>Promise<T>):Promise<T>{const next=this.publishQueue.then(work);this.publishQueue=next.catch(()=>undefined);return next;}
  private publish(){return this.queued(()=>this.publishNow());}
  /** Takes the companion's LiveKit copy down when the last viewer left. The webcam and the relay keep running. */
  private unpublishIdle(){
    return this.queued(async()=>{
      const camera=this.camera,participant=this.room.localParticipant;
      // A viewer can come back while an earlier publish step still runs.
      if(!camera || this.hasLiveKitViewer())return;
      this.stopEncoderWatch?.();this.stopEncoderWatch=undefined;
      if(participant.getTrackPublication(Track.Source.Camera))await participant.unpublishTrack(camera,false);
    });
  }
  private async publishNow(){
    const camera=this.camera,participant=this.room.localParticipant;
    if(!camera || participant.getTrackPublication(Track.Source.Camera))return;
    // The companion also sends over the relay: without a LiveKit viewer, this second encode and upload only slows a weak PC or link.
    if(this.options.desktop && !this.hasLiveKitViewer())return;
    const base={name:"field-cam",source:Track.Source.Camera,simulcast:false};
    if(!this.options.desktop){await participant.publishTrack(camera,{...base,videoCodec:"vp8",videoEncoding:{maxBitrate:3_000_000,maxFramerate:15},degradationPreference:"maintain-resolution"});return;}
    // Low delay: hardware H.264 where the browser has it, and frame rate before resolution. The VP8 backup keeps the same cap.
    const videoEncoding={maxBitrate:1_800_000,maxFramerate:30};
    const options=(videoCodec:"h264"|"vp8")=>({...base,videoCodec,videoEncoding,degradationPreference:"maintain-framerate" as const,
      backupCodec:videoCodec==="vp8"?false as const:{codec:"vp8" as const,encoding:videoEncoding}});
    const codec=!this.h264Broken && canEncodeH264()?"h264":"vp8";
    this.stopEncoderWatch?.();this.stopEncoderWatch=undefined;
    const gone=()=>this.closed || this.camera!==camera;
    const asVp8=async()=>{
      await discard(participant,camera);
      if(gone())return;
      await participant.publishTrack(camera,options("vp8"));
      // The camera was stopped while this publish ran: take the dead track off again.
      if(gone())await participant.unpublishTrack(camera).catch(()=>undefined);
    };
    try{await participant.publishTrack(camera,options(codec));}
    catch(e){
      if(codec==="vp8" || gone())throw e;
      await asVp8();
      // VP8 worked where H.264 threw: do not try H.264 again.
      if(!gone())this.h264Broken=true;
      return;
    }
    if(codec!=="h264" || gone())return;
    // Some browsers take H.264 and then encode nothing: after two empty 5 s checks, publish again as VP8.
    this.stopEncoderWatch=watchEncoder(participant,camera,codec,{
      closed:gone,connected:()=>this.room.state===ConnectionState.Connected,rate:()=>30,run:work=>this.queued(work),
      fallback:asVp8,republished:()=>{this.h264Broken=true;},
      failed:()=>this.patch({error:"Video could not be sent. Choose the camera again."}),
    });
  }
  private async stopCamera(){
    this.stopEncoderWatch?.();this.stopEncoderWatch=undefined;
    ++this.generation;this.stopSampling();
    // First: the relay reads a clone of the track, and a live clone keeps the webcam on.
    this.wsPublisher?.setStream(null,this.state.mode);
    const camera=this.camera;this.camera=undefined;
    if(camera){if(this.room.localParticipant.getTrackPublication(Track.Source.Camera))await this.room.localParticipant.unpublishTrack(camera).catch(()=>undefined);camera.stop();}
    if(this.video){this.video.pause();this.video.srcObject=null;this.video.remove();this.video=undefined;}
    this.patch({stream:null});
  }
  // LiveKit publishes only while joined (and, on the desktop, watched); a later join publishes the camera (ConnectionStateChanged,
  // ParticipantConnected). The relay gets it from startCamera.
  async setCamera(deviceId:string){this.patch({error:"",problem:""});try{await this.stopCamera();await this.startCamera(deviceId);if(this.state.mode==="video" && this.lkConnected())await this.publish();}catch(e){this.patch({error:e instanceof Error?e.message:"Camera unavailable",problem:cameraProblemOf(e)});}}
  async setMode(mode:"video"|"scan"){
    sessionStorage.setItem(`${this.storageKey}:mode`,mode);
    this.patch({mode,error:""});
    try{if(mode === "scan")await this.stopCamera();else{await this.startCamera();this.feedWs();if(this.lkConnected())await this.publish();}await this.status();}
    catch(e){this.patch({error:e instanceof Error?e.message:"Mode unavailable"});}
  }
  async constraint(values:Record<string,unknown>){
    try{await this.startCamera();await this.camera?.mediaStreamTrack.applyConstraints({advanced:[values as MediaTrackConstraintSet]});this.patch({note:"Camera setting applied"});}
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
      sends.push(this.room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(message)),{reliable:true,topic:PHONE_TOPIC,destinationIdentities:[`remote-user-${this.credentials.userId}`]}));
    if(!sends.length)return Promise.reject(new Error("Desktop disconnected"));
    return Promise.any(sends);
  }
  private async status(){
    const message={type:"status",mode:this.state.mode};
    // The relay also switches this camera's mode from this message (scan pictures go to the owner only).
    this.wsPublisher?.sendData(PHONE_TOPIC,message);
    if(!this.lkConnected())return;
    await this.room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(message)),{reliable:true,topic:PHONE_TOPIC}).catch(()=>undefined);
  }
  async scan(zone:PhoneZone){
    if(this.state.busy)return;
    if(!(this.lkConnected() || this.wsPublisher?.connected) || !this.state.ownerReady){this.patch({note:"Open this table on your desktop to read a scan."});return;}
    const id=crypto.randomUUID();this.activeScan=id;
    if(this.scanDeadline)clearTimeout(this.scanDeadline);
    this.scanDeadline=setTimeout(()=>{this.cancelScan();this.patch({note:"No answer from the desktop. Reconnect it and try again."});},65_000);
    this.patch({busy:true,error:"",note:"Reading the sharpest available frame…"});
    try{await this.send({type:"scan",id,zone});}
    catch{this.patch({busy:false,error:"Desktop disconnected. Try again."});}
  }
  cancelScan(){const id=this.activeScan;this.activeScan=undefined;if(this.scanDeadline)clearTimeout(this.scanDeadline);if(id)void this.send({type:"cancel",id}).catch(()=>undefined);this.patch({busy:false});}
  /** `via`: the transport that asked; the frame goes back there only. */
  private async capture(id:string,point:{x:number;y:number},via?:Transport){
    // A LiveKit retry does not block reads: the relay may be the transport that asked.
    if(this.capturing || (this.working && !this.reconnecting)){await this.send({type:"cancel",id},via).catch(()=>undefined);return;}
    const gen=this.sessionGeneration;
    this.capturing=true;const started=performance.now();
    try{
      await this.startCamera();this.valid(gen);
      // The desktop keeps no background frames: drop any left from the click before, so this read uses a fresh one.
      if(this.options.desktop)this.ring.splice(0).forEach(f=>f.bitmap.close());
      await this.bufferFrame();this.valid(gen);this.pruneRing();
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
        if(via!=="livekit" && index>0 && index%WS_CHUNKS_PER_SECOND===0)await new Promise(resolve=>setTimeout(resolve,1050));
        this.valid(gen);await this.send({type:"frame",id,index,count,data:jpeg.slice(index*CHUNK_CHARS,(index+1)*CHUNK_CHARS),width,height,crop,timing},via);
      }
      this.patch({note:`Sharpest of ${scores.length} buffered frames sent · ${width} × ${height}`,sharpness:scores[selected]});
      // Diagnostics contain only timings, quality, coordinates and size; never pixels or card identity.
      window.dispatchEvent(new CustomEvent("remote-phone-capture",{detail:{id,ms:performance.now()-started,...timing,sendMs:performance.now()-encodeStarted-timing.encodeMs,scores,selected,width,height,crop,point,frameAgeMs,bytes:Math.round(jpeg.length*.75)}}));
    }catch(e){await this.send({type:"cancel",id},via).catch(()=>undefined);throw e;}
    finally{
      // No full-size bitmap stays in memory between desktop reads.
      if(this.options.desktop)this.ring.splice(0).forEach(f=>f.bitmap.close());
      try{if(this.state.mode === "scan")await this.stopCamera();}finally{this.capturing=false;}
    }
  }
  async disconnect(){sessionStorage.removeItem(this.storageKey);sessionStorage.removeItem(`${this.storageKey}:recorded`);await this.stop();}
  async stop(){
    ++this.sessionGeneration;this.stopFollow();this.cancelScan();for(const abort of this.exchanges)abort.abort();this.exchanges.clear();
    if(this.renewal)clearInterval(this.renewal);if(this.retry)clearTimeout(this.retry);this.credentials=undefined;this.started=false;
    this.lkOwnerReady=false;this.wsOwnerReady=false;this.ownerVia=undefined;
    const relay=this.wsPublisher;this.wsPublisher=undefined;relay?.dispose();
    await this.stopCamera();await this.room.disconnect();await this.wake?.release().catch(()=>undefined);this.patch({connection:"Disconnected",busy:false,ownerReady:false,waiting:false});
  }
  dispose(){this.closed=true;void this.stop();window.removeEventListener("online",this.online);document.removeEventListener("visibilitychange",this.visible);window.removeEventListener("pageshow",this.visible);if(this.batteryUpdate){this.battery?.removeEventListener("levelchange",this.batteryUpdate);this.battery?.removeEventListener("chargingchange",this.batteryUpdate);}this.listeners.clear();}
}
