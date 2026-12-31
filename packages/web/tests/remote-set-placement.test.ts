import {afterAll, beforeAll, expect, test} from 'vitest';
import {readFileSync,writeSync} from 'node:fs';
import {join} from 'node:path';
import {
  applyRemoteFormat, applyRemoteOpening, getRemoteGame, initializeRemoteHandCounts,
  projectRemoteState, REMOTE_REDUCTION_VERSIONS, remoteActionEventSchema, RemoteDuelError, type RemoteAction, type RemoteEvent,
  type RemoteReductionContext, type TwinCard,
} from '@yugidraft/shared/remote';
import {createFieldWatcher, type FieldEvent} from '../../vision/src/field-watcher';
import {yugioh} from '../../vision/src/games/yugioh';
import {createFieldCalibration, fieldMatPoint} from '../../vision/src/field-zones';
import type {DetectedQuad} from '../../vision/src/types';
import {setAutoPiles} from '../src/lib/remote/auto-piles';
import {fieldCameraWriteAllowed,fieldReadingOnly} from '../src/lib/remote/field-proposals';
import {tappedFieldCard} from '../src/components/remote/ui/model';

// The recorded duels here were played with automatic piles on.
beforeAll(()=>setAutoPiles(true));
afterAll(()=>setAutoPiles(undefined));

function rig() {
  let at=0, touched=.3, occluded=true;
  let card:DetectedQuad={quad:[{x:.3,y:.3},{x:.47,y:.3},{x:.47,y:.55},{x:.3,y:.55}],kind:'face-down',confidence:.95,partial:false};
  const events:FieldEvent[]=[];
  const crop={width:96,height:140,data:new Uint8ClampedArray(96*140*4).fill(15)};
  const frame:ImageData={width:100,height:100,colorSpace:'srgb',data:new Uint8ClampedArray(40_000)};
  const watcher=createFieldWatcher({profile:yugioh,now:()=>at,hidden:()=>false,
    recognizer:{detectCards:async()=>[structuredClone(card)],recognize:async()=>{throw new Error('a back needs no identity read');}},
    buffer:{sample:async()=>({frame,at})},
    analyze:()=>({motion:()=>0,sharpness:()=>20,touched:()=>touched,occluded:()=>occluded,
      crop:()=>crop,appearance:()=>[.1,.3,.1,.3],halo:()=>Array(192).fill(.5)}),clone:async frame=>frame});
  watcher.subscribe(event=>events.push(event));
  return {watcher,events,set touched(value:number){touched=value;},set occluded(value:boolean){occluded=value;},
    set card(value:DetectedQuad){card=value;},async tick(){at+=100;await watcher.tick();}};
}

test('release uses edge contact even when still sleeve pixels look like skin',async()=>{
  const r=rig();
  try {
    for(let i=0;i<10;i++)await r.tick();
    r.touched=0;
    for(let i=0;i<30;i++)await r.tick();
    expect(r.events.filter(e=>e.type==='placed')).toHaveLength(1);
    expect(r.events.filter(e=>e.type==='prompt')).toHaveLength(0);
  } finally {r.watcher.dispose();}
});

test('skin below the release cutoff does not restart the older rest-print timeout',async()=>{
  const r=rig();
  try {
    r.touched=.01;r.occluded=false;
    for(let i=0;i<5;i++)await r.tick();
    expect(r.events.filter(e=>e.type==='placed')).toHaveLength(1);
    expect(r.events.filter(e=>e.type==='prompt')).toHaveLength(0);
  } finally {r.watcher.dispose();}
});

// Detector corners stay portrait ordered when the paper card turns sideways.
const horizontal=(y:number):DetectedQuad=>({kind:'face-down',confidence:.95,partial:false,
  quad:[{x:.42,y:y-.05},{x:.42,y:y+.05},{x:.58,y:y+.05},{x:.58,y:y-.05}]});

