import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {inflateSync} from 'node:zlib';
import * as board from './board';
import { RecognitionPipeline } from './pipeline';
import {classifyFaceState} from './face-state';
import { yugioh } from './games/yugioh';
import { boundsOf } from './geometry';
import type { DetectedQuad, DetectOptions, LoadedIndex } from './types';
import type { ModelSession } from './runtime';
import type { TensorCtor } from './embed';
import { createRecognizer } from './client';

const card = (x: number, y: number, w = .15, h = .25): DetectedQuad => ({
  quad: [{x,y},{x:x+w,y},{x:x+w,y:y+h},{x,y:y+h}], kind:'face-up', confidence:.95, partial:false,
});
const frame = {width:100,height:100,data:new Uint8ClampedArray(40_000).fill(120)};
function pipeline() {
  const profile = {...yugioh,id:'fixture',card:{...yugioh.card,warpWidth:10,warpHeight:15},embedding:{...yugioh.embedding,dim:2,inputSize:2}};
  const index = {meta:{dim:2,count:2,entries:[{cardId:'A',name:'Alpha'},{cardId:'B',name:'Beta'}]},vectors:new Float32Array([1,0,0,1])} as LoadedIndex;
  class Tensor {constructor(public type:unknown,public data:unknown,public dims:unknown){}}
  const detector = {backend:'wasm',run:()=>{throw new Error('supplied outlines must avoid repeated detection');}} as unknown as ModelSession;
  const embedder = {backend:'wasm',run:async()=>({[profile.embedding.outputName]:{dims:[1,2],data:new Float32Array([1,0])}})} as unknown as ModelSession;
  return new RecognitionPipeline(profile,index,detector,embedder,Tensor as unknown as TensorCtor);
}
test('near/far assignment uses source frame midpoint, including the far-side tie', () => {
  assert.equal(typeof board.boardSide,'function');
  let correct=0;
  for(let i=0;i<100;i++) {
    const y=i/100;
    if(board.boardSide(y)===(y>.5?'near':'far')) correct++;
  }
  assert.equal(correct,100);
});
test('covered guard catches distinct overlap but ignores duplicates, touching and separated cards', () => {
  assert.equal(typeof board.isCovered,'function');
  const target=card(.1,.1,.3,.5);
  for(const other of [card(.25,.2,.3,.5),card(.15,.3,.3,.5),card(.15,.2,.1,.3)]) assert.equal(board.isCovered(target,[target,other]),true);
  for(const other of [card(.1,.1,.3,.5),card(.4,.1,.3,.5),card(.7,.1,.2,.5)]) assert.equal(board.isCovered(target,[target,other]),false);
  assert.equal(board.coveredBy(card(.25,.2,.3,.5),[target],target),true);
});
test('client exposes both worker operations and abort releases its worker for another read', async () => {
  const original=globalThis.Worker, messages:Record<string,unknown>[]=[], workers:FakeWorker[]=[];
  class FakeWorker {
    onmessage?: (e:{data:unknown})=>void;
    terminated=false;
    constructor(){workers.push(this);}
    postMessage(message:Record<string,unknown>){
      messages.push(message);
      if(message.type==='init'||message.type==='prepare') queueMicrotask(()=>this.onmessage?.({data:{id:message.id,result:message.type==='prepare'?{backend:'wasm'}:null}}));
      if(message.type==='peek') queueMicrotask(()=>this.onmessage?.({data:{id:message.id,result:{name:'Alpha',tier:'sure'}}}));
    }
    terminate(){this.terminated=true;}
  }
  globalThis.Worker=FakeWorker as unknown as typeof Worker;
  const reader=createRecognizer({backend:'wasm',workers:'single'});
  try {
    await Promise.all([reader.warmup(),reader.warmup()]);
    assert.equal(workers.length,1);
    assert.equal(messages.filter(m=>m.type==='init').length,1);
    // Table-open warmup must also load the resident index/embedder after lazy detector startup.
    assert.equal(messages.filter(m=>m.type==='prepare').length,1);
    await Promise.all([reader.prepare(),reader.prepare()]);
    assert.equal(messages.filter(m=>m.type==='prepare').length,1);
    assert.equal((await reader.peek(frame as ImageData,{card:card(.1,.1)})).name,'Alpha');
    const controller=new AbortController();
    const reading=reader.readAll(frame as ImageData,{cards:[],signal:controller.signal});
    await new Promise(resolve=>setImmediate(resolve));
    await assert.rejects(reader.peek(frame as ImageData,{card:card(.1,.1)}),/in progress/);
    controller.abort();await assert.rejects(reading,{name:'AbortError'});
    assert.equal(workers[0].terminated,true);
    await reader.peek(frame as ImageData,{card:card(.1,.1)});
    assert.equal(workers.length,2);
    await reader.prepare();assert.equal(messages.filter(m=>m.type==='prepare').length,2);
    assert.equal('signal' in (messages.find(m=>m.type==='readAll')!.opts as object),false);
    reader.dispose();await assert.rejects(reader.warmup(),/disposed/);
  } finally {reader.dispose();globalThis.Worker=original;}
});
test('peek returns the best local name without exporting pixels and covered answers cannot be sure', async () => {
  const reader=pipeline(), target=card(.1,.1,.3,.5);
  assert.equal(typeof reader.peek,'function');
  const clean=await reader.peek(frame,{card:target});
  assert.equal(clean.name,'Alpha');assert.equal(clean.tier,'sure');
  assert.equal('warpedCard' in clean,false);assert.equal('cropJpeg' in clean,false);
  const covered=await reader.peek(frame,{card:target,cards:[target,card(.25,.2,.3,.5)]});
  assert.equal(covered.covered,true);assert.equal(covered.tier,'not sure');
  const direct=await reader.recognize([frame],{card:{...target,covered:true}});
  assert.equal(direct.quality.covered,true);assert.equal(direct.tier,'not sure');
});
test('read all preserves slots and face-down uncertainty, groups sides and limits work', async () => {
  const reader=pipeline(), cards=[card(.1,.1),card(.6,.65),{...card(.3,.65),kind:'face-down' as const}];
  assert.equal(typeof reader.readAll,'function');
  const result=await reader.readAll(frame,{cards});
  assert.equal(result.far.length,1);assert.equal(result.near.length,2);
  assert.equal(result.near[0].name,'Alpha');assert.equal(result.near[1].name,null);
  assert.equal(result.near[1].faceDown,true);assert.equal(result.near[1].tier,'not sure');
  assert.ok(result.timingsMs.total>=0);
  await assert.rejects(reader.readAll(frame,{cards:Array(61).fill(cards[0])}),/60/);
  await assert.rejects(reader.readAll(frame,{cards:[{...cards[0],quad:[]}]}),/quad/);
});

// The field watcher is deterministic with timestamped native-frame samples.
import * as field from './field-watcher';
import {createFieldIdentityGallery} from './field-gallery';
import * as zones from './field-zones';
import type { RecognitionResult } from './types';
// Fresh isolated crops are required by the face-state contract. Legacy tracker
// assertions below inspect settled events; provisional reading cues are separate.
const fieldCrop=(c:DetectedQuad)=>{
 const width=96,height=140,data=new Uint8ClampedArray(width*height*4);
 for(let py=0;py<height;py++)for(let px=0;px<width;px++){
  const x=px/width,y=py/height;
  const rgb=c.kind==='face-down'?[15,15,15]:x<.06||x>.94||y<.04||y>.96?[25,25,25]:x>.12&&x<.88&&y>.18&&y<.70?[60+140*x,40+130*y,70+80*Math.sin(35*x)*Math.cos(30*y)]:x>.10&&x<.90&&y>.76&&y<.92?(y%.035<.012?[65,55,45]:[220,210,180]):[35,145,120];
  data.set([...rgb,255],(py*width+px)*4);
 }
 return {width,height,data};
};
const sureResult = (tier: RecognitionResult['tier'] = 'sure') => ({candidates:[{cardId:'A',score:.95},{cardId:'B',score:.5}],tier,quality:{detected:true,cornersFound:true,framesUsed:1,selectedFrameIndices:[0],sharpness:10,fallback:false},timingsMs:{total:20},backend:'wasm'}) as RecognitionResult;
function fieldRig(tier: RecognitionResult['tier'] = 'sure',maxTracks=20,gallery?:ReturnType<typeof createFieldIdentityGallery>,size={width:frame.width,height:frame.height},setOptions:Pick<field.FieldWatcherOptions,'setGuards'|'setCardMemory'|'onSetDecision'|'nameVoting'|'backgroundReread'|'zoomSets'|'onFieldVacant'>={}) {
  let appearanceExplicit=false;
  let zoom:((frame:ImageData)=>DetectedQuad[])|undefined,detectorCost=0,readGate:Promise<void>|undefined;
  let scene:import('./field-motion').FieldAnalysis['scene'];
  let shadowPasses=0;
  let cropCalls=0,separateDetector=false,readScore=.95,backend:'wasm'|'webgpu'|undefined;const detectOptions:DetectOptions[]=[];
  let at=0, outlines:DetectedQuad[]=[card(.3,.3)], motion=0, detail=20, appearance:number[]=Array.from({length:12},(_,i)=>i%2?.6:.2), halo:number[]|undefined=Array(192).fill(.2), hidden=false, busy=false, reads=0, detects=0, identity='A', decklist=['A'], known:field.KnownFieldCard[]=[],embedding:number[]|undefined,embeddingSpace:'art-box'|'whole-card'='art-box',identityAt:((card:DetectedQuad)=>string)|undefined,motionAt:((card:DetectedQuad)=>number)|undefined,motionRegion:{x:number;y:number;w:number;h:number}|undefined,cropAware=false,appearanceAt:((card:DetectedQuad)=>number[])|undefined,cropAt:((card:DetectedQuad)=>ReturnType<typeof fieldCrop>)|undefined,touchedAt:((card:DetectedQuad)=>number)|undefined,occludedAt:((card:DetectedQuad)=>boolean)|undefined,skinNearAt:((card:DetectedQuad)=>number)|undefined,qualityAt:((card:DetectedQuad)=>Record<string,boolean>)|undefined,shadow:{share:number;changed:number;moved?:Uint8Array;gx?:number;gy?:number}|undefined,frameSharpness:number|undefined,keeps:unknown[]=[];
  let tierAt:((card:DetectedQuad)=>RecognitionResult['tier'])|undefined;
  const events:field.FieldEvent[]=[], inputs:{frame:ImageData;opts:any}[]=[];
  const reader={get separateDetector(){return separateDetector;},get detectorBackend(){return backend;},get detectorTimingsMs(){return {shadowPasses};},detectCards:async(_frame:unknown,opts?:DetectOptions)=>{detectOptions.push(opts??{});detects++;if(opts?.zoom){at+=detectorCost;return zoom?.(_frame as ImageData)??[];}keeps=opts?.keep??[];at+=detectorCost;const r=cropAware?opts?.region:undefined;return structuredClone(r?outlines.filter(c=>c.quad.every(p=>p.x>=r.x&&p.x<=r.x+r.w&&p.y>=r.y&&p.y<=r.y+r.h)):outlines);},recognize:async(frames:ImageData[],opts:any)=>{reads++;inputs.push({frame:frames[0],opts});if(readGate)await readGate;const base=sureResult(tierAt?.(opts.card)??tier);return {...base,quality:{...base.quality,...qualityAt?.(opts.card)},candidates:[{cardId:identityAt?.(opts.card)??identity,score:readScore}],...(embedding?{identityEmbedding:{values:embedding.slice(),space:embeddingSpace}}:{})};}};
  const watcher=field.createFieldWatcher({...setOptions,gallery,recognizer:reader,profile:yugioh,maxTracks,buffer:{sample:async()=>({frame:{...size,data:new Uint8ClampedArray(size.width*size.height*4).fill(detail)} as ImageData,at})},
    getPriors:()=>({decklist}),getKnownCards:()=>known,hidden:()=>hidden,cpuBusy:()=>busy,now:()=>at,
    analyze:()=>({scene,shadow,frameSharpness,crop:c=>{cropCalls++;return cropAt?.(c)??fieldCrop(c);},motion:c=>motionAt?.(c)??motion,motionRegion,sharpness:()=>detail,touched:c=>touchedAt?.(c)??0,occluded:c=>occludedAt?.(c)??false,skinNear:c=>skinNearAt?.(c)??0,appearance:c=>appearanceAt?.(c)??(outlines.length||appearanceExplicit?appearance:Array(12).fill(.2)),halo:()=>halo??[]}),clone:async f=>f});
  watcher.subscribe(event=>{if(event.type!=='reading')events.push(event);});
  return {watcher,events,inputs,detectOptions,set zoom(v:typeof zoom){zoom=v;},set readGate(value:Promise<void>|undefined){readGate=value;},set shadowPasses(v:number){shadowPasses=v;},set scene(v:typeof scene){scene=v;},set backend(v:typeof backend){backend=v;},set separateDetector(v:boolean){separateDetector=v;},set readScore(v:number){readScore=v;},set tierAt(v:((card:DetectedQuad)=>RecognitionResult['tier'])|undefined){tierAt=v;},set shadow(v:{share:number;changed:number;moved?:Uint8Array;gx?:number;gy?:number}|undefined){shadow=v;},set frameSharpness(v:number|undefined){frameSharpness=v;},get crops(){return cropCalls;},get keeps(){return keeps;},set detectorCost(v:number){detectorCost=v;},set identityAt(v:((card:DetectedQuad)=>string)|undefined){identityAt=v;},set motionAt(v:((card:DetectedQuad)=>number)|undefined){motionAt=v;},set motionRegion(v:{x:number;y:number;w:number;h:number}|undefined){motionRegion=v;},set cropAware(v:boolean){cropAware=v;},set cropAt(v:((card:DetectedQuad)=>ReturnType<typeof fieldCrop>)|undefined){cropAt=v;},set appearanceAt(v:((card:DetectedQuad)=>number[])|undefined){appearanceAt=v;},set touchedAt(v:((card:DetectedQuad)=>number)|undefined){touchedAt=v;},set occludedAt(v:((card:DetectedQuad)=>boolean)|undefined){occludedAt=v;},set skinNearAt(v:((card:DetectedQuad)=>number)|undefined){skinNearAt=v;},set qualityAt(v:((card:DetectedQuad)=>Record<string,boolean>)|undefined){qualityAt=v;},get reads(){return reads;},get detects(){return detects;},get at(){return at;},set embedding(v:number[]){embedding=v;},set embeddingSpace(v:'art-box'|'whole-card'){embeddingSpace=v;},
    async tick(ms=333){at+=ms;await watcher.tick();},set identity(v:string){identity=v;},set decklist(v:string[]){decklist=v;},set known(v:field.KnownFieldCard[]){known=v;},set outlines(v:DetectedQuad[]){outlines=v;},set motion(v:number){motion=v;},set detail(v:number){detail=v;},set appearance(v:number[]){appearance=v;appearanceExplicit=true;},set halo(v:number[]|undefined){halo=v;},set hidden(v:boolean){hidden=v;},set busy(v:boolean){busy=v;}};
}
test('field activity expires on a stalled camera and still skin cannot renew it',async()=>{
  let at=1000,motion=.1;
  const watcher=field.createFieldWatcher({profile:yugioh,now:()=>at,hidden:()=>false,clone:async f=>f,
    calibration:zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]),
    buffer:{sample:async()=>({frame:frame as ImageData,at})},
    recognizer:{detectCards:async()=>[],recognize:async()=>sureResult()},
    analyze:()=>({motion:()=>motion,occluded:()=>true,sharpness:()=>20})});
  try {
    await watcher.tick();
    assert.equal(watcher.getSnapshot().fieldActive,true);
    at+=301;
    assert.equal(watcher.getSnapshot().fieldActive,false,'the last moving frame is stale');
    motion=0;
    for(let i=0;i<8;i++){at+=100;await watcher.tick();}
    assert.equal(watcher.getSnapshot().fieldActive,false,'still skin does not count as activity');
    motion=.1;at+=400;await watcher.tick();
    assert.equal(watcher.getSnapshot().fieldActivityWindowMs,600);
    at+=599;
    assert.equal(watcher.getSnapshot().fieldActive,true,'a slow tick extends the activity horizon');
    at+=2;
    assert.equal(watcher.getSnapshot().fieldActive,false);

  } finally {watcher.dispose();}
});
test('conflicting front pixels use the reader and dismissal cannot bypass positive Set evidence',async context=>{
 for(const dismissed of [false,true])await context.test(`dismissed=${dismissed}`,async()=>{
  const r=fieldRig(),width=96,height=140,data=new Uint8ClampedArray(width*height*4),amplitude=dismissed?80:48;
  for(let y=0;y<height;y++)for(let x=0;x<width;x++)data.set([
   100+amplitude*Math.sin(x/width*32+y/height*21),
   100+amplitude*.8*Math.cos(x/width*27-y/height*41),
   100+amplitude*1.1*Math.sin(y/height*35),255,
  ],(y*width+x)*4);
  const crop={width,height,data};assert.equal(classifyFaceState(crop).state,'down','fixture reproduces ambiguous texture verdict');
  r.cropAt=()=>crop;
  try {
   await r.tick(100);
   if(dismissed){
    r.watcher.dismiss(r.watcher.getSnapshot().tracks[0].id);
    r.outlines=[{...card(.3,.3),kind:'face-down'}];
   }
   for(let i=0;i<30;i++)await r.tick(100);
   assert.equal(r.events.some(e=>['placed','flipped'].includes(e.type)&&e.track.faceDown),false,`unverified Set, dismissed=${dismissed}`);
   if(!dismissed)assert.ok(r.events.some(e=>e.type==='placed'&&e.track.cardId==='A'&&!e.track.faceDown),'the ordinary reader can resolve conflicting pixels');
  } finally {r.watcher.dispose();}
 });
});
test('a still fan card with 61.9134% hand contact asks once instead of placing either face',async()=>{
 const trace=JSON.parse(readFileSync(new URL('./fixtures/held-fan-contact.json',import.meta.url),'utf8'));
 for(const kind of ['face-down','face-up'] as const)for(const occluded of [true,false])for(const handRelease of [true,false]){
  const r=fieldRig('sure',20,undefined,{width:trace.frameSize.width/10,height:trace.frameSize.height/10},{setGuards:{handRelease}}),all:field.FieldEvent[]=[];r.watcher.subscribe(e=>all.push(e));r.watcher.setCalibration(trace.calibration);
  const c:DetectedQuad={...trace.card,kind},geometry=zones.matRestGeometry(c,trace.calibration)!;
  assert.ok(Math.abs(geometry.size-trace.evidence.geometry.size)<1e-6);assert.ok(Math.abs(geometry.cellShare-trace.evidence.geometry.cellShare)<1e-6);
  r.outlines=[c];r.motion=trace.evidence.motion;r.touchedAt=()=>trace.evidence.touched;r.occludedAt=()=>occluded;
  for(let i=0;i<120;i++)await r.tick(100);
  if(!handRelease){assert.equal(all.filter(e=>e.type==='placed').length,1,'comparison control reproduces the held placement');r.watcher.dispose();continue;}
  assert.equal(all.filter(e=>e.type==='placed'||e.type==='reading').length,0,`${kind}, occluded=${occluded}: hand contact must outlive print/read timeouts`);
  const prompts=all.filter(e=>e.type==='prompt');assert.equal(prompts.length,1);
  assert.equal(prompts[0].reason,'card-presence');
  if(kind==='face-down')assert.equal(prompts[0].track.setEvidence?.positive,true,'a real back still cannot prove field placement');
  r.watcher.dispose();
 }
});
test('a finger kept on a still card asks after ten seconds and the presence choice remains usable',async()=>{
 const r=fieldRig(),all:field.FieldEvent[]=[];r.watcher.subscribe(e=>all.push(e));
 r.outlines=[{...card(.3,.3,.17,.25),kind:'face-down'}];
 r.touchedAt=()=>.04;r.motion=.012; // Still enough to place, but no 1500 ms print escape.
 for(let i=0;i<100;i++)await r.tick(100);
 assert.equal(all.length,0,'no question before ten seconds of continuous still contact');
 await r.tick(100);
 const prompt=all.find(e=>e.type==='prompt');assert.ok(prompt);assert.equal(prompt.reason,'card-presence');
 assert.equal(r.watcher.acceptSet(prompt.track.id),true,'an explicit choice can resolve persistent contact');
 r.watcher.confirm(prompt.track.id,undefined,undefined,true);
 for(let i=0;i<20;i++)await r.tick(100);
 assert.equal(r.watcher.getSnapshot().tracks[0].state,'identified');
 assert.equal(all.filter(e=>e.type==='prompt').length,1);assert.equal(all.some(e=>e.type==='placed'||e.type==='reading'),false);
 r.watcher.dispose();
});
test('after placement contact clears for 200 ms before publishing, adding 100 ms over the old rest check',async t=>{
 const times:number[]=[];
 for(const handRelease of [true,false]){
  const r=fieldRig('sure',20,undefined,undefined,{setGuards:{handRelease}});
  r.outlines=[{...card(.3,.3,.17,.25),kind:'face-down'}];r.touchedAt=()=>.619134;r.occludedAt=()=>true;
  for(let i=0;i<3;i++)await r.tick(100);
  assert.equal(r.events.length,0);
  r.touchedAt=()=>0;r.occludedAt=()=>false;await r.tick(100);const released=r.at;
  for(let i=0;i<10&&!r.events.some(e=>e.type==='placed');i++)await r.tick(100);
  const placed=r.events.find(e=>e.type==='placed');assert.ok(placed);
  times.push(placed.track.lastSeen-released);assert.equal(r.events.filter(e=>e.type==='placed').length,1);r.watcher.dispose();
 }
 assert.deepEqual(times,[200,100]);t.diagnostic(`release to placement: on=${times[0]} ms, off=${times[1]} ms; added=${times[0]-times[1]} ms`);
});
test('a one-second finger hold and a brief forearm cover both place once after release, while a nearby hand adds no wait',async()=>{
 for(const kind of ['face-down','face-up'] as const)for(const mode of ['finger','forearm','nearby'] as const){
  const r=fieldRig(),all:field.FieldEvent[]=[];r.watcher.subscribe(e=>all.push(e));r.outlines=[{...card(.3,.3,.17,.25),kind}];
  r.touchedAt=()=>mode==='finger'?.04:mode==='forearm'?.619134:0;r.occludedAt=()=>mode==='forearm';r.skinNearAt=()=>.6;
  for(let i=0;i<(mode==='forearm'?4:10);i++)await r.tick(100);
  if(mode==='nearby')assert.equal(r.events.filter(e=>e.type==='placed').length,1);
  else{
   assert.equal(all.length,0,`${kind}/${mode}: no placeholder or premature question`);
   r.touchedAt=()=>0;r.occludedAt=()=>false;
   for(let i=0;i<10&&!r.events.some(e=>e.type==='placed');i++)await r.tick(100);
   assert.equal(r.events.filter(e=>e.type==='placed').length,1,`${kind}/${mode}: released card is retained`);
  }
  assert.equal(r.events.some(e=>e.type==='prompt'),false);r.watcher.dispose();
 }
});
test('release settling restarts after contact, missing outlines or a pause and a held prompt can recover',async()=>{
 for(const kind of ['face-down','face-up'] as const)for(const interruption of ['contact','miss','pause'] as const){
  const r=fieldRig(),all:field.FieldEvent[]=[];r.watcher.subscribe(e=>all.push(e));const c={...card(.3,.3,.17,.25),kind};r.outlines=[c];
  r.touchedAt=()=>.619134;r.occludedAt=()=>true;for(let i=0;i<115;i++)await r.tick(100);
  assert.equal(all.filter(e=>e.type==='prompt').length,1);
  r.touchedAt=()=>0;r.occludedAt=()=>false;await r.tick(100);await r.tick(100);
  assert.equal(all.some(e=>e.type==='placed'||e.type==='reading'),false);
  if(interruption==='contact')r.touchedAt=()=>.04;
  if(interruption==='miss'){r.outlines=[];r.watcher.scanNow();}
  if(interruption==='pause')r.hidden=true;
  await r.tick(100);
  r.touchedAt=()=>0;r.outlines=[c];r.hidden=false;r.watcher.scanNow();
  await r.tick(100);await r.tick(100);
  assert.equal(all.some(e=>e.type==='placed'||e.type==='reading'),false,`${interruption}: stale low samples must not release the gate`);
  for(let i=0;i<10&&!r.events.some(e=>e.type==='placed');i++)await r.tick(100);
  assert.equal(r.events.filter(e=>e.type==='placed').length,1,interruption);assert.equal(r.events.filter(e=>e.type==='prompt').length,1);r.watcher.dispose();
 }
});
test('the live hand-release switch restores legacy placement and prompt-off keeps a held card pending',async()=>{
 for(const mode of ['switch-off','prompt-off'] as const){
  const r=fieldRig('sure',20,undefined,undefined,{setGuards:{prompt:mode!=='prompt-off'}}),all:field.FieldEvent[]=[];r.watcher.subscribe(e=>all.push(e));
  r.outlines=[{...card(.3,.3,.17,.25),kind:'face-down'}];r.touchedAt=()=>.619134;r.occludedAt=()=>true;
  for(let i=0;i<30;i++)await r.tick(100);
  assert.equal(all.some(e=>e.type==='placed'||e.type==='reading'),false);
  if(mode==='switch-off'){
   r.watcher.setGuards({handRelease:false});for(let i=0;i<10&&!r.events.some(e=>e.type==='placed');i++)await r.tick(100);
   assert.equal(r.events.filter(e=>e.type==='placed').length,1);
  }else assert.equal(r.events.length,0);
  r.watcher.dispose();
 }
});
for(const object of ['phone','calculator'])test(`unknown ${object} back trace asks once without placing a Set`,async()=>{
  const trace=JSON.parse(readFileSync(new URL(`./fixtures/phantom-${object}.json`,import.meta.url),'utf8'));
  const crop={width:trace.crop.width,height:trace.crop.height,data:new Uint8ClampedArray(inflateSync(Buffer.from(trace.crop.rgbaDeflate,'base64')))};
  const r=fieldRig('sure',20,undefined,trace.frameSize);r.watcher.setCalibration(trace.calibration);r.outlines=[];await r.tick();
  const outline:DetectedQuad={quad:trace.quad,kind:'face-down',confidence:trace.detector,partial:false};
  const geometry=zones.matRestGeometry(outline,trace.calibration)!;assert.ok(Math.abs(geometry.size-trace.geometry.size)<1e-6);assert.ok(Math.abs(geometry.cellShare-trace.geometry.cellShare)<1e-6);
  r.outlines=[outline];r.motion=trace.motion;r.cropAt=()=>crop;r.watcher.scanNow();
  for(let i=0;i<30;i++)await r.tick(100);
  assert.equal(r.events.filter(e=>e.type==='placed').length,0,`${trace.source}: phantom must never reach the board`);
  assert.equal(r.events.filter(e=>e.type==='prompt').length,1);
  assert.equal(r.reads,0,'backs must not add identity inference');r.watcher.dispose();
});
test('field watcher waits for stillness, reads once with deck priors and binds the sharpest frame to its quad', async()=>{
  const r=fieldRig();r.detail=2;await r.tick();await r.tick();r.detail=20;await r.tick();r.detail=14;await r.tick();await r.tick();await r.tick();
  assert.equal(r.reads,1);assert.equal(r.events.filter(e=>e.type==='placed').length,1);
  assert.equal(r.inputs[0].frame.data[0],20);assert.deepEqual(r.inputs[0].opts.priors,{decklist:['A']});
  assert.deepEqual(r.inputs[0].opts.card.quad,card(.3,.3).quad);
  for(let i=0;i<8;i++)await r.tick();assert.equal(r.reads,1);
  const id=r.watcher.getSnapshot().tracks[0].id;r.outlines=[card(.4,.3)];for(let i=0;i<6;i++)await r.tick();
  assert.equal(r.watcher.getSnapshot().tracks[0].id,id);assert.equal(r.reads,1);assert.ok(r.events.some(e=>e.type==='moved'));
  r.watcher.dispose();
});
test('field watcher rejects motion, low confidence, partial and covered placements',async()=>{
  for(const obstacle of ['motion','moving-back','confidence','partial','covered','phone']) {
    const r=fieldRig();if(obstacle==='motion')r.motion=.2;
    else if(obstacle==='moving-back'){r.motion=.2;r.appearance=Array(12).fill(.2);r.outlines=[{...card(.3,.3),kind:'face-down'}];}
    else if(obstacle==='phone')r.outlines=[{...card(.3,.3,.08,.25),kind:'face-down',confidence:.45}];
    else r.outlines=[{...card(.3,.3),...(obstacle==='confidence'?{confidence:.45}:obstacle==='partial'?{partial:true}:{covered:true})}];
    for(let i=0;i<10;i++)await r.tick();assert.equal(r.reads,0,obstacle);assert.equal(r.events.length,0,obstacle);
    if(obstacle==='moving-back'){
      r.outlines=[];r.motion=0;await r.tick(33);await r.tick(67);assert.equal(r.events.length,0,'clear mat cannot confirm a stale moving outline');
      await r.tick(33);assert.equal(r.watcher.getSnapshot().tracks.length,0,'a detector miss and clear mat retire an unplaced back quietly');
      const detects=r.detects;await r.tick(33);assert.equal(r.detects,detects,'retired draws do not keep inference running before the next Set');
    }
    r.watcher.dispose();
  }
});
test('a candidate under a hand or arm waits up to 6 s for its outline; a candidate with no hand expires after 1.5 s',async()=>{
  for(const hand of [false,true]) {
    const r=fieldRig();r.outlines=[{...card(.3,.3),covered:true}];for(let i=0;i<4;i++)await r.tick(100);
    assert.ok(r.watcher.getSnapshot().tracks.some(t=>t.state==='candidate'),'a candidate exists');
    r.outlines=[];if(hand){r.touchedAt=()=>.3;r.occludedAt=()=>true;}const from=r.at;
    for(let k=0;k<60&&r.at-from<5500;k++)await r.tick(100);
    assert.equal(r.watcher.getSnapshot().tracks.some(t=>t.state==='candidate'&&!t.removed),hand,hand?'kept while a hand is over its cell':'expired without a hand');
    if(hand){r.touchedAt=undefined;r.occludedAt=undefined;for(let k=0;k<30;k++)await r.tick(100);assert.equal(r.watcher.getSnapshot().tracks.some(t=>t.state==='candidate'&&!t.removed),false,'expires after the hand leaves');}
    r.watcher.dispose();
  }
});
test('two resting cards outside the zone grid in three full passes mark the grid as shifted; a recalibration clears it',async()=>{
  const r=fieldRig();const cal=zones.createFieldCalibration([{x:.25,y:.25},{x:.75,y:.75}]);r.watcher.setCalibration(cal);
  r.outlines=[card(.08,.4,.06,.09),card(.86,.4,.06,.09)];
  for(let i=0;i<30;i++)await r.tick(300);
  assert.equal(r.watcher.getSnapshot().gridShift?.suspect,true,'cards outside the grid');assert.ok((r.watcher.getSnapshot().gridShift?.outside??0)>=2);
  r.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));assert.equal(r.watcher.getSnapshot().gridShift,undefined);
  r.watcher.dispose();
});
test('with background re-read disabled, uncertain results ask once until confirmation',async()=>{
  const r=fieldRig('low match',20,undefined,undefined,{nameVoting:false,backgroundReread:false});for(let i=0;i<8;i++)await r.tick();
  assert.equal(r.events.filter(e=>e.type==='placed').length,0);assert.equal(r.events.filter(e=>e.type==='prompt').length,1);assert.equal(r.reads,1);
  r.watcher.confirm(r.watcher.getSnapshot().tracks[0].id,'B');for(let i=0;i<6;i++)await r.tick();assert.equal(r.reads,1);r.watcher.dispose();
});
test('a read that never resolves (soft frames under a colour cast) falls back to the prompt within 8 s, never Identifying for ever',async()=>{
  const r=fieldRig('not sure');r.embedding=[1,0];r.detail=20;await r.tick(100);r.detail=3;
  for(let i=0;i<30;i++)await r.tick(200);
  assert.equal(r.watcher.getSnapshot().tracks[0].state,'candidate','still waiting before the deadline');assert.equal(r.events.length,0);
  for(let i=0;i<40;i++)await r.tick(200);
  const prompts=r.events.filter(e=>e.type==='prompt');assert.equal(prompts.length,1);assert.equal(r.watcher.getSnapshot().tracks[0].state,'prompt');
  assert.ok(prompts[0].result?.candidates.length,'the read candidates are offered');assert.equal(r.reads,1);
  // The player dismisses it: automatic (gentle) scans keep that quiet; only a manual Scan field asks again, once.
  r.watcher.dismiss(r.watcher.getSnapshot().tracks[0].id);r.detail=20;r.watcher.scanNow({gentle:true});await r.tick(100);r.detail=3;
  for(let i=0;i<100;i++)await r.tick(200);assert.equal(r.events.filter(e=>e.type==='prompt').length,1,'a gentle scan does not re-ask');
  r.detail=20;r.watcher.scanNow();await r.tick(100);r.detail=3;for(let i=0;i<100;i++)await r.tick(200);assert.equal(r.events.filter(e=>e.type==='prompt').length,2,'a manual scan asks once more');
  r.watcher.dispose();
});
test('a soft camera (crops below 12, above the floor) still gets an automatic read; a crop below the floor, or a blurred frame, does not',async()=>{
  const soft=fieldRig();soft.outlines=[card(.1,.3),card(.35,.3),card(.6,.3)];soft.watcher.setCalibration(zones.createFieldCalibration([{x:.05,y:.05},{x:.95,y:.95}]));soft.detail=8;for(let i=0;i<30;i++)await soft.tick();
  // 3 cards, 4 reads: the middle card's first read is dropped by one detector pass that misses its outline, then it is read again (not a loop).
  assert.equal(soft.reads,4,'one read per card plus the one a missed outline dropped');assert.ok(soft.events.some(e=>e.type==='placed'));
  assert.equal(soft.watcher.getSnapshot().blur?.limit,5,'three cards teach the limit down to the floor');soft.watcher.dispose();
  const first=fieldRig();first.detail=8;for(let i=0;i<8;i++)await first.tick();
  assert.equal(first.reads,1,'a first soft card is read on its own stillness (before any limit is learned)');first.watcher.dispose();
  const blank=fieldRig();blank.detail=3;for(let i=0;i<40;i++)await blank.tick();
  assert.equal(blank.reads,0,'almost no detail is never read');assert.equal(blank.watcher.getSnapshot().blur?.limit,12);blank.watcher.dispose();
  const blur=fieldRig();blur.detail=8;blur.frameSharpness=100;await blur.tick();blur.frameSharpness=20;for(let i=0;i<5;i++)await blur.tick();
  assert.equal(blur.watcher.getSnapshot().blur?.hold,true);assert.equal(blur.reads,0,'a blurred frame does not read soft crops');blur.watcher.dispose();
});
test('the deadline prompt still asks for a look that has a remembered name, and offers that name first',async()=>{
  const gallery=createFieldIdentityGallery();gallery.remember({space:'art-box',values:[1,0]},'A');
  const r=fieldRig('not sure',20,gallery);r.embedding=[1,0];r.detail=20;await r.tick(100);r.detail=3;
  for(let i=0;i<100;i++)await r.tick(200);
  const prompts=r.events.filter(e=>e.type==='prompt');assert.equal(prompts.length,1,'asked, not silently dismissed');
  assert.equal(prompts[0].result?.candidates[0].cardId,'A','the remembered name comes first');r.watcher.dispose();
});
test('one-shot owner prompts: best matches settle normally, bound moves stay quiet and dismissal is final',async()=>{
  const r=fieldRig('not sure',20,undefined,undefined,{backgroundReread:false});r.decklist=[];r.embedding=[1,0];
  for(let i=0;i<8;i++)await r.tick();
  const placed=r.events.find(e=>e.type==='placed');assert.ok(placed,'a readable best match is a normal card, even without a deck');
  assert.equal(placed.track.bestMatch,true);r.watcher.confirm(placed.track.id,'A','owner-ref');r.known=[{id:'owner-ref',zone:'M2',cardId:'A'}];
  const reads=r.reads;
  r.appearance=Array.from({length:12},(_,i)=>i%2);r.embedding=[0,1];r.identity='B';
  r.outlines=[card(.31,.3,.25,.15)];for(let i=0;i<30;i++)await r.tick(200);
  // Review r2 N1: a new look on the spot with a read that is not sure is a new card (best match), never merged into the
  // confirmed card. The confirmed card keeps its identity; no prompt.
  assert.equal(r.events.filter(e=>e.type==='prompt').length,0);assert.ok(r.reads<=reads+1,'one read for the new card');
  const newer=r.events.filter(e=>e.type==='placed').at(-1)!;assert.ok(newer.track.id!=='owner-ref'&&newer.track.bestMatch,'the new card is placed as a best match');
  assert.equal(r.watcher.getSnapshot().tracks.find(t=>t.id==='owner-ref')?.cardId,'A','bound identity is changed only by an explicit correction');r.watcher.dispose();
  const restart=fieldRig();restart.known=[{id:'existing-twin',zone:'M2',cardId:'X'}];restart.identity='Y';for(let i=0;i<8;i++)await restart.tick();assert.equal(restart.reads,1);assert.equal(restart.watcher.getSnapshot().tracks[0].id,'existing-twin');assert.equal(restart.watcher.getSnapshot().tracks[0].cardId,'Y');assert.equal(restart.events.some(e=>e.type==='prompt'),false);restart.watcher.dispose();
  const q=fieldRig('low match',20,undefined,undefined,{nameVoting:false});for(let i=0;i<8;i++)await q.tick();const prompt=q.events.find(e=>e.type==='prompt')!,dismissalReads=q.reads;
  q.watcher.dismiss(prompt.track.id);q.appearance=Array.from({length:12},(_,i)=>i%2);q.identity='B';q.outlines=[card(.4,.3)];
  for(let i=0;i<40;i++)await q.tick(250);
  assert.equal(q.events.filter(e=>e.type==='prompt').length,1);assert.equal(q.reads,dismissalReads);assert.equal(q.watcher.getSnapshot().tracks[0].state,'dismissed');q.watcher.dispose();
  const history=fieldRig('low match',2,undefined,undefined,{nameVoting:false});for(let n=0;n<3;n++){history.embedding=Array.from({length:3},(_,i)=>i===n?1:0);history.appearance=Array.from({length:12},(_,i)=>i===n?1:0);history.outlines=[card(.3,.3)];for(let i=0;i<8;i++)await history.tick();const latest=history.events.filter(e=>e.type==='prompt').at(-1)!;history.watcher.dismiss(latest.track.id);history.outlines=[];history.appearance=Array(12).fill(.2);for(let i=0;i<12;i++)await history.tick();}assert.equal(history.events.filter(e=>e.type==='prompt').length,3,'absent dismissals do not exhaust live slots');history.embedding=[1,0,0];history.appearance=Array.from({length:12},(_,i)=>i===0?1:0);history.outlines=[card(.3,.3)];for(let i=0;i<8;i++)await history.tick();assert.equal(history.events.filter(e=>e.type==='prompt').length,3,'returning dismissed card stays silent');history.watcher.dispose();
  const ignoredSet=fieldRig();ignoredSet.outlines=[{...card(.3,.3),kind:'face-down'}];for(let i=0;i<8;i++)await ignoredSet.tick();ignoredSet.watcher.dismiss(ignoredSet.events[0].track.id);ignoredSet.outlines=[];for(let i=0;i<12;i++)await ignoredSet.tick();ignoredSet.outlines=[{...card(.3,.3),kind:'face-down'}];for(let i=0;i<8;i++)await ignoredSet.tick();assert.equal(ignoredSet.events.filter(e=>e.type==='prompt').length,0);assert.equal(ignoredSet.reads,0);ignoredSet.watcher.dispose();
  const unread=fieldRig('low match');unread.known=[{id:'unread',zone:'M2',faceDown:false}];for(let i=0;i<8;i++)await unread.tick();assert.equal(unread.events.some(e=>e.type==='prompt'),false);assert.equal(unread.watcher.getSnapshot().tracks[0].id,'unread');unread.watcher.dispose();
  const hidden=fieldRig();hidden.known=[{id:'hidden',zone:'M2',faceDown:true}];for(let i=0;i<8;i++)await hidden.tick();assert.ok(hidden.events.some(e=>e.type==='placed'&&e.track.id==='hidden'&&!e.track.faceDown));assert.equal(hidden.events.some(e=>e.type==='prompt'),false);hidden.watcher.dispose();
  const set=fieldRig();set.known=[{id:'public',zone:'M2',cardId:'A',faceDown:false}];set.outlines=[{...card(.3,.3),kind:'face-down'}];for(let i=0;i<8;i++)await set.tick();assert.ok(set.events.some(e=>e.type==='flipped'&&e.track.id==='public'&&e.track.faceDown));assert.equal(set.events.some(e=>e.type==='prompt'),false);set.watcher.dispose();
});
test('automatic dismissals keep weak outlines even without a provisional placement',async()=>{
 const r=fieldRig();r.outlines=[card(.1,.3),card(.35,.3),card(.6,.3)];
 try{
  await r.tick(600);
  const dismissed=r.watcher.getSnapshot().tracks.filter(t=>t.state==='dismissed');
  assert.equal(dismissed.length,2,'the uncalibrated spread guard dismisses two new tracks');
  r.outlines=[card(.1,.3),{...card(.35,.3),confidence:.3,kept:true},{...card(.6,.3),confidence:.3,kept:true}];
  await r.tick(600);
  for(const t of dismissed)assert.ok(r.keeps.some(q=>JSON.stringify(q)===JSON.stringify(t.card.quad)),'dismissed outline retains the detector keep allowance');
 }finally{r.watcher.dispose();}
});