test.each(['bottom','left','top','right'] as const)('sideways hand backs stay private with the player at %s',async playerSide=>{
  const r=rig();
  try {
    const calibration=createFieldCalibration([{x:0,y:0},{x:1,y:1}],{playerSide,mirrored:false});
    const camera=(card:DetectedQuad)=>({...card,quad:card.quad.map(point=>fieldMatPoint(point,calibration))});
    r.watcher.setCalibration(calibration);
    r.card=camera(horizontal(.83));r.touched=0;r.occluded=false;
    for(let i=0;i<40;i++)await r.tick();
    expect(r.events.filter(e=>['placed','reading','prompt'].includes(e.type))).toHaveLength(0);
    r.card=camera({kind:'face-down',confidence:.95,partial:false,
      quad:[{x:.45,y:.72},{x:.55,y:.72},{x:.55,y:.95},{x:.45,y:.95}]});
    for(let i=0;i<15;i++)await r.tick();
    expect(r.events.filter(e=>e.type==='placed')).toHaveLength(1);
    expect(r.events.find(e=>e.type==='placed')?.track.zone).toBe('S3');
  } finally {r.watcher.dispose();}
});

test('a sideways Set in a monster cell keeps the defense placement path',async()=>{
  const r=rig();
  try {
    r.watcher.setCalibration(createFieldCalibration([{x:0,y:0},{x:1,y:1}]));
    r.card=horizontal(.5);r.touched=0;r.occluded=false;
    for(let i=0;i<15;i++)await r.tick();
    expect(r.events.filter(e=>e.type==='placed')).toHaveLength(1);
    const placed=r.events.find(e=>e.type==='placed');
    expect(placed?.track.zone).toBe('M3');
    expect(placed?.track.position).toBe('defense');
  } finally {r.watcher.dispose();}
});

type RecordedRoom = {
  events: {seq:number; action_json:string; effects_json?:string}[];
};
const identity = (card:Pick<TwinCard,'cardId'|'passcode'|'name'>) => card.cardId ?? card.passcode ?? card.name;
const location = (card:Pick<TwinCard,'zone'|'slot'>) => `${card.zone}:${card.slot ?? ''}`;
const legacyTap = (action:RemoteEvent['action']) =>
  action.type==='twin.place' && !action.card.ref.startsWith('fw-') &&
  action.cam?.by==='camera' && !action.cam.v && action.cam.seenAt===undefined && !!identity(action.card);
// The counterfactual can remove the referent of a later committed event.
const replayDependencies=new Set([
  'Unknown twin card',
  'The chosen card origin is no longer available',
  'Only a card on the field or in a Graveyard or banished pile can change control',
  'Only the field owner can edit their twin',
  'The order must list every card of the pile',
  'Undo is limited to your last 20 recent actions in the current and previous turn',
  // The hand count was fed by a camera move to Hand, which the new policy no longer writes.
  'Hand count is outside the supported range',
]);

type DependentCounts = Partial<Record<RemoteAction['type'],number>>;