test('automatic prompt and read dismissals re-arm on two full front scans at .6',async()=>{
 for(const path of ['prompt','read'] as const){
  // This exercises dismissal/re-arm state transitions with immediate reader replies.
  const r=fieldRig(path==='prompt'?'low match':'sure',20,undefined,undefined,{nameVoting:false});
  try{
   if(path==='read')r.qualityAt=()=>({faceDown:true});
   for(let i=0;i<8&&(path==='prompt'||r.watcher.getSnapshot().tracks[0]?.state!=='dismissed');i++)await r.tick();
   if(path==='prompt'){r.outlines=[{...card(.3,.3),kind:'face-down'}];await r.tick(600);}
   const dismissed=r.watcher.getSnapshot().tracks[0];assert.equal(dismissed.state,'dismissed',path);
   const revision=dismissed.revision??0;r.qualityAt=undefined;
   r.outlines=[{...card(.3,.3),confidence:.6}];await r.tick(600);
   assert.equal(r.watcher.getSnapshot().tracks[0].state,'dismissed','one full pass is insufficient');
   r.outlines=[{...card(.3,.3),confidence:.59}];await r.tick(600);
   r.outlines=[{...card(.3,.3),confidence:.6}];await r.tick(600);
   assert.equal(r.watcher.getSnapshot().tracks[0].state,'dismissed','a weaker full pass resets the streak');
   r.motion=.02;r.motionRegion={x:.3,y:.3,w:.15,h:.25};const detects=r.detects;
   await r.tick(100);assert.equal(r.detects,detects+1);assert.equal(r.watcher.getSnapshot().debug?.full,false,'a cropped detector pass');
   assert.equal(r.watcher.getSnapshot().tracks[0].state,'dismissed','cropped passes do not advance the front streak');
   r.motion=0;r.motionRegion=undefined;
   await r.tick(600);
   assert.equal(r.watcher.getSnapshot().tracks[0].state,'candidate',path);
   assert.equal(r.watcher.getSnapshot().tracks[0].revision,revision+1);
   const reads=r.reads;r.outlines=[card(.3,.3)];for(let i=0;i<8;i++)await r.tick();
   assert.ok(r.reads>reads,'a fresh recognition runs');
   assert.equal(r.watcher.getSnapshot().tracks[0].state,path==='prompt'?'prompt':'identified');
  }finally{r.watcher.dispose();}
 }
});

test('automatic re-arms stop after three attempts and Scan field resets the cap',async()=>{
 const r=fieldRig();r.qualityAt=()=>({faceDown:true});
 try{
  for(let i=0;i<80;i++)await r.tick(600);
  const track=r.watcher.getSnapshot().tracks[0];assert.equal(track.state,'dismissed');
  assert.equal(track.revision,3,'three automatic re-arms');assert.equal(r.reads,4,'initial read plus three retries');
  r.watcher.scanNow();r.qualityAt=undefined;for(let i=0;i<8;i++)await r.tick(600);
  assert.equal(r.watcher.getSnapshot().tracks[0].state,'identified');assert.equal(r.reads,5);
 }finally{r.watcher.dispose();}
});

test('Scan field re-arms player dismissals and persists only named gallery entries',async()=>{
 let saved:unknown=[];const gallery=createFieldIdentityGallery([],()=>{saved=gallery.entries();});
 const named={space:'art-box' as const,values:[0,1]},dismissed={space:'art-box' as const,values:[1,0]};
 gallery.remember(named,'B');const otherSeat=createFieldIdentityGallery();otherSeat.remember(dismissed);
 // Voting's timed default path has separate watcher coverage. Keep this gallery/Scan test synchronous.
 const r=fieldRig('low match',20,gallery,undefined,{nameVoting:false,backgroundReread:false});r.embedding=dismissed.values;
 try{
  for(let i=0;i<8;i++)await r.tick();const id=r.watcher.getSnapshot().tracks[0].id;
  r.watcher.dismiss(id);assert.deepEqual(gallery.resolve(dismissed),{kind:'match',cardId:undefined});
  r.watcher.scanNow();assert.equal(r.watcher.getSnapshot().tracks[0].state,'candidate');
  assert.deepEqual(gallery.entries(),[{embedding:named,cardId:'B'}]);
  assert.deepEqual(createFieldIdentityGallery(saved).entries(),gallery.entries(),'the persistence callback saves the cleared gallery');
  assert.deepEqual(otherSeat.resolve(dismissed),{kind:'match',cardId:undefined},'another seat keeps its dismissal');
  for(let i=0;i<8;i++)await r.tick();
  assert.equal(r.events.filter(e=>e.type==='prompt').length,2);assert.equal(r.reads,2);
  assert.equal(r.watcher.getSnapshot().tracks[0].id,id);
 }finally{r.watcher.dispose();}
});

test('dismissed tracks expire only after sustained absence in full detector passes',async()=>{
 for(const playerDismissed of [false,true]){
  const r=fieldRig(playerDismissed?'low match':'sure',20,undefined,undefined,{nameVoting:false});
  try{
   if(!playerDismissed)r.qualityAt=()=>({faceDown:true});
   for(let i=0;i<8;i++)await r.tick();const id=r.watcher.getSnapshot().tracks[0].id;
   if(playerDismissed)r.watcher.dismiss(id);
   assert.equal(r.watcher.getSnapshot().tracks[0].state,'dismissed');
   // Keep the old pixels to prove expiry depends on detector absence, not clear-mat pixels.
   r.appearance=Array.from({length:12},(_,i)=>i%2?.6:.2);r.outlines=[];
   r.busy=true;const detects=r.detects;await r.tick(4000);
   assert.equal(r.detects,detects);assert.ok(r.watcher.getSnapshot().tracks.some(t=>t.id===id),'time without detection cannot expire a dismissal');r.busy=false;
   await r.tick(600);for(let i=0;i<4;i++)await r.tick(600);
   assert.ok(r.watcher.getSnapshot().tracks.some(t=>t.id===id),'less than three seconds of full misses');
   r.outlines=[{...card(.3,.3),confidence:.3,kept:true}];await r.tick(600);
   r.outlines=[];await r.tick(600);for(let i=0;i<4;i++)await r.tick(600);
   assert.ok(r.watcher.getSnapshot().tracks.some(t=>t.id===id),'a weak outline resets the absence window');
   await r.tick(600);assert.equal(r.watcher.getSnapshot().tracks.length,0);
   assert.ok(r.events.filter(e=>e.type==='removed'&&e.track.id===id).length<=1,'expiry does not repeat a placeholder removal');
   r.qualityAt=undefined;r.outlines=[card(.3,.3)];await r.tick(2000);
   const fresh=r.watcher.getSnapshot().tracks[0];assert.ok(fresh);assert.notEqual(fresh.id,id);assert.equal(fresh.state,'candidate');
  }finally{r.watcher.dispose();}
 }
});

test('player-dismissed cards stay quiet on unchanged confident fronts without Scan field',async()=>{
 const r=fieldRig('low match',20,undefined,undefined,{nameVoting:false});r.embedding=[1,0];
 try{
  for(let i=0;i<8;i++)await r.tick();const id=r.watcher.getSnapshot().tracks[0].id,dismissalReads=r.reads;r.watcher.dismiss(id);
  for(let i=0;i<30;i++)await r.tick(600);
  assert.equal(r.watcher.getSnapshot().tracks[0].state,'dismissed');assert.equal(r.reads,dismissalReads);
  assert.equal(r.events.filter(e=>e.type==='prompt').length,1);
 }finally{r.watcher.dispose();}
});

test('new face-down cards Set without identity inference; turning up retains the ref',async()=>{
  const r=fieldRig();r.appearance=Array(12).fill(.8);r.outlines=[{...card(.3,.3),kind:'face-down'}];for(let i=0;i<6;i++)await r.tick();
  assert.equal(r.reads,0);assert.equal(r.events.filter(e=>e.type==='placed').length,1);const placed=r.events.find(e=>e.type==='placed')!;assert.equal(placed.track.cardId,undefined);const id=placed.track.id;r.watcher.confirm(id);
  r.appearance=Array.from({length:12},(_,i)=>i%2?.6:.2);r.outlines=[card(.3,.3)];for(let i=0;i<6;i++)await r.tick();assert.equal(r.reads,1);assert.equal(r.watcher.getSnapshot().tracks[0].id,id);assert.ok(r.events.some(e=>e.type==='placed'&&!e.track.faceDown));r.watcher.dispose();
  for(const playerSide of ['bottom','left','top','right'] as const){
    const side=fieldRig('sure',20,undefined,{width:160,height:90});
    side.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}],{playerSide,mirrored:false}));
    side.outlines=[{...card(.3,.3,.1,.259),kind:'face-down',confidence:.5}];
    for(let i=0;i<8;i++)await side.tick();
    assert.equal(side.events.filter(e=>e.type==='placed').length,1,`${playerSide}: low-score card aspect stays valid after calibration`);
    assert.equal(side.reads,0);side.watcher.dispose();
  }
});
test('a flickering still back is placed on its reused outline, never after 1.2 s or on bare mat',async()=>{
  const back={...card(.3,.3,.1,.259),kind:'face-down' as const,confidence:.45},rig=()=>fieldRig('sure',20,undefined,{width:160,height:90}),placed=(r:ReturnType<typeof fieldRig>)=>r.events.filter(e=>e.type==='placed').length;
  const flick=rig();flick.appearance=Array(12).fill(.8);flick.outlines=[back];await flick.tick(200);await flick.tick(200);assert.equal(placed(flick),0);
  flick.outlines=[];flick.watcher.scanNow();await flick.tick(200);assert.equal(placed(flick),1,'a missed scan reuses the still back');
  const lastSeen=flick.watcher.getSnapshot().tracks[0].lastSeen;
  for(let i=0;i<6;i++)await flick.tick(200);
  assert.equal(flick.watcher.getSnapshot().tracks[0].visible,true,'the committed Set is visible while its remembered sleeve still covers the spot');
  assert.equal(flick.watcher.getSnapshot().tracks[0].lastSeen,lastSeen,'visibility does not refresh the detector timestamp');
  assert.equal(flick.events.filter(e=>e.type==='removed').length,0,'the placed Set keeps its look through misses');
  flick.appearance=Array(12).fill(.2);flick.watcher.scanNow();await flick.tick(200);
  assert.equal(flick.watcher.getSnapshot().tracks[0].visible,false,'bare mat cannot keep the Set visible');
  const late=rig();late.appearance=Array(12).fill(.8);late.outlines=[back];await late.tick(200);await late.tick(200);late.outlines=[];late.watcher.scanNow();await late.tick(1500);assert.equal(placed(late),0,'no placement more than 1.2 s after the last detector box');
  const lifted=rig();lifted.appearance=Array(12).fill(.3);lifted.outlines=[back];await lifted.tick(200);await lifted.tick(200);lifted.appearance=Array(12).fill(.2);lifted.outlines=[];lifted.watcher.scanNow();await lifted.tick(200);assert.equal(placed(lifted),0,'a lifted card leaves mat that looks like the sleeve');
  const printed=rig();printed.appearance=Array(12).fill(.3);printed.outlines=[back];await printed.tick(200);await printed.tick(200);printed.appearance=Array(12).fill(.38);printed.outlines=[];printed.watcher.scanNow();await printed.tick(200);assert.equal(placed(printed),0,'a lighter printed zone box is not the sleeve, even though its flat look matches with a shift');
  for(const r of [flick,late,lifted,printed])r.watcher.dispose();
});
test('a flat plain sleeve the detector never boxes is placed as a Set from its pixels, bare mat is not',async()=>{
  const sleeve=[110,150,130],mat=[60,60,70],flat=(rgb:number[],inner?:[number,number,number,number])=>{
    const width=96,height=140,data=new Uint8ClampedArray(width*height*4);
    for(let py=0;py<height;py++)for(let px=0;px<width;px++){const x=px/width,y=py/height,on=!inner||x>=inner[0]&&x<=inner[1]&&y>=inner[2]&&y<=inner[3];data.set([...(on?rgb:mat),255],(py*width+px)*4);}
    return {width,height,data};
  };
  // The padded cell crop holds the cell in its middle 1/1.3; a sleeve about .7 x .8 of the cell sits at its centre.
  const padded=flat(sleeve,[.23,.77,.19,.81]),barePadded=flat(mat),own=flat(sleeve),cell=zones.fieldZoneCells().find(c=>c.zone==='S4')!,inCell=(c:DetectedQuad)=>Math.abs(zones.fieldCenter(c).x-(cell.x+cell.w/2))<cell.w/2&&Math.abs(zones.fieldCenter(c).y-(cell.y+cell.h/2))<cell.h/2;
  for(const {colour,weakOutline} of [{colour:sleeve,weakOutline:false},{colour:[233,236,229],weakOutline:true},{colour:[4,9,19],weakOutline:true},{colour:undefined,weakOutline:true}]){
    const r=fieldRig('sure',20,undefined,{width:160,height:90});r.outlines=[];r.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));
    r.appearanceAt=()=>Array(288).fill(.25);r.cropAt=c=>c.blind?own:barePadded;for(let i=0;i<8;i++){r.watcher.scanNow();await r.tick(300);}
    if(colour){
      const sleeveCrop=flat(colour),paddedCrop=flat(colour,[.23,.77,.19,.81]),look=Array.from({length:288},(_,i)=>colour[i%3]/255);
      r.appearanceAt=c=>inCell(c)?look:Array(288).fill(.25);r.cropAt=c=>c.blind?sleeveCrop:inCell(c)?paddedCrop:barePadded;
    }
    if(weakOutline)r.outlines=[{...card(cell.x,cell.y,cell.w,.2*cell.h),confidence:.25,cell:true}];
    for(let i=0;i<30;i++){r.watcher.scanNow();await r.tick(300);}
    const placed=r.events.filter(e=>e.type==='placed');
    if(colour){assert.equal(placed.length,1,`the flat sleeve (${colour}) is placed`);assert.equal(placed[0].track.zone,'S4');assert.equal(placed[0].track.faceDown,true);}else assert.equal(placed.length,0,'bare mat is never a Set');
    r.watcher.dispose();
  }
  const zoomed=fieldRig('sure',20,undefined,{width:1600,height:900},{zoomSets:true});
  zoomed.outlines=[];zoomed.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));
  zoomed.appearanceAt=()=>Array(288).fill(.25);zoomed.cropAt=()=>barePadded;
  for(let i=0;i<8;i++){zoomed.watcher.scanNow();await zoomed.tick(300);}
  await zoomed.tick(300); // Finish the explicit scan before testing priority sampling.
  zoomed.appearanceAt=c=>Array(288).fill(inCell(c)?.65:.25);
  const span=(c:DetectedQuad)=>Math.max(...c.quad.map(p=>p.x))-Math.min(...c.quad.map(p=>p.x));
  zoomed.skinNearAt=c=>inCell(c)&&span(c)>=cell.w-.001?.1:0;
  zoomed.cropAt=c=>c.kind==='face-down'?(span(c)>cell.w?padded:own):barePadded;
  zoomed.zoom=frame=>{
    assert.ok(frame.width>200&&frame.width<400,'the crop comes from the native frame');
    return [{...card(.30,.36,.40,.50),kind:'face-down',confidence:.41}];
  };
  await zoomed.tick(100);
  assert.equal(zoomed.detectOptions.filter(o=>o.zoom).length,0,'the first resting sample cannot spend a crop');
  zoomed.detectorCost=34;
  await zoomed.tick(100);
  assert.equal(zoomed.detectOptions.filter(o=>o.zoom).length,1);
  assert.equal(zoomed.watcher.getSnapshot().metrics.zoomMs,34);
  assert.deepEqual(zoomed.events.filter(e=>e.type==='placed').map(e=>[e.track.zone,e.track.faceDown]),[['S4',true]]);
  await zoomed.tick(100);
  assert.equal(zoomed.detectOptions.filter(o=>o.zoom).length,1,'the settled Set does not spend another crop');
  zoomed.skinNearAt=undefined;
  zoomed.appearanceAt=c=>inCell(c)?Array.from({length:288},(_,i)=>i<144?.38:.85):Array(288).fill(.2);
  zoomed.zoom=()=>[];
  for(let i=0;i<14;i++)await zoomed.tick(100);
  assert.equal(zoomed.events.filter(e=>e.type==='removed').length,0,'a detector miss and changed sleeve glare do not prove the Set left');
  zoomed.appearanceAt=()=>Array(288).fill(.2);
  for(let i=0;i<14;i++)await zoomed.tick(100);
  assert.equal(zoomed.detectOptions.filter(o=>o.zoom).length,1,'clear mat does not need a departure zoom');
  const departure=zoomed.events.find(e=>e.type==='removed');
  assert.ok(departure,'the Set leaving clear mat is removed');
  const checked=zoomed.watcher.getSnapshot().zoomCheckedAt?.S4;
  assert.ok(checked!==undefined&&checked>departure.removedAt!&&checked-departure.removedAt!<=1000,'clean pixels resolve the departure check');
  zoomed.watcher.dispose();

  const pending=fieldRig('sure',20,undefined,{width:1600,height:900},{zoomSets:true});
  pending.outlines=[];pending.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));
  pending.appearanceAt=()=>Array(288).fill(.25);pending.cropAt=()=>barePadded;
  for(let i=0;i<8;i++){pending.watcher.scanNow();await pending.tick(300);}
  await pending.tick(300);
  pending.appearanceAt=c=>Array(288).fill(inCell(c)?.65:.25);
  const zoomLeft=cell.x-.3*cell.w,zoomTop=cell.y-.3*cell.h;
  const zoomWidth=1.6*cell.w,zoomHeight=1-zoomTop;
  pending.outlines=[{...card(zoomLeft+.30*zoomWidth,zoomTop+.36*zoomHeight,.40*zoomWidth,.50*zoomHeight),kind:'face-down',confidence:.41}];
  pending.motionAt=c=>c.quad[1].x-c.quad[0].x>.5?.1:0;
  await pending.tick(2500);
  const candidate=pending.watcher.getSnapshot().tracks.find(t=>t.zone==='S4');
  assert.equal(candidate?.state,'candidate',JSON.stringify(pending.watcher.getSnapshot().debug));
  pending.cropAt=c=>c.kind==='face-down'?own:barePadded;
  pending.zoom=()=>[{...card(.30,.36,.40,.50),kind:'face-down',confidence:.41}];
  await pending.tick(150);
  assert.equal(pending.detectOptions.filter(o=>o.zoom).length,1);
  assert.deepEqual(pending.events.filter(e=>e.type==='placed').map(e=>[e.track.id,e.track.setEvidence?.basis]),[[candidate?.id,'zoom']],
    'a fresh zoom settles its existing candidate while motion elsewhere blocks cached confirmation');
  pending.watcher.dispose();

  const revealed=fieldRig('sure',20,undefined,{width:1600,height:900},{zoomSets:true});
  revealed.outlines=[];revealed.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));
  revealed.appearanceAt=()=>Array(288).fill(.25);revealed.cropAt=()=>barePadded;
  for(let i=0;i<8;i++){revealed.watcher.scanNow();await revealed.tick(300);}
  await revealed.tick(300);
  revealed.backend='wasm';
  revealed.scene={moving:0,sinceMark:0,mark(){}};
  revealed.appearanceAt=c=>inCell(c)?Array.from({length:288},(_,i)=>Math.floor(i/3)%2?.75:.2):Array(288).fill(.25);
  revealed.cropAt=c=>inCell(c)?fieldCrop(c):barePadded;
  revealed.zoom=()=>[card(.30,.36,.40,.50)];
  revealed.motionAt=c=>inCell(c)?.1:0;
  await revealed.tick(100);
  revealed.motionAt=undefined;
  await revealed.tick(100);
  assert.equal(revealed.detectOptions.filter(o=>o.zoom).length,0,'the front still needs a second clear sample');
  await revealed.tick(100);
  assert.equal(revealed.detectOptions.filter(o=>o.zoom).length,1,'the cell gets a single zoom as soon as it settles');
  assert.ok(revealed.watcher.getSnapshot().tracks.some(t=>t.zone==='S4'&&t.card.kind==='face-up'),'the zoom front reaches the field tracker');
  for(let i=0;i<10;i++)await revealed.tick(100);
  assert.equal(revealed.detectOptions.filter(o=>o.zoom).length,1,'an unchanged front does not repeatedly zoom');
  revealed.watcher.dispose();

  const still=fieldRig('sure',20,undefined,{width:1600,height:900},{zoomSets:true});
  still.outlines=[];still.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));
  still.appearanceAt=()=>Array(288).fill(.25);still.cropAt=()=>barePadded;
  still.detectorCost=220;
  for(let i=0;i<8;i++){still.watcher.scanNow();await still.tick(300);}
  await still.tick(300);
  still.appearanceAt=c=>Array(288).fill(inCell(c)?.65:.25);
  const attempts:number[]=[];
  still.zoom=()=>{
    attempts.push(still.at);
    if(attempts.length===1)throw new Error('temporary zoom failure');
    return [];
  };
  still.scene={moving:0,sinceMark:1,mark(){}};
  still.detectorCost=120;
  const beforeRest=still.detects;
  await still.tick(150);
  assert.equal(still.detects,beforeRest,'a slow full pass yields while the new sleeve settles');
  for(let i=0;i<20;i++){
    const before=still.detects;
    await still.tick(150);
    const calls=still.detectOptions.slice(before);
    if(calls.some(o=>o.zoom))assert.equal(calls.length,1,'zoom ticks leave other detector passes for a later tick');
  }
  assert.equal(attempts.length,2,'a successful empty zoom suppresses retries of the same look');
  assert.ok(attempts[1]-attempts[0]>=500,'a failing zoom waits before retrying');
  still.appearanceAt=c=>Array(288).fill(inCell(c)?.53:.25);
  const undecided={width:16,height:16,data:Uint8ClampedArray.from({length:16*16*4},(_,i)=>i%4===3?255:i%8<4?55:180)};
  still.cropAt=c=>c.kind==='face-down'?undecided:barePadded;
  still.zoom=()=>{
    attempts.push(still.at);
    return [{...card(.30,.36,.40,.50),kind:'face-down',confidence:.85}];
  };
  for(let i=0;i<8;i++)await still.tick(150);
  assert.equal(attempts.length,3,'a changed look can request another zoom');
  assert.equal(still.events.filter(e=>e.type==='placed').length,0,'a zoom box with undecided pixels cannot place a Set');
  still.watcher.dispose();

  // A light step (+25/255 on the mat and its ring) is not a sleeve: the baseline follows it, so a Set lifted after the step is removed and bare mat is never placed.
  const lit=fieldRig('sure',20,undefined,{width:160,height:90}),step=25/255,run=async(n:number)=>{for(let i=0;i<n;i++){lit.watcher.scanNow();await lit.tick(300);}};
  lit.outlines=[];lit.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));
  lit.appearanceAt=()=>Array(288).fill(.25);lit.cropAt=c=>c.blind?own:barePadded;await run(8);
  lit.appearanceAt=()=>Array(288).fill(.25+step);lit.halo=Array(192).fill(.2+step);lit.cropAt=c=>c.blind?own:padded;await run(30);
  assert.equal(lit.events.filter(e=>e.type==='placed').length,0,'a light step on bare mat is never a Set, even where a printed zone box looks like a sleeve edge');
  assert.equal(lit.watcher.getSnapshot().blindSleeveAt?.S4,undefined,'lighting alone never supplies a sleeve timestamp for the flip hold');
  lit.appearanceAt=c=>Array(288).fill(inCell(c)?.65+step:.25+step);lit.cropAt=c=>c.blind?own:inCell(c)?padded:barePadded;await run(30);
  assert.equal(lit.events.filter(e=>e.type==='placed').length,1,'the sleeve is placed after the step');
  lit.appearanceAt=()=>Array(288).fill(.25+step);lit.cropAt=c=>c.blind?own:barePadded;await run(30);
  assert.equal(lit.events.filter(e=>e.type==='removed').length,1,'the lifted Set is removed under the new light');
  lit.watcher.dispose();
});
test('empty zooms in drifting cells leave room for full scans on a slow detector',async()=>{
  const r=fieldRig('sure',20,undefined,{width:1600,height:900},{zoomSets:true});
  const cells=zones.fieldZoneCells(),zoneOf=(c:DetectedQuad)=>{
    const {x,y}=zones.fieldCenter(c);
    return cells.find(b=>x>=b.x&&x<b.x+b.w&&y>=b.y&&y<b.y+b.h)?.zone;
  };
  r.outlines=[];r.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));
  let look=.25;
  r.appearanceAt=c=>Array(288).fill(/^S[1-5]$/.test(zoneOf(c)??'')?look:.25);
  r.cropAt=()=>fieldCrop({...card(0,0),kind:'face-down'});
  r.detectorCost=300;
  for(let i=0;i<8;i++){r.watcher.scanNow();await r.tick(300);}
  await r.tick(300);
  const lastFull=r.watcher.getSnapshot().lastFullAt!;
  const before=r.detects;
  look=.65;
  r.scene={moving:0,sinceMark:1,mark(){}};
  for(let i=0;i<12;i++)await r.tick(100);
  const calls=r.detectOptions.slice(before);
  const firstFull=calls.findIndex(o=>!o.zoom&&!o.region);
  assert.ok(firstFull>0&&firstFull<4,'a ready whole-frame scan runs before the zoom burst ends');
  assert.ok(r.watcher.getSnapshot().lastFullAt!>lastFull);
  r.watcher.dispose();
});

test('a cell gets two empty zooms in ten seconds and a hand contact clears the limit',async()=>{
  const r=fieldRig('sure',20,undefined,{width:1600,height:900},{zoomSets:true});
  const cell=zones.fieldZoneCells().find(c=>c.zone==='S3')!;
  const inCell=(c:DetectedQuad)=>{
    const {x,y}=zones.fieldCenter(c);
    return x>=cell.x&&x<cell.x+cell.w&&y>=cell.y&&y<cell.y+cell.h;
  };
  r.outlines=[];r.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));
  let look=.25;
  r.appearanceAt=c=>Array(288).fill(inCell(c)?look:.25);
  r.cropAt=()=>fieldCrop({...card(0,0),kind:'face-down'});
  const zooms=()=>r.detectOptions.filter(o=>o.zoom).length;
  const sample=async(n:number)=>{for(let i=0;i<n;i++)await r.tick(150);};
  for(let i=0;i<8;i++){r.watcher.scanNow();await r.tick(300);}
  await r.tick(300);
  for(const shade of [.65,.51,.65,.51]){look=shade;await sample(6);}
  assert.equal(zooms(),2);
  r.occludedAt=inCell;
  await sample(1);
  r.occludedAt=undefined;
  look=.72;
  await sample(6);
  assert.equal(zooms(),3);
  look=.54;
  await sample(6);
  assert.equal(zooms(),4);
  await r.tick(10_000);
  look=.65;
  await sample(6);
  assert.equal(zooms(),5,'old misses fall out of the retry window');

  look=.51;
  await sample(6);
  look=.65;
  await sample(6);
  assert.equal(zooms(),6,'the speculative zoom cap is full again');
  r.known=[{id:'departed',zone:'S3'}];
  r.watcher.scanNow();
  await r.tick(300);
  await r.tick(300);
  const removed=r.events.find(e=>e.type==='removed'&&e.track.id==='departed');
  assert.ok(removed,'the board card was removed after two missed full scans');
  await sample(4);
  assert.equal(zooms(),7,'the post-removal check still gets a zoom');
  assert.ok(r.watcher.getSnapshot().zoomCheckedAt!.S3!>removed.removedAt!);
  r.watcher.dispose();
});

test('a stationary unboxed object cannot replace the learned empty mat in a zoom cell',async()=>{
  const r=fieldRig('sure',20,undefined,{width:1600,height:900},{zoomSets:true});
  const cell=zones.fieldZoneCells().find(c=>c.zone==='S4')!;
  const inCell=(c:DetectedQuad)=>{
    const {x,y}=zones.fieldCenter(c);
    return x>=cell.x&&x<cell.x+cell.w&&y>=cell.y&&y<cell.y+cell.h;
  };
  let look=.25;
  r.outlines=[];r.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));
  r.appearanceAt=c=>Array(288).fill(inCell(c)?look:.25);
  r.cropAt=()=>fieldCrop({...card(0,0),kind:'face-down'});
  for(let i=0;i<8;i++){r.watcher.scanNow();await r.tick(300);}
  look=.70;
  for(let i=0;i<12;i++){r.watcher.scanNow();await r.tick(300);}
  await r.tick(300);
  look=.25;
  await r.tick(100);
  look=.65;
  r.zoom=()=>[{...card(.30,.36,.40,.50),kind:'face-down',confidence:.85}];
  for(let i=0;i<5;i++)await r.tick(150);
  assert.deepEqual(r.events.filter(e=>e.type==='placed').map(e=>[e.track.zone,e.track.faceDown]),[['S4',true]]);
  r.watcher.dispose();
});

test('an empty Set cell relearns a local lighting shift after three clean full scans',async()=>{
  const r=fieldRig('sure',20,undefined,{width:1600,height:900},{zoomSets:true});
  const cell=zones.fieldZoneCells().find(c=>c.zone==='S4')!;
  const inCell=(c:DetectedQuad)=>{
    const {x,y}=zones.fieldCenter(c);
    return x>=cell.x&&x<cell.x+cell.w&&y>=cell.y&&y<cell.y+cell.h;
  };
  const zooms=()=>r.detectOptions.filter(o=>o.zoom).length;
  const full=async()=>{r.watcher.scanNow();await r.tick(300);};
  let look=.25;
  r.outlines=[];r.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));
  r.appearanceAt=c=>Array(288).fill(inCell(c)?look:.25);
  r.cropAt=()=>fieldCrop({...card(0,0),kind:'face-down'});
  for(let i=0;i<8;i++)await full();
  await r.tick(300);

  look=.65;
  for(let i=0;i<5&&zooms()===0;i++)await r.tick(150);
  assert.equal(zooms(),1,'the first zoom confirms the bright spot has no outline');
  for(let i=0;i<3;i++)await full();
  await r.tick(300); // Finish Scan field's second pass.
  assert.ok(!r.watcher.getSnapshot().blindZones?.includes('S4'),'the new baseline is in use after three full scans');

  for(let i=0;i<60;i++){
    look=i%2?.71:.59; // Enough drift to retry an empty zoom, but close to the new baseline.
    await r.tick(1000);
  }
  assert.equal(zooms(),1,'no zooms in the minute after re-learning');
  assert.equal(r.events.filter(e=>e.type==='placed').length,0);

  look=.42;
  for(let i=0;i<5&&zooms()===1;i++)await r.tick(150);
  assert.equal(zooms(),2);
  await full();
  await full();
  r.skinNearAt=c=>inCell(c)?.06:0;
  const beforeHand=r.detects;
  await r.tick(100);
  assert.equal(r.detects,beforeHand,'the hand crossed the cell between detector passes');
  r.skinNearAt=undefined;
  await full();
  await r.tick(300);
  assert.ok(r.watcher.getSnapshot().blindZones?.includes('S4'),'a hand interrupts re-learning even between full scans');
  r.watcher.dispose();
});

test('a pixel-verified detector back can settle while motion elsewhere spends the CPU budget',async()=>{
  const r=fieldRig('sure',20,undefined,{width:160,height:90});
  r.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));
  const cell=zones.fieldZoneCells().find(c=>c.zone==='S4')!;
  const back={...card(cell.x+cell.w*.15,cell.y+cell.h*.1,cell.w*.7,cell.h*.8),kind:'face-down' as const,confidence:.43};
  const inCell=(c:DetectedQuad)=>{const {x,y}=zones.fieldCenter(c);return x>=cell.x&&x<=cell.x+cell.w&&y>=cell.y&&y<=cell.y+cell.h;};
  r.outlines=[];r.appearanceAt=()=>Array(288).fill(.25);
  for(let i=0;i<8;i++){r.watcher.scanNow();await r.tick(300);}
  r.scene={moving:.1,sinceMark:1,mark(){}};r.backend='wasm';r.detectorCost=800;
  r.motionAt=c=>c.quad[1].x-c.quad[0].x>.5?.1:0;
  r.outlines=[back];r.appearanceAt=c=>Array(288).fill(inCell(c)?.65:.25);
  await r.tick(3000);
  assert.equal(r.watcher.getSnapshot().tracks[0]?.setEvidence?.positive,true,'the first pass verified the back');
  const detects=r.detects;
  for(let i=0;i<2;i++)await r.tick(100);
  assert.equal(r.detects,detects,'confirmation uses fresh camera pixels between CPU passes');
  assert.equal(r.events.filter(e=>e.type==='placed'&&e.track.faceDown).length,1);
  r.watcher.dispose();
});
test('a face-up Spell turned Set in place under a flickering shadow is the same card flipped, not a card removed and a new Set; a card taken to the GY is not',async()=>{
  const sleeve=[110,150,130],mat=[60,60,70],flat=(rgb:number[],inner?:[number,number,number,number])=>{
    const width=96,height=140,data=new Uint8ClampedArray(width*height*4);
    for(let py=0;py<height;py++)for(let px=0;px<width;px++){const x=px/width,y=py/height,on=!inner||x>=inner[0]&&x<=inner[1]&&y>=inner[2]&&y<=inner[3];data.set([...(on?rgb:mat),255],(py*width+px)*4);}
    return {width,height,data};
  };
  const padded=flat(sleeve,[.23,.77,.19,.81]),barePadded=flat(mat),own=flat(sleeve),cell=zones.fieldZoneCells().find(c=>c.zone==='S3')!,inCell=(c:DetectedQuad)=>Math.abs(zones.fieldCenter(c).x-(cell.x+cell.w/2))<cell.w/2&&Math.abs(zones.fieldCenter(c).y-(cell.y+cell.h/2))<cell.h/2;
  const gy=zones.fieldZoneCells().find(c=>c.zone==='GY')!,inGy=(c:DetectedQuad)=>Math.abs(zones.fieldCenter(c).x-(gy.x+gy.w/2))<gy.w/2&&Math.abs(zones.fieldCenter(c).y-(gy.y+gy.h/2))<gy.h/2;
  const scene=async(toGy:boolean,paced=false,learnedMat=true)=>{
  const r=fieldRig('sure',20,undefined,{width:160,height:90}),run=async(n:number,shade?:boolean)=>{for(let i=0;i<n;i++){if(shade)r.shadow=i%2?{share:0,changed:0}:{share:.9,changed:.9};r.watcher.scanNow();await r.tick(300);}r.shadow=undefined;};
  r.outlines=[];r.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));
  r.appearanceAt=()=>Array(288).fill(.25);r.cropAt=c=>c.blind?own:barePadded;if(learnedMat)await run(8);
  const front={...card(cell.x+cell.w*.15,cell.y+cell.h*.1,cell.w*.7,cell.h*.8),kind:'face-up' as const};
  r.known=[{id:'twin',zone:'S3',cardId:'A',faceDown:false}];r.outlines=[front];
  r.appearanceAt=c=>c.kind==='face-up'?Array.from({length:288},(_,i)=>i%2?.6:.3):Array(288).fill(.25);r.cropAt=c=>c.kind==='face-up'?fieldCrop(c):barePadded;await run(10);
  assert.equal(r.watcher.getSnapshot().tracks.find(t=>t.id==='twin')?.faceDown,false,'the face-up Spell is on the board');
  r.outlines=[];r.appearanceAt=c=>Array(288).fill(inCell(c)?.65:.25);r.cropAt=c=>c.blind?own:inCell(c)?padded:barePadded;
  if(paced){r.backend='wasm';r.scene={moving:0,sinceMark:1,mark(){}};r.detectorCost=800;}
  if(toGy)r.motionAt=c=>inGy(c)?.2:0;
  else{
    // The GY moves near the last sighting, while a hand delays the source removal.
    r.occludedAt=inCell;r.motionAt=c=>inGy(c)?.2:0;await run(1);r.motionAt=undefined;await run(8);
    const removed=()=>r.events.some(e=>e.type==='removed'&&e.track.id==='twin');
    assert.equal(removed(),false,'the hand delays removal');
    r.occludedAt=undefined;
    if(paced){await run(1);await r.tick(300);}
    else for(let i=0;i<8&&!removed();i++)await run(1);
    const removal=r.events.find(e=>e.type==='removed'&&e.track.id==='twin');
    assert.ok(removal,'the front track is removed after the hand clears');
    assert.equal(removal.removedAt,r.at,'the event publishes the removal clock, even after a long absence');
    if(paced){
      r.occludedAt=inCell;
      await r.tick(250); // Finish departure verification with the slot covered.
      await r.tick(900);
      assert.equal(r.watcher.getSnapshot().status,'budget',JSON.stringify(r.watcher.getSnapshot().debug));
      r.occludedAt=undefined;
      r.shadow={share:.2,changed:0};
      const heldAt=r.at;
      await r.tick(100);
      const first=r.watcher.getSnapshot().lastFullAt!;
      assert.equal(first,heldAt+100,'the removed slot gets a full pass while tokens are depleted');
      await r.tick(first+4000-r.at);
      assert.equal(r.watcher.getSnapshot().lastFullAt,first+4000,'full detector samples are four seconds apart');
      await r.tick(200);
      assert.equal(r.watcher.getSnapshot().lastFullAt,first+4000,'a pending sleeve count respects detector rest');
      await r.tick(600);
      const settled=r.watcher.getSnapshot();
      assert.equal(settled.lastFullAt,first+5600,'the follow-up runs when rest ends');
      assert.equal(settled.metrics.priorityPassMs,800);
      assert.ok(settled.metrics.dutyPercent>=16&&settled.metrics.dutyPercent<=50,
        `detector duty with shadow over S3 is ${settled.metrics.dutyPercent}% and includes both 800 ms passes`);
      for(let i=0;i<8;i++)await r.tick(100);
      const events=r.events.slice();r.watcher.dispose();return events;
    }
    await run(1);
    assert.ok(r.watcher.getSnapshot().blindZones?.includes('S3'),'the first sleeve scan after removal ignores the old GY motion');
    if(!learnedMat){
      assert.equal(r.events.some(e=>e.type==='placed'&&e.track.faceDown),false,'a sleeve without an empty mat baseline only holds the cell');
      r.appearanceAt=()=>Array(288).fill(.25);r.cropAt=()=>barePadded;await run(1);
      assert.equal(r.watcher.getSnapshot().blindZones?.includes('S3'),false,'empty mat clears the sleeve hold');
      const events=r.events.slice();r.watcher.dispose();return events;
    }
  }
  await run(30,true);r.motionAt=undefined;await run(10);
  const events=r.events.slice();r.watcher.dispose();return events;
  };
  const flipped=(events:{type:string;track:{id:string;faceDown?:boolean}}[])=>events.some(e=>e.type==='flipped'&&e.track.id==='twin'&&e.track.faceDown);
  const turned=await scene(false);
  assert.ok(flipped(turned),'the same card turns face-down despite GY motion before the removal window');
  assert.equal(turned.some(e=>e.type==='placed'&&e.track.faceDown),false,'no new unknown Set');
  await scene(false,false,false);
  assert.equal(flipped(await scene(true)),false,'a hand over the GY with the card gone is no flip in place');
  const slow=await scene(false,true);
  assert.ok(flipped(slow),'the known card flips in place with four seconds between full passes');
  assert.equal(slow.some(e=>e.type==='placed'&&e.track.faceDown),false,'the slow Set keeps its original ref');
});
test('a flat sleeve stack on the Deck cell the detector never boxes becomes a pile from its pixels, bare mat and a lifted stack do not',async()=>{
  const sleeve=[110,150,130],mat=[60,60,70],flat=(rgb:number[],inner?:[number,number,number,number])=>{
    const width=96,height=140,data=new Uint8ClampedArray(width*height*4);
    for(let py=0;py<height;py++)for(let px=0;px<width;px++){const x=px/width,y=py/height,on=!inner||x>=inner[0]&&x<=inner[1]&&y>=inner[2]&&y<=inner[3];data.set([...(on?rgb:mat),255],(py*width+px)*4);}
    return {width,height,data};
  };
  const padded=flat(sleeve,[.23,.77,.19,.81]),barePadded=flat(mat),own=flat(sleeve),cell=zones.fieldZoneCells().find(c=>c.zone==='DECK')!,inCell=(c:DetectedQuad)=>Math.abs(zones.fieldCenter(c).x-(cell.x+cell.w/2))<cell.w/2&&Math.abs(zones.fieldCenter(c).y-(cell.y+cell.h/2))<cell.h/2;
  for(const withSleeve of [true,false]){
    const r=fieldRig('sure',20,undefined,{width:160,height:90}),run=async(n:number)=>{for(let i=0;i<n;i++){r.watcher.scanNow();await r.tick(300);}},deck=()=>r.watcher.getSnapshot().piles?.some(p=>p.zone==='DECK');
    r.outlines=[];r.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));
    r.appearanceAt=()=>Array(288).fill(.25);r.cropAt=c=>c.blind?own:barePadded;await run(8);
    if(withSleeve){r.appearanceAt=c=>Array(288).fill(inCell(c)?.65:.25);r.cropAt=c=>c.blind?own:inCell(c)?padded:barePadded;}
    await run(30);
    if(withSleeve){
      assert.ok(deck(),'the sleeve stack is a Deck pile');assert.equal(r.watcher.getSnapshot().missingPiles?.includes('DECK'),false);
      await run(60);assert.ok(deck(),'the pile stays while the stack rests, without any detector outline');
      r.appearanceAt=()=>Array(288).fill(.25);r.cropAt=c=>c.blind?own:barePadded;await run(30);
      assert.equal(deck(),false,'a lifted stack clears the pile');
    }else assert.equal(deck(),false,'bare mat is never a pile');
    r.watcher.dispose();
  }
  // Hard cases. Each runs on a fresh rig; the mat is .25 (ring .2), the printed card-shaped zone crop `padded` looks like a sleeve edge, and nothing is ever boxed by the detector.
  const piles=(r:ReturnType<typeof fieldRig>)=>(r.watcher.getSnapshot().piles??[]).map(p=>p.zone);
  const rig=()=>{const r=fieldRig('sure',20,undefined,{width:160,height:90});r.outlines=[];r.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));return {r,run:async(n:number)=>{for(let i=0;i<n;i++){r.watcher.scanNow();await r.tick(300);}}};};
  {// A low-contrast stack (.36 against .25, inside the shift an appearance match absorbs) clears when lifted.
    const {r,run}=rig();r.appearanceAt=()=>Array(288).fill(.25);r.cropAt=c=>c.blind?own:barePadded;await run(8);
    r.appearanceAt=c=>Array(288).fill(inCell(c)?.36:.25);r.cropAt=c=>c.blind?own:inCell(c)?padded:barePadded;await run(30);assert.ok(piles(r).includes('DECK'),'a low-contrast stack is a pile');
    r.appearanceAt=()=>Array(288).fill(.25);r.cropAt=c=>c.blind?own:barePadded;await run(30);assert.equal(piles(r).includes('DECK'),false,'a lifted low-contrast stack clears the pile');r.watcher.dispose();
  }
  {// A stack there from the start teaches no empty-mat baseline: lifted over a printed card-shaped zone, the bare cell is not a pile.
    const {r,run}=rig();r.appearanceAt=c=>Array(288).fill(inCell(c)?.65:.25);r.cropAt=c=>c.blind?own:inCell(c)?padded:barePadded;await run(12);
    r.appearanceAt=()=>Array(288).fill(.25);r.cropAt=c=>c.blind?own:padded;await run(30);assert.equal(piles(r).length,0,'a lifted stack over a printed zone is no pile');r.watcher.dispose();
  }
  {// A printed zone filled unlike its ring teaches no baseline; a light change that scales the zone and its ring by one factor must not turn that zone into a pile.
    const {r,run}=rig();r.halo=Array(192).fill(.2);r.appearanceAt=()=>Array(288).fill(.45);r.cropAt=c=>c.blind?own:padded;await run(12);
    r.halo=Array(192).fill(.28);r.appearanceAt=()=>Array(288).fill(.63);await run(30);assert.equal(piles(r).length,0,'a light change on an empty printed zone is no pile');r.watcher.dispose();
  }
});
test('disappearance needs sustained clear absence and emits once, preserving id on occlusion',async()=>{
  const r=fieldRig();for(let i=0;i<6;i++)await r.tick();const id=r.watcher.getSnapshot().tracks[0].id;
  r.outlines=[];r.motion=.2;for(let i=0;i<10;i++)await r.tick();assert.equal(r.events.filter(e=>e.type==='removed').length,0);
  r.outlines=[card(.3,.3)];r.motion=0;await r.tick();assert.equal(r.watcher.getSnapshot().tracks[0].id,id);assert.equal(r.reads,1);
  r.outlines=[];await r.tick(100);await r.tick(100);assert.equal(r.events.filter(e=>e.type==='removed').length,0);
  for(let i=0;i<6;i++)await r.tick();assert.equal(r.events.filter(e=>e.type==='removed').length,1);r.watcher.dispose();
});

test('departure needs repeated clear mat samples, never motion, stationary hands or unknown mat pixels',async()=>{
  const r=fieldRig();for(let i=0;i<6;i++)await r.tick();r.outlines=[];
  await r.tick(100);await r.tick(100);assert.equal(r.events.filter(e=>e.type==='removed').length,0);
  await r.tick(100);assert.deepEqual(r.events.filter(e=>e.type==='removed').map(e=>e.reason),['empty']);r.watcher.dispose();
  // Owner rule: detector absence removes a card unless a hand (skin) covers the
  // spot, the spot still shows the card, it moves, or the CPU is busy. The mat
  // colour and its surround do not matter.
  for(const obstacle of ['stationary-hand','card-still-there','motion','cpu'] as const){
    const q=fieldRig();for(let i=0;i<6;i++)await q.tick();q.outlines=[];
    if(obstacle==='stationary-hand'){q.appearance=Array(12).fill(.7);q.touchedAt=()=>.3;}
    if(obstacle==='card-still-there')q.appearance=Array.from({length:12},(_,i)=>i%2?.6:.2);
    if(obstacle==='motion')q.motion=.2;
    if(obstacle==='cpu')q.busy=true;
    for(let i=0;i<24;i++)await q.tick(300);
    assert.equal(q.events.filter(e=>e.type==='removed').length,0,obstacle);q.watcher.dispose();
  }
});

test('a kept low-score outline over a spot that no longer shows the card does not hold it on the board',async()=>{
  // The detector's hysteresis keeps a weak box where a card sat; the card is gone, the pixels show the mat.
  for(const case_ of ['card-gone','card-still-there','card-other-look','hand-over-spot'] as const){
    const r=fieldRig();for(let i=0;i<6;i++)await r.tick();
    r.outlines=[{...card(.3,.3),confidence:.4,kept:true}];
    if(case_==='card-other-look')r.appearance=Array.from({length:12},(_,i)=>i%3?.9:.4);else if(case_!=='card-still-there')r.appearance=Array(12).fill(.2);
    if(case_==='hand-over-spot')r.touchedAt=()=>.3;
    for(let i=0;i<14;i++)await r.tick(300);
    assert.equal(r.events.filter(e=>e.type==='removed').length,case_==='card-gone'?1:0,case_);r.watcher.dispose();
  }
});

test('ambiguous skin-coloured print asks for presence; the comparison switch retains the old one-second print escape',async()=>{
  // Owner 2026-11-04: Man with the Mark seen clearly (front .81) stayed "cand · hid" under the first camera lock.
  for(const handRelease of [true,false]){
    const r=fieldRig('sure',20,undefined,undefined,{setGuards:{handRelease}});r.occludedAt=()=>true;r.touchedAt=()=>.3;
    for(let i=0;i<10;i++)await r.tick(100);
    assert.equal(r.events.filter(e=>e.type==='placed').length,handRelease?0:1);
    for(let i=0;i<110;i++)await r.tick(100);
    assert.equal(r.events.filter(e=>e.type==='prompt').length,handRelease?1:0);r.watcher.dispose();
  }
});

test('an unsure identity check (.68-.84) reads again and keeps the same card, never a candidate for ever',async()=>{
  // A new exposure changes the look of a placed card; its new embedding sits in the unsure band.
  const r=fieldRig('not sure');r.embedding=[1,0];for(let i=0;i<8;i++)await r.tick();
  const placed=r.events.find(e=>e.type==='placed')!,reads=r.reads;
  r.appearance=Array.from({length:12},(_,i)=>i%2?.9:.05);r.embedding=[.75,Math.sqrt(1-.75*.75)];
  for(let i=0;i<40;i++)await r.tick(200);
  const track=r.watcher.getSnapshot().tracks.find(t=>t.id===placed.track.id)!;
  assert.equal(track.state,'identified');assert.equal(track.cardId,'A');assert.ok(r.reads>reads+1,'fresh reads, not the held one');r.watcher.dispose();
});

test('blur baseline learns a darker exposure: at once on a camera lock event, or after 3 s of stable soft frames',async()=>{
  const r=fieldRig();r.frameSharpness=100;for(let i=0;i<5;i++)await r.tick(100);
  r.frameSharpness=20;await r.tick(100);assert.equal(r.watcher.getSnapshot().blur?.hold,true,'a sudden drop is blur');
  for(let i=0;i<36;i++)await r.tick(100);assert.equal(r.watcher.getSnapshot().blur?.hold,false,'stable soft frames are the new normal');
  r.frameSharpness=100;for(let i=0;i<5;i++)await r.tick(100);r.frameSharpness=20;await r.tick(100);assert.equal(r.watcher.getSnapshot().blur?.hold,true);
  r.watcher.resetBaselines();await r.tick(100);assert.equal(r.watcher.getSnapshot().blur?.hold,false,'a lock event learns again at once');r.watcher.dispose();
});

test('clear-mat evidence requires uniform surrounding pixels and rejects a stationary hand inside the old quad',async()=>{
  const {clearFieldBackground}=await import('./field-motion');
  assert.equal(typeof clearFieldBackground,'function');
  const mat=Array(96).fill([.15,.23,.18]).flat();
  assert.equal(clearFieldBackground(mat,mat),true);
  assert.equal(clearFieldBackground(Array(96).fill([.75,.55,.4]).flat(),mat),false);
  assert.equal(clearFieldBackground(mat,undefined),false);
  assert.equal(clearFieldBackground(mat,mat.map((v,i)=>i%4?v:.9)),false);
});
test('hidden and busy tabs do not infer or count time toward a stable placement',async()=>{
  const r=fieldRig();r.motion=.2;await r.tick();r.hidden=true;for(let i=0;i<10;i++)await r.tick();assert.equal(r.detects,1);
  r.hidden=false;r.busy=true;await r.tick();assert.equal(r.detects,1);r.busy=false;await r.tick();assert.equal(r.reads,0);r.motion=0;
  for(let i=0;i<5;i++)await r.tick();assert.equal(r.reads,1);r.watcher.dispose();
});
test('a new M5 monster that touches the GY top stays M5',async t=>{
  for(const position of ['attack','defense'] as const)await t.test(position,async()=>{
    const r=fieldRig(),gy=card(position==='attack'?.82:.848,.39,.10,.22);
    // In Defense Position the edge crosses into the GY cell, but its centre is still in M5.
    const monster=position==='attack'?card(.73,.39,.10,.22):card(.72,.43,.14,.14);
    r.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));
    r.decklist=['A','B'];
    r.identityAt=c=>zones.fieldCenter(c).x>.84?'A':'B';
    r.outlines=[gy];
    try{
      for(let i=0;i<15&&!r.events.some(e=>e.type==='placed'&&e.track.zone==='GY');i++)await r.tick(100);
      const top=r.events.find(e=>e.type==='placed'&&e.track.zone==='GY');
      assert.ok(top);
      r.known=[{id:top.track.id,zone:'GY',cardId:'A'}];
      r.outlines=[gy,monster];
      for(let i=0;i<20&&!r.events.some(e=>e.type==='placed'&&e.track.cardId==='B');i++)await r.tick(100);
      assert.deepEqual(r.events.filter(e=>e.type==='placed').map(e=>[e.track.cardId,e.track.zone,e.track.position]),[
        ['A','GY','attack'],['B','M5',position],
      ]);
      assert.equal(r.watcher.getSnapshot().fannedPiles?.includes('GY'),false);
    }finally{r.watcher.dispose();}
  });
});

test('field calibration maps perspective grid, side piles, EMZ and defense orientation',()=>{
  const calibration=zones.createFieldCalibration([{x:.1,y:.1},{x:.9,y:.15},{x:.85,y:.95},{x:.15,y:.9}]);
  assert.equal(zones.mapFieldZone(card(.44,.35,.04,.06),calibration).zone,'M3');
  assert.equal(zones.mapFieldZone(card(.44,.68,.04,.06),calibration).zone,'S3');
  assert.equal(zones.mapFieldZone(card(.93,.35,.04,.06)).zone,'GY');
  assert.equal(zones.mapFieldZone(card(.93,.7,.04,.06)).zone,'DECK');
  assert.equal(zones.mapFieldZone(card(.03,.7,.04,.06)).zone,'EXTRA');
  assert.equal(zones.mapFieldZone(card(.35,.05,.04,.06)).zone,'EMZ1');
  assert.equal(zones.fieldOrientation(card(.3,.3,.3,.12),1920,1080),'defense');
  assert.throws(()=>zones.createFieldCalibration([{x:0,y:0},{x:0,y:0}]),/calibration/i);
});

test('moving, turning and resizing the grid keep every zone on its cell at any angle and side, and the corner order stays the mat\'s',()=>{
  const base=[{x:.2,y:.2},{x:.8,y:.2},{x:.8,y:.8},{x:.2,y:.8}],aspect=16/9,orientation={playerSide:'right' as const,mirrored:true};
  const original=zones.createFieldCalibration(base,orientation),near=(a:number,b:number,eps=1e-6)=>Math.abs(a-b)<eps;
  const mat=(zone:string)=>{const cell=zones.fieldZoneCells().find(c=>c.zone===zone)!;return {x:cell.x+cell.w/2,y:cell.y+cell.h/2};};
  const shows=(cal:ReturnType<typeof zones.createFieldCalibration>,at:(zone:string)=>{x:number;y:number})=>{
    for(const zone of ['M1','S5','DECK','GY','EXTRA']){const p=at(zone);assert.equal(zones.mapFieldZone(card(p.x-.01,p.y-.01,.02,.02),cal).zone,zone);}
  };
  // A quarter turn, a half turn, three quarters and odd angles: where each zone lands is worked out by hand (turn in pixels about the centre, then the size the fit left).
  for(const degrees of [0,90,180,270,37,-100]){
    const out=zones.turnFieldQuad(base,degrees,aspect)!,k=1/out.restore,rad=degrees*Math.PI/180;
    shows(zones.createFieldCalibration(out.corners,orientation),zone=>{
      const p=zones.fieldMatPoint(mat(zone),original),x=(p.x-.5)*aspect,y=p.y-.5;
      return {x:.5+k*(x*Math.cos(rad)-y*Math.sin(rad))/aspect,y:.5+k*(x*Math.sin(rad)+y*Math.cos(rad))};
    });
    assert.ok(near(zones.fieldQuadTurn(out.corners,aspect),(degrees+360)%360,1e-4));
    assert.ok(out.corners.every(c=>c.x>=0&&c.x<=1&&c.y>=0&&c.y<=1));
  }
  // The grid is wider than the picture is tall, so a quarter turn makes it smaller; turning back returns the size.
  const quarter=zones.turnFieldQuad(base,90,aspect)!,back=zones.turnFieldQuad(quarter.corners,-90,aspect,quarter.restore)!;
  assert.ok(quarter.restore>1&&back.restore===1&&back.corners.every((c,i)=>near(c.x,base[i].x,1e-9)&&near(c.y,base[i].y,1e-9)));
  // Card shapes are measured with width and height swapped when the mat runs sideways: side left/right XOR a 90/270 turn.
  const sideways=(side:'bottom'|'right',degrees:number)=>zones.fieldQuarterTurn(zones.createFieldCalibration(zones.turnFieldQuad(base,degrees,aspect)!.corners,{playerSide:side,mirrored:false}),aspect);
  assert.deepEqual([sideways('bottom',0),sideways('bottom',90),sideways('right',0),sideways('right',90),sideways('bottom',180),sideways('bottom',270)],[false,true,true,false,false,true]);
  // Move: exact, and it stops at the picture's edge.
  const moved=zones.moveFieldQuad(base,.03,-.02)!;
  assert.ok(moved.every((c,i)=>near(c.x,base[i].x+.03)&&near(c.y,base[i].y-.02)));
  assert.ok(near(Math.max(...zones.moveFieldQuad(base,1,0)!.map(c=>c.x)),1));
  // A corner handle: the opposite corner stays put and the dragged corner follows the pointer; Shift keeps the proportions.
  const corner=zones.resizeFieldQuad(base,{x:1,y:1},{x:.9,y:.85})!;
  assert.ok(near(corner[0].x,.2)&&near(corner[0].y,.2)&&near(corner[2].x,.9)&&near(corner[2].y,.85));
  const kept=zones.resizeFieldQuad(base,{x:1,y:1},{x:.9,y:.85},true)!;
  assert.ok(near((kept[2].x-kept[0].x)/(kept[2].y-kept[0].y),(base[2].x-base[0].x)/(base[2].y-base[0].y)));
  // An edge handle changes one side only.
  const edge=zones.resizeFieldQuad(base,{x:.5,y:0},{x:.4,y:.1})!;
  assert.ok(near(edge[0].y,.1)&&near(edge[1].y,.1)&&near(edge[0].x,.2)&&near(edge[2].x,.8)&&near(edge[2].y,.8)&&near(edge[3].y,.8));
  // Dragging past the picture stops at its edge, and a pinch grows the grid in place.
  assert.ok(zones.resizeFieldQuad(base,{x:1,y:1},{x:3,y:3})!.every(c=>c.x<=1&&c.y<=1));
  const grown=zones.pinchFieldQuad(base,1.2,0,aspect)!;
  assert.ok(grown[2].x-grown[0].x>base[2].x-base[0].x&&near(grown[0].x+grown[2].x,1)&&near(grown[0].y+grown[2].y,1));
});


test('both calibrated EMZ sit above M2/M4 only in Advanced and Domain',()=>{
  const calibration=zones.createFieldCalibration([{x:.1,y:.1},{x:.9,y:.9}]);
  for(const format of ['normal','domain','genesys','genesys-domain'] as const) {
    for(const [x,expected] of [[.37,'EMZ1'],[.63,'EMZ2']] as const) {
      const onMat=card(.1+x*.8-.012,.168,.024,.024);
      const zone=zones.mapFieldZone(onMat,calibration,[],format).zone;
      assert.equal(zone,format.startsWith('genesys')?(x<.5?'M2':'M4'):expected);
    }
  }
  assert.deepEqual(zones.fieldZoneLocation('EMZ1'),{zone:'extra-monster',slot:1});
  assert.deepEqual(zones.fieldZoneLocation('EMZ2'),{zone:'extra-monster',slot:2});
});
test('EMZ outlines do not shift uncalibrated main-row ordering',()=>{
  const main=[card(.25,.5,.04,.06),card(.65,.5,.04,.06)],extra=[card(.35,.05,.04,.06),card(.61,.05,.04,.06)];
  assert.equal(zones.mapFieldZone(main[1],undefined,main).zone,'M4');
  assert.equal(zones.mapFieldZone(main[1],undefined,[...main,...extra]).zone,'M4');
});

test('a large move through a brief hand occlusion keeps the physical id without another read',async()=>{
  const r=fieldRig();r.outlines=[card(.2,.3)];for(let i=0;i<6;i++)await r.tick();const id=r.watcher.getSnapshot().tracks[0].id;r.watcher.confirm(id,'A');
  r.outlines=[];r.motion=.2;await r.tick();await r.tick();r.motion=0;r.outlines=[card(.65,.3)];for(let i=0;i<6;i++)await r.tick();
  assert.equal(r.watcher.getSnapshot().tracks.length,1);assert.equal(r.watcher.getSnapshot().tracks[0].id,id);assert.equal(r.reads,1);r.watcher.dispose();
});
test('known instances emit moves and recalibration remaps settled cards',async()=>{
  // Card-sized for the mat calibrated below: a quad wider than a mat column maps as a card held above the mat.
  let at=0,outlines=[card(.3,.3,.06,.1)];const events:field.FieldEvent[]=[];
  const watcher=field.createFieldWatcher({profile:yugioh,recognizer:{detectCards:async()=>outlines,recognize:async()=>{throw new Error('known must not reread');}},buffer:{sample:async()=>({frame:frame as ImageData,at})},getKnownCards:()=>[{id:'known',card:card(.3,.3,.06,.1),zone:'M2',cardId:'A'}],now:()=>at,hidden:()=>false,analyze:()=>({crop:fieldCrop,motion:()=>0,sharpness:()=>20,appearance:()=>Array(12).fill(.2)}),clone:async f=>f});
  watcher.subscribe(e=>{if(e.type!=='reading')events.push(e);});for(let i=0;i<6;i++){at+=333;await watcher.tick();}
  outlines=[card(.4,.3,.06,.1)];for(let i=0;i<6;i++){at+=333;await watcher.tick();}assert.ok(events.some(e=>e.type==='moved'));
  watcher.setCalibration(zones.createFieldCalibration([{x:.45,y:.1},{x:.95,y:.95}]));for(let i=0;i<6;i++){at+=333;await watcher.tick();}
  assert.equal(watcher.getSnapshot().tracks[0].zone,'FIELD');assert.ok(events.some(e=>e.type==='moved'&&e.track.zone==='FIELD'));watcher.dispose();
});
test('the adaptive CPU guard permits slow samples to settle instead of resetting forever',async()=>{
  let at=0,reads=0;
  const watcher=field.createFieldWatcher({profile:yugioh,recognizer:{detectCards:async()=>{at+=250;return [card(.3,.3)];},recognize:async()=>{reads++;return sureResult();}},buffer:{sample:async()=>({frame:frame as ImageData,at})},now:()=>at,hidden:()=>false,analyze:()=>({crop:fieldCrop,appearance:()=>Array(12).fill(.2),motion:()=>0,sharpness:()=>20}),clone:async f=>f});
  for(let i=0;i<8;i++){at+=watcher.getSnapshot().metrics.intervalMs;await watcher.tick();}assert.equal(reads,1);watcher.dispose();
});
test('verified reappearance moves only inside the recent physical move window',async()=>{
  const r=fieldRig();for(let i=0;i<6;i++)await r.tick();const old=r.watcher.getSnapshot().tracks[0].id;r.watcher.confirm(old,'A');
  r.outlines=[];for(let i=0;i<6;i++)await r.tick(100);
  assert.equal(r.events.filter(e=>e.type==='removed').length,1);r.outlines=[card(.65,.3)];for(let i=0;i<6;i++)await r.tick(100);
  assert.ok(r.events.some(e=>e.type==='moved'&&e.track.id===old));assert.equal(r.reads,1);
  r.outlines=[];for(let i=0;i<10;i++)await r.tick();
  r.outlines=[card(.3,.3)];for(let i=0;i<6;i++)await r.tick();
  assert.equal(r.events.filter(e=>e.type==='placed').length,2,'a later identical card is a new copy');
  assert.notEqual(r.events.filter(e=>e.type==='placed').at(-1)?.track.id,old);
  r.watcher.dispose();
});

test('a face-down return cannot resurrect a departed identity from the pile',async()=>{
  const r=fieldRig();for(let i=0;i<6;i++)await r.tick();const old=r.watcher.getSnapshot().tracks[0].id;
  r.outlines=[];for(let i=0;i<10;i++)await r.tick();assert.equal(r.events.filter(e=>e.type==='removed').length,1);
  r.outlines=[{...card(.3,.3),kind:'face-down'}];r.appearance=Array(12).fill(.8);for(let i=0;i<6;i++)await r.tick();
  assert.equal(r.events.some(e=>e.type==='moved'&&e.track.id===old),false);assert.equal(r.watcher.getSnapshot().tracks.find(t=>t.id===old)?.removed,true);r.watcher.dispose();
});

test('departed tombstones are bounded and never exhaust live tracking capacity',async()=>{
  const r=fieldRig('sure',2);
  for(let n=0;n<5;n++){
    const fingerprint=Array(24).fill(.1);fingerprint[0]=.95;fingerprint[3*(n+1)+1]=.95;fingerprint[3*(n+1)+2]=.8;
    r.appearance=fingerprint;r.outlines=[card(.3,.3)];for(let i=0;i<6;i++)await r.tick();
    assert.equal(r.events.filter(e=>e.type==='placed').length,n+1);
    r.appearance=Array(12).fill(.2);r.outlines=[];for(let i=0;i<10;i++)await r.tick();
    assert.equal(r.events.filter(e=>e.type==='removed').length,n+1);assert.ok(r.watcher.getSnapshot().tracks.length<=4);
  }
  r.watcher.dispose();
});

test('a hidden tab cannot retain a departed identity beyond its return window',async()=>{
  const r=fieldRig();for(let i=0;i<6;i++)await r.tick();const old=r.watcher.getSnapshot().tracks[0].id;
  r.outlines=[];for(let i=0;i<10;i++)await r.tick();r.hidden=true;await r.tick(31000);
  r.hidden=false;r.outlines=[card(.3,.3)];for(let i=0;i<6;i++)await r.tick();
  assert.equal(r.watcher.getSnapshot().tracks.some(t=>t.id===old),false);r.watcher.dispose();
});

test('absence verification backs off when slow detections cannot accumulate continuous evidence',async()=>{
  let at=0,outlines=[card(.3,.3)];const events:field.FieldEvent[]=[];
  const watcher=field.createFieldWatcher({profile:yugioh,recognizer:{detectCards:async()=>{at+=1100;return outlines;},recognize:async()=>sureResult()},buffer:{sample:async()=>({frame:frame as ImageData,at})},getKnownCards:()=>[{id:'slow',zone:'M2',cardId:'A'}],now:()=>at,hidden:()=>false,analyze:()=>({crop:fieldCrop,motion:()=>0,sharpness:()=>20,appearance:()=>Array(12).fill(.2),halo:()=>Array(192).fill(.2)}),clone:async f=>f});
  watcher.subscribe(e=>{if(e.type!=='reading')events.push(e);});for(let i=0;i<6;i++){at+=watcher.getSnapshot().metrics.intervalMs;await watcher.tick();}
  outlines=[];for(let i=0;i<20;i++){at+=watcher.getSnapshot().metrics.intervalMs;await watcher.tick();}
  assert.equal(events.some(e=>e.type==='removed'),false);assert.ok(watcher.getSnapshot().metrics.intervalMs>200);watcher.dispose();
});

test('stopping a watcher during inference discards its late placement result',async()=>{
  let at=0,resolve!:(result:RecognitionResult)=>void;const delayed=new Promise<RecognitionResult>(done=>{resolve=done;}),events:field.FieldEvent[]=[];
  const watcher=field.createFieldWatcher({profile:yugioh,recognizer:{detectCards:async()=>[card(.3,.3)],recognize:()=>delayed},buffer:{sample:async()=>({frame:frame as ImageData,at})},now:()=>at,hidden:()=>false,analyze:()=>({crop:fieldCrop,appearance:()=>Array(12).fill(.2),motion:()=>0,sharpness:()=>20}),clone:async f=>f});watcher.subscribe(e=>{if(e.type!=='reading')events.push(e);});
  for(let i=0;i<3;i++){at+=250;await watcher.tick();}await new Promise(r=>setImmediate(r));watcher.dispose();resolve(sureResult());await new Promise(r=>setImmediate(r));assert.equal(events.length,0);
});