function replayPhantoms(events:RecordedRoom['events'],current=false,tap=false) {
  const ordered=events.slice().sort((a,b)=>a.seq-b.seq).map(row=>({
    seq:row.seq, action:JSON.parse(row.action_json) as RemoteEvent['action'],
    effects:row.effects_json ? JSON.parse(row.effects_json) as RemoteReductionContext : {...REMOTE_REDUCTION_VERSIONS,
      // The older export predates these gates and omits effects_json altogether.
      playerIdentityLock:undefined,proxyPlacementGuard:undefined},
  }));
  const created=ordered[0].action;
  if(created.type!=='table.created')throw new Error('The recording must start at table creation');
  const game=getRemoteGame(created.gameId);
  let state=game.initialState({seatCount:created.seatCount,bestOf:created.bestOf??1,tournament:created.tournament});
  if(created.format)state=applyRemoteFormat(state,created.format);
  state.showCardsSetFromDeck=created.showCardsSetFromDeck??false;
  state.revealedHand=created.revealedHand??'until-played';
  const unnamed=new Set<number>(), duplicate=new Set<number>(), churn=new Set<number>(), replacedMove=new Set<number>();
  const readings=new Map<string,{seq:number;at:number;cell:string}>();
  const removed=new Map<string,{seq:number;at:number}>();
  const leftForHand=new Map<string,number>();
  const pending=new Map<string,Extract<RemoteAction,{type:'twin.place'}>>();
  const refs=new Map<string,string>();
  const dependentEvents:Record<'camera'|'player'|'unstamped',DependentCounts>={camera:{},player:{},unstamped:{}};
  let namedWrites=0,cameraWrites=0,automaticHandMoves=0;
  let glareSets=0,namingMoves=0,unprovenDefaults=0;
  for(const {seq,action,effects} of ordered.slice(1)){
    if(action.type==='table.started'&&action.handCounts===1){
      initializeRemoteHandCounts(state);
      if(action.opening)applyRemoteOpening(state,action.opening);
      continue;
    }
    const event=remoteActionEventSchema.safeParse(action);
    if(!event.success)continue;
    let input=event.data;
    const at=input.at??state.updatedAt;
    const playerTap=legacyTap(input);
    if(current){
      if(playerTap&&input.type==='twin.place'){
        const {seat,card,cam}=input;
        const stamp=cam&&{...cam,by:'player' as const,ui:'tap-read'};
        const copy=tappedFieldCard(state.seats[seat].twin,card);
        if(copy){
          refs.set(card.ref,copy.ref);
          input={type:'card.identified',actorSeat:input.actorSeat,seat,idempotencyKey:input.idempotencyKey,at,
            cardRef:copy.ref,cardId:card.cardId,passcode:card.passcode,name:card.name,source:'auto',nameCandidates:null,cam:stamp};
        }else input={...input,cam:stamp};
      }
      if(!fieldCameraWriteAllowed(input,!tap&&state.detection?.[input.actorSeat]?.mode!=='tap'))continue;
      if('cardRef' in input&&input.cardRef){
        const canonical=refs.get(input.cardRef);
        if(canonical)input={...input,cardRef:canonical};
      }
      // A legacy reader created an unnamed ref, then identified it. The
      // current reader would first publish that ref at the identity event.
      if(input.type==='card.identified'&&input.cardRef){
        const placeholder=pending.get(`${input.seat}:${input.cardRef}`);
        if(placeholder&&!state.seats[input.seat].twin.some(card=>card.ref===placeholder.card.ref)){
          const {idempotencyKey,at,cam,cardId,passcode,name,bestMatch,zone,slot}=input;
          input={...placeholder,idempotencyKey,at,cam,zone:zone??placeholder.zone,...(cam?.by==='player'&&cam.ui!=='tap-read'?{confirmIdentity:true}:{}),
            card:{...placeholder.card,slot:slot??placeholder.card.slot,cardId,passcode,name,bestMatch}};
        }
      }
      if(fieldReadingOnly(input)){
        if(input.type==='twin.place')pending.set(`${input.seat}:${input.card.ref}`,input);
        continue;
      }
    }
    if(effects?.showCardsSetFromDeck!==undefined)state.showCardsSetFromDeck=effects.showCardsSetFromDeck;
    const before=state;
    try{state=game.reduce(state,input,{...effects,...(current?REMOTE_REDUCTION_VERSIONS:{}),replay:true});}
    catch(error){
      // The recording may edit or undo a write suppressed by the new policy, or
      // expect a slot to have been vacated by a suppressed camera action.
      if(current&&error instanceof RemoteDuelError&&replayDependencies.has(error.message)){
        const counts=dependentEvents[input.cam?.by??'unstamped'];
        const type=event.data.type;
        counts[type]=(counts[type]??0)+1;
        continue;
      }
      throw new Error(`Replay failed at event ${seq} (${action.type})`,{cause:error});
    }
    if(state===before)continue;
    if(input.cam?.by==='camera'&&input.type!=='detection.mode')cameraWrites++;
    if(!('seat' in input))continue;
    const seat=input.seat, prior=before.seats[seat].twin, next=state.seats[seat].twin;
    if(input.cam?.by==='player'&&input.cam.ui==='identify')
      namingMoves+=prior.filter(old=>next.some(card=>card.ref===old.ref&&location(card)!==location(old))).length;
    if(input.type==='twin.place'&&next.some(c=>c.ref===input.card.ref&&identity(c)))namedWrites++;
    if(input.type==='twin.place')pending.delete(`${seat}:${input.card.ref}`);
    if(input.type==='twin.remove')pending.delete(`${seat}:${input.cardRef}`);
    if(input.type==='twin.place'){
      if(!input.card.faceUp&&input.cam?.by==='camera'&&input.cam.set?.pixel==='unknown'&&input.cam.set.basis==='uniform')glareSets++;
      const card=next.find(card=>card.ref===input.card.ref);
      if(!card||prior.some(previous=>previous.ref===card.ref))continue;
      const cell=`${seat}:${location(card)}`, code=identity(card);
      // A Set is private by design. Count unnamed face-up camera writes, including public piles.
      if(card.faceUp&&!code&&input.cam?.by==='camera'){
        unnamed.add(seq);readings.set(`${seat}:${card.ref}`,{seq,at,cell});
        if(at-(removed.get(cell)?.at??-Infinity)<=15_000)churn.add(seq);
      }
      // Same-name cards in separate cells are legal. A repeated click into a cell
      // the camera just emptied to Hand is evidence of the writer conflict.
      if(code&&card.faceUp&&!input.copyProof&&(prior.some(other=>other.faceUp&&next.some(remaining=>remaining.ref===other.ref)&&
        location(other)===location(card)&&(other.slot!==undefined||card.zone==='field')&&identity(other)===code)||
        playerTap&&at-(leftForHand.get(`${cell}:${code}`)??-Infinity)<=45_000))duplicate.add(seq);
    }else if(input.type==='twin.remove'){
      const key=`${seat}:${input.cardRef}`, read=readings.get(key);
      if(read&&!next.some(card=>card.ref===input.cardRef)){
        removed.set(read.cell,{seq:read.seq,at});readings.delete(key);
      }
    }else if(input.type==='twin.move'&&input.cam?.by==='camera'){
      const old=prior.find(card=>card.ref===input.cardRef), card=next.find(card=>card.ref===input.cardRef);
      if(!card||!old||location(old)===location(card))continue;
      if(input.cam.ui==='departure-default'&&!input.cam.departureProven)unprovenDefaults++;
      if(card.faceUp&&!identity(card)&&['graveyard','banished'].includes(card.zone))unnamed.add(seq);
      if(card.zone==='hand')automaticHandMoves++;
      if(card.zone==='hand'&&identity(old))leftForHand.set(`${seat}:${location(old)}:${identity(old)}`,at);
      const cell=`${seat}:${location(card)}`, read=removed.get(cell);
      if(read&&at-read.at<=1000)replacedMove.add(read.seq);
    }
  }
  return {
    phantoms:new Set([...unnamed,...duplicate]).size,
    unnamed:unnamed.size,duplicate:duplicate.size,churn:churn.size,replacedMove:replacedMove.size,
    dependentEvents,namedWrites,cameraWrites,automaticHandMoves,glareSets,namingMoves,unprovenDefaults,
  };
}