test('a new card gets a short sampling burst even while placement motion is clearing',async()=>{
  const r=fieldRig();r.motion=.2;await r.tick(250);
  assert.equal(r.watcher.getSnapshot().metrics.intervalMs,100);assert.equal(r.reads,0);
  r.motion=0;for(let i=0;i<7;i++)await r.tick(250);assert.equal(r.events.filter(e=>e.type==='placed').length,1);r.watcher.dispose();
});
test('tracking continues during a slow read and motion invalidates the late identity',async()=>{
 for(const split of [false,true]){
  let at=0,sampled=0,detects=0,motion=0,resolve!:(r:RecognitionResult)=>void;
  const pending=new Promise<RecognitionResult>(done=>{resolve=done;}),events:field.FieldEvent[]=[];
  const watcher=field.createFieldWatcher({profile:yugioh,recognizer:{separateDetector:split,detectCards:async()=>{detects++;return [card(.3,.3)];},recognize:()=>pending},buffer:{sample:async()=>{sampled++;return {frame:frame as ImageData,at};}},now:()=>at,hidden:()=>false,analyze:()=>({crop:fieldCrop,appearance:()=>Array(12).fill(.2),motion:()=>motion,sharpness:()=>20}),clone:async f=>f});watcher.subscribe(e=>{if(e.type!=='reading')events.push(e);});
  for(let i=0;i<3;i++){at+=250;await watcher.tick();}
  motion=.3;at+=250;await watcher.tick();assert.equal(sampled,4);if(split)assert.ok(detects>1,'a separate detector worker keeps detecting during a read');else assert.equal(detects,1);
  resolve(sureResult());await new Promise(done=>setImmediate(done));motion=0;at+=250;await watcher.tick();
  assert.equal(events.length,0);assert.equal(watcher.getSnapshot().tracks[0].state,'candidate');watcher.dispose();
 }
});
test('dismissal while the sharpest-frame clone is pending cannot start a stale read',async()=>{
  let at=0,clones=0,reads=0,unblock!:(value:ImageData)=>void;
  const events:field.FieldEvent[]=[],cloning=new Promise<ImageData>(done=>{unblock=done;});
  const watcher=field.createFieldWatcher({profile:yugioh,recognizer:{detectCards:async()=>[card(.3,.3)],recognize:async()=>{reads++;return sureResult();}},buffer:{sample:async()=>({frame:frame as ImageData,at})},now:()=>at,hidden:()=>false,analyze:()=>({crop:fieldCrop,appearance:()=>Array(12).fill(.2),motion:()=>0,sharpness:()=>20}),clone:async f=>++clones===2?cloning:f});watcher.subscribe(e=>{if(e.type!=='reading')events.push(e);});
  at=250;const pending=watcher.tick();await new Promise(done=>setImmediate(done));
  watcher.dismiss(watcher.getSnapshot().tracks[0].id);unblock(frame as ImageData);await pending;
  for(let i=0;i<4;i++){at+=250;await watcher.tick();}
  assert.equal(reads,0);assert.equal(events.length,0);assert.equal(watcher.getSnapshot().tracks[0].state,'dismissed');watcher.dispose();
});
test('the confirming detector frame must still match the read appearance after inference completes',async()=>{
  let at=0,appearance=Array(12).fill(.2),resolve!:(value:RecognitionResult)=>void;
  const pending=new Promise<RecognitionResult>(done=>{resolve=done;}),events:field.FieldEvent[]=[];
  const watcher=field.createFieldWatcher({profile:yugioh,recognizer:{detectCards:async()=>[card(.3,.3)],recognize:()=>pending},buffer:{sample:async()=>({frame:frame as ImageData,at})},now:()=>at,hidden:()=>false,analyze:()=>({crop:fieldCrop,motion:()=>0,sharpness:()=>20,appearance:()=>appearance}),clone:async f=>f});watcher.subscribe(e=>{if(e.type!=='reading')events.push(e);});
  for(let i=0;i<3;i++){at+=250;await watcher.tick();}resolve(sureResult());await new Promise(done=>setImmediate(done));
  appearance=Array(12).fill(.8);at+=250;await watcher.tick();assert.equal(events.length,0);assert.equal(watcher.getSnapshot().tracks[0].state,'candidate');watcher.dispose();
});

test('a different card after disappearance is recognized as a new physical instance',async()=>{
  const r=fieldRig();r.outlines=[card(.2,.3)];for(let i=0;i<6;i++)await r.tick();const id=r.watcher.getSnapshot().tracks[0].id;
  r.outlines=[];await r.tick();r.appearance=Array(12).fill(.8);r.outlines=[card(.65,.3)];for(let i=0;i<6;i++)await r.tick();
  assert.equal(r.reads,2);assert.ok(r.events.some(e=>e.type==='placed'&&e.track.id!==id));r.watcher.dispose();
});
test('a face-down twin flipped while paused is reconciled and read under its existing id',async()=>{
  let at=0,reads=0;const events:field.FieldEvent[]=[];
  const watcher=field.createFieldWatcher({profile:yugioh,recognizer:{detectCards:async()=>[card(.3,.3)],recognize:async()=>{reads++;return sureResult();}},buffer:{sample:async()=>({frame:frame as ImageData,at})},getKnownCards:()=>[{id:'set-card',card:card(.3,.3),zone:'M2',faceDown:true,position:'defense'}],now:()=>at,hidden:()=>false,analyze:()=>({crop:fieldCrop,appearance:()=>Array(12).fill(.2),motion:()=>0,sharpness:()=>20}),clone:async f=>f});
  watcher.subscribe(e=>{if(e.type!=='reading')events.push(e);});for(let i=0;i<6;i++){at+=333;await watcher.tick();}
  assert.equal(reads,1);assert.ok(events.some(e=>e.type==='placed'&&!e.track.faceDown));assert.ok(events.some(e=>e.type==='placed'&&e.track.position==='attack'));assert.equal(watcher.getSnapshot().tracks[0].id,'set-card');watcher.dispose();
});
test('dismissing a false removal preserves identified tracking and future moves',async()=>{
  const r=fieldRig();for(let i=0;i<6;i++)await r.tick();const id=r.watcher.getSnapshot().tracks[0].id;r.outlines=[];for(let i=0;i<9;i++)await r.tick();r.watcher.dismiss(id);
  assert.equal(r.watcher.getSnapshot().tracks[0].state,'identified');r.outlines=[card(.3,.3)];for(let i=0;i<6;i++)await r.tick();r.outlines=[card(.4,.3)];for(let i=0;i<6;i++)await r.tick();assert.ok(r.events.some(e=>e.type==='moved'));r.watcher.dispose();
});

test('normal native-buffer timestamp jitter never splits a known physical track',async()=>{
  let at=0,reads=0;const watcher=field.createFieldWatcher({profile:yugioh,recognizer:{detectCards:async()=>[card(.3,.3)],recognize:async()=>{reads++;return sureResult();}},buffer:{sample:async()=>({frame:frame as ImageData,at})},getKnownCards:()=>[{id:'known-jitter',zone:'M2',cardId:'A'}],now:()=>at,hidden:()=>false,analyze:()=>({crop:fieldCrop,motion:()=>0,sharpness:()=>20,appearance:()=>Array(12).fill(.2)}),clone:async f=>f});
  for(const time of [200,400,800,1000,1200,1600,1800,2000,2400]){at=time;await watcher.tick();}
  assert.equal(reads,1);assert.equal(watcher.getSnapshot().tracks.length,1);assert.equal(watcher.getSnapshot().tracks[0].id,'known-jitter');watcher.dispose();
});

test('a quad-backed unknown twin keeps its ref and settles a best match without a registered deck',async()=>{
  let at=0,reads=0;const watcher=field.createFieldWatcher({profile:yugioh,recognizer:{detectCards:async()=>[card(.3,.3)],recognize:async()=>{reads++;return sureResult();}},buffer:{sample:async()=>({frame:frame as ImageData,at})},getKnownCards:()=>[{id:'unknown-public',card:card(.3,.3),zone:'M2',faceDown:false}],now:()=>at,hidden:()=>false,analyze:()=>({crop:fieldCrop,appearance:()=>Array(12).fill(.2),motion:()=>0,sharpness:()=>20}),clone:async f=>f});
  for(let i=0;i<6;i++){at+=333;await watcher.tick();}assert.equal(reads,1);assert.equal(watcher.getSnapshot().tracks[0].id,'unknown-public');assert.equal(watcher.getSnapshot().tracks[0].state,'identified');watcher.dispose();
});

test('one missed sample before a known card settles cannot create another instance',async()=>{
  let at=0,reads=0,outlines=[card(.3,.3)];const watcher=field.createFieldWatcher({profile:yugioh,recognizer:{detectCards:async()=>outlines,recognize:async()=>{reads++;return sureResult();}},buffer:{sample:async()=>({frame:frame as ImageData,at})},getKnownCards:()=>[{id:'known-early-miss',zone:'M2',cardId:'A'}],now:()=>at,hidden:()=>false,analyze:()=>({crop:fieldCrop,motion:()=>0,sharpness:()=>20,appearance:()=>Array(12).fill(.2)}),clone:async f=>f});
  at=333;await watcher.tick();outlines=[];at=666;await watcher.tick();outlines=[card(.3,.3)];for(let i=0;i<6;i++){at+=333;await watcher.tick();}
  assert.equal(reads,1);assert.equal(watcher.getSnapshot().tracks.length,1);assert.equal(watcher.getSnapshot().tracks[0].id,'known-early-miss');watcher.dispose();
});

test('tracked click geometry is visible only while the detector sees the card',async()=>{
  const r=fieldRig();for(let i=0;i<6;i++)await r.tick();r.watcher.confirm(r.watcher.getSnapshot().tracks[0].id,'A');
  assert.equal(r.watcher.getSnapshot().tracks[0].visible,true);
  const outline=r.watcher.getSnapshot().tracks[0].card;r.outlines=[];await r.tick();
  assert.equal(r.watcher.getSnapshot().tracks[0].visible,false);
  r.outlines=[outline];await r.tick();for(let i=0;i<3;i++)await r.tick(100);assert.equal(r.watcher.getSnapshot().tracks[0].visible,true);
  r.watcher.stop();assert.equal(r.watcher.getSnapshot().tracks[0].visible,false);r.watcher.dispose();
});

test('busy tracking refreshes known geometry from pixels without inference and invalidates changed cards',async()=>{
  const r=fieldRig();for(let i=0;i<6;i++)await r.tick();r.watcher.confirm(r.watcher.getSnapshot().tracks[0].id,'A');
  const detects=r.detects,reads=r.reads;r.busy=true;
  for(let i=0;i<6;i++){await r.tick(750);assert.equal(r.watcher.getSnapshot().tracks[0].visible,true);}
  assert.equal(r.detects,detects);assert.equal(r.reads,reads);
  r.motion=.2;await r.tick(750);assert.equal(r.watcher.getSnapshot().tracks[0].visible,false);
  r.motion=0;await r.tick(750);assert.equal(r.watcher.getSnapshot().tracks[0].visible,false,'pixels cannot restore an invalidated outline');
  r.busy=false;await r.tick();assert.equal(r.watcher.getSnapshot().tracks[0].visible,true);
  r.busy=true;r.appearance=Array(12).fill(.8);await r.tick(750);assert.equal(r.watcher.getSnapshot().tracks[0].visible,false,'stationary replacements are invalidated');
  const oldRef=r.watcher.getSnapshot().tracks[0].id;r.busy=false;await r.tick();
  for(let i=0;i<6;i++)await r.tick();
  // Owner 2026-11-03: different pixels on the same spot are a new card on top. The acknowledged ref keeps its identity, hidden under it.
  // The new outline reads as the same card A (light change): it merges back. The acknowledged ref keeps its identity, no new ref.
  const old=r.watcher.getSnapshot().tracks.find(t=>t.id===oldRef);assert.equal(old?.cardId,'A','an acknowledged ref is not renamed by replacement pixels');assert.equal(old?.under,undefined);
  assert.equal(r.watcher.getSnapshot().tracks.filter(t=>!t.removed).length,1,'no second card');assert.equal(r.events.filter(e=>e.type==='placed').length,1);r.watcher.dispose();
});

test('pixel refreshes between slow detector samples preserve same-ref movement settlement',async()=>{
  let at=0,outlines=[card(.3,.3,.08,.12)];const events:field.FieldEvent[]=[];
  const watcher=field.createFieldWatcher({profile:yugioh,cpuBudget:.05,recognizer:{detectCards:async()=>{at+=100;return outlines;},recognize:async()=>sureResult()},buffer:{sample:async()=>({frame:frame as ImageData,at})},getKnownCards:()=>[{id:'known',zone:'M2',cardId:'A'}],now:()=>at,hidden:()=>false,analyze:()=>({crop:fieldCrop,motion:()=>0,sharpness:()=>20,appearance:()=>Array(12).fill(.2),halo:()=>Array(192).fill(.2)}),clone:async f=>f});
  watcher.subscribe(e=>{if(e.type!=='reading')events.push(e);});for(let i=0;i<6;i++){at+=750;await watcher.tick();}
  outlines=[card(.45,.3,.08,.12)];for(let i=0;i<20;i++){at+=750;await watcher.tick();}
  assert.ok(watcher.getSnapshot().metrics.intervalMs>750);
  assert.equal(events.filter(e=>e.type==='moved'&&e.track.id==='known'&&e.track.zone==='M3').length,1);watcher.dispose();
});


test('an unacknowledged same-position swap hides old identity before settling a fresh best match',async()=>{
  const r=fieldRig();for(let i=0;i<7;i++)await r.tick();const before=r.reads,placed=r.events.filter(e=>e.type==='placed').length;
  r.motion=.2;await r.tick();r.motion=0;r.appearance=Array(12).fill(.8);r.identity='B';await r.tick();
  assert.equal(r.watcher.getSnapshot().tracks[0].visible,false);assert.equal(r.watcher.getSnapshot().tracks[0].visible,false);
  for(let i=0;i<7;i++)await r.tick();assert.equal(r.reads,before+1);assert.equal(r.events.filter(e=>e.type==='placed').length,placed+1);
  assert.equal(r.events.at(-1)?.type,'placed');assert.equal(r.events.at(-1)?.track.cardId,'B');assert.equal(r.events.at(-1)?.track.bestMatch,true);r.watcher.dispose();
});
test('review B: different pixels in the next column cannot inherit a departing identity without a missed sample',async()=>{
  const r=fieldRig();for(let i=0;i<7;i++)await r.tick();const old=r.watcher.getSnapshot().tracks[0].id;
  r.outlines=[card(.428,.3)];r.appearance=Array(12).fill(.8);r.identity='B';await r.tick();
  assert.equal(r.watcher.getSnapshot().tracks.find(t=>t.id===old)?.visible,false);assert.equal(r.watcher.getSnapshot().tracks.length,2);
  for(let i=0;i<7;i++)await r.tick();assert.equal(r.events.some(e=>e.type==='moved'&&e.track.id===old),false);r.watcher.dispose();
});
test('round 2 NB1 A4/A5: light-tick replacements keep one same-spot track and ref',async()=>{
 for(const handFirst of [false,true]){
  const r=fieldRig();for(let i=0;i<8;i++)await r.tick();const id=r.watcher.getSnapshot().tracks[0].id,before=r.reads,detects=r.detects;
  r.busy=true;if(handFirst){r.motion=.2;await r.tick(750);r.motion=0;}
  r.appearance=Array(12).fill(.8);r.identity='B';await r.tick(750);assert.equal(r.detects,detects);assert.equal(r.watcher.getSnapshot().tracks[0].visible,false);
  r.busy=false;for(let i=0;i<8;i++)await r.tick();const prompt=r.events.at(-1)!;
  assert.equal(prompt.type,'placed');assert.equal(prompt.track.bestMatch,true);assert.equal(prompt.track.id,id);assert.equal(r.watcher.getSnapshot().tracks.length,1);assert.equal(r.reads,before+1);
  r.watcher.confirm(id,'B');assert.equal(r.watcher.getSnapshot().tracks[0].cardId,'B');assert.equal(r.watcher.getSnapshot().tracks[0].visible,true);r.watcher.dispose();
 }
});
test('single clean placement overlaps one upright read with fresh face evidence',async()=>{
 for(const deck of [['A'],[]]){
  const r=fieldRig();r.decklist=deck;await r.tick(100);assert.equal(r.reads,1);assert.equal(r.events.length,0);
  await r.tick(100);assert.equal(r.events.filter(e=>e.type==='placed').length,1);assert.equal(r.inputs[0].opts.preferUpright,true);assert.ok(r.events[0].latencyMs!<=200);assert.equal(r.events[0].track.bestMatch,deck.length===0);
  for(let i=0;i<12;i++)await r.tick(100);assert.equal(r.reads,1);r.watcher.dispose();
 }
});

test('private deck outlines never place identities and public pile reads stay single-shot',async()=>{
  for(const [x,y] of [[.87,.32],[.87,.03],[.87,.7],[.03,.7]])for(const faceDown of [true,false]){
    const r=fieldRig(),outline:DetectedQuad={...card(x,y,.05,.07),kind:faceDown?'face-down':'face-up'};
    r.outlines=[outline];for(let i=0;i<7;i++)await r.tick();
    const zone=zones.mapFieldZone(outline).zone,placed=r.events.filter(e=>e.type==='placed');
    if(zone==='DECK'||zone==='EXTRA'){
      assert.equal(r.reads,0,`${zone} should stay private`);
      assert.equal(placed.length,0,`${x}/${y}/${faceDown}`);
    }
    else assert.ok(placed.length<=1);
    r.watcher.dispose();
  }
});
test('review S2: a five-card fan and three new separate outlines cannot auto-place',async()=>{
  for(const spacing of [.035,.14]){const r=fieldRig();r.outlines=Array.from({length:5},(_,i)=>card(.2+i*spacing,.3,.08,.12));for(let i=0;i<20;i++)await r.tick();assert.equal(r.events.some(e=>e.type==='placed'),false);assert.ok(r.events.filter(e=>e.type==='prompt').length<=1);r.watcher.dispose();}
});
test('review F: uncalibrated M2/M4 columns stay absolute when other cards appear',()=>{
  const pair=[card(.34,.5,.04,.06),card(.6,.5,.04,.06)];assert.equal(zones.mapFieldZone(pair[0],undefined,pair).zone,'M2');assert.equal(zones.mapFieldZone(pair[1],undefined,pair).zone,'M4');
});

test('review E: a removed monster reappearing on GY moves its original ref, never places another',async()=>{
 const r=fieldRig();for(let i=0;i<7;i++)await r.tick();const {id,zone}=r.watcher.getSnapshot().tracks[0];r.watcher.confirm(id,'A');r.known=[{id,zone,cardId:'A'}];r.outlines=[];for(let i=0;i<6;i++)await r.tick(100);
 r.outlines=[card(.84,.3)];for(let i=0;i<7;i++)await r.tick();assert.equal(r.events.filter(e=>e.type==='placed').length,1);assert.equal(r.events.filter(e=>e.type==='moved'&&e.track.id===id&&e.track.zone==='GY').length,1);r.watcher.dispose();
});
test('review S3: forgetting a placement suppresses auto reapply for the same physical evidence',async()=>{
 const r=fieldRig();for(let i=0;i<7;i++)await r.tick();r.watcher.forget(r.watcher.getSnapshot().tracks[0].id);for(let i=0;i<7;i++)await r.tick();assert.equal(r.events.filter(e=>e.type==='placed').length,1);assert.deepEqual(r.watcher.getSnapshot().tracks,[]);r.watcher.dispose();
});

test('a different face revealed after a flip never restores the hidden old identity',async()=>{
 const r=fieldRig();for(let i=0;i<7;i++)await r.tick();r.outlines=[{...card(.3,.3),kind:'face-down'}];r.appearance=Array(12).fill(.8);for(let i=0;i<7;i++)await r.tick();
 r.identity='B';r.outlines=[card(.3,.3)];await r.tick();assert.equal(r.watcher.getSnapshot().tracks[0].visible,false);assert.equal(r.watcher.getSnapshot().tracks[0].visible,false);for(let i=0;i<7;i++)await r.tick();assert.equal(r.events.at(-1)?.type,'placed');assert.equal(r.events.at(-1)?.track.cardId,'B');r.watcher.dispose();
});
test('calibrated candidate centres outside the mat are rejected',async()=>{
 for(const corner of [{x:.4,y:.4},{x:.4,y:.2}]){const r=fieldRig();r.outlines=[card(.3,.3,.06,.1)];r.watcher.setCalibration(zones.createFieldCalibration([corner,{x:.95,y:.95}]));for(let i=0;i<10;i++)await r.tick();assert.equal(r.reads,0);assert.equal(r.events.length,0);r.watcher.dispose();}
});

test('Undo suppression belongs to physical appearance, not every later card in the same column',async()=>{
 const r=fieldRig();for(let i=0;i<8;i++)await r.tick();r.watcher.forget(r.watcher.getSnapshot().tracks[0].id);r.appearance=Array(12).fill(.8);for(let i=0;i<8;i++)await r.tick();assert.equal(r.events.filter(e=>e.type==='placed').length,2);r.watcher.dispose();
});

test('pending zone-only bindings reserve known refs before concurrent reads finish',async()=>{
 const r=fieldRig();r.known=[{id:'known-A',zone:'M2',cardId:'A'}];r.outlines=[card(.31,.3,.03,.06),card(.36,.3,.03,.06)];for(let i=0;i<14;i++)await r.tick();const ids=r.watcher.getSnapshot().tracks.map(t=>t.id);assert.equal(ids.filter(id=>id==='known-A').length,1);assert.equal(new Set(ids).size,ids.length);r.watcher.dispose();
});
test('held cards much larger than settled cards stay outside the twin',async()=>{
 const r=fieldRig();r.outlines=[card(.2,.3,.06,.1)];for(let i=0;i<8;i++)await r.tick();r.outlines=[card(.2,.3,.06,.1),card(.5,.25,.2,.3)];for(let i=0;i<8;i++)await r.tick();assert.equal(r.events.filter(e=>e.type==='placed').length,1);assert.equal(r.events.filter(e=>e.type==='prompt').length,0);r.watcher.dispose();
});
test('a transient camera-frame wait is starting, without an unavailable error',async()=>{
 const watcher=field.createFieldWatcher({profile:yugioh,recognizer:{detectCards:async()=>[],recognize:async()=>sureResult()},buffer:{sample:async()=>{throw Error('Waiting for a camera frame');}},hidden:()=>false});await watcher.tick();assert.equal(watcher.getSnapshot().status,'starting');assert.equal(watcher.getSnapshot().error,undefined);assert.equal(watcher.getSnapshot().metrics.errors,0);watcher.dispose();
});

test('full detector samples hide mismatching identity even while motion prevents a replacement read',async()=>{
 const r=fieldRig();for(let i=0;i<8;i++)await r.tick();r.appearance=Array(12).fill(.8);r.motion=.2;await r.tick();assert.equal(r.watcher.getSnapshot().tracks[0].visible,false);r.watcher.dispose();
});
test('a low-match prompt is not reopened for replacement pixels',async()=>{
 const r=fieldRig('low match');for(let i=0;i<8;i++)await r.tick();const old=r.events.at(-1)!.track;assert.equal(old.state,'prompt');r.appearance=Array(12).fill(.8);await r.tick();const current=r.watcher.getSnapshot().tracks[0];assert.equal(current.state,'prompt');assert.equal(current.revision,old.revision);assert.equal(r.events.filter(e=>e.type==='prompt').length,1);r.watcher.dispose();
});

test('an optional priors provider returning undefined still recognizes a full-catalog best match',async()=>{
 let at=0;const events:field.FieldEvent[]=[];const watcher=field.createFieldWatcher({profile:yugioh,getPriors:()=>undefined as any,recognizer:{detectCards:async()=>[card(.3,.3)],recognize:async()=>sureResult()},buffer:{sample:async()=>({frame:frame as ImageData,at})},now:()=>at,hidden:()=>false,analyze:()=>({crop:fieldCrop,appearance:()=>Array(12).fill(.2),motion:()=>0,sharpness:()=>20}),clone:async f=>f});watcher.subscribe(event=>{if(event.type!=='reading')events.push(event);});for(let i=0;i<8;i++){at+=333;await watcher.tick();}assert.equal(watcher.getSnapshot().error,undefined);assert.equal(events.at(-1)?.type,'placed');assert.equal(events.at(-1)?.track.bestMatch,true);watcher.dispose();
});

test('quiet empty-mat pixel checks skip inference but new motion starts detection before the idle budget',async()=>{
 const r=fieldRig();r.outlines=[];await r.tick(100);const before=r.detects;await r.tick(100);assert.equal(r.detects,before);r.motion=.2;r.outlines=[card(.3,.3)];await r.tick(50);assert.equal(r.detects,before+1);assert.equal(r.watcher.getSnapshot().tracks.length,1);r.watcher.dispose();
 // A cropped model pass can miss a plain sleeve that the full frame detects.
 // Retry once in this tick, without waiting for the periodic full scan.
 let at=100,moving=false,active=0,maxActive=0;const scopes:boolean[]=[];
 const watcher=field.createFieldWatcher({profile:yugioh,now:()=>at,hidden:()=>false,clone:async f=>f,buffer:{sample:async()=>({frame:frame as ImageData,at})},
  recognizer:{detectCards:async(_f,opts)=>{scopes.push(!!opts?.region);active++;maxActive=Math.max(maxActive,active);await Promise.resolve();active--;return moving&&!opts?.region?[{...card(.3,.3),kind:'face-down'}]:[];},recognize:async()=>sureResult()},
  analyze:()=>({crop:fieldCrop,appearance:()=>Array(12).fill(.8),motion:()=>moving?.2:0,...(moving?{motionRegion:{x:.3,y:.3,w:.15,h:.25}}:{}),sharpness:()=>20})});
 try{await watcher.tick();moving=true;at+=2500;await watcher.tick();assert.deepEqual(scopes,[false,true,false]);assert.equal(maxActive,1);assert.equal(watcher.getSnapshot().tracks.length,1);}
 finally{watcher.dispose();}
 // A localized difference must wake detection even below whole-mat motion,
 // and an unchanged front returned by the crop must not hide the new back.
 at=100;moving=false;scopes.length=0;
 const other=card(.75,.3,.12,.2),back={...card(.3,.3,.12,.2),kind:'face-down' as const};
 const populated=field.createFieldWatcher({profile:yugioh,now:()=>at,hidden:()=>false,clone:async f=>f,buffer:{sample:async()=>({frame:frame as ImageData,at})},
  recognizer:{detectCards:async(_f,opts)=>{scopes.push(!!opts?.region);return moving&&!opts?.region?[other,back]:[other];},recognize:async()=>sureResult()},
  analyze:()=>({crop:fieldCrop,appearance:c=>zones.fieldCenter(c).x>.7?Array.from({length:12},(_,i)=>i%2?.6:.2):Array(12).fill(.8),motion:c=>moving&&zones.fieldCenter(c).x<.7?.001:0,...(moving?{motionRegion:{x:.3,y:.3,w:.12,h:.2}}:{}),sharpness:()=>20})});
 try{for(let i=0;i<8;i++){at+=100;await populated.tick();}const old=populated.getSnapshot().tracks[0];assert.equal(old.state,'identified');populated.confirm(old.id,'A');moving=true;at+=50;await populated.tick();assert.deepEqual(scopes.slice(-2),[true,false]);assert.equal(populated.getSnapshot().tracks.length,2);}
 finally{populated.dispose();}
});

test('scan budget follows the live detector backend and backs off when inference slows',async()=>{
 const original=globalThis.Worker;let at=0,cost=20,backend:'webgpu'|'wasm'='wasm',busy=false;
 class FakeWorker {
  onmessage?: (e:{data:unknown})=>void;
  postMessage(message:Record<string,unknown>){if(message.type==='init')assert.equal(message.backend,'auto');if(message.type==='detect')at+=cost;queueMicrotask(()=>this.onmessage?.({data:{id:message.id,result:message.type==='init'?null:[],detectorBackend:backend}}));}
  terminate(){}
 }
 globalThis.Worker=FakeWorker as unknown as typeof Worker;
 const reader=createRecognizer(),watcher=field.createFieldWatcher({recognizer:reader,profile:yugioh,buffer:{sample:async()=>({frame:frame as ImageData,at})},now:()=>at,hidden:()=>false,cpuBusy:()=>busy,analyze:()=>({crop:fieldCrop,appearance:()=>Array(12).fill(.2),motion:()=>1,sharpness:()=>20}),clone:async f=>f});
 const tick=async()=>{at+=1000;await watcher.tick();return watcher.getSnapshot();};
 try {
  assert.equal((await tick()).metrics.intervalMs,250);
  assert.equal(watcher.getSnapshot().metrics.dutyPercent,8);
  backend='webgpu';assert.equal((await tick()).metrics.intervalMs,66);
  assert.ok(Math.abs(watcher.getSnapshot().metrics.dutyPercent-100*20/66)<.01);
  cost=50;for(let i=0;i<40;i++)await tick();assert.ok(Math.abs(watcher.getSnapshot().metrics.intervalMs-100)<.1);
  cost=400;for(let i=0;i<20;i++)await tick();assert.equal(watcher.getSnapshot().status,'budget');assert.ok(watcher.getSnapshot().metrics.intervalMs>650);
  const samples=watcher.getSnapshot().metrics.samples;busy=true;assert.equal((await tick()).status,'busy');assert.equal(watcher.getSnapshot().metrics.samples,samples);busy=false;
  backend='wasm';assert.ok((await tick()).metrics.intervalMs>1500);
 }finally{watcher.dispose();reader.dispose();globalThis.Worker=original;}
});

test('native camera ring refreshes within100ms while retaining at most six originals',async t=>{
 const original=globalThis.createImageBitmap;let captured=0,closed=0,at=0;t.mock.method(performance,'now',()=>at);
 globalThis.createImageBitmap=(async (source:any)=>({width:1280,height:720,n:source.n??++captured,close(){closed++;}})) as any;
 t.mock.timers.enable({apis:['setTimeout']});const {createOwnFeedBuffer}=await import('./frame-buffer');const buffer=createOwnFeedBuffer({readyState:2,videoWidth:1280,videoHeight:720} as HTMLVideoElement);
 const flush=async()=>{for(let i=0;i<12;i++)await Promise.resolve();};
 try{await flush();at+=100;t.mock.timers.tick(100);await flush();assert.equal(((await buffer.sample()).frame as any).n,2);at+=50;assert.equal(((await buffer.sample({maxAgeMs:40})).frame as any).n,3,'bounded confirmation can request the next decoded frame within 50ms');for(let i=0;i<8;i++){at+=100;t.mock.timers.tick(100);await flush();((await buffer.sample()).frame as ImageBitmap).close();}assert.equal((await buffer.snapshot()).length,6);assert.ok(closed>=4);}
 finally{buffer.stop();await flush();t.mock.timers.reset();globalThis.createImageBitmap=original;}
});

test('repeated decoded camera frames cannot advance watcher evidence',async t=>{
 const original=globalThis.createImageBitmap;let captured=0,at=0,presented=1;t.mock.method(performance,'now',()=>at);
 globalThis.createImageBitmap=(async(source:any)=>({width:1280,height:720,n:source.n??++captured,close(){}})) as any;
 t.mock.timers.enable({apis:['setTimeout']});const {createOwnFeedBuffer}=await import('./frame-buffer');const buffer=createOwnFeedBuffer({readyState:2,videoWidth:1280,videoHeight:720,getVideoPlaybackQuality:()=>({totalVideoFrames:presented})} as HTMLVideoElement);
 const flush=async()=>{for(let i=0;i<12;i++)await Promise.resolve();};
 try{await flush();at=100;t.mock.timers.tick(100);await flush();assert.equal(((await buffer.sample()).frame as any).n,1);presented=2;at=200;t.mock.timers.tick(100);await flush();assert.equal(((await buffer.sample()).frame as any).n,2);}
 finally{buffer.stop();await flush();t.mock.timers.reset();globalThis.createImageBitmap=original;}
});

test('a face-down outline in the next zone cannot inherit a face-up departing identity',async()=>{
 const r=fieldRig();for(let i=0;i<8;i++)await r.tick();const id=r.watcher.getSnapshot().tracks[0].id;r.appearance=Array(12).fill(.8);r.outlines=[{...card(.428,.3),kind:'face-down'}];for(let i=0;i<8;i++)await r.tick();assert.equal(r.events.some(e=>e.type==='moved'&&e.track.id===id),false);assert.equal(r.watcher.getSnapshot().tracks.length,2);r.watcher.dispose();
});
test('owner live move: same-color face-down outlines cannot reconnect a departing face-up identity',async()=>{
 const r=fieldRig();for(let i=0;i<8;i++)await r.tick();const id=r.events[0].track.id;
 r.outlines=[{...card(.65,.3),kind:'face-down'}];for(let i=0;i<8;i++)await r.tick();
 assert.equal(r.events.some(e=>e.type==='moved'&&e.track.id===id),false);assert.equal(r.events.some(e=>e.type==='flipped'&&e.track.id===id),false);assert.equal(r.watcher.getSnapshot().tracks.length,2);r.watcher.dispose();
});
test('turning a pending prompt face-down invalidates its old public identity choice',async()=>{
 const r=fieldRig('low match',20,undefined,undefined,{nameVoting:false});for(let i=0;i<8;i++)await r.tick();const previous=r.events.at(-1)!.track.revision??0;r.appearance=Array(12).fill(.8);r.outlines=[{...card(.3,.3),kind:'face-down'}];await r.tick();assert.equal(r.watcher.getSnapshot().tracks[0].state,'dismissed');assert.equal(r.watcher.getSnapshot().tracks[0].revision,previous+1);r.watcher.dispose();
});
test('unverified zone reservations do not exempt new outlines from the deck-spread guard',async()=>{
 const r=fieldRig();r.known=[{id:'old-X',zone:'M1',cardId:'X'},{id:'old-Y',zone:'M3',cardId:'Y'}];r.outlines=[card(.2,.3),card(.45,.3),card(.65,.3)];for(let i=0;i<18;i++)await r.tick();assert.equal(r.events.some(e=>e.type==='placed'),false);r.watcher.dispose();
});

test('owner prompt stability: restored evidence reoffers only an unacknowledged placement with its current revision',async()=>{
 const r=fieldRig();r.embedding=[1,0];for(let i=0;i<8;i++)await r.tick();const original=r.events.find(e=>e.type==='placed')!;
 r.appearance=Array(12).fill(.8);await r.tick(100);r.appearance=Array.from({length:12},(_,i)=>i%2?.6:.2);for(let i=0;i<8;i++)await r.tick(100);
 const placements=r.events.filter(e=>e.type==='placed');assert.equal(placements.length,2);assert.equal(placements[1].track.id,original.track.id);assert.ok((placements[1].track.revision??0)>(original.track.revision??0));
 r.watcher.confirm(original.track.id,'A');r.appearance=Array(12).fill(.8);await r.tick(100);r.appearance=Array.from({length:12},(_,i)=>i%2?.6:.2);for(let i=0;i<8;i++)await r.tick(100);
 assert.equal(r.events.filter(e=>e.type==='placed').length,2);r.watcher.dispose();
});
test('owner live move: a stable slide follows the same ref in under one second without rereading',async()=>{
 const r=fieldRig();for(let i=0;i<8;i++)await r.tick();const id=r.events[0].track.id,before=r.reads,from=r.at;
 r.outlines=[card(.428,.3)];r.motion=.2;await r.tick(100);r.motion=0;for(let i=0;i<8&&!r.events.some(e=>e.type==='moved');i++)await r.tick(100);
 const move=r.events.find(e=>e.type==='moved');assert.ok(move);assert.ok(r.at-from<600,'known movement settles within a short detector burst');assert.equal(move.track.id,id);assert.equal(move.track.zone,'M3');assert.equal(r.reads,before);assert.equal(r.events.filter(e=>e.type==='prompt').length,0);r.watcher.dispose();
});
test('a far slide keeps its ref when another outline arrives in the same scan',async t=>{
 const r=fieldRig();t.after(()=>r.watcher.dispose());
 for(let i=0;i<8;i++)await r.tick();
 const original=r.events.find(e=>e.type==='placed')!.track;
 r.known=[{id:original.id,zone:original.zone,cardId:'A'}];
 r.watcher.confirm(original.id,'A');
 const from=r.at,reads=r.inputs.length;
 r.decklist=['A','B'];
 r.identityAt=card=>zones.fieldCenter(card).x>.63?'A':'B';
 r.appearanceAt=card=>{
   const x=zones.fieldCenter(card).x;
   return x>.63?Array.from({length:12},(_,i)=>i%2?.6:.2):x<.39?Array(12).fill(.2):Array.from({length:12},(_,i)=>i%2?.1:.8);
 };
 r.outlines=[card(.65,.3),card(.43,.3)];
 for(let i=0;i<10&&!r.events.some(e=>e.type==='moved');i++)await r.tick(100);
 const moves=r.events.filter(e=>e.type==='moved'&&e.track.id===original.id);
 assert.equal(moves.length,1);
 assert.equal(moves[0].track.cardId,'A');
 assert.ok(r.at-from<1000);
 assert.ok(!r.inputs.slice(reads).some(input=>zones.fieldCenter(input.opts.card).x>.63),'the moved copy needs no identity read');
 assert.equal(r.events.filter(e=>e.type==='placed'&&e.track.cardId==='A').length,1);
});
test('owner live move: two clean frames 100 ms apart settle an unchanged identity',async()=>{
 const r=fieldRig();for(let i=0;i<8;i++)await r.tick();const id=r.events[0].track.id,before=r.reads;r.watcher.confirm(id,'A');
 r.outlines=[card(.428,.3)];r.motion=.2;await r.tick(100);r.motion=0;await r.tick(100);
 assert.equal(r.events.filter(e=>e.type==='moved').length,0);await r.tick(100);
 assert.equal(r.events.filter(e=>e.type==='moved').length,1);assert.equal(r.events.at(-1)?.track.id,id);assert.equal(r.reads,before);r.watcher.dispose();
});