test('replay keeps named camera writes in Auto-detect and player writes in Tap',()=>{
  const camera={by:'camera' as const,seenAt:1000,sentAt:1000};
  const player={by:'player' as const,sentAt:1000,ui:'tap-read'};
  const actions:RemoteEvent['action'][]=[
    {type:'table.created',gameId:'ygo',seatCount:2},
    {type:'twin.place',actorSeat:0,seat:0,zone:'monster',source:'auto',cam:camera,idempotencyKey:'reading',
      card:{ref:'fw-reading',slot:1,faceUp:true,position:'attack'}},
    {type:'twin.place',actorSeat:0,seat:0,zone:'monster',source:'auto',cam:camera,idempotencyKey:'named',
      card:{ref:'fw-named',slot:2,faceUp:true,position:'attack',cardId:46986414,name:'Dark Magician'}},
    {type:'twin.move',actorSeat:0,seat:0,cardRef:'fw-named',zone:'graveyard',source:'auto',cam:camera,idempotencyKey:'to-gy'},
    {type:'twin.move',actorSeat:0,seat:0,cardRef:'fw-named',zone:'hand',source:'auto',cam:camera,idempotencyKey:'to-hand'},
    {type:'twin.place',actorSeat:0,seat:0,zone:'monster',cam:player,idempotencyKey:'tap',
      card:{ref:'tap-named',slot:3,faceUp:true,position:'attack',cardId:89631139,name:'Blue-Eyes White Dragon'}},
  ];
  const events=actions.map((action,index)=>({seq:index+1,action_json:JSON.stringify(action)}));
  expect(replayPhantoms(events)).toMatchObject({unnamed:1,cameraWrites:4,automaticHandMoves:1});
  const after=replayPhantoms(events,true), tap=replayPhantoms(events,true,true);
  expect(after).toMatchObject({phantoms:0,namedWrites:2,cameraWrites:2,automaticHandMoves:0});
  expect(tap).toMatchObject({phantoms:0,namedWrites:1,cameraWrites:0,automaticHandMoves:0});
  for(const replay of [after,tap])expect(replay.dependentEvents).toEqual({camera:{},player:{},unstamped:{}});
});