test('a lost M2 track cannot follow a new outline in Banished by appearance',async t=>{
 const r=fieldRig();t.after(()=>r.watcher.dispose());
 for(let i=0;i<8;i++)await r.tick();
 const original=r.events.find(e=>e.type==='placed')!.track;
 assert.equal(original.zone,'M2');r.watcher.confirm(original.id,'A');
 const look=Array.from({length:12},(_,i)=>i%2?.6:.2),mat=Array(12).fill(.2);
 r.appearanceAt=c=>zones.fieldCenter(c).x>.8?look:mat;
 r.outlines=[card(.86,.11)];r.watcher.scanNow();await r.tick(100);
 const snapshot=r.watcher.getSnapshot();
 assert.equal(snapshot.tracks.find(track=>track.id===original.id)?.zone,'M2');
 assert.ok(snapshot.tracks.some(track=>track.zone==='BANISHED'&&track.id!==original.id));
});
test('Banished commits a back read only when the resting sleeve differs from the mat',async t=>{
 for(const sleeve of [true,false]){
  const r=fieldRig();t.after(()=>r.watcher.dispose());
  r.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));
  r.appearance=Array(12).fill(sleeve?.7:.2);
  r.outlines=[{...card(.86,.08,.10,.15),kind:'face-down'}];
  for(let i=0;i<10;i++)await r.tick(100);
  const placed=r.events.find(e=>e.type==='placed'&&e.track.zone==='BANISHED');
  if(sleeve){
   assert.equal(placed?.track.setEvidence?.decision,'committed');
   assert.equal(placed?.track.setEvidence?.positive,true);
  }else assert.equal(placed,undefined);
 }
});
test('a fresh Banished read of a known field ref preserves its result after tracker restart',async t=>{
 const r=fieldRig();t.after(()=>r.watcher.dispose());
 r.known=[{id:'field-card',zone:'M2',cardId:'A'}];
 r.outlines=[card(.86,.08)];
 for(let i=0;i<10;i++)await r.tick(100);
 const move=r.events.find(e=>e.type==='moved'&&e.track.id==='field-card'&&e.track.zone==='BANISHED');
 assert.equal(move?.result?.candidates[0].cardId,'A');
});
test('a GY outline keeps its track when its centre jitters just into Banished',async t=>{
 const r=fieldRig();t.after(()=>r.watcher.dispose());
 r.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));
 r.outlines=[card(.86,.28,.10,.15)];
 for(let i=0;i<8;i++)await r.tick();
 const original=r.events.find(e=>e.type==='placed')!.track;
 assert.equal(original.zone,'GY');r.watcher.confirm(original.id,'A');
 r.outlines=[card(.86,.25,.10,.15)];r.watcher.scanNow();await r.tick(100);
 const snapshot=r.watcher.getSnapshot();
 assert.equal(snapshot.tracks.find(track=>track.id===original.id)?.zone,'GY');
 assert.equal(snapshot.tracks.find(track=>track.id===original.id)?.lastSeen,r.at);
 assert.ok(!snapshot.tracks.some(track=>track.zone==='BANISHED'));
});
test('a verified read reconnects a rotated card across the mat to its acknowledged live ref',async()=>{
 const r=fieldRig();r.embedding=[1,0];for(let i=0;i<8;i++)await r.tick();const original=r.events[0].track;r.watcher.confirm(original.id,'A');r.known=[{id:original.id,zone:original.zone,cardId:'A'}];
 const pattern=Array.from({length:12},(_,i)=>i%2),mat=Array(12).fill(.2);r.appearanceAt=c=>zones.fieldCenter(c).x>.6?pattern:mat;
 r.outlines=[card(.65,.3,.25,.15)];for(let i=0;i<12&&!r.events.some(e=>e.type==='moved');i++)await r.tick(100);
 assert.equal(r.events.filter(e=>e.type==='placed').length,1);assert.equal(r.events.filter(e=>e.type==='moved').length,1);assert.equal(r.events.at(-1)?.track.id,original.id);assert.equal(r.events.at(-1)?.track.position,'defense');assert.equal(r.events.at(-1)?.track.revision,original.revision);assert.equal(r.events.filter(e=>e.type==='prompt'||e.type==='removed').length,0);assert.equal(r.watcher.getSnapshot().tracks.length,1);assert.equal(r.reads,2);r.watcher.dispose();
});
for(const obstacle of ['hand','different embedding','missing embedding','different identity','removed ref','unacknowledged ref','multiple outlines'])test(`strict copy rule reconciles a read with ${obstacle}`,async()=>{
 const r=fieldRig();if(obstacle!=='missing embedding')r.embedding=[1,0];for(let i=0;i<8;i++)await r.tick();const id=r.events[0].track.id;if(obstacle!=='unacknowledged ref')r.watcher.confirm(id,'A');r.known=[{id,zone:'M2',cardId:'A'}];
 const pattern=Array.from({length:12},(_,i)=>i%2),mat=Array(12).fill(obstacle==='hand'?.8:.2);r.appearanceAt=c=>zones.fieldCenter(c).x>.6?pattern:mat;
 if(obstacle==='removed ref'){r.outlines=[];for(let i=0;i<11;i++)await r.tick(300);assert.ok(r.events.some(e=>e.type==='removed'));r.known=[{id,zone:'GY',cardId:'A'}];}
 if(obstacle==='different embedding')r.embedding=[0,1];if(obstacle==='different identity'){r.identity='B';r.embedding=[0,1];r.decklist=['A','B'];}
 r.outlines=obstacle==='multiple outlines'?[card(.5,.3),card(.72,.3)]:[card(.65,.3,.25,.15)];for(let i=0;i<20;i++)await r.tick(100);
 assert.equal(Number(r.events.some(e=>e.type==='moved'&&e.track.id===id)),['different identity','unacknowledged ref','removed ref'].includes(obstacle)?0:1,obstacle);if(obstacle==='multiple outlines')assert.equal(r.events.filter(e=>e.type==='placed').length,2,'a second read may place a copy only while both distinct cards are visible');r.watcher.dispose();
});

for(const zone of ['GY','BANISHED'] as const)test(`a matching field read cannot reuse a ${zone} ref without pile-exit evidence`,async t=>{
 const r=fieldRig();t.after(()=>r.watcher.dispose());r.embedding=[1,0];for(let i=0;i<8;i++)await r.tick();const id=r.events[0].track.id;r.watcher.confirm(id,'A');
 // The owner state puts the ref in a pile, but no pile lift was observed.
 r.known=[{id,zone,cardId:'A'}];
 const pattern=Array.from({length:12},(_,i)=>i%2),mat=Array(12).fill(.2);r.appearanceAt=c=>zones.fieldCenter(c).x>.6?pattern:mat;
 r.outlines=[card(.65,.3,.25,.15)];for(let i=0;i<20;i++)await r.tick(100);
 assert.equal(r.events.some(e=>e.type==='moved'&&e.track.id===id),false,'pile history alone does not prove a move');
 const placements=r.events.filter(e=>e.type==='placed');assert.equal(placements.length,2);assert.notEqual(placements[1].track.id,id);assert.equal(placements[1].track.cardId,'A');
 assert.equal(r.reads,2);assert.equal(r.events.some(e=>e.type==='prompt'),false);
});

for(const recent of [true,false])test(`a field read reuses a displaced pile top only within its order window (${recent})`,async t=>{
 const r=fieldRig();t.after(()=>r.watcher.dispose());
 r.known=[{id:'previous-top',zone:'GY',cardId:'A',pileDisplacedAt:[recent?0:-20_000]},{id:'new-top',zone:'GY',cardId:'B'}];
 for(let i=0;i<8;i++)await r.tick();
 const arrivals=r.events.filter(e=>e.type==='moved'||e.type==='placed');
 assert.equal(arrivals.length,1);
 assert.equal(arrivals[0].fromRef,recent?'previous-top':undefined);
 assert.equal(arrivals[0].track.id==='previous-top',recent);
});

test('a rotated return after explicit removal Undo follows the same restored public ref',async()=>{
 const r=fieldRig();r.embedding=[1,0];for(let i=0;i<8;i++)await r.tick();const id=r.events[0].track.id;r.watcher.confirm(id,'A');r.known=[{id,zone:'M2',cardId:'A'}];
 const pattern=Array.from({length:12},(_,i)=>i%2),mat=Array(12).fill(.2);r.appearanceAt=c=>zones.fieldCenter(c).x>.6?pattern:mat;
 r.outlines=[];for(let i=0;i<11;i++)await r.tick(300);assert.ok(r.events.some(e=>e.type==='removed'));r.known=[{id,zone:'GY',cardId:'A'}];
 await r.tick(3000);r.known=[{id,zone:'M2',cardId:'A'}];r.watcher.dismiss(id);r.outlines=[card(.65,.3,.25,.15)];for(let i=0;i<12&&!r.events.some(e=>e.type==='moved');i++)await r.tick(100);
 assert.equal(r.events.filter(e=>e.type==='moved').length,1);assert.equal(r.events.at(-1)?.track.id,id);assert.equal(r.events.filter(e=>e.type==='placed').length,1);assert.equal(r.watcher.getSnapshot().tracks.length,1);assert.equal(r.watcher.getSnapshot().tracks[0].removed,false);r.watcher.dispose();
});

test('a matching read after the move window reuses the public ref after a failed departure',async t=>{
 const r=fieldRig();t.after(()=>r.watcher.dispose());r.embedding=[1,0];for(let i=0;i<8;i++)await r.tick();const id=r.events[0].track.id;r.watcher.confirm(id,'A');r.known=[{id,zone:'M2',cardId:'A'}];
 const mat=Array(12).fill(.2),pattern=Array.from({length:12},(_,i)=>i%2);r.appearanceAt=c=>zones.fieldCenter(c).x>.6?pattern:mat;r.outlines=[];for(let i=0;i<11;i++)await r.tick(300);assert.ok(r.events.some(e=>e.type==='removed'));
 await r.tick(3000);r.outlines=[card(.65,.3,.25,.15)];for(let i=0;i<20;i++)await r.tick(100);
 // The failed departure left the authoritative ref public; the fresh read
 // reconciles it beyond the short motion window without creating a copy.
 const moves=r.events.filter(e=>e.type==='moved');assert.equal(moves.length,1);assert.equal(moves[0].track.id,id);assert.equal(moves[0].track.cardId,'A');assert.equal(moves[0].track.position,'defense');
 assert.equal(r.events.filter(e=>e.type==='placed').length,1);assert.equal(r.reads,2);assert.equal(r.events.some(e=>e.type==='prompt'),false);
 assert.equal(r.watcher.getSnapshot().tracks.length,1);assert.equal(r.watcher.getSnapshot().tracks[0].removed,false);
});
test('a different card returning to an explicitly restored spot abstains without moving the old ref',async()=>{
 const r=fieldRig();r.embedding=[1,0];for(let i=0;i<8;i++)await r.tick();const id=r.events[0].track.id;r.watcher.confirm(id,'A');r.known=[{id,zone:'M2',cardId:'A'}];
 r.outlines=[];for(let i=0;i<11;i++)await r.tick(300);r.watcher.dismiss(id);r.identity='B';r.decklist=['A','B'];r.embedding=[0,1];r.appearance=Array.from({length:12},(_,i)=>i%2);r.outlines=[card(.3,.3)];for(let i=0;i<20;i++)await r.tick(100);
 assert.equal(r.events.filter(e=>e.type==='placed').length,1);assert.equal(r.events.filter(e=>e.type==='moved').length,0);assert.equal(r.events.some(e=>e.type==='prompt'),false);r.watcher.dispose();
});

// One duel-gallery feature probe: persistence, hysteresis, corrected answers and copy refs.
test('duel gallery reuses confirmed and dismissed embeddings without stealing physical refs',async()=>{
 const gallery=createFieldIdentityGallery();const vector={values:[1,0],space:'art-box' as const};
 gallery.remember(vector,'A');assert.deepEqual(gallery.resolve(vector),{kind:'match',cardId:'A'});
 assert.equal(gallery.resolve({values:[.75,Math.sqrt(1-.75**2)],space:'art-box'}).kind,'hold');
 assert.equal(gallery.resolve({values:[0,1],space:'art-box'}).kind,'new');
 const restored=createFieldIdentityGallery(JSON.parse(JSON.stringify(gallery.entries())));
 const a=fieldRig('sure',20,restored);a.embedding=[1,0];a.identity='B';a.outlines=[card(.2,.3),card(.65,.3)];for(let i=0;i<12;i++)await a.tick();
 const placements=a.events.filter(e=>e.type==='placed');assert.equal(placements.length,2);assert.ok(placements.every(e=>e.track.cardId==='A'));assert.notEqual(placements[0].track.id,placements[1].track.id);assert.equal(a.events.some(e=>e.type==='prompt'),false);a.watcher.dispose();
 const unsure=fieldRig('not sure',20,restored);unsure.embedding=[.75,Math.sqrt(1-.75**2)];unsure.identity='B';for(let i=0;i<8;i++)await unsure.tick();assert.ok(unsure.events.some(e=>e.type==='placed'&&e.track.cardId==='B'&&e.track.bestMatch));assert.equal(unsure.events.some(e=>e.type==='prompt'),false);unsure.watcher.dispose();
 restored.remember(vector,undefined);const b=fieldRig('sure',20,restored);b.embedding=[1,0];for(let i=0;i<8;i++)await b.tick();assert.equal(b.events.length,0);assert.equal(b.watcher.getSnapshot().tracks[0].state,'dismissed');b.outlines=[];for(let i=0;i<20;i++)await b.tick();assert.equal(b.watcher.getSnapshot().tracks.length,0,'absent dismissed tracks expire while the gallery remembers the player choice');b.watcher.dispose();
 restored.remember(vector,'B');assert.deepEqual(restored.resolve(vector),{kind:'match',cardId:'B'});
});

test('tracker follows quarter turns locally and reads a cross-mat GY arrival before reusing the ref',async()=>{
 const r=fieldRig();r.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));
 const pixels=Array.from({length:288},(_,i)=>((Math.floor(i/3)*17+(i%3)*31)%251)/255);
 r.appearance=pixels;for(let i=0;i<8;i++)await r.tick();const original=r.events[0].track;r.watcher.confirm(original.id,'A');
 const before=r.reads;
 // Quarter-turn patch in the same canonical8x12 sampled coordinate system.
 const turn=Array.from({length:288},(_,i)=>{const p=Math.floor(i/3),x=p%8,y=Math.floor(p/8),sx=Math.round(y/11*7),sy=Math.round((1-x/7)*11);return pixels[(sy*8+sx)*3+i%3];});
 r.outlines=[card(.32,.3,.25,.15)];r.appearance=turn;r.motion=.2;await r.tick(100);r.motion=0;for(let i=0;i<4;i++)await r.tick(100);
 assert.ok(r.events.some(e=>e.type==='moved'&&e.track.position==='defense'));assert.equal(r.reads,before);
 r.known=[{id:original.id,zone:r.watcher.getSnapshot().tracks[0].zone,cardId:'A'}];
 // A GY arrival from another field cell is read before it can take the old ref.
 r.appearanceAt=c=>zones.fieldCenter(c).x>.8?turn:Array(288).fill(.2);r.outlines=[card(.84,.3,.14,.2)];
 r.motion=.2;await r.tick(100);assert.ok(!r.events.some(e=>e.type==='moved'&&e.track.zone==='GY'));r.motion=0;for(let i=0;i<12&&!r.events.some(e=>e.type==='moved'&&e.track.zone==='GY');i++)await r.tick(100);
 const gy=r.events.find(e=>e.type==='moved'&&e.track.zone==='GY');assert.ok(gy);assert.equal(gy.track.id,original.id);assert.equal(gy.result?.candidates[0].cardId,'A');assert.equal(r.reads,before+1);assert.equal(r.events.filter(e=>e.type==='placed').length,1);assert.equal(r.events.some(e=>e.type==='prompt'),false);r.watcher.dispose();
 for(const destination of [card(.84,.3,.14,.2),card(.38,.3)]){const covered=fieldRig();covered.appearance=pixels;for(let i=0;i<8;i++)await covered.tick();const id=covered.events[0].track.id;covered.watcher.confirm(id,'A');
 covered.outlines=[];covered.appearance=Array(288).fill(.8);covered.motion=.2;await covered.tick(100);covered.motion=0;covered.appearanceAt=c=>c.quad[0].x===destination.quad[0].x?pixels:Array(288).fill(.8);covered.outlines=[destination];for(let i=0;i<8;i++)await covered.tick(100);
 assert.equal(covered.events.some(e=>e.type==='moved'&&e.track.id===id),destination.quad[0].x<.8,'only the field target can follow the ref while the source is covered');covered.watcher.dispose();}
});