test('a replacement frees the field while the original ref waits for an undoable destination',()=>{
  const game=getRemoteGame('ygo');
  let state=game.initialState({seatCount:2});
  initializeRemoteHandCounts(state);
  type Proposal = import('@yugidraft/shared/remote').RemoteActionProposal;
  let actionNumber=0;
  const rules = {...REMOTE_REDUCTION_VERSIONS,showCardsSetFromDeck:true,facts:{
    46986414:{code:46986414,copyKey:46986414,name:'Dark Magician',limit:3,section:'main'},
  }} satisfies RemoteReductionContext;
  const reduce=(action:Proposal,context:RemoteReductionContext=rules)=>
    game.reduce(state,{...action,at:++actionNumber,idempotencyKey:String(actionNumber)},context);
  const act=(action:Proposal)=>{state=reduce(action);return String(actionNumber);};
  const place=(ref:string,slot:number,cardId:number,vacatedRef?:string)=>({
    type:'twin.place',actorSeat:0,seat:0,zone:'monster',
    card:{ref,slot,cardId,faceUp:true,position:'attack'},...(vacatedRef?{vacatedRef}:{}),
  } as const);
  const old=()=>state.seats[0].twin.find(card=>card.ref==='old');
  const move=(zone:string,details:Partial<Extract<Proposal,{type:'twin.move'}>>={})=>act({
    type:'twin.move',actorSeat:0,seat:0,cardRef:'old',zone,fieldDeparture:true,...details,
  });
  const undo=(targetActionId:string)=>act({type:'undo',actorSeat:0,targetActionId});

  act(place('old',1,46986414));
  expect(()=>reduce(place('other',2,89631139,'old'))).toThrow(/departure.*slot/i);
  expect(()=>reduce(place('replacement',1,46986414,'old'),{replay:true})).toThrow('Field departure rules are unavailable');
  state=reduce(place('replacement',1,46986414,'old'),{...rules,replay:true});
  expect(old()).toMatchObject({zone:'departing',departedFrom:{zone:'monster',slot:1}});
  expect(state.seats[0].twin.find(card=>card.ref==='replacement')).toMatchObject({zone:'monster',slot:1});
  expect(state.deckChecks.instances).toMatchObject([
    {refs:['old'],zone:'departing',public:false}, {refs:['replacement'],zone:'monster',public:true},
  ]);
  expect(projectRemoteState(state,new Set([1])).seats[0].twin.map(card=>card.ref)).toEqual(['replacement']);
  expect(state.seats[0].handCount).toBe(3);

  const hand=move('hand',{faceUp:false});
  expect(old()).toMatchObject({zone:'hand',ref:'old'});
  expect(state.seats[0]).toMatchObject({handCount:4,knownHand:[{cardId:46986414,source:'field'}]});
  undo(hand);
  expect(state.seats[0].handCount).toBe(3);
  expect(old()).toMatchObject({zone:'departing',departedFrom:{needsChoice:true}});

  act({...place('prior-gy',1,222),zone:'graveyard'});
  const gy=move('graveyard',{source:'auto',faceUp:true});
  expect(state.seats[0].twin.at(-1)).toMatchObject({ref:'old',zone:'graveyard',departedFrom:{zone:'monster',slot:1,auto:true}});
  expect(state.seats[0].twin.filter(card=>card.zone==='graveyard').map(card=>card.ref)).toEqual(['prior-gy','old']);
  undo(gy);
  const extra=move('extra',{faceUp:true,pendulum:true});
  expect(old()).toMatchObject({zone:'extra',pendulumUp:true});
  undo(extra);
  move('deck',{faceUp:false,deckPlacement:'top'});
  expect(old()).toMatchObject({zone:'deck',deckTop:true});
  act(place('second',2,89631139));
  act({type:'twin.move',actorSeat:0,seat:0,cardRef:'second',zone:'deck',faceUp:false,fieldDeparture:true,deckPlacement:'shuffle'});
  expect(old()?.deckTop).toBeUndefined();

  act(place('third',3,123));
  const defaultThenReplace=act({type:'twin.move',actorSeat:0,seat:0,cardRef:'third',zone:'graveyard',fieldDeparture:true,source:'auto'});
  act(place('new',3,456));
  undo(defaultThenReplace);
  expect(state.seats[0].twin.find(card=>card.ref==='third')).toMatchObject({zone:'departing',departedFrom:{zone:'monster',slot:3,needsChoice:true}});
  expect(state.seats[0].twin.find(card=>card.ref==='new')).toMatchObject({zone:'monster',slot:3});

  act(place('xyz',4,100));
  act(place('material',5,101));
  act({type:'twin.attach',actorSeat:0,seat:0,cardRef:'xyz',kind:'xyz',materialRefs:['material']});
  act({type:'twin.move',actorSeat:0,seat:0,cardRef:'new',zone:'monster',slot:4,vacatedRef:'xyz'});
  const check=(ref:string)=>state.seats[0].twin.find(card=>card.ref===ref);
  expect(check('new')).toMatchObject({zone:'monster',slot:4});
  expect(check('xyz')).toMatchObject({zone:'departing',materials:['material']});
  expect(check('material')).toMatchObject({zone:'material',materialOf:'xyz'});
  const resolveXyz=act({type:'twin.move',actorSeat:0,seat:0,cardRef:'xyz',zone:'graveyard',faceUp:true,fieldDeparture:true});
  expect(check('material')?.zone).toBe('graveyard');
  undo(resolveXyz);
  expect(check('xyz')).toMatchObject({zone:'departing',materials:['material']});
  expect(check('material')).toMatchObject({zone:'material',materialOf:'xyz'});
});