test('owner Fenrir: M3 -> GY -> back to M3 face-up with a white Set in M2 and an arm moving at the side',async t=>{
 const r=fieldRig();t.after(()=>r.watcher.dispose());r.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));r.cropAware=true;
 const fenrir=Array.from({length:288},(_,i)=>((Math.floor(i/3)*17+(i%3)*31)%251)/255),under=Array.from({length:288},(_,i)=>((Math.floor(i/3)*7+(i%3)*53)%241)/255),white=Array(288).fill(.9),mat=Array(288).fill(.2);
 const m3=card(.4,.35,.1,.15),gy=card(.84,.35,.1,.15),m2=card(.26,.35,.1,.15),set={...m2,kind:'face-down' as const,confidence:.9};
 // An older GY card B lies under Fenrir.
 r.known=[{id:'gy-old',zone:'GY',cardId:'B'}];r.outlines=[m3];r.appearanceAt=c=>zones.fieldCenter(c).x<.5&&zones.fieldCenter(c).x>.4?fenrir:mat;
 for(let i=0;i<8;i++)await r.tick();const id=r.events.find(e=>e.type==='placed')!.track.id;r.watcher.confirm(id,'A');r.known=[{id:'gy-old',zone:'GY',cardId:'B'},{id,zone:'M3',cardId:'A'}];
 // Fenrir goes to the GY.
 r.outlines=[gy];r.appearanceAt=c=>zones.fieldCenter(c).x>.8?fenrir:mat;r.motion=.2;await r.tick(100);r.motion=0;
 for(let i=0;i<6&&!r.events.some(e=>e.type==='moved'&&e.track.zone==='GY');i++)await r.tick(100);
 assert.ok(r.events.some(e=>e.type==='moved'&&e.track.id===id&&e.track.zone==='GY'),'Fenrir enters the GY on its ref');
 r.known=[{id:'gy-old',zone:'GY',cardId:'B'},{id,zone:'GY',cardId:'A'}];
 // Fenrir comes back face-up to M3, B shows on the GY again, a white Set goes to M2,
 // and the arm keeps moving at the right edge (a small, localized motion region).
 r.identityAt=c=>zones.fieldCenter(c).x>.8?'B':'A';r.decklist=['A','B'];
 r.motionRegion={x:.72,y:.2,w:.06,h:.3};r.motionAt=c=>zones.fieldCenter(c).x>.7&&zones.fieldCenter(c).x<.8?.2:0;
 r.appearanceAt=c=>{const x=zones.fieldCenter(c).x;return x>.8?under:x>.4&&x<.5?(c.kind==='face-down'?white:fenrir):x<.4&&x>.25?white:mat;};
 // Under the purple light the detector first calls the arriving Fenrir a back.
 r.outlines=[{...gy},{...m3,kind:'face-down',confidence:.8},set];for(let i=0;i<4;i++)await r.tick(100);
 r.outlines=[{...gy},{...m3},set];const fullAt:number[]=[];for(let i=0;i<30;i++){await r.tick(100);const d=r.watcher.getSnapshot().debug;if(d?.full&&d.at===r.at&&d.path.startsWith('detector'))fullAt.push(d.at);}
 // A moving arm never starves the full-frame pass (~300 ms GPU, >=500 ms CPU).
 assert.ok(fullAt.length>=4&&fullAt.every((at,i)=>!i||at-fullAt[i-1]<=800),`full passes at ${fullAt}`);
 const snap=r.watcher.getSnapshot(),fen=snap.tracks.find(t=>t.id===id);
 assert.ok(fen,'Fenrir keeps its physical track');assert.equal(fen.zone,'M3');assert.equal(fen.faceDown,false,'a face-up read overrides any stale face-down state');assert.equal(fen.visible,true,'the camera shows a bracket on M3');assert.equal(fen.removed,false);
 assert.ok(r.events.some(e=>e.type==='moved'&&e.track.id===id&&e.track.zone==='M3'),'the GY ref moves back to M3, so the GY count drops');
 assert.ok(r.events.some(e=>e.type==='placed'&&e.track.zone==='M2'&&e.track.faceDown),'the white Set is placed face-down in M2');
 assert.equal(r.events.some(e=>e.type==='placed'&&e.track.cardId==='A'&&e.track.id!==id),false,'no second Fenrir is created');
 // The provisional back from the purple frames is replaced, not left behind.
 const provisional=r.events.find(e=>e.type==='placed'&&e.track.zone==='M3'&&e.track.faceDown);if(provisional)assert.equal(r.events.find(e=>e.type==='moved'&&e.track.id===id&&e.track.zone==='M3')?.replacesRef,provisional.track.id);
 assert.equal(snap.tracks.filter(t=>t.zone==='M3'&&!t.removed).length,1);
 // The detector also returns a second, larger outline of Fenrir (card plus hand).
 // It joins Fenrir's track: the glue never sees two cards in M3.
 const beforeDup=r.events.length;r.outlines=[{...gy},{...m3},card(.4,.35,.11,.17),set];for(let i=0;i<8;i++)await r.tick(100);r.outlines=[{...gy},{...m3},set];
 assert.equal(r.events.slice(beforeDup).some(e=>(e.type==='placed'||e.type==='prompt'||e.type==='reading')&&e.track.id!==id&&e.track.zone==='M3'),false,'a duplicate outline makes no second M3 card');
 assert.equal(r.watcher.getSnapshot().tracks.filter(t=>t.zone==='M3'&&!t.removed).length,1);
 // Identity lock: the player named Fenrir. A flip and a new read that says 'B'
 // (not a clear, higher score) keep the name; no prompt, no rename.
 const beforeLock=r.events.length,lockId=r.identityAt;r.identityAt=c=>{const p=zones.fieldCenter(c);return p.x>.8||p.x>.4&&p.x<.5?'B':'A';};
 r.outlines=[{...gy},{...m3,kind:'face-down',confidence:.9},set];for(let i=0;i<8;i++)await r.tick(100);
 r.outlines=[{...gy},{...m3},set];for(let i=0;i<12;i++)await r.tick(100);
 assert.equal(r.events.slice(beforeLock).some(e=>e.track.id===id&&(e.type==='prompt'||e.track.cardId==='B')),false,'a locked card is not re-guessed');
 assert.equal(r.watcher.getSnapshot().tracks.find(t=>t.id===id)?.cardId,'A');r.identityAt=lockId;
 const debug=snap.debug!;assert.ok(debug.detections.some(d=>d.zone==='M3'&&d.use.startsWith('track')),'the debug overlay shows the raw M3 outline and its track');
 // Infinite Impermanence: a Set in S3 is revealed, then sent from S3 to the GY.
 const s3=card(.4,.72,.1,.15),imperm=Array.from({length:288},(_,i)=>((Math.floor(i/3)*29+(i%3)*11)%239)/255);
 r.identityAt=c=>{const p=zones.fieldCenter(c);return p.x>.8?'B':p.y>.6?'C':'A';};r.decklist=['A','B','C'];
 r.appearanceAt=c=>{const p=zones.fieldCenter(c);return p.x>.8?under:p.y>.6?(c.kind==='face-down'?white:imperm):p.x>.4&&p.x<.5?fenrir:p.x<.4&&p.x>.25?white:mat;};
 r.outlines=[{...gy},{...m3},set,{...s3,kind:'face-down',confidence:.9}];for(let i=0;i<10;i++)await r.tick(100);
 const s3Set=r.events.find(e=>e.type==='placed'&&e.track.zone==='S3');assert.ok(s3Set&&s3Set.track.faceDown,'S3 Set placed');
 r.outlines=[{...gy},{...m3},set,{...s3}];for(let i=0;i<20&&!r.events.some(e=>e.track.id===s3Set.track.id&&e.track.cardId==='C');i++)await r.tick(100);
 assert.ok(r.events.some(e=>e.track.id===s3Set.track.id&&!e.track.faceDown&&e.track.cardId==='C'),'Infinite Impermanence revealed on its Set ref');
 r.watcher.confirm(s3Set.track.id,'C');
 r.known=[{id:'gy-old',zone:'GY',cardId:'B'},{id,zone:'M3',cardId:'A'},{id:s3Set.track.id,zone:'S3',cardId:'C'}];
 r.identityAt=c=>{const p=zones.fieldCenter(c);return p.x>.8||p.y>.6?'C':'A';};
 r.appearanceAt=c=>{const p=zones.fieldCenter(c);return p.x>.8?imperm:p.x>.4&&p.x<.5&&p.y<.6?fenrir:p.x<.4&&p.x>.25&&p.y<.6?white:mat;};
 r.outlines=[{...gy},{...m3},set];r.motion=.2;await r.tick(100);r.motion=0;
 for(let i=0;i<15&&!r.events.some(e=>e.type==='moved'&&e.track.id===s3Set.track.id&&e.track.zone==='GY');i++)await r.tick(100);
 assert.ok(r.events.some(e=>e.type==='moved'&&e.track.id===s3Set.track.id&&e.track.zone==='GY'),'the face-up trap goes from S3 to the GY on its ref');
 r.known=[{id:'gy-old',zone:'GY',cardId:'B'},{id,zone:'M3',cardId:'A'},{id:s3Set.track.id,zone:'GY',cardId:'C'}];
 // The owner clears the mat: every field card leaves within ~2 s, including a
 // twin the watcher never tracked (an EMZ Link); the GY pile stays.
 r.known=[{id:'gy-old',zone:'GY',cardId:'B'},{id:s3Set.track.id,zone:'GY',cardId:'C'},{id,zone:'M3',cardId:'A'},{id:'link',zone:'EMZ1',cardId:'L'}];
 r.motionRegion=undefined;r.motionAt=undefined;r.outlines=[{...gy}];r.appearanceAt=c=>zones.fieldCenter(c).x>.8?imperm:mat;const clearedFrom=r.at,before=r.events.length;
 for(let i=0;i<40&&!['link',id].every(ref=>r.events.some(e=>e.type==='removed'&&e.track.id===ref&&e.track.zone!=='GY'));i++)await r.tick(100);
 for(const ref of ['link',id])assert.ok(r.events.some(e=>e.type==='removed'&&e.track.id===ref&&e.track.zone!=='GY'),`${ref} leaves the field`);
 assert.ok(r.at-clearedFrom<=3500,`empty mat cleared after ${r.at-clearedFrom} ms`);
 assert.equal(r.events.slice(before).some(e=>e.type==='removed'&&['gy-old',s3Set.track.id].includes(e.track.id)),false,'piles stay');
 // Owner on :3000, monitor glare: a blue-white cast and an uneven glare ring
 // around M4. An arm briefly touches the new card, then rests beside it; every read
 // is flagged covered. The card still gets a best match (never "Reading"
 // forever), the watcher never errors, and the card leaves when it is lifted.
 const m4=card(.54,.35,.1,.15),glare=Array.from({length:288},(_,i)=>i%3===2?.95:.8),dragon=Array.from({length:288},(_,i)=>((Math.floor(i/3)*13+(i%3)*41)%233)/255);
 const inM4=(c:DetectedQuad)=>{const x=zones.fieldCenter(c).x;return x>.5&&x<.6;};
 r.known=[{id:'gy-old',zone:'GY',cardId:'B'},{id:s3Set.track.id,zone:'GY',cardId:'C'}];r.identityAt=()=>'D';r.decklist=['A','B','C','D'];
 r.halo=Array.from({length:192},(_,i)=>(i%24)/24);r.touchedAt=c=>inM4(c)?.05:0;r.qualityAt=()=>({covered:true});
 r.appearanceAt=c=>zones.fieldCenter(c).x>.8?imperm:inM4(c)?dragon:glare;
 const glareFrom=r.at,beforeGlare=r.events.length;r.outlines=[{...gy},m4];
 for(let i=0;i<10;i++)await r.tick(100);
 assert.equal(r.events.slice(beforeGlare).some(e=>e.type==='placed'&&e.track.zone==='M4'),false,'contact cannot time out into placement');
 r.touchedAt=undefined;r.skinNearAt=c=>inM4(c)?.05:0;
 for(let i=0;i<30&&!r.events.slice(beforeGlare).some(e=>e.type==='placed'&&e.track.zone==='M4');i++)await r.tick(100);
 const named=r.events.slice(beforeGlare).find(e=>e.type==='placed'&&e.track.zone==='M4');
 assert.ok(named&&named.track.cardId==='D'&&named.track.bestMatch,'a glare card gets a best match, never Reading forever');
 assert.ok(r.at-glareFrom<=2500,`named after ${r.at-glareFrom} ms`);assert.notEqual(r.watcher.getSnapshot().status,'error');
 r.known=[{id:'gy-old',zone:'GY',cardId:'B'},{id:s3Set.track.id,zone:'GY',cardId:'C'},{id:named.track.id,zone:'M4',cardId:'D'}];r.touchedAt=undefined;r.skinNearAt=undefined;
 const goneFrom=r.at;r.outlines=[{...gy}];r.appearanceAt=c=>zones.fieldCenter(c).x>.8?imperm:glare;
 for(let i=0;i<30&&!r.events.some(e=>e.type==='removed'&&e.track.id===named.track.id);i++)await r.tick(100);
 assert.ok(r.events.some(e=>e.type==='removed'&&e.track.id===named.track.id),'removed by detector absence, without a uniform mat ring');
 assert.ok(r.at-goneFrom<=1500,`removed after ${r.at-goneFrom} ms`);
 // No Deck on the mat shows as missing. A stack makes it present. The GY
 // also becomes missing after enough empty scans, without changing its list.
 assert.ok(r.watcher.getSnapshot().missingPiles?.includes('DECK'),'no Deck on the mat');
 const cal=zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]),dcell=zones.fieldZoneCells('normal',cal.zoneSpacing,cal.zones).find(c=>c.zone==='DECK')!;
 const dc=zones.fieldMatPoint({x:dcell.x+dcell.w/2,y:dcell.y+dcell.h/2},cal),deckOutline={...card(dc.x-.04,dc.y-.06,.08,.12),kind:'face-down' as const,confidence:.9};
 r.outlines=[{...gy},deckOutline];for(let i=0;i<10;i++)await r.tick(100);
 assert.equal(r.watcher.getSnapshot().missingPiles?.includes('DECK'),false,'the Deck stack is back on the mat');
 const liftFrom=r.at;r.outlines=[deckOutline];r.appearanceAt=c=>zones.fieldCenter(c).x>.8?glare:glare;for(let i=0;i<10;i++)await r.tick(100);
 assert.equal(r.watcher.getSnapshot().missingPiles?.includes('GY'),false,'one second is not enough to call the pile picked up');
 for(let i=0;i<30&&!r.watcher.getSnapshot().missingPiles?.includes('GY');i++)await r.tick(100);
 assert.ok(r.watcher.getSnapshot().missingPiles?.includes('GY'),'the GY stack was picked up');assert.ok(r.at-liftFrom>=2000&&r.at-liftFrom<=3000,`GY missing after ${r.at-liftFrom} ms`);
 assert.equal(r.watcher.getSnapshot().missingPiles?.includes('DECK'),false);
 // Owner, Ghost Belle: M4 -> GY (its only card), then lifted from the GY and put in S2
 // by hand. The card is carried for 3 s and the CPU read is slow, so the read ends
 // long after the hand left the GY. It is the GY card moving, never a 2nd copy.
 const belle=Array.from({length:288},(_,i)=>((Math.floor(i/3)*23+(i%3)*19)%227)/255),s2=card(.26,.72,.1,.15);
 const inHand:field.KnownFieldCard[]=[{id:'gy-old',zone:'HAND',cardId:'B'},{id:s3Set.track.id,zone:'HAND',cardId:'C'}];r.known=inHand;r.identityAt=()=>'G';r.decklist=['A','B','C','D','G'];r.qualityAt=undefined;r.halo=Array(192).fill(.2);
 r.appearanceAt=c=>inM4(c)?belle:mat;const beforeBelle=r.events.length;r.outlines=[deckOutline,m4];
 for(let i=0;i<30&&!r.events.slice(beforeBelle).some(e=>e.type==='placed'&&e.track.cardId==='G');i++)await r.tick(100);
 const placedBelle=r.events.slice(beforeBelle).find(e=>e.type==='placed'&&e.track.cardId==='G')!;assert.ok(placedBelle,'Ghost Belle placed in M4');
 const gid=placedBelle.track.id;r.watcher.confirm(gid,'G');r.known=[...inHand,{id:gid,zone:'M4',cardId:'G'}];
 r.appearanceAt=c=>zones.fieldCenter(c).x>.8?belle:mat;r.outlines=[deckOutline,{...gy}];r.motion=.2;await r.tick(100);r.motion=0;
 for(let i=0;i<20&&!r.events.some(e=>e.type==='moved'&&e.track.id===gid&&e.track.zone==='GY');i++)await r.tick(100);
 assert.ok(r.events.some(e=>e.type==='moved'&&e.track.id===gid&&e.track.zone==='GY'),'Ghost Belle enters the GY on its ref');
 r.known=[...inHand,{id:gid,zone:'GY',cardId:'G'}];for(let i=0;i<10;i++)await r.tick(100);
 // A hand takes it from the GY, carries it for 3 s, and sets it down in S2.
 r.motionAt=c=>zones.fieldCenter(c).x>.8?.2:0;r.outlines=[deckOutline];await r.tick(100);await r.tick(100);r.motionAt=undefined;
 for(let i=0;i<30;i++)await r.tick(100);
 const beforeS2=r.events.length;r.appearanceAt=c=>zones.fieldCenter(c).y>.6&&zones.fieldCenter(c).x<.4?belle:mat;r.outlines=[deckOutline,s2];
 for(let i=0;i<30&&!r.events.slice(beforeS2).some(e=>(e.type==='placed'||e.type==='moved')&&e.track.zone==='S2');i++)await r.tick(100);
 const atS2=r.events.slice(beforeS2).find(e=>(e.type==='placed'||e.type==='moved')&&e.track.zone==='S2');
 assert.ok(atS2,'Ghost Belle shows in S2');assert.equal(atS2.track.id===gid||atS2.fromRef===gid,true,`the GY ref moves to S2 (got ${atS2.type} ${atS2.track.id})`);
 assert.equal(r.events.slice(beforeS2).some(e=>e.type==='placed'&&e.track.cardId==='G'&&e.track.id!==gid&&e.fromRef!==gid),false,'no second Ghost Belle');
 // A second Ghost Belle appears in S4 after the GY return window has ended.
 // A hand passing over the visible pile leaves its deeper Belle in the GY.
 const s4=card(.54,.72,.1,.15),inS4=(c:DetectedQuad)=>zones.fieldCenter(c).y>.6&&zones.fieldCenter(c).x>.5&&zones.fieldCenter(c).x<.6;
 r.known=[...inHand,{id:'gy-x',zone:'GY',cardId:'G'},{id:'gy-y',zone:'GY',cardId:'B'},{id:gid,zone:'S2',cardId:'G'}];
 r.identityAt=c=>zones.fieldCenter(c).x>.8?'B':'G';
 r.appearanceAt=c=>zones.fieldCenter(c).x>.8?under:zones.fieldCenter(c).y>.6&&zones.fieldCenter(c).x<.4||inS4(c)?belle:mat;r.outlines=[deckOutline,{...gy},s2];
 for(let i=0;i<10;i++)await r.tick(100);
 const returnedAt=r.watcher.getSnapshot().pileReturnedAt?.GY;
 assert.ok(returnedAt!==undefined);
 while(r.at-returnedAt<=10_000)await r.tick(300);
 r.motionAt=c=>zones.fieldCenter(c).x>.8?.2:0;await r.tick(100);r.motionAt=undefined;
 for(let i=0;i<30;i++)await r.tick(100);
 const before2nd=r.events.length;r.outlines=[deckOutline,{...gy},s2,s4];
 for(let i=0;i<30&&!r.events.slice(before2nd).some(e=>(e.type==='placed'||e.type==='moved')&&e.track.zone==='S4'&&e.track.cardId==='G');i++)await r.tick(100);
 const second=r.events.slice(before2nd).find(e=>(e.type==='placed'||e.type==='moved')&&e.track.zone==='S4'&&e.track.cardId==='G');
 assert.ok(second,'the 2nd Ghost Belle shows in S4');
 assert.equal(second.track.id!=='gy-x'&&second.fromRef!=='gy-x',true,`a deeper GY copy stays in the GY (got ${second.type} ${second.track.id})`);
 // "Scan field" forces a full detector pass on the next sample; the snapshot gives its time.
 r.watcher.scanNow();await r.tick(10);assert.ok(r.watcher.getSnapshot().debug?.full,'Scan field runs a full pass');
 assert.equal(r.watcher.getSnapshot().lastFullAt,r.at,'the snapshot tells when the last full pass ran');
 // Owner on :3000: Temple of the Kings goes on the GY on top of Apophis while a hand
 // is near. The new top reads and goes on the pile once; the old top stays.
 const temple=Array.from({length:288},(_,i)=>((Math.floor(i/3)*37+(i%3)*5)%229)/255),gyIds=()=>r.events.filter(e=>(e.type==='placed'||e.type==='moved')&&e.track.zone==='GY'&&e.track.cardId==='T');
 r.identityAt=c=>zones.fieldCenter(c).x>.8?'T':'G';r.decklist=['A','B','C','D','G','T'];
 r.appearanceAt=c=>zones.fieldCenter(c).x>.8?temple:zones.fieldCenter(c).y>.6&&zones.fieldCenter(c).x<.4||inS4(c)?belle:mat;
 r.motionAt=c=>zones.fieldCenter(c).x>.8?.2:0;r.touchedAt=c=>zones.fieldCenter(c).x>.8?.08:0;await r.tick(100);await r.tick(100);r.motionAt=undefined;
 const templeFrom=r.at;for(let i=0;i<4;i++)await r.tick(100);r.touchedAt=undefined;
 for(let i=0;i<30&&!gyIds().length;i++)await r.tick(100);
 assert.equal(gyIds().length,1,'Temple of the Kings goes on the GY');assert.ok(r.at-templeFrom<=2500,`on the GY after ${r.at-templeFrom} ms`);
 assert.ok(!['gy-x','gy-y'].includes(gyIds()[0].track.id),'a new ref, the old top stays under it');
 for(let i=0;i<20;i++)await r.tick(100);assert.equal(gyIds().length,1,'pushed once');
 // Owner on :3000: the camera (re)starts on a laid-out board. Three cards show at
 // once, each in its own zone: a board, not a fanned hand. All are read; none
 // stays "dismissed" behind the deck-spread guard.
 const m1=card(.12,.35,.1,.15),m5=card(.68,.35,.1,.15),s5=card(.68,.72,.1,.15),boardIds:Record<string,string>={M1:'D',M5:'T',S5:'C'};
 r.identityAt=c=>{const z=zones.mapFieldZone(c,cal,[],'normal').zone;return boardIds[z]??(zones.fieldCenter(c).x>.8?'T':'G');};
 r.appearanceAt=c=>{const z=zones.mapFieldZone(c,cal,[],'normal').zone;return z==='M1'?dragon:z==='M5'?temple:z==='S5'?imperm:zones.fieldCenter(c).x>.8?temple:zones.fieldCenter(c).y>.6&&zones.fieldCenter(c).x<.4||inS4(c)?belle:mat;};
 const boardFrom=r.at;r.outlines=[deckOutline,{...gy},s2,s4,m1,m5,s5];
 const onBoard=()=>['M1','M5','S5'].filter(z=>r.events.some(e=>(e.type==='placed'||e.type==='moved')&&e.track.zone===z&&e.track.cardId===boardIds[z]));
 for(let i=0;i<30&&onBoard().length<3;i++)await r.tick(100);
 assert.deepEqual(onBoard(),['M1','M5','S5'],'every card of a laid-out board is read');assert.ok(r.at-boardFrom<=3000,`board read after ${r.at-boardFrom} ms`);
 // ---- Owner 2026-11-03: cards on top of cards. ----
 // Clear the field (the GY and Deck stay), so the next steps start on an empty mat.
 const look=(seed:number)=>Array.from({length:288},(_,i)=>((Math.floor(i/3)*seed+(i%3)*(seed+6))%(211+seed))/255);
 r.outlines=[deckOutline,{...gy}];r.appearanceAt=c=>zones.fieldCenter(c).x>.8?temple:mat;r.identityAt=c=>zones.fieldCenter(c).x>.8?'T':'G';
 for(let i=0;i<40&&r.watcher.getSnapshot().tracks.some(t=>!t.removed&&/^(M|S|EMZ|FIELD)/.test(t.zone));i++)await r.tick(100);
 let kn:field.KnownFieldCard[]=[];const setKnown=(v:field.KnownFieldCard[])=>{kn=v;r.known=v;};setKnown([{id:'gy-x',zone:'GY',cardId:'G'},{id:'gy-y',zone:'GY',cardId:'B'},{id:gyIds()[0].track.id,zone:'GY',cardId:'T'}]);
 const zoneOf=(c:DetectedQuad)=>zones.mapFieldZone(c,cal,[],'normal').zone;
 const lookP=look(13),lookQ=look(17),lookX=look(29),lookK=look(31),lookN=look(37);
 const ids:Record<string,string>={};let looks:Record<string,number[]>={},names:Record<string,string>={};
 r.appearanceAt=c=>looks[zoneOf(c)]??(zones.fieldCenter(c).x>.8?temple:mat);r.identityAt=c=>names[zoneOf(c)]??(zones.fieldCenter(c).x>.8?'T':'G');
 r.decklist=['A','B','C','D','G','T','P','Q','X','K','N','APO','TMP','MWM'];
 const placedIn=(zone:string,cardId:string,from:number)=>r.events.slice(from).find(e=>(e.type==='placed'||e.type==='moved')&&e.track.zone===zone&&e.track.cardId===cardId);
 // Xyz Summon: P in M3 and Q in M4. Q goes on top of P, then the Xyz X goes on top of both.
 let from=r.events.length;looks={M3:lookP,M4:lookQ};names={M3:'P',M4:'Q'};r.outlines=[deckOutline,{...gy},m3,m4];
 for(let i=0;i<30&&!(placedIn('M3','P',from)&&placedIn('M4','Q',from));i++)await r.tick(100);
 ids.P=placedIn('M3','P',from)!.track.id;ids.Q=placedIn('M4','Q',from)!.track.id;r.watcher.confirm(ids.P,'P');r.watcher.confirm(ids.Q,'Q');
 setKnown([...kn,{id:ids.P,zone:'M3',cardId:'P'},{id:ids.Q,zone:'M4',cardId:'Q'}]);for(let i=0;i<5;i++)await r.tick(100);
 from=r.events.length;const onP={...card(.405,.355,.1,.15)};looks={M3:lookQ};names={M3:'Q'};r.motion=.2;r.outlines=[deckOutline,{...gy},onP];await r.tick(100);r.motion=0;
 for(let i=0;i<20&&!placedIn('M3','Q',from);i++)await r.tick(100);
 for(let i=0;i<5;i++)await r.tick(100);
 assert.ok(placedIn('M3','Q',from)?.track.id===ids.Q,'Q moves onto P on its own ref');
 const trackOf=(id:string)=>r.watcher.getSnapshot().tracks.find(t=>t.id===id);
 assert.equal(trackOf(ids.P)?.removed,false,'P under Q is not removed');assert.equal(trackOf(ids.P)?.under,ids.Q,'P is under Q');
 setKnown(kn.map(k=>k.id===ids.Q?{...k,zone:'M3'}:k));
 looks={M3:lookX};names={M3:'X'};r.motion=.2;await r.tick(100);r.motion=0;
 for(let i=0;i<30&&!placedIn('M3','X',from);i++)await r.tick(100);
 const xyz=placedIn('M3','X',from);assert.ok(xyz&&![ids.P,ids.Q].includes(xyz.track.id),'the Xyz is a new card on top');
 for(let i=0;i<5;i++)await r.tick(100);
 assert.equal(trackOf(ids.Q)?.under,xyz!.track.id,'Q is under the Xyz');assert.equal(trackOf(ids.P)?.removed,false);
 assert.ok(r.events.some(e=>e.type==='covered'&&e.track.id===ids.Q&&e.coverRef===xyz!.track.id),'the glue is told Q went under the Xyz');
 assert.equal(r.events.slice(from).some(e=>e.type==='removed'&&[ids.P,ids.Q].includes(e.track.id)),false,'no material goes to the hand');
 // Review r1 H5: glare on the confirmed Xyz is light, not a new card. The new outline reads as X and merges back.
 r.watcher.confirm(xyz!.track.id,'X');setKnown([...kn,{id:xyz!.track.id,zone:'M3',cardId:'X'}]);for(let i=0;i<5;i++)await r.tick(100);
 from=r.events.length;looks={M3:lookX.map((v,i)=>i%24<8?Math.min(1,v+.35):v)};for(let i=0;i<20;i++)await r.tick(100);
 assert.equal(r.events.slice(from).some(e=>e.type==='placed'||e.type==='removed'),false,'glare makes no new card and removes nothing');
 assert.equal(trackOf(xyz!.track.id)?.under,undefined,'the Xyz keeps its outline');
 // Review r1 BLOCKER (watcher part): Rank-Up. X2 goes on top of X; X (with P and Q) goes under X2, nothing leaves.
 // Review r2 N1: in poor light (read not sure) it is still a new card on top, never merged into X.
 const lookX2=look(53);looks={M3:lookX2};names={M3:'X2'};r.tierAt=c=>zoneOf(c)==='M3'?'not sure':'sure';r.motion=.2;await r.tick(100);r.motion=0;
 for(let i=0;i<35;i++)await r.tick(100);
 const rankUp=r.events.slice(from).find(e=>e.type==='prompt'&&e.result?.candidates[0]?.cardId==='X2');r.tierAt=undefined;assert.ok(rankUp&&rankUp.track.id!==xyz!.track.id,'the unread Rank-Up Xyz asks on its own ref');
 assert.equal(placedIn('M3','X2',from),undefined,'an unsure stack top is never silently named');assert.equal(trackOf(xyz!.track.id)?.cardId,'X');
 assert.equal(trackOf(xyz!.track.id)?.under,rankUp!.track.id,'the old Xyz is under the new one');
 assert.equal(r.events.slice(from).some(e=>e.type==='removed'&&[ids.P,ids.Q,xyz!.track.id].includes(e.track.id)),false,'no material leaves');
 r.watcher.confirm(rankUp!.track.id,'X2');setKnown([...kn,{id:rankUp!.track.id,zone:'M3',cardId:'X2'}]);looks={M3:lookX2};names={M3:'X2'};
 // Review r1 H6: an Xyz in Defense Position on a monster in Attack Position is still a new card on top.
 for(let i=0;i<10;i++)await r.tick(100);
 const m2a=card(.26,.35,.1,.15),m2d=card(.235,.375,.15,.1),lookR=look(59),lookY=look(61);from=r.events.length;
 looks={M3:lookX2,M2:lookR};names={M3:'X2',M2:'R'};r.outlines=[deckOutline,{...gy},onP,m2a];
 for(let i=0;i<30&&!placedIn('M2','R',from);i++)await r.tick(100);ids.R=placedIn('M2','R',from)!.track.id;r.watcher.confirm(ids.R,'R');setKnown([...kn,{id:ids.R,zone:'M2',cardId:'R'}]);for(let i=0;i<10;i++)await r.tick(100);
 looks={M3:lookX2,M2:lookY};names={M3:'X2',M2:'Y'};r.motion=.2;r.outlines=[deckOutline,{...gy},onP,m2d];await r.tick(100);r.motion=0;
 for(let i=0;i<30&&!placedIn('M2','Y',from);i++)await r.tick(100);for(let i=0;i<5;i++)await r.tick(100);
 const defXyz=placedIn('M2','Y',from);assert.ok(defXyz&&defXyz.track.id!==ids.R&&defXyz.track.position==='defense','the Defense Position Xyz is placed as a new card');
 assert.equal(trackOf(ids.R)?.under,defXyz!.track.id,'the Attack Position monster is under it');assert.equal(trackOf(ids.R)?.cardId,'R');
 for(let i=0;i<10;i++)await r.tick(100);r.outlines=[deckOutline,{...gy},onP];looks={M3:lookX2};names={M3:'X2'};
 // The player takes the M2 stack away: both leave the field.
 for(let i=0;i<40&&!(trackOf(ids.R)?.removed&&trackOf(defXyz!.track.id)?.removed);i++)await r.tick(100);
 assert.ok(trackOf(ids.R)?.removed&&trackOf(defXyz!.track.id)?.removed,'a lifted stack leaves the field');
 setKnown(kn.filter(k=>k.id!==ids.R));
 // Temple of the Kings (K) in the Field Zone, partly covered by a new monster N in M1. K stays on the field.
 for(let i=0;i<10;i++)await r.tick(100);
 const fieldCard=card(.04,.35,.1,.15),cover=card(.115,.35,.1,.15);
 from=r.events.length;looks={M3:lookX,FIELD:lookK};names={M3:'X',FIELD:'K'};r.outlines=[deckOutline,{...gy},onP,fieldCard];
 for(let i=0;i<30&&!placedIn('FIELD','K',from);i++)await r.tick(100);
 ids.K=placedIn('FIELD','K',from)!.track.id;r.watcher.confirm(ids.K,'K');setKnown([...kn,{id:ids.K,zone:'FIELD',cardId:'K'}]);for(let i=0;i<15;i++)await r.tick(100);
 looks={M3:lookX,FIELD:lookK,M1:lookN};names={M3:'X',FIELD:'K',M1:'N'};r.outlines=[deckOutline,{...gy},onP,cover];
 for(let i=0;i<30&&!placedIn('M1','N',from);i++)await r.tick(100);for(let i=0;i<10;i++)await r.tick(100);
 assert.ok(placedIn('M1','N',from),'the covering monster is placed in M1');
 assert.equal(r.events.slice(from).some(e=>e.track.id===ids.K&&(e.type==='removed'||e.type==='moved')),false,'Temple stays in the Field Zone');
 assert.equal(trackOf(ids.K)?.under,undefined,'a neighbour in M1 is not a card on top: Temple keeps its own zone');assert.equal(trackOf(ids.K)?.removed,false);
 // GY log: Apophis -> Temple -> Man with the Mark, a hand over the pile each time. Count 3, in order.
 r.outlines=[deckOutline,onP,cover];r.appearanceAt=c=>looks[zoneOf(c)]??mat;
 for(let i=0;i<30&&!r.watcher.getSnapshot().missingPiles?.includes('GY');i++)await r.tick(100);
 setKnown(kn.filter(k=>k.zone!=='GY'));const pile:string[]=[];
 const land=async(cardId:string,seed:number)=>{
  const before=r.events.length;r.touchedAt=c=>zoneOf(c)==='GY'?.1:0;r.motionAt=c=>zoneOf(c)==='GY'?.2:0;await r.tick(100);await r.tick(100);
  looks={...looks,GY:look(seed)};names={...names,GY:cardId};r.outlines=[deckOutline,onP,cover,{...gy}];await r.tick(100);r.touchedAt=undefined;r.motionAt=undefined;
  for(let i=0;i<30&&!placedIn('GY',cardId,before);i++)await r.tick(100);
  const e=placedIn('GY',cardId,before);assert.ok(e,`${cardId} goes on the GY`);pile.push(e!.track.id);
  setKnown([...kn,{id:e!.track.id,zone:'GY',cardId}]);for(let i=0;i<5;i++)await r.tick(100);
 };
 await land('APO',41);await land('TMP',43);
 // A hand passes over the pile: a re-read of the same top is not a new card.
 const passFrom=r.events.length;r.touchedAt=c=>zoneOf(c)==='GY'?.1:0;r.motionAt=c=>zoneOf(c)==='GY'?.2:0;await r.tick(100);await r.tick(100);r.touchedAt=undefined;r.motionAt=undefined;
 for(let i=0;i<15;i++)await r.tick(100);
 assert.equal(r.events.slice(passFrom).some(e=>(e.type==='placed'||e.type==='moved'||e.type==='removed')&&(e.track.zone==='GY'||pile.includes(e.track.id))),false,'a hand over the pile changes nothing');
 await land('MWM',47);
 // Review r1 H9: an unreadable top (prompt, glue pushes "Unknown card") does not take the next card's identity.
 {const before=r.events.length;r.tierAt=c=>zoneOf(c)==='GY'?'low match':'sure';r.touchedAt=c=>zoneOf(c)==='GY'?.1:0;r.motionAt=c=>zoneOf(c)==='GY'?.2:0;await r.tick(100);await r.tick(100);
  looks={...looks,GY:look(67)};names={...names,GY:'UNK'};await r.tick(100);r.touchedAt=undefined;r.motionAt=undefined;
  for(let i=0;i<30&&!r.events.slice(before).some(e=>e.type==='prompt'&&e.track.zone==='GY');i++)await r.tick(100);
  const unknown=r.events.slice(before).find(e=>e.type==='prompt'&&e.track.zone==='GY');assert.ok(unknown,'an unreadable GY top asks for its name');
  setKnown([...kn,{id:unknown!.track.id,zone:'GY'}]);r.tierAt=undefined;for(let i=0;i<5;i++)await r.tick(100);
  const next=r.events.length;r.touchedAt=c=>zoneOf(c)==='GY'?.1:0;r.motionAt=c=>zoneOf(c)==='GY'?.2:0;await r.tick(100);await r.tick(100);
  looks={...looks,GY:look(71)};names={...names,GY:'NXT'};await r.tick(100);r.touchedAt=undefined;r.motionAt=undefined;
  for(let i=0;i<30&&!placedIn('GY','NXT',next);i++)await r.tick(100);
  const pushed=placedIn('GY','NXT',next);assert.ok(pushed&&pushed.track.id!==unknown!.track.id,'the next card is a new entry, not the Unknown one renamed');
  setKnown([...kn,{id:pushed!.track.id,zone:'GY',cardId:'NXT'}]);for(let i=0;i<5;i++)await r.tick(100);
  assert.equal(kn.filter(k=>k.zone==='GY').length,5,'GY count: 3 + Unknown + 1');}
 assert.deepEqual(kn.filter(k=>k.zone==='GY').map(k=>k.cardId),['APO','TMP','MWM',undefined,'NXT'],'order: Apophis, Temple, Man with the Mark, Unknown, next');assert.equal(new Set(pile).size,3,'three cards, three refs');
 // One second of heavy blur, then a hand passes: the GY still has 3 cards, nothing goes to the hand.
 r.frameSharpness=100;for(let i=0;i<5;i++)await r.tick(100);
 const blurFrom=r.events.length,sharpLooks=looks;r.frameSharpness=10;r.detail=1;looks=Object.fromEntries(Object.entries(looks).map(([z,v])=>[z,v.map(()=>.45)]));r.outlines=[deckOutline,onP];for(let i=0;i<10;i++)await r.tick(100);
 looks=sharpLooks;r.frameSharpness=100;r.detail=20;r.outlines=[deckOutline,onP,cover,{...gy}];r.touchedAt=c=>zoneOf(c)==='GY'?.1:0;r.motionAt=c=>zoneOf(c)==='GY'?.2:0;await r.tick(100);await r.tick(100);r.touchedAt=undefined;r.motionAt=undefined;
 for(let i=0;i<15;i++)await r.tick(100);
 assert.equal(r.watcher.getSnapshot().missingPiles?.includes('GY'),false,'a blurred pile is never picked up');
 assert.equal(r.events.slice(blurFrom).some(e=>e.type==='removed'||e.type==='placed'&&e.track.zone==='GY'),false,'nothing leaves and nothing is added');
 // Owner on :3000: "my shadow leans forward, it covers the card a bit, and in certain
 // cases the card disappears". Soft shadow blobs (30-70% darker, soft edge) move over
 // a known card while the detector loses it; then a shadow from above covers the whole
 // board. The card is never removed. A card really lifted under a shadow still leaves
 // within 1.5 s after the shadow settles.
 {
  const s=fieldRig();t.after(()=>s.watcher.dispose());const scal=zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]);s.watcher.setCalibration(scal);
  const art=Array.from({length:288},(_,i)=>((Math.floor(i/3)*17+(i%3)*31)%251)/255),floor=Array(288).fill(.2),spot=card(.4,.35,.1,.15);
  // Soft blob on the 8x12 patch: darkening `dark` inside radius r around (cx,cy), logistic edge.
  const shade=(patch:number[],dark:number,cx:number,cy:number,radius:number)=>patch.map((v,i)=>{const p=Math.floor(i/3),d=Math.hypot((p%8)/7-cx,Math.floor(p/8)/11-cy);return v*(1-dark/(1+Math.exp((d-radius)/.12)));});
  s.outlines=[spot];s.appearanceAt=c=>zones.fieldCenter(c).x>.4&&zones.fieldCenter(c).x<.5?art:floor;s.frameSharpness=100;
  for(let i=0;i<8;i++)await s.tick();const sid=s.events.find(e=>e.type==='placed')!.track.id;s.watcher.confirm(sid,'A');s.known=[{id:sid,zone:'M3',cardId:'A'}];
  assert.ok(s.keeps.length>=1,'the detector is asked to keep the known card at a lower score');
  const removed=()=>s.events.filter(e=>e.type==='removed'&&e.track.id===sid).length;
  for(const dark of [.3,.5,.7]){
   // The shadow sweeps over the card (the detector loses it), then rests on it for 3 s.
   s.outlines=[];
   for(let k=0;k<10;k++){const cx=-.5+k*.2;s.shadow={share:.3,changed:.05};s.motionAt=c=>zones.fieldCenter(c).x>.4&&zones.fieldCenter(c).x<.5?.03:0;s.appearanceAt=c=>zones.fieldCenter(c).x>.4&&zones.fieldCenter(c).x<.5?shade(art,dark,cx,.5,.6):shade(floor,dark,.5,.5,2);await s.tick(100);}
   s.motionAt=undefined;s.shadow={share:.3,changed:0};
   for(let k=0;k<30;k++)await s.tick(100);
   assert.equal(removed(),0,`a card under a ${dark*100}% soft shadow stays`);
   s.shadow={share:0,changed:.3};s.outlines=[spot];s.appearanceAt=c=>zones.fieldCenter(c).x>.4&&zones.fieldCenter(c).x<.5?art:floor;for(let k=0;k<5;k++)await s.tick(100);s.shadow=undefined;
  }
  // A shadow from above over the whole board: everything 60% darker, the detector sees nothing.
  s.outlines=[];s.shadow={share:.9,changed:.9};s.appearanceAt=c=>zones.fieldCenter(c).x>.4&&zones.fieldCenter(c).x<.5?art.map(v=>v*.4):floor.map(v=>v*.4);await s.tick(100);
  s.shadow={share:.9,changed:0};for(let k=0;k<30;k++)await s.tick(100);
  assert.equal(removed(),0,'a shadow from above over the whole board removes nothing');
  assert.equal(s.watcher.getSnapshot().shadow?.share,.9,'the debug line shows the shadow share');
  // Lifted under the shadow: the arm (and its shadow) moves, settles, the spot shows dark mat only.
  s.shadow={share:.9,changed:.05};s.motionAt=c=>zones.fieldCenter(c).x>.4&&zones.fieldCenter(c).x<.5?.2:0;s.appearanceAt=()=>floor.map(v=>v*.4);
  for(let k=0;k<3;k++)await s.tick(100);
  assert.equal(s.watcher.getSnapshot().shadow?.hold,true,'removal holds while the shadow moves');
  s.motionAt=undefined;s.shadow={share:.9,changed:0};const settled=s.at;
  for(let k=0;k<30&&!removed();k++)await s.tick(100);
  assert.equal(removed(),1,'a card lifted under a shadow is removed');assert.ok(s.at-settled<=1500,`removed ${s.at-settled} ms after the shadow settled`);
 }
 // Owner: the camera was blurry for a moment and cards were removed. A blurred frame
 // (sharpness far below its recent baseline) is never "no outline" evidence, for field
 // cards or piles; removals hold until 0.5 s after it, then re-check.
 {
  const b=fieldRig();t.after(()=>b.watcher.dispose());const bcal=zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]);b.watcher.setCalibration(bcal);
  const art=Array.from({length:288},(_,i)=>((Math.floor(i/3)*17+(i%3)*31)%251)/255),floor=Array(288).fill(.2),spot=card(.4,.35,.1,.15),pile=card(.84,.35,.1,.15);
  b.outlines=[spot,pile];b.appearanceAt=c=>zones.fieldCenter(c).x>.4&&zones.fieldCenter(c).x<.5?art:floor;b.frameSharpness=100;b.known=[{id:'gy-top',zone:'GY',cardId:'B'}];
  for(let i=0;i<8;i++)await b.tick();const bid=b.events.find(e=>e.type==='placed'&&e.track.zone==='M3')!.track.id;b.watcher.confirm(bid,'A');b.known=[{id:'gy-top',zone:'GY',cardId:'B'},{id:bid,zone:'M3',cardId:'A'}];
  b.frameSharpness=30;b.outlines=[];b.appearanceAt=()=>Array(288).fill(.45);for(let k=0;k<12;k++)await b.tick(100);
  assert.equal(b.watcher.isBlurred(),true);assert.ok(b.watcher.frameSharpness().ratio<.5);assert.equal(b.watcher.getSnapshot().blur?.hold,true,'debug: blur · hold');
  assert.equal(b.events.some(e=>e.type==='removed'),false,'a blurred camera removes no card');assert.equal(b.watcher.getSnapshot().missingPiles?.includes('GY'),false,'nor a pile');
  b.frameSharpness=100;b.outlines=[spot,pile];b.appearanceAt=c=>zones.fieldCenter(c).x>.4&&zones.fieldCenter(c).x<.5?art:floor;for(let k=0;k<10;k++)await b.tick(100);
  assert.equal(b.events.some(e=>e.type==='removed'),false);assert.equal(b.watcher.isBlurred(),false);
 }
 // Owner: the mat is EMPTY but a face-down card stays in S3 (a twin with no live track;
 // arms move at the mat edges, so the "empty mat" rule never runs). A stale face-down
 // candidate with a huge box hangs over M4-M1. The S3 twin is removed within ~1.5 s,
 // the re-sync list names it, Scan field removes it again after an Undo, and the
 // candidate expires; a box larger than two zones never starts a card.
 {
  const e=fieldRig();t.after(()=>e.watcher.dispose());const ecal=zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]);e.watcher.setCalibration(ecal);
  const darkMat=Array(288).fill(.12),back=Array.from({length:288},(_,i)=>.1+(i%5)*.01);
  e.appearanceAt=()=>darkMat;e.frameSharpness=100;e.known=[{id:'s3-set',zone:'S3',faceDown:true,position:'defense'}];
  // Arms at both mat edges: localized motion every frame.
  e.motionRegion={x:.0,y:.1,w:.08,h:.8};e.motionAt=c=>{const b=boundsOf(c.quad);return b.w>.9?.02:zones.fieldCenter(c).x<.1||zones.fieldCenter(c).x>.9?.2:0;};
  const huge={...card(.12,.3,.6,.45),kind:'face-down' as const,confidence:.6},small={...card(.68,.35,.1,.15),kind:'face-down' as const,confidence:.9};
  e.outlines=[huge,small];e.appearanceAt=c=>zones.fieldCenter(c).x>.6&&zones.fieldCenter(c).x<.8?back:darkMat;for(let k=0;k<3;k++)await e.tick(100);
  assert.equal(e.watcher.getSnapshot().tracks.some(t=>boundsOf(t.card.quad).w>.5),false,'a box larger than two zones starts no card');
  e.outlines=[];e.appearanceAt=()=>darkMat;const emptyFrom=e.at;
  for(let k=0;k<30&&!e.events.some(x=>x.type==='removed'&&x.track.id==='s3-set');k++)await e.tick(100);
  const gone=e.events.find(x=>x.type==='removed'&&x.track.id==='s3-set');
  assert.ok(gone,'the face-down S3 twin with no live track leaves the empty mat');assert.ok(e.at-emptyFrom<=1500,`S3 removed after ${e.at-emptyFrom} ms`);assert.equal(gone.track.faceDown,true);
  assert.ok(gone.removedAt!-gone.track.removedFrameAt!>=250,'the first missing scan dates the departure window');
  assert.deepEqual(e.watcher.getSnapshot().missingTwins,['s3-set'],'the re-sync gets the missing twin');
  for(let k=0;k<25;k++)await e.tick(100);
  assert.equal(e.watcher.getSnapshot().tracks.some(t=>t.state==='candidate'&&!t.removed),false,'the stale candidate expired');
  // The player Undoes the removal (twin back in S3). After the retries, Scan field removes it again.
  for(let k=0;k<60;k++)await e.tick(100);const beforeScan=e.events.filter(x=>x.type==='removed'&&x.track.id==='s3-set').length;
  e.watcher.scanNow();for(let k=0;k<10&&e.events.filter(x=>x.type==='removed'&&x.track.id==='s3-set').length===beforeScan;k++)await e.tick(100);
  assert.ok(e.events.filter(x=>x.type==='removed'&&x.track.id==='s3-set').length>beforeScan,'Scan field removes it');
 }
});

test('unchanged face-down sleeve matching the mat is never removed by the fast absence path',async()=>{
 let at=0;
 const outline={...card(.3,.3),kind:'face-down' as const};
 const patch=Array(288).fill(0),halo=Array(192).fill(0);
 const crop={width:96,height:140,data:new Uint8ClampedArray(96*140*4)};
 const events:field.FieldEvent[]=[];
 const watcher=field.createFieldWatcher({profile:yugioh,
  recognizer:{detectCards:async()=>[structuredClone(outline)],recognize:async()=>sureResult()},
  buffer:{sample:async()=>({frame:frame as ImageData,at})},
  getKnownCards:()=>[{id:'dark-sleeve',zone:'M2',card:structuredClone(outline),faceDown:true}],
  now:()=>at,hidden:()=>false,
  analyze:()=>({crop:()=>crop,motion:()=>0,motionOutside:()=>0,sharpness:()=>20,appearance:()=>patch,halo:()=>halo}),clone:async f=>f});
 watcher.subscribe(event=>{if(event.type!=='reading')events.push(event);});
 try{
  for(let i=0;i<30;i++){at+=100;await watcher.tick();}
  assert.equal(events.filter(event=>event.type==='removed').length,0);
  assert.equal(events.filter(event=>event.type==='placed').length,0);
  assert.equal(watcher.getSnapshot().tracks.filter(track=>!track.removed).length,1);
  assert.equal(watcher.getSnapshot().tracks[0].id,'dark-sleeve');
 }finally{watcher.dispose();}
});


test('owner M3: a revealed sideways Set flips upright on its original ref within 700 ms',async()=>{
 const r=fieldRig();r.outlines=[card(.44,.3,.12,.2)];
 for(let i=0;i<12;i++)await r.tick(100);
 const id=r.events.find(e=>e.type==='placed')!.track.id;r.watcher.confirm(id,'A');r.known=[{id,zone:'M3',cardId:'A',faceDown:false}];
 r.outlines=[{...card(.4,.34,.2,.12),kind:'face-down'}];r.appearance=Array(12).fill(.9);r.motion=.2;await r.tick(33);r.motion=0;
 for(let i=0;i<20&&!r.events.some(e=>e.type==='flipped'&&e.track.faceDown);i++)await r.tick(33);
 assert.ok(r.events.some(e=>e.type==='flipped'&&e.track.faceDown),'front becomes a revealed Set');
 r.watcher.confirm(id);r.known=[{id,zone:'M3',faceDown:true,position:'defense'}];r.events.length=0;
 r.outlines=[{...card(.44,.3,.12,.175),confidence:.65}];r.appearance=Array.from({length:12},(_,i)=>i%2?.6:.2);r.motion=.2;await r.tick(33);r.motion=0;
 const from=r.at;for(let i=0;i<21&&!r.events.some(e=>e.type==='placed'&&!e.track.faceDown);i++)await r.tick(33);
 const reveal=r.events.find(e=>e.type==='placed'&&!e.track.faceDown);assert.ok(reveal,JSON.stringify(r.watcher.getSnapshot()));
 assert.equal(reveal.track.id,id);assert.equal(reveal.track.zone,'M3');assert.equal(reveal.track.position,'attack');assert.ok(r.at-from<700);assert.equal(r.reads,2);assert.equal(r.events.some(e=>e.type==='prompt'),false);r.watcher.dispose();
});


test('owner white back: a calibrated face-up M3 becomes a sideways revealed Set within 400 ms',async()=>{
 for(const kind of ['face-down','face-up'] as const){
  const r=fieldRig('sure',20,undefined,{width:160,height:90});
  r.watcher.setCalibration(zones.createFieldCalibration([{x:.11,y:.25},{x:.84,y:.84}],{playerSide:'bottom',mirrored:false}));
  r.outlines=[card(.43,.38,.1,.259)];for(let i=0;i<12;i++)await r.tick(100);
  const id=r.events.find(e=>e.type==='placed')!.track.id;r.watcher.confirm(id,'A');r.known=[{id,zone:'M3',cardId:'A',faceDown:false}];r.events.length=0;
  r.cropAt=()=>({width:96,height:140,data:new Uint8ClampedArray(96*140*4).fill(245)});
  r.outlines=[{...card(.407,.421,.146,.178),kind,confidence:.45}];r.appearance=Array(12).fill(.96);r.motion=.2;await r.tick(33);r.motion=0;
  const from=r.at;for(let i=0;i<12&&!r.events.some(e=>e.type==='flipped');i++)await r.tick(33);
  const set=r.events.find(e=>e.type==='flipped');assert.ok(set,`${kind}: ${JSON.stringify(r.watcher.getSnapshot())}`);
  assert.equal(set.track.id,id);assert.equal(set.track.zone,'M3');assert.equal(set.track.position,'defense');assert.equal(set.track.faceDown,true);assert.ok(r.at-from<400);assert.equal(r.reads,1);assert.equal(r.events.some(e=>e.type==='prompt'),false);r.watcher.dispose();
 }
});


// Owner S2 (Apophis): a revealed card turned face-down again in its zone is a flip, never a return to the hand.
// A positively evidenced sleeve keeps the same physical ref; ambiguous backs now require the presence prompt.
// Lifted to turn it over (out of view for a moment), the back that comes back to the zone keeps the same ref.
test('a face-up card turned face-down in its zone flips in place, also after a lift; it never leaves to the hand',async()=>{
 const r=fieldRig('sure',20,undefined,{width:160,height:90});
 r.watcher.setCalibration(zones.createFieldCalibration([{x:.11,y:.25},{x:.84,y:.84}],{playerSide:'bottom',mirrored:false}));
 const front=card(.43,.38,.1,.259),art=Array.from({length:288},(_,i)=>((Math.floor(i/3)*17+(i%3)*31)%251)/255),sleeve=Array(288).fill(.92),mat=Array(288).fill(.2);
 r.outlines=[front];r.appearanceAt=()=>art;for(let i=0;i<12;i++)await r.tick(100);
 const id=r.events.find(e=>e.type==='placed')!.track.id;r.watcher.confirm(id,'A');r.known=[{id,zone:'M3',cardId:'A',faceDown:false}];r.events.length=0;
 r.cropAt=()=>fieldCrop({...front,kind:'face-down'});r.outlines=[{...front,kind:'face-down',confidence:.43}];r.appearanceAt=()=>sleeve;r.motion=.2;await r.tick(33);r.motion=0;
 for(let i=0;i<20&&!r.events.some(e=>e.type==='flipped');i++)await r.tick(67);
 const flip=r.events.find(e=>e.type==='flipped');assert.ok(flip,JSON.stringify(r.watcher.getSnapshot().debug?.reasons));
 assert.equal(flip.track.id,id);assert.equal(flip.track.faceDown,true);assert.equal(r.events.some(e=>e.type==='removed'),false);
 r.watcher.dispose();
 // Lifted to turn it over: the spot is clear mat for two full scans (removed), then the back is put down in the zone.
 for(const scenario of ['soon','late','stack']){
  const l=fieldRig('sure',20,undefined,{width:160,height:90});
  const grid=zones.createFieldCalibration([{x:.11,y:.25},{x:.84,y:.84}],{playerSide:'bottom',mirrored:false});
  l.watcher.setCalibration(grid);
  l.outlines=[front];l.appearanceAt=()=>art;for(let i=0;i<12;i++)await l.tick(100);
  const ref=l.events.find(e=>e.type==='placed')!.track.id;l.watcher.confirm(ref,'A');l.known=[{id:ref,zone:'M3',cardId:'A',faceDown:false}];l.events.length=0;
  l.outlines=[];l.appearanceAt=()=>mat;for(let i=0;i<12&&!l.events.some(e=>e.type==='removed');i++)await l.tick(333);
  const first=l.events.find(e=>e.type==='removed'&&e.track.id===ref);assert.ok(first,'the lift is seen');
  if(scenario==='late'){
   for(let i=0;i<32;i++)await l.tick(333);
   const removals=l.events.filter(e=>e.type==='removed'&&e.track.id===ref);
   assert.ok(removals.length>1,'missing twin retries the removal');
   assert.ok(removals.every(e=>e.removedAt===first.removedAt&&e.track.lastSeen===first.track.lastSeen));
  }
  l.events.length=0;l.known=[{id:ref,zone:'HAND',cardId:'A'}];
  if(scenario==='stack')l.watcher.setCalibration(grid); // The old quad still gives scale after calibration clears the learned size.
  const outline=scenario==='stack'?card(.424,.363,.112,.290):front;
  l.cropAt=()=>fieldCrop({...front,kind:'face-down'});l.outlines=[{...outline,kind:'face-down',confidence:.43}];l.appearanceAt=()=>sleeve;
  for(let i=0;i<20;i++)await l.tick(67);
  const sets=l.events.filter(e=>e.track.faceDown&&(e.type==='flipped'||e.type==='placed'));
  if(scenario==='soon')assert.deepEqual(sets.map(e=>[e.type,e.track.id,e.removedAt]),[['flipped',ref,first.removedAt]]);
  if(scenario==='late'){assert.equal(sets[0]?.type,'placed');assert.notEqual(sets[0].track.id,ref);}
  if(scenario==='stack')assert.deepEqual(sets,[],'a deck stack never becomes a Set');
  l.watcher.dispose();
 }
});

test('a Set keeps its ref on a quick return even after a proven vacancy',async()=>{
 const r=fieldRig('sure',20,undefined,{width:160,height:90},{zoomSets:true});
 try{
  r.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));
  const front=card(.62,.72,.085,.22),back={...front,kind:'face-down' as const};
  const mat=Array.from({length:288},(_,i)=>[.58,.35,.25][i%3]+(Math.floor(i/3)%2)*.07);
  const sleeve=Array(288).fill(.92);
  r.outlines=[];r.appearanceAt=()=>mat;
  for(let i=0;i<12;i++)await r.tick(500);
  r.outlines=[back];r.appearanceAt=()=>sleeve;
  for(let i=0;i<12;i++)await r.tick(100);
  const first=r.events.find(e=>e.type==='placed'&&e.track.faceDown)!;
  assert.equal(first?.track.zone,'S4');
  const ref=first.track.id;
  r.watcher.confirm(ref);
  r.known=[{id:ref,zone:'S4',faceDown:true}];
  r.outlines=[];r.appearanceAt=()=>Array(288).fill(.2);
  for(let i=0;i<10&&!r.events.some(e=>e.type==='removed');i++)await r.tick(100);
  const removed=r.events.find(e=>e.type==='removed');
  assert.equal(removed?.track.id,ref);
  assert.equal(typeof removed.evidence?.emptyProofAt,'number');
  r.events.length=0;
  r.outlines=[back];r.appearanceAt=()=>sleeve;
  for(let i=0;i<10;i++)await r.tick(100);
  assert.equal(r.events.find(e=>e.type==='moved')?.track.id,ref);
  assert.equal(r.watcher.getSnapshot().tracks.find(t=>t.id===ref)?.emptyProofAt,undefined);
  assert.ok(!r.events.some(e=>e.type==='placed'));
  r.outlines=[];r.appearanceAt=()=>mat;
  // A palm can look like the mat inside the outline but cover much more of the cell.
  r.touchedAt=c=>Math.max(...c.quad.map(p=>p.x))-Math.min(...c.quad.map(p=>p.x))>.1?.4:.07;
  r.skinNearAt=()=>.15;
  for(let i=0;i<10;i++)await r.tick(100);
  assert.ok(!r.events.some(e=>e.type==='removed'));
  // The exposed artwork still registers skin near the old sleeve.
  for(const departed of [false,true]){
   r.events.length=0;
   r.outlines=[];r.appearanceAt=()=>mat;r.touchedAt=()=>.07;r.skinNearAt=()=>.15;
   for(let i=0;i<10&&!r.events.some(e=>e.type==='removed');i++)await r.tick(100);
   const removal=r.events.find(e=>e.type==='removed');
   assert.equal(removal?.track.id,ref,'the learned mat is visible at the old Set footprint');
   assert.equal(removal.evidence?.basis,'pixel');
   assert.equal(removal.evidence?.emptyProofAt,r.at);
   if(departed){
    r.known=[{id:ref,zone:'HAND',cardId:'B',faceDown:true}];
    for(let i=0;i<16;i++)await r.tick(500);
   }
   r.events.length=0;
   r.touchedAt=undefined;r.skinNearAt=undefined;
   r.outlines=[back];r.appearanceAt=()=>sleeve;
   for(let i=0;i<10&&!r.events.some(e=>e.type==='moved');i++)await r.tick(100);
   const returned=r.events.find(e=>e.type==='moved'&&e.track.faceDown);
   assert.equal(returned?.track.id,ref);
   assert.equal(returned.track.zone,'S4');
   assert.equal(returned.removedAt,removal.removedAt);
   assert.ok(!r.events.some(e=>e.type==='placed'));
   r.watcher.confirm(ref);
   r.known=[{id:ref,zone:'S4',faceDown:true}];
  }
  r.events.length=0;
  r.outlines=[front];r.appearanceAt=()=>Array.from({length:288},(_,i)=>i%2?.6:.2);
  for(let i=0;i<10&&!r.events.some(e=>e.type==='placed'&&!e.track.faceDown);i++)await r.tick(100);
  const reveal=r.events.find(e=>e.type==='placed'&&!e.track.faceDown);
  assert.equal(reveal?.track.id,ref);
  assert.equal(reveal?.track.cardId,'A');
 }finally{r.watcher.dispose();}
});

test('a settled same-cell flip follows the announced front after the detector follows the lift',async()=>{
 const r=fieldRig('sure',20,undefined,{width:1600,height:900},{zoomSets:true});
 try{
  r.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));
  const front=card(.45,.75,.08,.21),lift=card(.50,.75,.08,.21);
  const art=Array.from({length:288},(_,i)=>((Math.floor(i/3)*17+(i%3)*31)%251)/255);
  const sleeve=Array(288).fill(.78),inS3=(c:DetectedQuad)=>Math.abs(zones.fieldCenter(c).x-.5)<.067&&zones.fieldCenter(c).y>2/3;
  r.outlines=[front];r.appearanceAt=c=>inS3(c)?art:Array(288).fill(.2);
  for(let i=0;i<12;i++)await r.tick(100);
  const placed=r.events.find(e=>e.type==='placed')!;
  r.known=[{id:placed.track.id,zone:'S3',cardId:'A',faceDown:false}];
  r.watcher.confirm(placed.track.id,'A');
  r.outlines=[lift];r.motion=.1;
  await r.tick(100);
  assert.deepEqual(r.watcher.getSnapshot().tracks.find(t=>t.id===placed.track.id)?.card.quad,lift.quad,'the detector followed the lifted card');
  r.outlines=[];
  r.appearanceAt=c=>inS3(c)?sleeve:Array(288).fill(.2);
  r.cropAt=c=>c.blind?fieldCrop({...c,kind:'face-down'}):undefined!;
  r.motion=0;
  for(let i=0;i<8;i++)await r.tick(100);
  assert.deepEqual(r.events.filter(e=>e.type==='flipped'||e.type==='removed').map(e=>[e.type,e.track.id]),[['flipped',placed.track.id]]);
 }finally{r.watcher.dispose();}
});

// Owner cleared the field: S2, S4, M3 and FIELD stayed ~10 s while an arm lay on the mat at the far side.
// A hand/arm or a moving shadow holds only the removals of the cards it lies over; a clear spot
// elsewhere is removed after two empty full scans (~1 s).
test('a removal hold for a hand, arm or moving shadow is local to the cards it covers or touches',async()=>{
 const r=fieldRig('sure',20,undefined,{width:160,height:90});
 r.watcher.setCalibration(zones.createFieldCalibration([{x:.11,y:.25},{x:.84,y:.84}],{playerSide:'bottom',mirrored:false}));
 const art=Array.from({length:288},(_,i)=>((Math.floor(i/3)*17+(i%3)*31)%251)/255),mat=Array(288).fill(.2),left=card(.22,.38,.1,.259),mid=card(.43,.38,.1,.259);
 const near=(c:DetectedQuad)=>zones.fieldCenter(c).x<.33;
 r.outlines=[left,mid];r.appearanceAt=()=>art;for(let i=0;i<12;i++)await r.tick(100);
 const placed=r.events.filter(e=>e.type==='placed'),ids=placed.map(e=>e.track.id);assert.equal(placed.length,2);
 for(const e of placed)r.watcher.confirm(e.track.id,'A');r.known=placed.map(e=>({id:e.track.id,zone:e.track.zone,cardId:'A',faceDown:false}));r.events.length=0;
 const leftId=placed.find(e=>near(e.track.card))!.track.id,midId=ids.find(id=>id!==leftId)!;
 // The arm covers the left card and its shadow moves there; the middle card is lifted.
 const moved=new Uint8Array(32*24);for(let y=7;y<17;y++)for(let x=4;x<10;x++)moved[y*32+x]=1;
 r.skinNearAt=c=>near(c)?.2:0;r.occludedAt=near;r.outlines=[];r.appearanceAt=()=>mat;const from=r.at;
 for(let i=0;i<10&&!r.events.some(e=>e.type==='removed');i++){r.shadow={share:.3,changed:.05,moved,gx:32,gy:24};await r.tick(150);}
 const gone=r.events.filter(e=>e.type==='removed').map(e=>e.track.id);
 assert.deepEqual(gone,[midId],JSON.stringify(r.watcher.getSnapshot().debug?.reasons));assert.ok(r.at-from<=1500,`removed after ${r.at-from} ms`);
 for(let i=0;i<6;i++){r.shadow={share:.3,changed:.05,moved,gx:32,gy:24};await r.tick(150);}
 assert.equal(r.events.some(e=>e.type==='removed'&&e.track.id===leftId),false,'the card under the arm stays');
 // The arm leaves: the left card goes too.
 r.skinNearAt=undefined;r.occludedAt=undefined;r.shadow=undefined;const after=r.at;for(let i=0;i<12&&!r.events.some(e=>e.type==='removed'&&e.track.id===leftId);i++)await r.tick(150);
 assert.ok(r.events.some(e=>e.type==='removed'&&e.track.id===leftId));assert.ok(r.at-after<=1500,`left after ${r.at-after} ms`);r.watcher.dispose();
});

// Owner S4/S3 (Apophis, plain white sleeve, back .20): the track stayed up or hid, so the board never got a flip. A weak back
// that rests on the mat and shows a sleeve unlike the mat counts: the front turns down, the track stays visible with a rest
// time for the board, and Scan field reports the box. The same weak box over plain mat (a card that left) is no back.
test('a weak white back resting on the mat turns a bound front down; a weak box over plain mat does not',async()=>{
 const front=card(.43,.6,.1,.2),art=Array.from({length:288},(_,i)=>((Math.floor(i/3)*17+(i%3)*31)%251)/255),sleeve=Array(288).fill(.92),mat=Array(288).fill(.2);
 const placed=async(confidence=.2)=>{
  const r=fieldRig('sure',20,undefined,{width:160,height:90});
  r.watcher.setCalibration(zones.createFieldCalibration([{x:.11,y:.25},{x:.84,y:.84}],{playerSide:'bottom',mirrored:false}));
  r.outlines=[front];r.appearanceAt=()=>art;for(let i=0;i<12;i++)await r.tick(100);
  const {id,zone}=r.events.find(e=>e.type==='placed')!.track;r.watcher.confirm(id,'A');r.known=[{id,zone,cardId:'A',faceDown:false}];r.events.length=0;
  r.cropAt=()=>{const width=96,height=140,data=new Uint8ClampedArray(width*height*4);for(let y=0;y<height;y++)for(let x=0;x<width;x++){const e=Math.exp(-(((x-48)/20)**2+((y-70)/28)**2));data.set([150+60*e,150,150-60*e,255],(y*width+x)*4);}return {width,height,data};};r.outlines=[{...front,kind:'face-down',confidence,cell:true}];
  return {r,id};
 };
 const {r,id}=await placed();r.appearanceAt=()=>sleeve;r.cropAt=()=>fieldCrop({...front,kind:'face-down'});
 for(let i=0;i<20&&!r.events.some(e=>e.type==='flipped');i++)await r.tick(100);
 const flip=r.events.find(e=>e.type==='flipped');assert.ok(flip,JSON.stringify(r.watcher.getSnapshot().debug?.reasons));
 assert.equal(flip.track.id,id);assert.equal(flip.track.faceDown,true);
 await r.tick(100);await r.tick(100);
 const seen=r.watcher.getSnapshot().tracks.find(t=>t.id===id)!;
 assert.equal(seen.faceDown,true);assert.equal(seen.visible,true,'a resting weak back is not hidden');assert.equal(typeof seen.restSince,'number');
 r.watcher.scanNow();for(let i=0;i<6;i++)await r.tick(100);
 assert.deepEqual(r.watcher.getSnapshot().lastScanBacks,[flip.track.zone]);r.watcher.dispose();
 // A back in one Scan pass only is not evidence.
 const once=(await placed()).r;once.appearanceAt=()=>sleeve;once.cropAt=()=>fieldCrop({...front,kind:'face-down'});for(let i=0;i<20;i++)await once.tick(100);
 once.watcher.scanNow();const box=[{...front,kind:'face-down' as const,confidence:.2,cell:true}];
 for(let i=0;i<6;i++){once.outlines=i===0?box:[];await once.tick(100);}
 assert.deepEqual(once.watcher.getSnapshot().lastScanBacks??[],[]);once.watcher.dispose();
 // None of these is a back: a weak box over plain mat, glare on a third of the art, a flat dark object, a printed mat with no empty
 // baseline, a hand beside the sleeve, a moving shadow over it.
 const glare=art.map((v,i)=>Math.floor(Math.floor(i/3)/8)<4?.97:v);
 // A .3 box gets no shortcut: glare, a dark object and a printed mat under it stay fronts.
 for(const [name,look] of [['.3 glare',glare],['.3 flat dark object',Array(288).fill(.45)],['.3 printed mat',Array(288).fill(.3)]] as const){
  const {r:other}=await placed(.3);other.appearanceAt=()=>look as number[];
  for(let i=0;i<25;i++)await other.tick(100);
  assert.equal(other.events.some(e=>e.type==='flipped'),false,name);other.watcher.dispose();
 }
 for(const [name,look,extra] of [['plain mat',mat],['glare',glare],['flat dark object',Array(288).fill(.45)],['printed mat',Array(288).fill(.3)],['hand near',sleeve,(x:ReturnType<typeof fieldRig>)=>{x.skinNearAt=()=>.2;}],['moving shadow',sleeve,(x:ReturnType<typeof fieldRig>)=>{x.shadow={share:.4,changed:.4};}]] as const){
  const {r:other}=await placed();other.appearanceAt=()=>look as number[];extra?.(other);
  for(let i=0;i<25;i++)await other.tick(100);
  assert.equal(other.events.some(e=>e.type==='flipped'),false,name);other.watcher.dispose();
 }
});

// Owner S3: a clear white face-down card on the dark mat got no box (the detector scores light sleeves .3-.45,
// below its .4 floor). In a calibrated field cell a weak back counts when its sleeve differs from the mat.
test('a low-score white back in an empty field cell is placed as a Set; the same score on plain mat is not',async()=>{
 for(const look of [.92,.2]){
  const r=fieldRig('sure',20,undefined,{width:160,height:90});
  r.watcher.setCalibration(zones.createFieldCalibration([{x:.11,y:.25},{x:.84,y:.84}],{playerSide:'bottom',mirrored:false}));
  r.cropAt=()=>{const crop=fieldCrop({...card(0,0),kind:'face-down'});for(let i=0;i<crop.data.length;i+=4)crop.data.set([look*255,look*255,look*255,255],i);return crop;};
  r.outlines=[{...card(.43,.6,.1,.2),kind:'face-down',confidence:.33,cell:true}];r.appearanceAt=()=>Array(288).fill(look);
  for(let i=0;i<20;i++)await r.tick(100);
  const set=r.events.find(e=>e.type==='placed');
  if(look>.5){assert.ok(set,JSON.stringify(r.watcher.getSnapshot().debug));assert.equal(set.track.faceDown,true);assert.match(set.track.zone,/^S[1-5]$/);}
  else assert.equal(set,undefined,'a weak outline on plain mat is not a card');
  r.watcher.dispose();
 }
});

// Owner 2026-11-11 (hand activation): a card held up over a zone is shown to the table and must never become a field card or a
// Reading placeholder. Put down flat and still AFTER that, it is a field placement, but only once it has settled for stableMs.
test('a lifted card over a monster zone gives no placeholder or placement until it lies flat and settled',async()=>{
 const r=fieldRig('sure',20,undefined,{width:160,height:90}),all:field.FieldEvent[]=[];r.watcher.subscribe(e=>all.push(e));
 r.watcher.setCalibration(zones.createFieldCalibration([{x:.11,y:.25},{x:.84,y:.84}],{playerSide:'bottom',mirrored:false}));
 const resting=card(.33,.38,.1,.259),lifted=card(.5,.42,.13,.337),flat=card(.5,.42,.1,.259);
 const isHeld=(c:DetectedQuad)=>zones.fieldCenter(c).x>.5;r.appearanceAt=c=>isHeld(c)?Array(12).fill(.9):Array.from({length:12},(_,i)=>i%2?.6:.2);
 let now=0;const tick=async()=>{now+=100;await r.tick(100);};
 r.outlines=[resting];for(let i=0;i<12;i++)await tick();
 const base=r.events.find(e=>e.type==='placed')!;r.watcher.confirm(base.track.id,'A');r.known=[{id:base.track.id,zone:'M2',cardId:'A',faceDown:false}];
 for(let i=0;i<4;i++)await tick();all.length=0;
 // Held over M3 with fingers on it, 1.3x the resting size, for a long time: a sure read of another card never places it.
 r.identityAt=c=>isHeld(c)?'B':'A';r.touchedAt=c=>isHeld(c)?.04:0;r.outlines=[resting,lifted];
 for(let i=0;i<15;i++)await tick();
 assert.equal(r.watcher.getSnapshot().held?.length,1,'the held-card reader owns it');
 const field=(e:field.FieldEvent)=>e.track.id!==base.track.id;
 assert.deepEqual(all.filter(field).map(e=>e.type),[],'no Reading, placement or prompt while it is held up');
 // The hand lets go and it lies flat in the zone: it waits stableMs after the last lifted sample, then it is placed once.
 const liftedUntil=now;r.touchedAt=()=>0;r.outlines=[resting,flat];all.length=0;
 const firstAt:number[]=[];r.watcher.subscribe(e=>{if(field(e)&&firstAt.length===0)firstAt.push(now);});
 for(let i=0;i<20;i++)await tick();
 assert.equal(all.filter(e=>e.type==='placed'&&e.track.cardId==='B').length,1,JSON.stringify(all.map(e=>[e.type,e.track.zone,e.track.cardId])));
 assert.ok(firstAt[0]-liftedUntil>=300,`first field event ${firstAt[0]-liftedUntil} ms after it was last lifted`);
 r.watcher.dispose();
});

test('resting size uses distinct cards rather than repeated samples of the smallest card',async()=>{
 for(const scale of [1.17,1.3]){
 const r=fieldRig('sure',20,undefined,{width:160,height:90});
 r.watcher.setCalibration(zones.createFieldCalibration([{x:.11,y:.25},{x:.84,y:.84}],{playerSide:'bottom',mirrored:false}));
 const bases=[card(.2,.38,.08,.2072),card(.36,.38,.0848,.22),card(.52,.38,.0704,.1824)];
 const known:field.KnownFieldCard[]=[];
 r.identityAt=c=>String(Math.round(c.quad[0].x*100));
 r.appearanceAt=c=>Array(12).fill(c.quad[0].x);
 r.watcher.subscribe(e=>{if(e.type==='placed'){r.watcher.confirm(e.track.id,e.track.cardId);known.push({...e.track});r.known=known;}});
 try {
  for(let n=1;n<=3;n++){r.outlines=bases.slice(0,n);for(let i=0;i<20;i++)await r.tick(100);}
  assert.equal(r.events.filter(e=>e.type==='placed').length,3);
  // The two ordinary outlines leave view; the smaller outline alone must not acquire extra votes.
  r.outlines=[bases[2]];for(let i=0;i<30;i++)await r.tick(100);
  const arriving=card(.65,.38,.08*scale,.2072*scale);
  r.outlines=[bases[2],arriving];for(let i=0;i<15;i++)await r.tick(100);
  assert.equal(r.events.some(e=>e.type==='placed'&&e.track.cardId==='65'),scale<1.2,`size ${scale}x: no fingers detected`);
 } finally {r.watcher.dispose();}
 }
});

test('centre assignment accepts full camera quads that cross calibrated field and side-zone edges',async()=>{
 const calibration=zones.createFieldCalibration([{x:.1,y:.1},{x:.9,y:.9}],{playerSide:'bottom',mirrored:false});
 for(const [x,zone] of [[.045,'FIELD'],[.955,'GY'],[.5,'M3']] as const){
  const r=fieldRig();r.watcher.setCalibration(calibration);
  const quad=[{x:x-.055,y:.3},{x:x+.055,y:.3},{x:x+.055,y:.46},{x:x-.055,y:.46}].map(p=>zones.fieldMatPoint(p,calibration));
  r.outlines=[{quad,kind:'face-up',confidence:.95,partial:false}];for(let i=0;i<8;i++)await r.tick(100);
  assert.equal(r.watcher.getSnapshot().tracks.length,1,zone);assert.equal(r.watcher.getSnapshot().tracks[0].zone,zone);r.watcher.dispose();
 }
});


test('owner stale M3: an unbacked restart reservation cannot override the fresh top match',async()=>{
 const r=fieldRig();r.outlines=[card(.44,.3,.12,.175)];r.known=[{id:'stale-mark',zone:'M3',cardId:'old-mark',faceDown:false}];r.identity='kusanagi';
 for(let i=0;i<8;i++)await r.tick(100);
 assert.ok(r.events.some(e=>e.type==='placed'&&e.track.id==='stale-mark'&&e.track.cardId==='kusanagi'));
 for(let i=0;i<6;i++)await r.tick(100);assert.equal(r.watcher.getSnapshot().tracks[0].cardId,'kusanagi','the old server identity cannot cancel a pending save');
 assert.equal(r.events.some(e=>e.type==='prompt'),false);r.watcher.dispose();
});


test('owner adjacent move: a revealed Set identity follows its new front while a new card replaces M3',async()=>{
 for(const [sideways,confidence] of [[true,.95],[false,.95],[true,.65],[false,.65]] as const){
 const r=fieldRig();r.outlines=[card(.44,.3,.12,.175)];for(let i=0;i<10;i++)await r.tick(100);
 const id=r.events.find(e=>e.type==='placed')!.track.id;r.watcher.confirm(id,'A');r.known=[{id,zone:'M3',cardId:'A',faceDown:false}];
 r.outlines=[{...(sideways?card(.4,.33,.2,.137):card(.44,.3,.12,.175)),kind:'face-down'}];r.appearance=Array(12).fill(.9);for(let i=0;i<8;i++)await r.tick(100);
 r.watcher.confirm(id,undefined,id,false);r.known=[{id,zone:'M3',cardId:'A',faceDown:true}];r.events.length=0;
 r.identityAt=c=>zones.fieldCenter(c).x>.6?'A':'B';r.appearanceAt=c=>Array.from({length:12},(_,i)=>zones.fieldCenter(c).x>.6?(i%2?.6:.2):(i%2?.9:.1));
 r.outlines=[{...card(.44,.3,.12,.175),confidence},card(.604,.3,.12,.175)];
 let seen=0;for(let i=0;i<20;i++){await r.tick(100);for(const event of r.events.slice(seen)){if(event.type==='placed'&&event.track.cardId==='B'&&event.track.id===id&&r.watcher.getSnapshot().tracks.some(t=>t.id===id&&t.cardId==='B'&&(t.revision??0)===(event.track.revision??0))){r.watcher.confirm(id,'B',id,false);r.known=[{id,zone:'M3',cardId:'B',faceDown:false}];}}seen=r.events.length;}
 const old=r.watcher.getSnapshot().tracks.find(t=>t.id===id);assert.equal(old?.cardId,'A');assert.equal(old?.zone,'M4');
 assert.ok(r.events.some(e=>e.track.id!==id&&e.track.cardId==='B'&&e.track.zone==='M3'&&e.type==='placed'));
 assert.equal(r.events.some(e=>e.type==='prompt'),false);r.watcher.dispose();
 }
});

test('a same-class white Set confirms fresh pixels without another slow detector pass',async()=>{
 const r=fieldRig('sure',20,undefined,{width:160,height:90});
 r.watcher.setCalibration(zones.createFieldCalibration([{x:.11,y:.25},{x:.84,y:.84}],{playerSide:'bottom',mirrored:false}));
 r.outlines=[card(.43,.38,.1,.259)];for(let i=0;i<12;i++)await r.tick(100);
 const id=r.events.find(e=>e.type==='placed')!.track.id;
 r.watcher.confirm(id,'A');r.known=[{id,zone:'M3',cardId:'A',faceDown:false}];r.events.length=0;
 r.cropAt=()=>({width:96,height:140,data:new Uint8ClampedArray(96*140*4).fill(245)});
 r.outlines=[{...card(.407,.421,.146,.178),kind:'face-up',confidence:.45}];r.appearance=Array(12).fill(.96);
 r.detectorCost=200;const before=r.detects,from=r.at;
 r.motion=.2;await r.tick(33);r.motion=0;
 for(let i=0;i<10&&!r.events.some(e=>e.type==='flipped');i++)await r.tick(67);
 assert.ok(r.events.some(e=>e.type==='flipped'&&e.track.id===id&&e.track.faceDown));
 assert.equal(r.detects-before,1,'a validated outline supports the unchanged pixel samples');
 assert.ok(r.at-from<500,`Set took ${r.at-from} ms`);
 assert.equal(r.reads,1);assert.equal(r.events.some(e=>e.type==='prompt'),false);r.watcher.dispose();
});

test('a slow first detector pass leaves time for three fresh Set confirmation frames',async()=>{
 const r=fieldRig('sure',20,undefined,{width:160,height:90});
 r.outlines=[];await r.tick(1000);
 r.outlines=[{...card(.407,.421,.146,.178),kind:'face-down',confidence:.65}];r.appearance=Array(12).fill(.9);
 r.detectorCost=300;const before=r.detects,from=r.at;r.motion=.2;await r.tick(33);r.motion=0;
 for(let i=0;i<10&&!r.events.some(e=>e.type==='placed');i++)await r.tick(67);
 assert.ok(r.events.some(e=>e.type==='placed'&&e.track.faceDown));
 assert.equal(r.detects-before,1,'fresh pixels finish the gate without rerunning inference');
 assert.ok(r.at-from<600,`Set took ${r.at-from} ms`);assert.equal(r.reads,0);r.watcher.dispose();
});

test('pixel confirmation does not lower the measured detector duty budget',async()=>{
 const r=fieldRig();for(let i=0;i<8;i++)await r.tick(100);r.detectorCost=200;for(let i=0;i<20;i++)await r.tick(500);
 const id=r.events.find(e=>e.type==='placed')!.track.id;r.watcher.confirm(id,'A');r.known=[{id,zone:'M2',cardId:'A',faceDown:false}];
 r.outlines=[{...card(.3,.3),kind:'face-down'}];r.appearance=Array(12).fill(.9);r.events.length=0;
 r.motion=.2;await r.tick(33);r.motion=0;
 for(let i=0;i<10&&!r.events.some(e=>e.type==='flipped');i++)await r.tick(67);
 assert.ok(r.events.some(e=>e.type==='flipped'));assert.ok(r.watcher.getSnapshot().metrics.intervalMs>750,'idle scans retain the actual inference cost');r.watcher.dispose();
});

test('long main-thread tasks do not starve budgeted detection and fresh pixel confirmation',async()=>{
 const original=globalThis.PerformanceObserver;let pressure:((list:any)=>void)|undefined;
 globalThis.PerformanceObserver=class{constructor(callback:(list:any)=>void){pressure=callback;}observe(){}disconnect(){}} as unknown as typeof PerformanceObserver;
 const r=fieldRig();r.outlines=[{...card(.3,.3),kind:'face-down'}];r.appearance=Array(12).fill(.9);
 try{
  r.watcher.start();
  for(let i=0;i<10&&!r.events.some(e=>e.type==='placed');i++){pressure?.({getEntries:()=>[{duration:80}]});await r.tick(33);}
  assert.ok(r.events.some(e=>e.type==='placed'&&e.track.faceDown),'fresh frames progress despite unrelated main-thread work');
  assert.equal(r.reads,0);
 }finally{r.watcher.dispose();globalThis.PerformanceObserver=original;}
});

test('a quiet empty field limits background scans and still wakes immediately on motion',async()=>{
 const r=fieldRig();r.outlines=[];r.detectorCost=200;await r.tick(100);const before=r.detects;
 for(let i=0;i<20;i++)await r.tick(500);
 assert.ok(r.detects-before<=5,'quiet empty-field retries are at least two seconds apart');
 r.outlines=[{...card(.3,.3),kind:'face-down'}];r.appearance=Array(12).fill(.9);r.motion=.2;await r.tick(33);r.motion=0;
 for(let i=0;i<10&&!r.events.some(e=>e.type==='placed');i++)await r.tick(67);
 assert.ok(r.events.some(e=>e.type==='placed'&&e.track.faceDown));r.watcher.dispose();
});

test('a stationary card recovers after a transient empty detector result',async()=>{
 const r=fieldRig();r.outlines=[];await r.tick(100);
 r.outlines=[{...card(.3,.3),kind:'face-down'}];r.appearance=Array(12).fill(.9);
 for(let i=0;i<30&&!r.events.some(e=>e.type==='placed');i++)await r.tick(100);
 assert.ok(r.events.some(e=>e.type==='placed'&&e.track.faceDown),'quiet retries recover a missed card without new motion');
 assert.equal(r.reads,0);r.watcher.dispose();
});

// Owner 2026-11-04 (Remote Duels, CPU): a card shown to the camera above the field was placed on the field
// ("Treasures of the Kings placed"). Through the mat homography a card held above the mat maps much larger than
// the cards resting there; with fingers on it, it is a held card (add-to-hand path), never a field card.
test('a card held above the mat over a zone is a held card, never a field placement; Debug says why',async()=>{
 const r=fieldRig('sure',20,undefined,{width:160,height:90}),all:field.FieldEvent[]=[];r.watcher.subscribe(e=>all.push(e));
 r.watcher.setCalibration(zones.createFieldCalibration([{x:.11,y:.25},{x:.84,y:.84}],{playerSide:'bottom',mirrored:false}));
 const resting=card(.33,.38,.1,.259),held=card(.5,.42,.13,.337);
 const isHeld=(c:DetectedQuad)=>zones.fieldCenter(c).x>.5;r.appearanceAt=c=>isHeld(c)?Array(12).fill(.9):Array.from({length:12},(_,i)=>i%2?.6:.2);
 r.outlines=[resting];for(let i=0;i<12;i++)await r.tick(100);
 const placed=r.events.find(e=>e.type==='placed')!;assert.equal(placed.track.zone,'M2');r.watcher.confirm(placed.track.id,'A');r.known=[{id:placed.track.id,zone:'M2',cardId:'A',faceDown:false}];
 for(let i=0;i<4;i++)await r.tick(100);all.length=0;
 // Shown over M3/S3, 1.3x the resting card's size (under the two-zone outline limit), fingers at its edge, reading as another card.
 r.identityAt=c=>isHeld(c)?'B':'A';r.touchedAt=c=>isHeld(c)?.04:0;
 r.outlines=[resting,held];for(let i=0;i<12;i++)await r.tick(100);
 assert.equal(all.some(e=>e.track.cardId==='B'||['reading','placed','prompt'].includes(e.type)&&e.track.id!==placed.track.id),false,JSON.stringify(all.map(e=>[e.type,e.track.zone,e.track.cardId])));
 assert.equal(r.watcher.getSnapshot().held?.length,1,'the held-card reader owns it');
 const debug=r.watcher.getSnapshot().debug!;
 assert.match(debug.detections.find(d=>d.quad[0].x===held.quad[0].x)?.use??'',/^held: size 1\.\dx/);
 assert.match(debug.reasons[placed.track.id]??'',/^on mat/);
 r.watcher.dispose();
});

// Owner 2026-11-04: a face-down track "S1 · down · hid" whose box ran from S1 down into M1 over the owner's arm stayed on
// the board with no detector box; Scan field did not remove it. A box that never lay on the mat plane is a phantom:
// a nearby arm, its own (arm) look or a weak kept outline cannot keep it, and it is taken back, not sent to the hand.
test('a phantom track with no box on the mat plane expires in two full scans despite an arm and weak outlines',async()=>{
 const r=fieldRig('sure',20,undefined,{width:160,height:90});
 r.watcher.setCalibration(zones.createFieldCalibration([{x:.11,y:.25},{x:.84,y:.84}],{playerSide:'bottom',mirrored:false}));
 const tall:DetectedQuad={...card(.23,.47,.09,.36),kind:'face-down',confidence:.8};
 r.known=[{id:'set-1',zone:'S1',faceDown:true,card:tall}];r.outlines=[tall];r.appearanceAt=()=>Array(288).fill(.7);
 await r.tick(333);
 assert.equal(r.watcher.getSnapshot().tracks.find(t=>t.id==='set-1')?.removed,false,'the restored track exists');
 // The arm stays beside it; only a weak kept outline of the arm remains.
 r.skinNearAt=()=>.2;r.outlines=[{...tall,confidence:.3,kept:true}];const from=r.at;
 for(let i=0;i<12&&!r.events.some(e=>e.type==='removed');i++)await r.tick(333);
 const gone=r.events.find(e=>e.type==='removed');
 assert.equal(gone?.track.id,'set-1',JSON.stringify(r.watcher.getSnapshot().debug?.reasons));assert.equal(gone?.reason,'phantom');assert.ok(r.at-from<=3000,`gone after ${r.at-from} ms`);
 assert.equal((r.keeps as {x:number;y:number}[][]).some(q=>Math.abs(q[0].x-tall.quad[0].x)<1e-6&&Math.abs(q[0].y-tall.quad[0].y)<1e-6),false,'its box does not keep weak outlines');
 r.watcher.dispose();
});