test('a camera field departure only writes a face-up pile card once its identity is known',()=>{
  const game=getRemoteGame('ygo');
  const room=game.reduce(game.initialState({seatCount:2}),{type:'twin.place',idempotencyKey:'put-set',actorSeat:0,seat:0,zone:'spell-trap',
    card:{ref:'set',slot:2,faceUp:false,position:'attack'}});
  const move={type:'twin.move' as const,idempotencyKey:'send-set',actorSeat:0,seat:0,cardRef:'set',zone:'graveyard',faceUp:true,source:'auto' as const,fieldDeparture:true as const};
  expect(game.reduce(room,move)).toBe(room);
  const named=game.reduce(room,{...move,confirmed:true,cardId:46986414,name:'Dark Magician'});
  expect(named.seats[0].twin).toMatchObject([{ref:'set',zone:'graveyard',faceUp:true,cardId:46986414,name:'Dark Magician'}]);
});

// REMOTE_REPLAY_DIR points to the private directory containing the two room folders.
const replayDirectory=process.env.REMOTE_REPLAY_DIR;
test.skipIf(!replayDirectory)('replays production rooms and counts phantom board writes',()=>{
  const rooms:readonly [string,number,DependentCounts,DependentCounts][]=[
    ['live-20261127-uqugocda',371,{'undo':1},{'card.identified':8,'twin.control':1,'undo':1,'twin.move':3}],
    ['live-20261125-6ldvtglo',77,{'hand.count':1},{'twin.control':2,'twin.remove':2}],
  ];
  for(const [room,eventCount,autoMax,tapMax] of rooms){
    const {events}=JSON.parse(readFileSync(join(replayDirectory!,room,'room-events.json'),'utf8')) as RecordedRoom;
    expect(events).toHaveLength(eventCount);
    const before=replayPhantoms(events), after=replayPhantoms(events,true);
    const tap=replayPhantoms(events,true,true);
    writeSync(1,`[remote replay] ${room} ${JSON.stringify({before,after,tap})}\n`);
    expect(before.unnamed).toBeGreaterThan(0);
    expect(after).toMatchObject({unnamed:0,churn:0,replacedMove:0,automaticHandMoves:0});
    expect(tap).toMatchObject({phantoms:0,cameraWrites:0});
    expect(tap.namedWrites).toBeGreaterThan(0);
    expect(after.phantoms).toBe(0);
    expect(after.namedWrites).toBeGreaterThan(0);
    for(const [mode,replay,max] of [['Auto-detect',after,autoMax],['Tap',tap,tapMax]] as const){
      expect(replay.dependentEvents.unstamped,`${room} ${mode}: unstamped dependent events`).toEqual({});
      for(const [type,count] of Object.entries(replay.dependentEvents.player) as [RemoteAction['type'],number][])
        expect(count,`${room} ${mode}: player ${type} dependent events`).toBeLessThanOrEqual(max[type]??0);
    }
  }
});

const ownerReplay=process.env.REMOTE_REPLAY_5UD12WZ4_EVENTS;
test.skipIf(!ownerReplay)('replays the 5ud12wz4 glare, naming and departure regressions',()=>{
  const {events}=JSON.parse(readFileSync(ownerReplay!,'utf8')) as RecordedRoom;
  expect(events).toHaveLength(50);
  const normalized=events.map(row=>{
    // The owner build recorded experimental latency diagnostics outside the
    // current action schema. They have no effect on the board.
    const action=JSON.parse(row.action_json);
    if(action.cam)delete action.cam.timing;
    return {...row,action_json:JSON.stringify(action)};
  });
  const before=replayPhantoms(normalized),after=replayPhantoms(normalized,true);
  writeSync(1,`[remote replay] 5ud12wz4 ${JSON.stringify({before,after})}\n`);
  expect(before).toMatchObject({glareSets:1,namingMoves:2,unprovenDefaults:10,unnamed:1});
  expect(after).toMatchObject({glareSets:0,namingMoves:0,unprovenDefaults:0,unnamed:0,phantoms:0});
  expect(after.namedWrites).toBeGreaterThan(0);
});