for(const backend of ['wasm','webgpu'] as const)test(`${backend} budget: a still noisy mat rarely runs the detector, a change wakes it, and long motion stays in budget`, async()=>{
 let seed=12345;const random=()=>(seed=(Math.imul(seed,1664525)+1013904223)>>>0)/2**32;
 const W=320,H=180,image=(shift=0,patch?:number):{width:number;height:number;data:Uint8ClampedArray}=>{
  const data=new Uint8ClampedArray(W*H*4);
  for(let i=0;i<data.length;i+=4){data[i]=data[i+1]=data[i+2]=40+shift+Math.round((random()-.5)*14);data[i+3]=255;}
  if(patch!==undefined)for(let y=60;y<110;y++)for(let x=patch;x<patch+36;x++){const i=(y*W+x)*4;data[i]=220;data[i+1]=180;data[i+2]=140;}
  return {width:W,height:H,data};
 };
 let at=1000,frame=image(),passes=0,busyMs=0;
 const cost=300,watcher=field.createFieldWatcher({now:()=>at,hidden:()=>false,profile:yugioh,clone:async f=>f,
  buffer:{sample:async()=>({frame:frame as ImageData,at})},
  recognizer:{detectorBackend:backend,detectCards:async()=>{passes++;busyMs+=cost;at+=cost;return [];},recognize:async()=>{throw new Error('no reads here');}}});
 const run=async(ms:number,next:(i:number)=>ReturnType<typeof image>)=>{const end=at+ms;let i=0;while(at<end){frame=next(i++);at+=100;await watcher.tick();}};
 await run(1000,()=>image());
 passes=0;busyMs=0;
 // Noise alone and a change of exposure are not a change of the scene.
 await run(30_000,i=>image(i%20<10?0:3));
 assert.ok(passes<=(backend==='webgpu'?21:8),`a still mat ran ${passes} passes in 30 s`);
 // A hand keeps moving for 30 s: wakes the detector at once, and the share stays near the sustained budget.
 passes=0;busyMs=0;const before=at;
 await run(30_000,i=>image(0,20+(i*7)%260));
 assert.ok(passes>=10,`motion ran only ${passes} passes`);
 assert.ok(busyMs/(at-before)<.5,`motion used ${Math.round(100*busyMs/(at-before))}% of the time`);
 assert.ok(watcher.getSnapshot().metrics.dutyPercent<60);
 // It stops: one pass on the final scene, then quiet again.
 passes=0;const still=image(0,100);await run(20_000,()=>({...still}));
 assert.ok(passes>=1&&passes<=(backend==='webgpu'?14:8),`after motion: ${passes} passes in 20 s`);
 watcher.dispose();
});

test('settled field faces reuse pixel evidence until their look or motion changes',async()=>{
 const r=fieldRig();for(let i=0;i<10;i++)await r.tick();
 assert.equal(r.events.filter(e=>e.type==='placed').length,1);
 r.watcher.confirm(r.watcher.getSnapshot().tracks[0].id,'A');
 const before=r.crops;for(let i=0;i<10;i++)await r.tick();
 assert.ok(r.crops-before<=1,`still face cropped ${r.crops-before} times`);
 r.appearance=Array.from({length:12},(_,i)=>i%2?.2:.7);
 for(let i=0;i<4;i++)await r.tick();assert.ok(r.crops>before,'changed look gets fresh evidence');
 r.watcher.dispose();
});

test('GPU crop fallback preserves shadow rescue permission',async()=>{
 const r=fieldRig();r.backend='webgpu';for(let i=0;i<10;i++)await r.tick(100);
 r.motionRegion={x:.3,y:.3,w:.15,h:.25};r.motion=.2;r.outlines=[{...card(.3,.3),partial:true}];
 let allowed=0;
 for(let i=0;i<45;i++){
  const before=r.detectOptions.length;await r.tick(100);const calls=r.detectOptions.slice(before);
  if(calls.length===2&&calls[0].region&&calls[0].shadowPass!==false){allowed++;assert.notEqual(calls[1].shadowPass,false);}
 }
 assert.ok(allowed>0,'the fixture exercised an allowed rescue followed by full-frame fallback');r.watcher.dispose();
});

test('unused GPU shadow permission remains available on the next detector pass',async()=>{
 const r=fieldRig();r.backend='webgpu';
 for(let i=0;i<5;i++)await r.tick(333);
 assert.ok(r.detectOptions.length>=2);
 assert.ok(r.detectOptions.every(o=>o.shadowPass!==false),'no lifted inference ran, so no cooldown is consumed');
 r.watcher.dispose();
});

test('GPU hand bursts use a short throttle after a long paced idle gap',async()=>{
 const r=fieldRig();r.backend='webgpu';
 for(let i=0;i<10;i++)await r.tick(100);
 r.watcher.confirm(r.watcher.getSnapshot().tracks[0].id,'A');
 r.scene={moving:0,sinceMark:0,mark(){}};
 for(let i=0;i<30;i++)await r.tick(250);
 assert.ok(r.watcher.getSnapshot().metrics.intervalMs>=1000,'fixture has a long measured idle gap');
 let last=r.detects;
 for(let i=0;i<20;i++){await r.tick(250);if(r.detects>last)break;}
 r.outlines=[card(.3,.3),card(.6,.3)];r.motion=.2;r.scene={moving:.1,sinceMark:.1,mark(){}};
 await r.tick(400);
 const before=r.detects;
 await r.tick(100);
 assert.ok(r.detects>before,'a pending placement takes another pass after 100 ms');
 r.watcher.dispose();
});

test('a clean CPU front settles within a second while there is nearby hand motion',async()=>{
 const r=fieldRig('sure',20,undefined,{width:160,height:90});
 try{
  r.backend='wasm';r.detectorCost=250;
  r.outlines=[];r.scene={moving:0,sinceMark:0,mark(){}};
  await r.tick(100);
  r.outlines=[card(.3,.3,.15,.25)];
  r.scene={moving:.1,sinceMark:.1,mark(){}};
  r.motionRegion={x:.3,y:.3,w:.15,h:.25};
  r.skinNearAt=()=>.1; // Nearby skin, with no edge grip or occlusion of the card.
  const firstSeen=r.at;
  for(let i=0;i<20&&!r.events.some(event=>event.type==='placed');i++)await r.tick(66);
  const placed=r.events.filter(event=>event.type==='placed');
  assert.equal(placed.length,1);
  assert.ok(r.at-firstSeen<=1000,`placed after ${r.at-firstSeen} ms`);
  assert.equal(r.reads,1);
 }finally{r.watcher.dispose();}
});

test('an actual lifted GPU pass consumes the three-second shadow cooldown',async()=>{
 const r=fieldRig();r.backend='webgpu';r.shadowPasses=1;
 await r.tick(333);assert.notEqual(r.detectOptions[0].shadowPass,false);
 r.shadowPasses=0;
 for(let i=0;i<4;i++)await r.tick(333);
 assert.ok(r.detectOptions.slice(1).some(o=>o.shadowPass===false),'a lifted pass starts the cooldown');
 const before=r.detectOptions.length;
 await r.tick(3000);
 assert.ok(r.detectOptions.slice(before).some(o=>o.shadowPass!==false),'permission returns after three seconds');
 r.watcher.dispose();
});

const phantomCrop=(object='calculator')=>{
 const trace=JSON.parse(readFileSync(new URL(`./fixtures/phantom-${object}.json`,import.meta.url),'utf8'));
 return {width:trace.crop.width,height:trace.crop.height,data:new Uint8ClampedArray(inflateSync(Buffer.from(trace.crop.rgbaDeflate,'base64')))};
};
test('Not a card survives detector loss, Scan field and shake; only a different positive card after a clear gap releases its region',async()=>{
 const memory:import('./set-card-evidence').SetCardMemory={backs:[],ignored:[]};
 const r=fieldRig('sure',20,undefined,undefined,{setCardMemory:memory});r.outlines=[];await r.tick();
 const object={...card(.3,.3,.17,.25),kind:'face-down' as const,confidence:.536};r.outlines=[object];r.cropAt=()=>phantomCrop();r.motion=.005;r.watcher.scanNow();
 for(let i=0;i<20;i++)await r.tick(100);
 const prompt=r.events.find(e=>e.type==='prompt')!;assert.ok(prompt);r.watcher.notACard(prompt.track.id);
 assert.equal(memory.ignored.length,1);
 r.watcher.scanNow();r.outlines=[{...object,quad:object.quad.map(p=>({x:p.x+.006,y:p.y-.004}))}];for(let i=0;i<20;i++)await r.tick(100);
 assert.equal(r.events.filter(e=>e.type==='prompt').length,1);assert.equal(r.events.some(e=>e.type==='placed'),false);
 // Positive pixels alone cannot undo the owner's choice while the object still occupies its region.
 r.cropAt=()=>fieldCrop(object);for(let i=0;i<12;i++)await r.tick(100);assert.equal(r.events.some(e=>e.type==='placed'),false);
 r.cropAt=()=>phantomCrop();r.outlines=[];for(let i=0;i<15;i++)await r.tick(333);
 assert.equal(memory.ignored[0].clear,true);
 // The same object returning is still ignored, even after it left.
 r.outlines=[object];for(let i=0;i<12;i++)await r.tick(100);assert.equal(r.events.filter(e=>e.type==='prompt').length,1);
 r.outlines=[];for(let i=0;i<12;i++)await r.tick(333);
 r.outlines=[object];r.cropAt=()=>fieldCrop(object);for(let i=0;i<15;i++)await r.tick(100);
 assert.equal(memory.ignored.length,0);assert.equal(r.events.filter(e=>e.type==='placed').length,1);r.watcher.dispose();
});
test('startup unknown objects are ignored without prompts while positive backs and fronts bootstrap',async()=>{
 for(const kind of ['object','back','front']){
  const memory:import('./set-card-evidence').SetCardMemory={backs:[],ignored:[]};
  const r=fieldRig('sure',20,undefined,undefined,{setCardMemory:memory});
  const c={...card(.3,.3,.17,.25),kind:kind==='front'?'face-up' as const:'face-down' as const,confidence:.824};r.outlines=[c];
  if(kind==='object')r.cropAt=()=>phantomCrop('phone');
  for(let i=0;i<20;i++)await r.tick(100);
  assert.equal(r.events.some(e=>e.type==='prompt'),false,kind);
  assert.equal(r.events.filter(e=>e.type==='placed').length,kind==='object'?0:1,kind);
  assert.equal(memory.ignored.length,kind==='object'?1:0,kind);r.watcher.dispose();
 }
});
test('positive Sets keep exactly the old commit timing; all guards off retain both original unknown commits',async()=>{
 const allOff={positiveBack:false,prompt:false,ignore:false,startup:false};
 const times:number[]=[];
 for(const setGuards of [undefined,allOff]){
  const r=fieldRig('sure',20,undefined,undefined,{setGuards});r.outlines=[{...card(.3,.3,.17,.25),kind:'face-down'}];
  for(let i=0;i<20&&!r.events.some(e=>e.type==='placed');i++)await r.tick(50);
  const placed=r.events.find(e=>e.type==='placed')!;assert.ok(placed);times.push(placed.track.lastSeen-placed.track.firstSeen);assert.equal(r.reads,0);r.watcher.dispose();
 }
 assert.deepEqual(times,[100,100]);
 for(const object of ['phone','calculator']){
  const trace=JSON.parse(readFileSync(new URL(`./fixtures/phantom-${object}.json`,import.meta.url),'utf8'));
  const r=fieldRig('sure',20,undefined,undefined,{setGuards:allOff});r.outlines=[{...card(.3,.3,.17,.25),kind:'face-down',confidence:trace.detector}];r.motion=trace.motion;r.cropAt=()=>phantomCrop(object);
  for(let i=0;i<20;i++)await r.tick(100);
  assert.equal(r.events.filter(e=>e.type==='placed').length,1,object);const placed=r.events.find(e=>e.type==='placed')!;assert.equal(placed.track.lastSeen-placed.track.firstSeen,600);assert.equal(r.events.some(e=>e.type==='prompt'),false);r.watcher.dispose();
 }
});
test('a patterned sleeve confirmed by the player admits a matching back at the normal two-sample timing',async()=>{
 const memory:import('./set-card-evidence').SetCardMemory={backs:[],ignored:[]};
 const pattern=fieldCrop({...card(0,0),kind:'face-down'});
 for(let y=0;y<pattern.height;y++)for(let x=0;x<pattern.width;x++){const v=(Math.floor(x/8)+Math.floor(y/8))%2?230:20;pattern.data.set([v,40,250-v,255],(y*pattern.width+x)*4);}
 const r=fieldRig('sure',20,undefined,undefined,{setCardMemory:memory,setGuards:{startup:false}});const c={...card(.3,.3,.17,.25),kind:'face-down' as const};r.outlines=[c];r.cropAt=()=>pattern;
 for(let i=0;i<20;i++)await r.tick(100);
 const prompt=r.events.find(e=>e.type==='prompt')!;assert.ok(prompt);assert.equal(r.watcher.acceptSet(prompt.track.id),true);r.watcher.confirm(prompt.track.id,undefined,undefined,true);assert.equal(memory.backs.length,1);
 r.outlines=[c,{...c,quad:c.quad.map(p=>({x:p.x+.3,y:p.y}))}];
 for(let i=0;i<12;i++)await r.tick(50);
 const placed=r.events.find(e=>e.type==='placed');assert.ok(placed);assert.equal(placed.track.setEvidence?.basis,'known-back');assert.equal(placed.track.lastSeen-placed.track.firstSeen,100);assert.equal(r.events.filter(e=>e.type==='prompt').length,1);assert.equal(r.reads,0);r.watcher.dispose();
});

test('each comparison layer can be disabled and disabling startup recovers an ignored setup sleeve',async()=>{
 for(const layer of ['prompt','ignore','startup'] as const){
  const memory:import('./set-card-evidence').SetCardMemory={backs:[],ignored:[]};
  const decisions:import('./set-card-evidence').SetDecision[]=[];
  const r=fieldRig('sure',20,undefined,undefined,{setCardMemory:memory,onSetDecision:d=>decisions.push(d),setGuards:{startup:false,[layer]:false}}),c={...card(.3,.3,.17,.25),kind:'face-down' as const,confidence:.536};
  r.outlines=[c];r.cropAt=()=>phantomCrop();for(let i=0;i<20;i++)await r.tick(100);
  const prompt=r.events.find(e=>e.type==='prompt');assert.equal(!!prompt,layer!=='prompt',layer);
  if(layer==='prompt')assert.ok(decisions.some(d=>d.evidence.decision==='waiting'&&d.evidence.sd!==null),'prompt OFF still records the candidate evidence');
  if(prompt){r.watcher.notACard(prompt.track.id);assert.equal(memory.ignored.length,layer==='ignore'?0:1);}
  assert.equal(r.events.some(e=>e.type==='placed'),false);r.watcher.dispose();
 }
 const memory:import('./set-card-evidence').SetCardMemory={backs:[],ignored:[]};
 const r=fieldRig('sure',20,undefined,undefined,{setCardMemory:memory});r.outlines=[{...card(.3,.3,.17,.25),kind:'face-down',confidence:.536}];r.cropAt=()=>phantomCrop();for(let i=0;i<20;i++)await r.tick(100);
 assert.equal(memory.ignored.length,1);r.watcher.setGuards({startup:false});for(let i=0;i<20;i++)await r.tick(100);
 assert.equal(r.events.filter(e=>e.type==='prompt').length,1,'startup OFF makes a previously ignored setup card answerable');r.watcher.dispose();
});

test('one presence prompt survives missed detections at the same spot and never sends a Reading placeholder',async()=>{
 const r=fieldRig('sure',20,undefined,undefined,{setGuards:{startup:false}}),all:field.FieldEvent[]=[];r.watcher.subscribe(e=>all.push(e));
 const object={...card(.3,.3,.17,.25),kind:'face-down' as const,confidence:.824};r.outlines=[object];r.cropAt=()=>phantomCrop('phone');r.motion=.005;
 for(let i=0;i<15;i++)await r.tick(100);const prompt=r.events.find(e=>e.type==='prompt')!;assert.ok(prompt);
 r.watcher.setGuards({positiveBack:true,prompt:true,ignore:true,startup:false});
 r.outlines=[];for(let i=0;i<15;i++)await r.tick(333);
 r.outlines=[{...object,quad:object.quad.map(p=>({x:p.x+.006,y:p.y}))}];for(let i=0;i<15;i++)await r.tick(100);
 assert.deepEqual(all.map(e=>e.type),['prompt']);assert.equal(r.watcher.getSnapshot().tracks.filter(t=>t.state==='prompt').length,1);assert.equal(r.watcher.getSnapshot().tracks.find(t=>t.state==='prompt')?.id,prompt.track.id);r.watcher.dispose();
});

test('the real near-uniform red sleeve asks for confirmation when face pixels abstain',async()=>{
 const trace=JSON.parse(readFileSync(new URL('./fixtures/set-red-sleeve.json',import.meta.url),'utf8'));
 const crop={width:trace.crop.width,height:trace.crop.height,data:new Uint8ClampedArray(inflateSync(Buffer.from(trace.crop.rgbaDeflate,'base64')))};
 for(const boundary of [true,false]){
  const r=fieldRig('sure',20,undefined,undefined,{setGuards:{startup:false}});r.outlines=[{...card(.3,.3,.17,.25),kind:'face-down',confidence:trace.detector}];r.cropAt=()=>crop;r.appearance=Array.from({length:288},(_,i)=>i%3===0?.76:.07);r.halo=boundary?Array(288).fill(.2):Array.from({length:288},(_,i)=>i%3===0?.76:.07);
  for(let i=0;i<20;i++)await r.tick(100);
  assert.equal(r.events.filter(e=>e.type==='placed').length,0);
  assert.equal(r.events.filter(e=>e.type==='prompt').length,1);
  assert.equal(r.reads,0);r.watcher.dispose();
 }
});

test('Not a card rejects an existing phantom and its ignored track does not consume field capacity',async()=>{
 const memory:import('./set-card-evidence').SetCardMemory={backs:[],ignored:[]};
 const r=fieldRig('sure',1,undefined,undefined,{setCardMemory:memory,setGuards:{positiveBack:false,startup:false}}),object={...card(.2,.3,.17,.25),kind:'face-down' as const,confidence:.824};
 r.outlines=[object];r.cropAt=()=>phantomCrop('phone');r.motion=.005;for(let i=0;i<15;i++)await r.tick(100);
 const phantom=r.events.find(e=>e.type==='placed')!;assert.ok(phantom);r.watcher.confirm(phantom.track.id,undefined,'saved-phantom',false);r.watcher.notACard('saved-phantom');
 r.watcher.setGuards({startup:false});const back={...object,quad:object.quad.map(p=>({x:p.x+.4,y:p.y}))};r.outlines=[object,back];r.cropAt=c=>c.quad[0].x>.5?fieldCrop(c):phantomCrop('phone');
 for(let i=0;i<20;i++)await r.tick(100);
 assert.equal(memory.ignored.length,1);assert.equal(r.events.filter(e=>e.type==='placed').length,2);assert.equal(r.watcher.getSnapshot().tracks.find(t=>t.id==='saved-phantom')?.state,'dismissed');assert.equal(r.reads,0);r.watcher.dispose();
});

test('Scan field never promotes an unsupported back into a flip witness',async()=>{
 const r=fieldRig('sure',20,undefined,{width:160,height:90},{setGuards:{startup:false}});r.watcher.setCalibration(zones.createFieldCalibration([{x:.11,y:.25},{x:.84,y:.84}],{playerSide:'bottom',mirrored:false}));
 r.outlines=[{...card(.43,.6,.1,.2),kind:'face-down',confidence:.536}];r.cropAt=()=>phantomCrop();r.appearance=Array(288).fill(.92);for(let i=0;i<20;i++)await r.tick(100);
 r.watcher.scanNow();for(let i=0;i<8;i++)await r.tick(100);
 assert.deepEqual(r.watcher.getSnapshot().lastScanBacks,[]);assert.equal(r.events.filter(e=>e.type==='prompt').length,1);assert.equal(r.events.some(e=>e.type==='placed'||e.type==='flipped'),false);r.watcher.dispose();
});

async function rememberedStackRig(reverse=false) {
 const r=fieldRig(),cal=zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]);r.watcher.setCalibration(cal);
 const p=card(.40,.35,.10,.15),q=card(.54,.35,.10,.15),mat=Array(288).fill(.2);
 const look=(seed:number)=>Array.from({length:288},(_,i)=>((Math.floor(i/3)*seed+i%3*(seed+6))%(211+seed))/255);
 let names:Record<string,string>={},looks:Record<string,number[]>={};
 const zone=(c:DetectedQuad)=>zones.mapFieldZone(c,cal,[],'normal').zone;
 r.appearanceAt=c=>c.kept?look(13):looks[zone(c)]??mat;r.identityAt=c=>names[zone(c)]??'X';r.decklist=['P','Q','X'];r.outlines=[];
 for(let i=0;i<50;i++)await r.tick(100);
 names={M3:'P',M4:'Q'};looks={M3:look(13),M4:look(17)};r.outlines=reverse?[q,p]:[p,q];r.motion=.2;await r.tick(100);r.motion=0;
 for(let i=0;i<40&&r.events.filter(e=>e.type==='placed').length<2;i++)await r.tick(100);
 assert.ok(r.events.some(e=>e.type==='placed'&&e.track.cardId==='P'),JSON.stringify(r.watcher.getSnapshot().debug));
 const bottom=r.events.find(e=>e.type==='placed'&&e.track.cardId==='P')!.track.id;
 const incoming=r.events.find(e=>e.type==='placed'&&e.track.cardId==='Q')!.track.id;
 r.events.length=0;r.watcher.confirm(bottom,'P');r.watcher.confirm(incoming,'Q');let known:field.KnownFieldCard[]=[{id:bottom,zone:'M3',cardId:'P'},{id:incoming,zone:'M4',cardId:'Q'}];r.known=known;
 r.watcher.subscribe(e=>{if(e.type==='removed'){known=known.map(k=>k.id===e.track.id?{...k,zone:'HAND'}:k);r.known=known;}});
 for(let i=0;i<5;i++)await r.tick(100);
 return {r,p,q,bottom,incoming,show(top:'P'|'Q'|'X'|null,keepQ=false){names=top?{M3:top,...(keepQ?{M4:'Q'}:{})}:{};looks=top?{M3:look(top==='P'?13:top==='Q'?17:29),...(keepQ?{M4:look(17)}:{})}:{};r.outlines=top?[p,...(keepQ?[q]:[])]:[];},track:(id:string)=>r.watcher.getSnapshot().tracks.find(t=>t.id===id)};
}

test('empty source plus a changed occupied spot retains two known monsters when the intermediate move was between scans',async()=>{
 const s=await rememberedStackRig();try{
  s.show('X');for(let i=0;i<35;i++)await s.r.tick(100);
  const xyz=s.r.events.find(e=>e.type==='placed'&&e.track.cardId==='X');assert.ok(xyz,'the new top is read');
  assert.equal(s.track(s.bottom)?.under,s.incoming,'stationary monster stays bottom');
  assert.equal(s.track(s.incoming)?.under,xyz.track.id,'incoming monster is remembered beneath the new top');
  assert.equal(s.r.events.some(e=>e.type==='removed'&&[s.bottom,s.incoming].includes(e.track.id)),false,'neither material goes to hand');
  assert.equal(s.r.events.some(e=>e.type==='flipped'&&e.track.faceDown),false,'no material becomes a Set');
 }finally{s.r.watcher.dispose();}
});

test('a hand over a missing monster and a changed neighbour cannot establish a cover',async()=>{
 const s=await rememberedStackRig();try{
  s.r.touchedAt=()=>.3;s.r.occludedAt=()=>true;s.show('X');for(let i=0;i<25;i++)await s.r.tick(100);
  assert.equal(s.track(s.bottom)?.under,undefined);assert.equal(s.track(s.incoming)?.under,undefined);
  assert.equal(s.r.events.some(e=>e.type==='placed'&&e.track.cardId==='X'),false);
 }finally{s.r.watcher.dispose();}
});

test('a known front clears promptly when a moving shadow varies the mat around its footprint',async()=>{
 const cues=new Map<string,number>();
 const r=fieldRig('sure',20,undefined,{width:1600,height:900},{zoomSets:true,onFieldVacant:track=>cues.set(track.id,r.at)});
 try{
  r.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));
  const spot=card(.4,.35,.1,.15),front=Array.from({length:288},(_,i)=>i%5<2?.75:.25);
  r.outlines=[spot];r.appearanceAt=()=>front;
  for(let i=0;i<8;i++)await r.tick();
  const placed=r.events.find(e=>e.type==='placed')!;
  r.watcher.confirm(placed.track.id,'A');
  r.known=[{id:placed.track.id,zone:placed.track.zone,cardId:'A'}];
  await r.tick(100);
  const lift=r.at;
  r.outlines=[];r.appearanceAt=()=>Array(288).fill(.2);
  r.halo=Array.from({length:192},(_,i)=>i<36?.3:.2);
  r.shadow={share:.2,changed:.05};
  for(let i=0;i<6;i++)await r.tick(100);
  const removed=r.events.find(e=>e.type==='removed'&&e.track.id===placed.track.id);
  assert.equal(removed?.reason,'empty');
  const cue=cues.get(placed.track.id);
  assert.ok(cue!==undefined&&cue-lift<1000&&cue<removed!.removedAt!,'the prompt cue precedes normal removal proof');
  assert.ok(removed!.removedAt!-lift<=600);
 }finally{r.watcher.dispose();}
});

test('a known monster leaving to empty mat without a receiving stack is removed promptly',async()=>{
 const s=await rememberedStackRig();try{
  s.show(null);const from=s.r.at;for(let i=0;i<35;i++)await s.r.tick(100);
  for(const id of [s.bottom,s.incoming]){assert.equal(s.track(id)?.under,undefined);assert.ok(s.r.events.some(e=>e.type==='removed'&&e.track.id===id));}
  assert.equal(s.r.events.filter(e=>e.type==='removed'&&[s.bottom,s.incoming].includes(e.track.id)).length,2);
  assert.equal(s.r.at-from,3500);
 }finally{s.r.watcher.dispose();}
});

for(const late of [false,true])test(`two known monsters retain bottom-first order with an Xyz read ${late?'after six seconds':'immediately'}`,async()=>{
 const s=await rememberedStackRig(true);let release:()=>void=()=>{};
 try{
  s.show('Q');for(let i=0;i<20;i++)await s.r.tick(100);
  assert.equal(s.track(s.bottom)?.under,s.incoming);assert.equal(s.track(s.incoming)?.cardId,'Q');
  // The board keeps the materials while an Extra Deck search takes longer than the old five-second default.
  for(let i=0;i<65;i++)await s.r.tick(100);
  assert.equal(s.track(s.bottom)?.under,s.incoming);
  if(late)s.r.readGate=new Promise<void>(resolve=>{release=resolve;});
  s.show('X');for(let i=0;i<(late?60:25);i++)await s.r.tick(100);
  assert.equal(s.r.events.some(e=>e.type==='removed'&&[s.bottom,s.incoming].includes(e.track.id)),false);
  release();s.r.readGate=undefined;for(let i=0;i<20;i++)await s.r.tick(100);
  const xyz=s.r.events.find(e=>e.type==='placed'&&e.track.cardId==='X');assert.ok(xyz);
  const {fieldStackUnder}=await import('./field-stack-memory');
  assert.deepEqual(fieldStackUnder(xyz.track.id,s.r.watcher.getSnapshot().tracks),[s.bottom,s.incoming]);
  assert.equal(s.r.events.filter(e=>e.type==='placed'&&e.track.cardId==='X').length,1);
 }finally{release();s.r.watcher.dispose();}
});

test('a material lifted off the waiting stack is removed when the original bottom reappears',async()=>{
 const s=await rememberedStackRig();try{
  s.show('Q');for(let i=0;i<20;i++)await s.r.tick(100);
  assert.equal(s.track(s.bottom)?.under,s.incoming);
  s.show('P');for(let i=0;i<35;i++)await s.r.tick(100);
  assert.equal(s.track(s.bottom)?.under,undefined);assert.equal(s.track(s.bottom)?.removed,false);
  assert.equal(s.track(s.incoming)?.removed,true,'the lifted material leaves, it is not covered by the original bottom');
  const gone=s.r.events.find(e=>e.type==='removed'&&e.track.id===s.incoming);
  assert.equal(gone?.uncoveredRef,s.bottom,'the glue receives positive separation evidence');
  assert.ok(gone!.removedAt!-gone!.track.removedFrameAt!>=250,'the first uncovered frame dates the departure window');
  s.show('X');for(let i=0;i<25;i++)await s.r.tick(100);
  const xyz=s.r.events.find(e=>e.type==='placed'&&e.track.cardId==='X');assert.ok(xyz);
  const {fieldStackUnder}=await import('./field-stack-memory');
  assert.deepEqual(fieldStackUnder(xyz.track.id,s.r.watcher.getSnapshot().tracks),[s.bottom]);
 }finally{s.r.watcher.dispose();}
});

test('an unsure top over two known monsters asks once and never silently takes the best match',async()=>{
 const s=await rememberedStackRig();try{
  s.show('Q');for(let i=0;i<20;i++)await s.r.tick(100);
  s.r.tierAt=()=> 'not sure';s.show('X');for(let i=0;i<45;i++)await s.r.tick(100);
  assert.equal(s.r.events.filter(e=>e.type==='placed'&&e.track.cardId==='X').length,0);
  assert.equal(s.r.events.filter(e=>e.type==='prompt'&&e.result?.candidates[0]?.cardId==='X').length,1);
  assert.equal(s.r.events.some(e=>e.type==='removed'&&[s.bottom,s.incoming].includes(e.track.id)),false);
 }finally{s.r.watcher.dispose();}
});

test('a kept enlarged lower outline cannot steal visibility from the clean new stack top',async()=>{
 const s=await rememberedStackRig();try{
  for(let i=0;i<20;i++)await s.r.tick(100);
  s.show('X',true);s.r.outlines=[s.p,s.q,{...card(.395,.34,.11,.17),confidence:.329,kept:true,covered:true}];
  for(let i=0;i<40;i++)await s.r.tick(100);
  const xyz=s.r.events.find(e=>e.type==='placed'&&e.track.cardId==='X');assert.ok(xyz);
  const {fieldStackUnder}=await import('./field-stack-memory');
  assert.deepEqual(fieldStackUnder(xyz.track.id,s.r.watcher.getSnapshot().tracks),[s.bottom]);
  assert.equal(s.track(s.incoming)?.under,undefined,'the separate monster is not a material');
  assert.equal(s.track(s.bottom)?.visible,false);
  assert.equal(s.r.events.some(e=>e.type==='removed'&&[s.bottom,s.incoming].includes(e.track.id)),false);
 }finally{s.r.watcher.dispose();}
});

test('a weak lower outline during a new top does not claim the waiting material was lifted away',async()=>{
 const s=await rememberedStackRig();try{
  s.show('Q');for(let i=0;i<25;i++)await s.r.tick(100);
  assert.equal(s.track(s.bottom)?.under,s.incoming);
  s.show('X');s.r.outlines=[s.p,{...card(.395,.34,.11,.17),confidence:.329,kept:true,covered:true}];
  for(let i=0;i<40;i++)await s.r.tick(100);
  const xyz=s.r.events.find(e=>e.type==='placed'&&e.track.cardId==='X');assert.ok(xyz);
  const {fieldStackUnder}=await import('./field-stack-memory');
  assert.deepEqual(fieldStackUnder(xyz.track.id,s.r.watcher.getSnapshot().tracks),[s.bottom,s.incoming]);
  assert.equal(s.r.events.some(e=>e.type==='removed'&&e.track.id===s.incoming),false);
 }finally{s.r.watcher.dispose();}
});

test('a still unnamed front gets one native cell check despite an ambiguous full-frame outline', async () => {
  const r = fieldRig('sure',20,undefined,{width:1600,height:900},{zoomSets:true,nameVoting:false});
  try {
    r.watcher.setCalibration(zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}]));
    const cell = zones.fieldZoneCells().find(c=>c.zone==='S3')!;
    const x = cell.x-.3*cell.w, y = cell.y-.3*cell.h, w = cell.w*1.6, h = Math.min(1-y,cell.h*1.6);
    const full = {...card(x+.29*w,y+.36*h,.4*w,.5*h),confidence:.75};
    const native = card(.31,.36,.4,.5);
    const ambiguous = {width:16,height:16,data:Uint8ClampedArray.from({length:16*16*4},(_,i)=>i%4===3?255:i%8<4?55:180)};
    assert.equal(classifyFaceState(ambiguous).state,'unknown');
    r.outlines=[full];
    r.appearanceAt=c=>Math.abs(zones.fieldCenter(c).x-(cell.x+cell.w/2))<cell.w/2&&zones.fieldCenter(c).y>cell.y
      ?Array.from({length:288},(_,i)=>i%3===0?.65:.4):Array(288).fill(.2);
    r.cropAt=c=>c.confidence>.9?fieldCrop(c):ambiguous;
    r.zoom=()=>[native];
    r.detail=8; // The downsampled crop is soft, but the native crop is sharp.
    r.separateDetector=true;
    r.readScore=.786;
    let release!:()=>void;
    r.readGate=new Promise<void>(done=>{release=done;});
    for(let i=0;i<12&&!r.reads;i++)await r.tick(100);
    assert.equal(r.reads,1);
    await r.tick(100);
    assert.equal(r.watcher.getSnapshot().tracks[0]?.card.confidence,full.confidence);
    release();
    await r.tick(100);
    await r.tick(100);
    assert.deepEqual(r.events.filter(e=>e.type==='placed').map(e=>[e.track.zone,e.track.cardId]),[['S3','A']]);
    assert.equal(r.detectOptions.filter(o=>o.zoom).length,1);
    for(let i=0;i<25;i++)await r.tick(100);
    assert.equal(r.detectOptions.filter(o=>o.zoom).length,1);
    assert.equal(r.reads,1);
  } finally { r.watcher.dispose(); }
});

test('checks a changed occupied Field Zone even when the wide detector misses its new front', async () => {
  const r=fieldRig('sure',20,undefined,{width:1600,height:900},{zoomSets:true,nameVoting:false});
  try {
    const calibration=zones.createFieldCalibration([{x:0,y:0},{x:1,y:1}],{playerSide:'top',mirrored:false});
    const cell=zones.fieldZoneCells().find(c=>c.zone==='FIELD')!;
    const center=zones.fieldMatPoint({x:cell.x+cell.w/2,y:cell.y+cell.h/2},calibration);
    const front=card(center.x-.044,center.y-.105,.088,.21);
    const inField=(c:DetectedQuad)=>zones.fieldCenter(c).x>.84&&Math.abs(zones.fieldCenter(c).y-center.y)<.15;
    const look=(a:number,b:number)=>Array.from({length:288},(_,i)=>i%6<3?a:b);
    r.watcher.setCalibration(calibration);r.decklist=['A','B'];
    r.outlines=[front];r.appearanceAt=c=>inField(c)?look(.33,.75):look(.2,.2);
    for(let i=0;i<20&&!r.events.some(e=>e.type==='placed');i++)await r.tick(100);
    const previous=r.events.find(e=>e.type==='placed')!;
    assert.equal(previous?.track.zone,'FIELD');
    r.known=[{id:previous.track.id,zone:'FIELD',cardId:'A'}];r.watcher.confirm(previous.track.id,'A');
    r.outlines=[];r.identity='B';r.appearanceAt=c=>inField(c)?look(.85,.15):look(.2,.2);
    r.zoom=frame=>[{...front,quad:front.quad.map(p=>({
      x:(p.x*1600-(1600-frame.width))/frame.width,y:(p.y*900-(900-frame.height)/2)/frame.height,
    }))}];
    for(let i=0;i<15&&!r.events.some(e=>e.type==='placed'&&e.track.cardId==='B');i++)await r.tick(100);
    const next=r.events.find(e=>e.type==='placed'&&e.track.cardId==='B');
    assert.equal(next?.track.zone,'FIELD');
    assert.notEqual(next?.track.id,previous.track.id);
  } finally {r.watcher.dispose();}
});
