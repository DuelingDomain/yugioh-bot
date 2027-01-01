// @vitest-environment jsdom
import React, { useRef, useState, useSyncExternalStore } from 'react';
import { writeFileSync } from 'node:fs';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectRemoteState, type RemoteActionProposal, type TwinCard } from '@yugidraft/shared/remote';
import { createRoomMutationQueue } from '../src/lib/remote/room-mutations';
import { createManualCorrections, correctionsFor, type CorrectionObservation } from '../src/lib/remote/manual-corrections';
import { zonePlacement, zoneSet } from '../src/components/remote/ui/zone-placement';
import { ZoneCardPicker } from '../src/components/remote/ui/zone-card-picker';
import { FieldDepartureList, fieldDepartureMove, noteFieldPileArrival, useFieldDepartures, type FieldDepartureChoice, type PendingFieldDeparture } from '../src/components/remote/ui/field-departures';
import { RecentDepartures } from '../src/components/remote/ui/recent-departures';
import { placePopup } from '../src/components/remote/ui/popup';
import { FieldWatcherUI } from '../src/components/remote/field-watcher-ui';
import { InspectorBody, type CardActions } from '../src/components/remote/ui/card-view';
import { PileViewer } from '../src/components/remote/ui/pile-viewer';
import * as remoteRoom from '../src/components/remote/ui/use-remote-room';
import * as recognition from '../src/components/remote/ui/recognizer';
import * as tapPreread from '../src/components/remote/ui/tap-preread';
import * as watcher from '../src/components/remote/field-watcher';
import * as scanReview from '../src/components/remote/phone/scan-review';
import { RemoteTableScreen } from '../src/components/remote/ui/table';
import { loadCards } from '../src/components/remote/ui/catalog';
import { Feed } from '../src/components/remote/ui/feed';
import * as videoHub from '../src/components/remote/ui/video-hub';
import { publishOwnMat, setAutoPiles } from '../src/lib/remote/auto-piles';
import { clearZoneGrid, currentZoneGrid, publishFieldScan, publishZoneGrid, useGridPreference,writeGridPref } from '../src/lib/remote/zone-grid';
import { saveFieldCalibration, DESKTOP_COMPANION_CAMERA_KEY } from '../src/lib/remote/use-field-watcher';
import { createFieldCalibration, fieldZoneCells } from '@yugidraft/vision';
import * as tokenUi from '../src/components/remote/ui/token-ui';
import { useLayers } from '../src/components/remote/ui/use-layers';
import { createChangedZones } from '../src/lib/remote/changed-zones';
import type { FieldTrack } from '@yugidraft/vision';
import { tapRoom, applyTap } from './tap-room-fixture';
import { setCommandDeckUiPref } from '../src/lib/remote/command-deck-mode';
import { autoDetectOptedIn, readTapReason, saveTableTapChoice, saveTapChoice, slowFallbackActive, tableAutoDetect } from '../src/lib/remote/tap-offer';

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }) }));

it('defaults to Auto-detect and restores only the signed-in player’s detection choice', () => {
  expect(autoDetectOptedIn(4101)).toBe(true);
  saveTapChoice('keep', 4101);
  expect(autoDetectOptedIn(4101)).toBe(true);
  expect(autoDetectOptedIn(4102)).toBe(true);
  saveTapChoice('switch', 4101);
  expect(autoDetectOptedIn(4101)).toBe(false);
});

it('preserves an explicit Switch from the old slow-device offer and a new slow fallback', () => {
  localStorage.setItem('dd-remote-tap-offer:v1:4106', 'switch');
  localStorage.setItem('dd-remote-tap-reason:v1:4106', 'slow');
  expect(autoDetectOptedIn(4106)).toBe(false);
  expect(readTapReason(4106)).toBe('slow');
  saveTapChoice('switch', 4106, 'slow');
  expect(autoDetectOptedIn(4106)).toBe(false);
  expect(readTapReason(4106)).toBe('slow');
});

it('keeps detection changes at a tournament table out of the personal preference', () => {
  const player = 4105;
  saveTapChoice('switch', player, 'slow');
  saveTableTapChoice('keep', player, 'player', 'tap', 'fixed-table');
  expect(tableAutoDetect('tap', player, 'fixed-table')).toBe(true);
  expect(tableAutoDetect('tap', player, 'other-table')).toBe(false);
  expect(autoDetectOptedIn(player)).toBe(false);
  expect(readTapReason(player)).toBe('slow');
  saveTableTapChoice('keep', player, 'player', 'player', 'choice-table');
  expect(autoDetectOptedIn(player)).toBe(true);
});

it('keeps slow-device protection at a fresh tournament without changing personal detection choices', () => {
  saveTapChoice('switch', 4107, 'slow');
  expect(slowFallbackActive(4107, 'tap', 'fresh')).toBe(true);
  saveTapChoice('keep', 4107);
  saveTableTapChoice('switch', 4107, 'slow', 'auto', 'slow-table');
  expect(tableAutoDetect('auto', 4107, 'slow-table')).toBe(false);
  expect(slowFallbackActive(4107, 'auto', 'slow-table')).toBe(true);
  expect(slowFallbackActive(4107, 'tap', 'other')).toBe(true);
  expect(tableAutoDetect('auto', 4107, 'other')).toBe(false);
  expect(autoDetectOptedIn(4107)).toBe(true);
  saveTableTapChoice('keep', 4107, 'player', 'auto', 'slow-table');
  expect(slowFallbackActive(4107, 'auto', 'slow-table')).toBe(false);
  saveTapChoice('keep', 4107);
});

it.each([null, 'switch'] as const)('migrates the global detection choice once with a saved choice of %s', saved => {
  const legacy = 'dd-remote-tap-offer:v1';
  const player = `${legacy}:4103`;
  localStorage.setItem(legacy, 'keep');
  if (saved) saveTapChoice(saved, 4103);
  try {
    expect(autoDetectOptedIn(4103)).toBe(saved === null);
    expect(localStorage.getItem(player)).toBe(saved ?? 'keep');
    expect(localStorage.getItem(legacy)).toBeNull();
    expect(autoDetectOptedIn(4104)).toBe(true);
  } finally {
    localStorage.removeItem(legacy);
    localStorage.removeItem(player);
    localStorage.removeItem('dd-remote-tap-reason:v1:4103');
  }
});

it('restores each player’s own and opponent grid choices independently', () => {
  const useGrids = (playerId:number) => [useGridPreference(playerId,true),useGridPreference(playerId,false)] as const;
  const own = renderHook(() => useGrids(4101));
  expect(own.result.current.map(([on]) => on)).toEqual([false,false]);
  act(() => own.result.current[0][1](true));
  own.unmount();
  const next = renderHook(({playerId}) => useGrids(playerId),{initialProps:{playerId:4101}});
  expect(next.result.current.map(([on]) => on)).toEqual([true,false]);
  next.rerender({playerId:4102});
  expect(next.result.current.map(([on]) => on)).toEqual([false,false]);
  localStorage.removeItem('dd-zone-overlay:v2:4101:own');
});

// Older cases here are about automatic piles; the default (off) has its own cases.
beforeEach(() => setAutoPiles(true));
afterEach(() => { cleanup(); setAutoPiles(undefined); sessionStorage.clear(); vi.useRealTimers(); vi.unstubAllGlobals(); });
const monster = (ref='paper'): TwinCard => ({ref,cardId:46986414,name:'Dark Magician',zone:'monster',slot:1,faceUp:true,position:'attack'});
const placementCard=(ref='paper')=>{const {zone,...card}=monster(ref);return card;};
const observed = (overrides: Partial<CorrectionObservation> = {}): CorrectionObservation => ({id:'outline',ref:'paper',zone:'monster',slot:1,faceDown:false,position:'attack',removed:false,resting:true,...overrides});

it('the grid that the player turned on shows in both modes, and both open the GY from the camera', async () => {
  act(() => writeGridPref(true,true));
  vi.stubGlobal('ResizeObserver',class { observe() {} disconnect() {} });
  const noop=()=>{};
  const {result}=renderHookHub();
  const trackedAt=vi.fn(()=>({ref:'top',cardId:46986414,quad:[{x:.85,y:.4},{x:.95,y:.4},{x:.95,y:.6},{x:.85,y:.6}]}));
  const source={attach:()=>noop};
  const spy=vi.spyOn(videoHub,'useVideoHub').mockReturnValue({...result,sourceFor:()=>source as never,trackedAt});
  const onSelect=vi.fn(),onBegin=vi.fn(),onPoint=vi.fn();
  const calibration=createFieldCalibration([{x:0,y:0},{x:1,y:1}],{playerSide:'bottom',mirrored:false});
  publishZoneGrid({ownSeat:0,format:'normal',calibration,placed:true,tracks:[]});
  publishFieldScan({seat:0,scanning:false,enabled:false,ready:true,setDetection:noop});
  function Table() {
    const [zone,setZone]=useState<'graveyard'|'banished'|null>(null);
    return <><Feed seat={0} name="Player" you twin={[{...monster('top'),zone:'graveyard'}]} health={result.health(0)} marks={[]} reticles={[]} onBegin={onBegin} onPoint={onPoint} onMiss={noop} onSearch={noop} onSelect={onSelect} onAdd={noop} onReset={noop} holdSelection={false} emptyText="Camera off" onTapPile={(_,pile:'graveyard'|'banished')=>setZone(pile)}/>
      {zone?<PileViewer seat={0} name="Player" mine twin={[{...monster('top'),zone}]} zone={zone} onZone={noop} info={()=>undefined} onOpenCard={noop} onClose={noop}/>:null}</>;
  }
  try {
    const view=render(<Table/>),feed=screen.getByTestId('feed-0'),video=view.container.querySelector('video')!;
    Object.defineProperties(feed,{clientWidth:{value:100},clientHeight:{value:100}});
    Object.defineProperties(video,{videoWidth:{value:100},videoHeight:{value:100}});
    fireEvent.loadedMetadata(video);
    expect(screen.getByTestId('zone-grid')).toBeInTheDocument();
    expect(screen.queryByTestId('zone-grid-adjust')).toBeNull();
    await act(async()=>{publishZoneGrid({ownSeat:0,format:'normal',tracks:[]});});
    fireEvent.click(feed,{clientX:90,clientY:50});
    expect(screen.getByRole('dialog',{name:"Player's Graveyard"})).toBeTruthy();
    expect(onBegin).not.toHaveBeenCalled();
    trackedAt.mockReturnValueOnce(undefined as never);
    fireEvent.click(feed,{clientX:50,clientY:50});
    expect(onBegin).toHaveBeenCalledOnce();
    expect(onBegin).toHaveBeenCalledWith(0,expect.objectContaining({tap:true}));
    expect(onPoint).toHaveBeenCalledWith(0,.5,.5,expect.objectContaining({live:true,tap:true}));
    expect(onSelect).not.toHaveBeenCalled();

    onBegin.mockClear();
    act(()=>{
      publishFieldScan({seat:0,scanning:false,enabled:true,ready:true,setDetection:noop});
      publishZoneGrid({ownSeat:0,format:'normal',calibration,placed:true,calibrate:noop,tracks:[]});
    });
    expect(screen.getByTestId('zone-grid')).toBeInTheDocument();
    trackedAt.mockReturnValueOnce(undefined as never);
    fireEvent.click(feed,{clientX:90,clientY:50});
    expect(screen.getByRole('dialog',{name:"Player's Graveyard"})).toBeTruthy();
    expect(onSelect).not.toHaveBeenCalled();
    expect(onBegin).not.toHaveBeenCalled();
  } finally {
    cleanup(); spy.mockRestore(); clearZoneGrid(); publishFieldScan({seat:null,scanning:false,enabled:false,ready:false});
  }
});

function renderHookHub() {
  let result!: ReturnType<typeof videoHub.useVideoHub>;
  function Capture() { result=videoHub.useVideoHub(); return null; }
  render(<Capture/>).unmount();
  return {result};
}

it.each([['Take all to hand','hand'],['Shuffle all into Deck','deck']] as const)('offers the owner %s for all visible pile entries', async (label,destination) => {
  vi.stubGlobal('matchMedia',vi.fn(()=>({matches:false,addEventListener:vi.fn(),removeEventListener:vi.fn()})));
  const onLift=vi.fn();
  const props={seat:0,name:'Player',zone:'graveyard' as const,twin:[{...monster('first'),zone:'graveyard'},{...monster('top'),zone:'graveyard'}],
    onZone:vi.fn(),info:()=>undefined,onOpenCard:vi.fn(),onClose:vi.fn(),onLift};
  const view=render(<PileViewer {...props} mine={false}/>);
  expect(screen.queryByRole('button',{name:label})).toBeNull();
  view.rerender(<PileViewer {...props} mine/>);
  await act(async()=>{fireEvent.click(screen.getByRole('button',{name:label}));});
  expect(onLift).toHaveBeenCalledExactlyOnceWith('graveyard',['first','top'],destination);
});

it('re-check previews camera results and applies only the checked entries in one edit', async () => {
  vi.stubGlobal('matchMedia',vi.fn(()=>({matches:false,addEventListener:vi.fn(),removeEventListener:vi.fn()})));
  const onApply=vi.fn(async()=>true);
  const scan=vi.fn(async()=>[
    {cardId:46986414,name:'Dark Magician',faceUp:true},
    {cardId:89631139,name:'Blue-Eyes White Dragon',faceUp:true},
  ]);
  const noop=()=>{};
  render(<PileViewer seat={0} name="Player" mine zone="graveyard" twin={[{...monster('first'),zone:'graveyard'}]}
    onZone={noop} info={()=>undefined} onOpenCard={noop} onClose={noop} onApply={onApply} onScan={scan}/>);
  fireEvent.click(screen.getByRole('button',{name:'Re-check pile'}));
  fireEvent.click(screen.getByRole('button',{name:'Read camera'}));
  await screen.findByText('Camera sees');
  fireEvent.click(screen.getByRole('button',{name:'Cancel'}));
  expect(onApply).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Re-check pile'}));
  fireEvent.click(screen.getByRole('button',{name:'Read camera'}));
  fireEvent.click(await screen.findByRole('checkbox',{name:/Blue-Eyes/}));
  await act(async()=>{fireEvent.click(screen.getByRole('button',{name:'Apply'}));});
  expect(onApply).toHaveBeenCalledExactlyOnceWith('graveyard',[{ref:'first'}],['first']);
});

it('names tapped fan cards in place and retains the saved pile order and copies', async () => {
  let room = tapRoom();
  const apply = vi.fn(async (zone: 'graveyard' | 'banished', entries: Extract<RemoteActionProposal, {type:'pile.set'}>['entries'], expectedRefs: string[]) => {
    room = applyTap(room, {type:'pile.set',actorSeat:0,seat:0,zone,entries,expectedRefs});
    return true;
  });
  const fan = vi.fn(async () => ({ image: 'data:image/png;base64,',
    cards: [{ x: .2, y: .5 }, { x: .4, y: .5 }, { x: .6, y: .5 }, { x: .8, y: .5 }],
    read: async (index: number) => [{ cardId:46986414, name:'Dark Magician', faceUp:true },
      { cardId:89631139, name:'Blue-Eyes White Dragon', faceUp:true },
      { cardId:40640057, name:'Kuriboh', faceUp:true }, { faceUp:true, uncertain:true }][index],
  }));
  const noop = () => {};
  const unread = (ref: string): TwinCard => ({ref, zone:'graveyard', position:'attack', faceUp:true});
  room.state.seats[0].twin = [{...monster('existing'), zone:'graveyard'}, unread('unread-bottom'), unread('unread-top')];
  const view = () => <PileViewer seat={0} name="Player" mine zone="graveyard" twin={room.state.seats[0].twin} onZone={noop} info={()=>undefined} onOpenCard={noop} onClose={noop} onApply={apply} onFan={fan} />;
  const UI = render(view());
  fireEvent.click(screen.getByRole('button',{name:'Re-check pile'}));
  fireEvent.click(screen.getByRole('button',{name:'Capture fan'}));
  fireEvent.click(await screen.findByRole('button',{name:'Name fan card 1'}));
  await screen.findByRole('button',{name:'Dark Magician read'});
  fireEvent.click(screen.getByRole('button',{name:'Name fan card 2'}));
  await screen.findByRole('button',{name:'Blue-Eyes White Dragon read'});
  fireEvent.click(screen.getByRole('button',{name:'Name fan card 3'}));
  await screen.findByRole('button',{name:'Kuriboh read'});
  room = applyTap(room,{type:'twin.place',actorSeat:0,seat:0,zone:'graveyard',card:placementCard('new-top')});
  UI.rerender(view());
  await act(async()=>fireEvent.click(screen.getByRole('button',{name:'Apply'})));
  expect(apply).toHaveBeenCalledExactlyOnceWith('graveyard',[
    {ref:'existing'}, {ref:'unread-bottom', cardId:89631139,name:'Blue-Eyes White Dragon',faceUp:true},
    {ref:'unread-top', cardId:40640057,name:'Kuriboh',faceUp:true}, {ref:'new-top'},
  ],['existing','unread-bottom','unread-top','new-top']);
  expect(room.state.seats[0].twin.map(card => [card.ref,card.cardId])).toEqual([['existing',46986414],['unread-bottom',89631139],['unread-top',40640057],['new-top',46986414]]);
});

it.each(['place','name','move','flip','position','remove'] as const)('a manual %s survives camera re-observation without a duplicate', async kind => {
  let room=tapRoom();
  if(kind!=='place')room.state.seats[0].twin=[monster()];
  correctionsFor(room,0).observe([observed()],0);
  const edits: Record<typeof kind, RemoteActionProposal> = {
    place:{type:'twin.place',actorSeat:0,seat:0,zone:'monster',card:placementCard()},
    name:{type:'card.identified',actorSeat:0,seat:0,cardRef:'paper',cardId:89631139,name:'Blue-Eyes White Dragon',source:'typed'},
    move:{type:'twin.move',actorSeat:0,seat:0,cardRef:'paper',zone:'monster',slot:3},
    flip:{type:'twin.flip',actorSeat:0,seat:0,cardRef:'paper',faceUp:false},
    position:{type:'twin.flip',actorSeat:0,seat:0,cardRef:'paper',faceUp:true,position:'defense'},
    remove:{type:'twin.remove',actorSeat:0,seat:0,cardRef:'paper'},
  };
  const post=vi.fn(async (a: RemoteActionProposal)=>{try{return room=applyTap(room,a);}catch{return null;}});
  const queue=createRoomMutationQueue(()=>room,post);
  await queue.action(edits[kind]);const chosen=structuredClone(room.state.seats[0].twin);
  await queue.action({type:'twin.place',source:'auto',actorSeat:0,seat:0,zone:'monster',card:{...placementCard('another-outline'),slot:1}});
  await queue.action({type:'twin.move',source:'auto',actorSeat:0,seat:0,cardRef:'paper',zone:'monster',slot:1});
  await queue.action({type:'card.identified',source:'auto',actorSeat:0,seat:0,cardRef:'paper',cardId:46986414,name:'Old read'});
  await queue.action({type:'twin.flip',source:'auto',actorSeat:0,seat:0,cardRef:'paper',faceUp:true});
  expect(room.state.seats[0].twin).toEqual(chosen);expect(post).toHaveBeenCalledTimes(1);
});

it('a later manual click prevents an older queued camera write, even before the click saves', async () => {
  let room=tapRoom();room.state.seats[0].twin=[monster()];
  let release!:()=>void;const gate=new Promise<void>(done=>{release=done;});
  const queue=createRoomMutationQueue(()=>room,async a=>room=applyTap(room,a));
  const busy=queue.transaction(async()=>{await gate;});
  const camera=queue.action({type:'twin.remove',source:'auto',actorSeat:0,seat:0,cardRef:'paper'});
  const human=queue.action({type:'twin.move',actorSeat:0,seat:0,cardRef:'paper',zone:'monster',slot:3});
  release();await Promise.all([busy,camera,human]);
  expect(room.state.seats[0].twin).toEqual([expect.objectContaining({ref:'paper',slot:3})]);expect(room.lastSeq).toBe(1);
});

it('a camera write waiting for the network stops when the player switches to tap', async () => {
  let room=tapRoom(), enabled=true;
  room.state.seats[0].twin=[monster()];
  const firstPost=Promise.withResolvers<void>(), release=Promise.withResolvers<void>(), queued=Promise.withResolvers<void>();
  const post=vi.fn(async (proposal:RemoteActionProposal)=>{
    firstPost.resolve();
    await release.promise;
    return room=applyTap(room,proposal);
  });
  const queue=createRoomMutationQueue(()=>room,post);
  const note=queue.transaction((_,act)=>act({type:'log.note',actorSeat:0,text:'First write'}),['note']);
  await firstPost.promise;
  const camera=queue.transaction((_,act)=>{
    const result=act.whileValid!({type:'twin.move',actorSeat:0,seat:0,cardRef:'paper',zone:'monster',slot:3},'camera-move',()=>enabled);
    queued.resolve();
    return result;
  },['ref:paper']);
  await queued.promise;
  enabled=false;
  release.resolve();
  await expect(camera).resolves.toBeNull();
  await note;
  expect(post).toHaveBeenCalledOnce();
  expect(room.state.seats[0].twin).toEqual([monster()]);
});

it('a player removal of a camera card sticks through a brief missing sample and a new track ref', async () => {
  let room=tapRoom();
  const queue=createRoomMutationQueue(()=>room,async action=>room=applyTap(room,action));
  await queue.action({type:'twin.place',source:'auto',actorSeat:0,seat:0,zone:'monster',card:placementCard()});
  const holds=correctionsFor(room,0);
  holds.observe([observed()],0);
  await queue.action({type:'twin.remove',actorSeat:0,seat:0,cardRef:'paper'});
  holds.observe([observed({removed:true,resting:false})],100);
  holds.observe([observed({id:'new-outline',ref:'new-ref'})],500);
  await queue.action({type:'twin.place',source:'auto',actorSeat:0,seat:0,zone:'monster',card:placementCard('new-ref')});
  expect(room.state.seats[0].twin).toEqual([]);
  expect(holds.blocks(['new-ref'],{zone:'monster',slot:1})).toBe(true);
  const moved=observed({id:'new-outline',ref:'new-ref',slot:2});
  holds.observe([moved],1000);
  holds.observe([moved],3000);
  expect(holds.blocks(['new-ref'],{zone:'monster',slot:2})).toBe(true);
  const departure={...moved,removed:true,resting:false};
  expect(holds.observe([departure],3500)).toEqual([]);
  expect(holds.observe([departure],5000)).toEqual(['new-outline']);
  expect(holds.observe([departure],5100)).toEqual([]);
  expect(holds.blocks(['another-ref'],{zone:'monster',slot:2})).toBe(false);
});

it('holds survive reload, release on a sustained physical change or a proven departure, and keep a separate copy independent', () => {
  const first=createManualCorrections(sessionStorage,'holds');first.observe([observed()],0);first.begin('paper',[{zone:'monster',slot:1}]);
  const reload=createManualCorrections(sessionStorage,'holds');reload.observe([],5000);
  expect(reload.blocks(['new-id'],{zone:'monster',slot:1})).toBe(true);
  expect(reload.blocks(['second-copy'],{zone:'monster',slot:2})).toBe(false);
  const moved=observed({id:'restarted-outline',slot:3});reload.observe([moved],6000);reload.observe([moved],7999);expect(reload.has('paper')).toBe(true);
  reload.observe([moved],8000);expect(reload.has('paper')).toBe(false);
  reload.observe([observed()],9000);reload.begin('paper',[{zone:'monster',slot:1}]);reload.observe([observed({removed:true})],9001);expect(reload.has('paper')).toBe(false);
  reload.begin('untracked',[{zone:'monster',slot:1}]);reload.observe([],20000);expect(reload.has('untracked')).toBe(true);
});

it('a rejected manual correction does not leave an invisible hold', async () => {
  let room=tapRoom();room.state.seats[0].twin=[monster()];let reject=true;
  const queue=createRoomMutationQueue(()=>room,async a=>reject?null:room=applyTap(room,a));
  await queue.action({type:'twin.remove',actorSeat:0,seat:0,cardRef:'paper'});reject=false;
  await queue.action({type:'twin.move',source:'auto',actorSeat:0,seat:0,cardRef:'paper',zone:'monster',slot:2});
  expect(room.state.seats[0].twin[0].slot).toBe(2);
});

it('a later manual placement in a cleared zone replaces its old tombstone',()=>{
  const store=createManualCorrections(sessionStorage,'replace');store.observe([observed()],0);
  store.begin('paper',[{zone:'monster',slot:1}]);
  store.begin('replacement',[{zone:'monster',slot:1}]);
  expect(store.has('paper')).toBe(false);expect(store.has('replacement')).toBe(true);
});

it('two witnessed identical field copies stay separate while the corrected first copy stays held',async()=>{
  let room=tapRoom();const queue=createRoomMutationQueue(()=>room,async a=>room=applyTap(room,a));
  await queue.action({type:'twin.place',actorSeat:0,seat:0,zone:'monster',card:placementCard()});
  await queue.action({type:'twin.place',source:'auto',actorSeat:0,seat:0,zone:'monster',card:{...placementCard('second'),slot:2},copyProof:{simultaneousQuads:2,at:1000}});
  expect(room.state.seats[0].twin.map(c=>[c.ref,c.slot])).toEqual([['paper',1],['second',2]]);
});

it('a manual placement adopts the server hand ref so later camera writes cannot move it',async()=>{
  let room=tapRoom();room.state.seats[0].twin=[{...monster('hand-copy'),zone:'hand',slot:undefined}];
  const queue=createRoomMutationQueue(()=>room,async a=>room=applyTap(room,a));
  for(const a of zonePlacement(room,{seat:0,key:'m3',cardId:46986414,name:'Dark Magician',faceUp:true,anotherCopy:true},'requested'))await queue.action(a);
  await queue.action({type:'twin.move',source:'auto',actorSeat:0,seat:0,cardRef:'hand-copy',zone:'monster',slot:4});
  expect(room.state.seats[0].twin).toEqual([expect.objectContaining({ref:'hand-copy',zone:'monster',slot:3})]);
});

it('exact-zone placement preserves hidden identity, distinguishes copies and reuses a Reading ref', () => {
  let room=tapRoom();const pick={seat:0,key:'m2' as const,cardId:46986414,name:'Dark Magician',faceUp:false};
  for(const a of zonePlacement(room,pick,'first'))room=applyTap(room,a);
  expect(room.state.seats[0].twin[0]).toMatchObject({ref:'first',zone:'monster',slot:2,faceUp:false,position:'defense',cardId:46986414});
  expect(projectRemoteState(room.state,new Set([1])).seats[0].twin[0]).not.toHaveProperty('cardId');
  expect(()=>zonePlacement(room,{...pick,key:'m3'},'second')).toThrow(/physical copy/);
  for(const a of zonePlacement(room,{...pick,key:'m3',anotherCopy:true},'second'))room=applyTap(room,a);
  expect(room.state.seats[0].twin.map(c=>c.ref)).toEqual(['first','second']);
  expect(()=>zonePlacement(room,pick,'occupied')).toThrow(/occupied/);
  expect(()=>zonePlacement({...room,mySeat:1},pick,'foreign')).toThrow(/own active field/);
  room.state.seats[0].twin.push({ref:'fw-reading',zone:'monster',slot:4,faceUp:true,position:'attack'});
  for(const a of zonePlacement(room,{...pick,key:'m4'},'unused'))room=applyTap(room,a);
  expect(room.state.seats[0].twin).toHaveLength(3);expect(room.state.seats[0].twin[2]).toMatchObject({ref:'fw-reading',cardId:46986414,faceUp:false});
});

it('the touch picker offers deck, recent and search, keeps a face-down choice private and asks which copy', async () => {
  vi.stubGlobal('ResizeObserver',class {observe(){} disconnect(){}});
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({cards:[{id:46986414,name:'Dark Magician',type:'Spellcaster / Normal Monster',frameType:'normal'}]})));
  const pick=vi.fn();render(<ZoneCardPicker seat={0} zone="m2" at={{anchor:null,feed:null}} deck={[46986414,46986414]} recent={[{cardId:46986414,name:'Dark Magician'}]} twin={[monster()]} busy={false} error="" onPick={pick} onClose={()=>{}}/>);
  expect(await screen.findByRole('button',{name:'Dark Magician (2)'})).toBeVisible();
  fireEvent.click(screen.getByRole('checkbox',{name:'Face down (private)'}));
  fireEvent.click(screen.getByRole('tab',{name:'Recent reads'}));fireEvent.click(screen.getByRole('button',{name:'Dark Magician'}));expect(pick).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Use monster 1 copy'}));expect(pick).toHaveBeenLastCalledWith(expect.objectContaining({key:'m2',faceUp:false,fromRef:'paper'}));
  fireEvent.click(screen.getByRole('tab',{name:'Search'}));fireEvent.change(screen.getByRole('textbox',{name:'Search cards'}),{target:{value:'Dark'}});
  fireEvent.click(await screen.findByRole('button',{name:'Dark Magician'}));fireEvent.click(screen.getByRole('button',{name:'Another physical copy'}));expect(pick).toHaveBeenLastCalledWith(expect.objectContaining({key:'m2',anotherCopy:true}));
});

it('the card sheet exposes all destinations, battle pose, attach and detach', () => {
  const move=vi.fn(),attach=vi.fn(),detach=vi.fn(),flip=vi.fn(),pose=vi.fn(),remove=vi.fn();
  const actions:CardActions={canAdd:false,adding:false,onAdd:()=>{},canAttack:false,attackHint:'',onAttack:()=>{},edit:{faceUp:true,zone:'monster',slot:1,extraZones:true,onCell:()=>{},onMove:move,onFlip:flip,onRemove:remove,position:{defense:false,onTurn:pose}},materials:[{ref:'material',name:'Material',onDetach:detach}],attach:{label:'Attach Xyz material',options:[{ref:'source',label:'Monster 2'}],onPick:attach}};
  render(<InspectorBody subject={{from:'board',seat:0,ref:'paper',cardId:0,notInDecklist:null,addErrors:[],via:'manual'}} info={undefined} actions={actions} sourceLine=""/>);
  fireEvent.click(screen.getByRole('button',{name:'Move to a zone'}));
  for(const [label,zone] of [['Graveyard','graveyard'],['Banish','banished'],['Hand','hand'],['Deck','deck'],['Extra Deck','extra'],['Field','field']]){fireEvent.click(screen.getByRole('button',{name:label}));expect(move).toHaveBeenLastCalledWith(zone);}
  fireEvent.click(screen.getByRole('button',{name:'Turn face down'}));expect(flip).toHaveBeenCalledOnce();fireEvent.click(screen.getByRole('button',{name:'Change to Defense'}));expect(pose).toHaveBeenCalledOnce();
  fireEvent.change(screen.getByRole('combobox',{name:'Attach Xyz material'}),{target:{value:'source'}});expect(attach).toHaveBeenCalledWith('source');fireEvent.click(screen.getByRole('button',{name:'Detach'}));expect(detach).toHaveBeenCalledOnce();fireEvent.click(screen.getByRole('button',{name:'Remove'}));expect(remove).toHaveBeenCalledOnce();
});

it('queues departures immediately and resolves a choice or five-second pile default exactly once', async () => {
  vi.useFakeTimers();
  let room = tapRoom();
  const post = vi.fn(async (proposal: RemoteActionProposal) => (room = applyTap(room, proposal)));
  const mutation = createRoomMutationQueue(() => room, post);
  const paper = [monster('first'), {...monster('second'), name:'Kuriboh', cardId:40640057, slot:2}];
  for (const {zone,...card} of paper) await mutation.action({type:'twin.place',actorSeat:0,seat:0,zone,card,source:'auto',cam:{sentAt:1000,by:'player',ui:'tap-read'}});
  expect(correctionsFor(room,0).has('first')).toBe(true);
  const save = vi.fn(async (item: PendingFieldDeparture, choice?: FieldDepartureChoice) => mutation.transaction(async (latest, write) => {
    const card = latest.state.seats[0].twin.find(card => card.ref === item.ref)!;
    if (!choice) correctionsFor(latest,0).releaseForDeparture(item.ref);
    return !!await write(fieldDepartureMove(item,card,0,choice ?? (item.arrival?.zone === 'banished' ? 'banish' : 'gy'),!choice), `departure-${item.ref}`);
  }));
  function Queue() {
    const queue = useFieldDepartures('departure-test', 0, save);
    return <><button onClick={() => {
      for(const card of paper)queue.add(card,0,undefined,undefined,true);
      expect(noteFieldPileArrival('departure-test',0,'banished',46986414,true)).toBe(true);
    }}>Observe</button><FieldDepartureList queue={queue} /></>;
  }
  render(<Queue />);
  fireEvent.click(screen.getByText('Observe'));
  const rows = screen.getAllByRole('group', {name:/left — choose where it went/});
  expect(rows).toHaveLength(2);
  expect(within(rows[0]).getAllByRole('button').map(button => button.textContent)).toEqual(['Banished', 'GY', 'Hand', 'Set face-down', 'More…']);
  const more = within(rows[0]).getByRole('button', {name:'More…'});
  expect(more).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(more);
  expect(within(rows[0]).getByRole('button', {name:'Less'})).toHaveAttribute('aria-expanded', 'true');
  expect(within(rows[0]).getAllByRole('button').map(button => button.textContent).slice(5)).toEqual([
    'Banished face-down', 'Deck top', 'Deck shuffle', 'Extra Deck face-down', 'Extra Deck face-up Pendulum', 'Still here / mistake',
  ]);
  expect(within(rows[0]).getByText('→ Banished in 5 s')).toBeInTheDocument();
  await act(async () => fireEvent.click(within(rows[1]).getByRole('button', {name:'Hand'})));
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ref:'second'}), 'hand');
  await act(async () => vi.advanceTimersByTimeAsync(4999));
  expect(save).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ref:'first'}), undefined);
  expect(post).toHaveBeenLastCalledWith(expect.objectContaining({cardRef:'first',zone:'banished',source:'auto',cam:expect.objectContaining({by:'camera'})}),expect.any(String));
  expect(room.state.seats[0].twin.map(card => [card.ref,card.zone])).toEqual([['second','hand'],['first','banished']]);
  expect(screen.queryByRole('group', {name:/left — choose where it went/})).toBeNull();
});

it('keeps a fan read of an ambiguous departure on the original refs', async () => {
  const { result } = renderHook(() => useFieldDepartures('ambiguous-fan', 0, vi.fn()));
  act(() => {
    result.current.add(monster('first'), 0, null);
    result.current.add({...monster('second'), slot:2}, 0, null);
  });
  const apply = vi.fn(async () => true), noop = () => {};
  const fan = async () => ({ image:'data:image/png;base64,', cards:[{x:.5,y:.5}], read:async () => ({
    cardId:46986414, name:'Dark Magician', faceUp:true,
    pending:noteFieldPileArrival('ambiguous-fan', 0, 'banished', 46986414, true),
  }) });
  render(<PileViewer seat={0} name="Player" mine zone="banished" twin={[]} onZone={noop} info={()=>undefined}
    onOpenCard={noop} onClose={noop} onApply={apply} onFan={fan} />);
  fireEvent.click(screen.getByRole('button', {name:'Re-check pile'}));
  fireEvent.click(screen.getByRole('button', {name:'Capture fan'}));
  fireEvent.click(await screen.findByRole('button', {name:'Name fan card 1'}));
  await screen.findByRole('button', {name:'Dark Magician read'});
  await act(async () => fireEvent.click(screen.getByRole('button', {name:'Apply'})));
  expect(apply).toHaveBeenCalledExactlyOnceWith('banished', [], []);
  expect([...result.current.items.values()].map(item => [item.ref, item.arrival])).toEqual([['first', undefined], ['second', undefined]]);
});

it('keeps a card dialog below the question and error and above the phase bar', () => {
  const anchor={top:0,left:0,bottom:90,right:80};
  const placed=placePopup({anchor,feed:null},330,480,960,600,84);
  expect(placed.top).toBeGreaterThanOrEqual(84);
  expect(placed.top+480).toBeLessThan(600);
});

it('several departures remain separately correctable after the toast window, with targeted Undo', () => {
  vi.useFakeTimers();let room=tapRoom();room.state.seats[0].twin=[monster('one'),{...monster('two'),slot:2}];
  for(const ref of ['one','two'])room=applyTap(room,{type:'twin.move',actorSeat:0,seat:0,cardRef:ref,zone:'hand',source:'auto'});
  const action=vi.fn();
  const view=render(<RecentDepartures room={tapRoom()} seat={0} onAction={action}/>);
  view.rerender(<RecentDepartures room={room} seat={0} onAction={action}/>);
  expect(screen.getByTestId('recent-departures')).toHaveAttribute('data-notice-size','2');
  expect(screen.getAllByRole('button')).toHaveLength(1);
  expect(screen.queryByText(/left — choose where it went/)).toBeNull();
  act(()=>vi.advanceTimersByTime(12000));
  fireEvent.click(screen.getByText('Left the field (2)'));const rows=screen.getAllByRole('group',{name:/left — choose where it went/});expect(rows).toHaveLength(2);
  fireEvent.click(within(rows[1]).getByRole('button',{name:'GY'}));expect(action).toHaveBeenLastCalledWith(expect.objectContaining({type:'twin.move',cardRef:'one',zone:'graveyard',confirmed:true,cam:expect.objectContaining({by:'player'})}));
  fireEvent.click(within(rows[0]).getByRole('button',{name:'Undo'}));expect(action).toHaveBeenLastCalledWith(expect.objectContaining({type:'undo',targetActionId:'action-2'}));
});

it('uncertainty stays on its zone when ignored, with explicit choices and no automatic acceptance', () => {
  vi.useFakeTimers();const host=document.createElement('div'),field=document.createElement('div');host.innerHTML='<span data-field-watcher-status-slot></span>';field.dataset.testid='field-0';field.innerHTML='<div data-zone="m2"></div>';document.body.append(host,field);
  const choose=vi.fn(),wrong=vi.fn(),reject=vi.fn();
  try { render(<FieldWatcherUI keepUnresolved zoneSeat={0} host={host} enabled statusLabel="Watching" prompts={[{id:'outline',zone:'M2',title:'Card here?',candidates:[{id:'46986414',label:'Dark Magician'}]}]} pending={false} onChoose={choose} onDismiss={()=>{}} onWrong={wrong} onNotACard={reject}/>);
    const status=screen.getByTestId('field-watcher-status');
    expect(status).toHaveTextContent('1 card needs you');
    fireEvent.click(screen.getByRole('button',{name:'Later'}));expect(screen.getByTestId('field-unresolved')).toHaveTextContent('Unresolved (1)');
    expect(status).toHaveTextContent('Watching');
    expect(status).not.toHaveAttribute('data-attention');
    act(()=>vi.advanceTimersByTime(30000));expect(choose).not.toHaveBeenCalled();const badge=screen.getByTestId('zone-uncertainty');expect(field).toContainElement(badge);expect(badge).toHaveAttribute('aria-expanded','false');
    const open=()=>{fireEvent.click(badge);return within(screen.getByTestId('zone-uncertainty-choices'));};
    fireEvent.click(open().getByRole('button',{name:'Wrong card'}));expect(wrong).toHaveBeenCalledWith('outline');expect(screen.queryByTestId('zone-uncertainty-choices')).toBeNull();
    fireEvent.click(open().getByRole('button',{name:'Confirm'}));expect(choose).toHaveBeenCalledWith('outline','46986414');fireEvent.click(open().getByRole('button',{name:'Not a card'}));expect(reject).toHaveBeenCalledWith('outline');
    fireEvent.click(badge);fireEvent.keyDown(screen.getByTestId('zone-uncertainty-choices'),{key:'Escape'});expect(screen.queryByTestId('zone-uncertainty-choices')).toBeNull();expect(badge).toHaveFocus();
  } finally {host.remove();field.remove();}
});


const topCard = { ref:'top', cardId:900001001, name:'Test Xyz', slot:1, faceUp:true, position:'attack' as const };
const summonTop = (): RemoteActionProposal => ({type:'twin.place',actorSeat:0,seat:0,zone:'monster',card:topCard,anotherCopy:true,summon:{kind:'xyz',materialRefs:['paper']}});

function stubTopCardLookup() {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    cards: [{ id: topCard.cardId, name: topCard.name, type: 'Warrior / Xyz Monster', frameType: 'xyz' }],
  })));
}

it('a shared stack hold survives covered-card removal and a stale reread of the top, including reload', async () => {
  let room=tapRoom();room.state.seats[0].twin=[monster(),{...monster('under'),zone:'material',slot:undefined,materialOf:'paper'}];room.state.seats[0].twin[0].materials=['under'];
  const holds=correctionsFor(room,0);holds.observe([observed()],0);
  let release!:()=>void;const gate=new Promise<void>(done=>{release=done;});
  const post=vi.fn(async(a:RemoteActionProposal)=>room=applyTap(room,a));const queue=createRoomMutationQueue(()=>room,post);
  const busy=queue.transaction(async()=>{await gate;});
  const removed=queue.action({type:'twin.remove',source:'auto',actorSeat:0,seat:0,cardRef:'paper'});
  const human=queue.action(summonTop());release();await Promise.all([busy,removed,human]);
  holds.observe([observed({removed:true,resting:false})],100);
  await queue.action({type:'twin.remove',source:'auto',actorSeat:0,seat:0,cardRef:'paper'});
  await queue.action({type:'card.identified',source:'auto',actorSeat:0,seat:0,cardRef:'top',cardId:46986414,name:'Dark Magician'});
  expect(room.state.seats[0].twin.find(c=>c.ref==='top')).toMatchObject({cardId:900001001,materials:['under','paper']});
  expect(room.state.seats[0].twin.filter(c=>c.zone==='material').map(c=>[c.ref,c.materialOf])).toEqual([['paper','top'],['under','top']]);
  expect(post).toHaveBeenCalledTimes(1);
  const stored=Object.keys(sessionStorage).find(key=>key.includes(room.slug))!;
  const reload=createManualCorrections(sessionStorage,stored);
  expect(reload.blocks(['top'])).toBe(true);expect(reload.blocks(['under'])).toBe(true);
});

it.each(['graveyard','banished'] as const)('detaches a material to %s, Undo restores the stack, and the camera cannot redo the detach',async zone=>{
  let room=tapRoom();room.state.seats[0].twin=[monster()];room=applyTap(room,summonTop());
  const queue=createRoomMutationQueue(()=>room,async a=>room=applyTap(room,a));
  await queue.action({type:'twin.detach',actorSeat:0,seat:0,cardRef:'top',materialRef:'paper',zone});
  expect(room.state.seats[0].twin.find(c=>c.ref==='paper')).toMatchObject({zone});
  await queue.action({type:'undo',actorSeat:0,targetActionId:room.state.undo!.actionId});
  await queue.action({type:'twin.detach',actorSeat:0,seat:0,cardRef:'top',materialRef:'paper',zone,cam:{by:'camera',sentAt:1000}});
  expect(room.state.seats[0].twin.find(c=>c.ref==='top')?.materials).toEqual(['paper']);
  expect(room.state.seats[0].twin.find(c=>c.ref==='paper')).toMatchObject({zone:'material',materialOf:'top'});
});

it('a token marker low match cannot name or replace a manual token, and Undo keeps the marker off the board',async()=>{
  let room=tapRoom();const queue=createRoomMutationQueue(()=>room,async a=>room=applyTap(room,a));
  const token:RemoteActionProposal={type:'twin.place',actorSeat:0,seat:0,zone:'monster',card:{ref:'token',name:'Token',slot:3,faceUp:true,position:'defense',token:{atk:0,def:0}}};
  correctionsFor(room,0).observe([observed({id:'marker',ref:'low-match',slot:3,faceDown:true})],0);
  await queue.action(token);
  const low:RemoteActionProposal={type:'twin.place',source:'auto',actorSeat:0,seat:0,zone:'monster',card:{ref:'marker-read',slot:3,faceUp:false,position:'defense'}};
  await queue.action(low);
  expect(room.state.seats[0].twin).toEqual([expect.objectContaining({ref:'token',token:{atk:0,def:0},position:'defense'})]);
  await queue.action({type:'undo',actorSeat:0,targetActionId:room.state.undo!.actionId});await queue.action(low);
  expect(room.state.seats[0].twin).toEqual([]);
});

it('a nameless sleeved Set flips through the picker and shares the normal manual hold',async()=>{
  let room=tapRoom();const queue=createRoomMutationQueue(()=>room,async a=>room=applyTap(room,a));
  await queue.action(zoneSet(room,0,'m3','sleeve'));
  expect(room.state.seats[0].twin).toEqual([{ref:'sleeve',zone:'monster',slot:3,faceUp:false,position:'defense'}]);
  expect(projectRemoteState(room.state,new Set([1])).seats[0].twin[0]).not.toHaveProperty('cardId');
  for(const a of zonePlacement(room,{seat:0,key:'m3',cardId:46986414,name:'Dark Magician',faceUp:true,targetRef:'sleeve'},'unused'))await queue.action(a);
  await queue.action({type:'twin.flip',source:'auto',actorSeat:0,seat:0,cardRef:'sleeve',faceUp:false});
  expect(room.state.seats[0].twin).toEqual([expect.objectContaining({ref:'sleeve',cardId:46986414,faceUp:true,slot:3})]);
  expect(()=>zoneSet(room,1,'m1','foreign')).toThrow(/own active field/);
  expect(()=>zoneSet(room,0,'m3','occupied')).toThrow(/occupied/);
});

it('top placement uses the existing summon model and rejects a zone changed since the tap',async()=>{
  vi.resetModules();
  const { loadCards } = await import('../src/components/remote/ui/catalog');
  const placement = await import('../src/components/remote/ui/zone-placement');
  stubTopCardLookup();
  await loadCards([900001001]);let room=tapRoom();room.state.seats[0].twin=[monster(),{...monster('second'),slot:2}];
  const pick={seat:0,key:'m1' as const,cardId:900001001,name:'Test Xyz',faceUp:true,top:{ref:'paper',kind:'summon' as const,materialRefs:['paper','second']}};
  for(const a of placement.zonePlacement(room,pick,'top'))room=applyTap(room,a);
  expect(room.state.seats[0].twin.find(c=>c.ref==='top')).toMatchObject({materials:['paper','second'],zone:'monster',slot:1});
  expect(()=>placement.zonePlacement(room,pick,'stale')).toThrow(/zone changed/);
  expect(()=>placement.zoneCardAction(room,'m2',{type:'twin.flip',actorSeat:0,seat:0,cardRef:'top',faceUp:false})).toThrow(/zone changed/);
  expect(()=>placement.zonePlacement(room,{...pick,anotherCopy:true,top:{...pick.top,ref:'top',materialRefs:['paper']}},'wrong')).toThrow(/material/);
  const replace={...pick,top:{ref:'top',kind:'replace' as const},anotherCopy:true};
  for(const a of placement.zonePlacement(room,replace,'replacement'))room=applyTap(room,a);
  expect(room.state.seats[0].twin.find(c=>c.ref==='top')?.zone).toBe('graveyard');
  expect(room.state.seats[0].twin.filter(c=>c.zone==='material')).toEqual([]);
  expect(room.state.seats[0].twin.find(c=>c.ref==='replacement')).toMatchObject({slot:1,zone:'monster'});
});

const outline = (change: Partial<FieldTrack>={}):FieldTrack => ({id:'outline',zone:'M1',state:'candidate',faceDown:false,position:'attack',firstSeen:0,lastSeen:0,visible:true,removed:false,restSince:0,
  card:{quad:[{x:0,y:0},{x:1,y:0},{x:1,y:1},{x:0,y:1}],kind:'face-up',confidence:.9,partial:false},...change});
it('Changed here waits for resting evidence, survives track churn, and clears on recovery or a manual action',()=>{
  const cues=createChangedZones(),held=vi.fn(()=>false),twins=[monster()];
  const see=(tracks:FieldTrack[],now:number)=>cues.observe(tracks,twins,now,id=>id==='known'?'paper':id,held);
  expect(see([outline({restSince:undefined})],0)).toEqual([]);
  expect(see([outline()],100)).toEqual([]);expect(see([outline({id:'next'})],1299)).toEqual([]);
  expect(see([outline({id:'another'})],1300)).toEqual(['M1']);expect(see([],2000)).toEqual(['M1']);
  expect(see([outline({id:'known',state:'identified',cardId:'46986414'})],2100)).toEqual([]);
  const weak=outline({id:'known',state:'identified',cardId:'46986414',setEvidence:{detector:.7,pixel:'unknown',pixelConfidence:.2,sd:10,backDistance:null,positive:false,basis:'none',decision:'waiting'}});
  expect(see([weak],2200)).toEqual([]);expect(see([weak],3400)).toEqual(['M1']);
  held.mockReturnValue(true);expect(see([outline()],3500)).toEqual([]);
  expect(cues.observe([outline()],[],5000,id=>id,held)).toEqual([]);
});

it('own-zone actions offer top placement, both detach destinations, tokens and a nameless Set without changing the board on open',async()=>{
  vi.resetModules();
  const { ZoneActions } = await import('../src/components/remote/ui/zone-actions');
  stubTopCardLookup();
  vi.stubGlobal('ResizeObserver',class {observe(){} disconnect(){}});
  const room=tapRoom();room.state.seats[0].twin=[{...monster(),materials:['under']},{...monster('under'),zone:'material',materialOf:'paper',slot:undefined}];
  const action=vi.fn(),token=vi.fn(),set=vi.fn(),pick=vi.fn();
  const props={room,seat:0,zone:'m1' as const,at:{anchor:null,feed:null},deck:[900001001],busy:false,error:'',onPick:pick,onAction:action,onSet:set,onToken:token,onDetails:()=>{},onClose:()=>{}};
  const view=render(<ZoneActions {...props}/>);
  expect(action).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Detach material to banished'}));expect(action).toHaveBeenLastCalledWith(expect.objectContaining({type:'twin.detach',materialRef:'under',zone:'banished',cam:expect.objectContaining({by:'player',ui:'zone-actions'})}));
  fireEvent.click(screen.getByRole('button',{name:'Add token'}));expect(token).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button',{name:'Put a card on top'}));
  fireEvent.click(await screen.findByRole('button',{name:'Test Xyz (1)'}));
  fireEvent.click(screen.getByRole('button',{name:'Summon using the card(s) here as material'}));
  expect(pick).toHaveBeenLastCalledWith(expect.objectContaining({top:{ref:'paper',kind:'summon',materialRefs:['paper']}}));
  view.unmount();render(<ZoneActions {...props} zone="m3"/>);
  fireEvent.click(screen.getByRole('button',{name:'Set a card here'}));expect(set).toHaveBeenCalledOnce();
});


it.each(['generic','named'] as const)('the existing token dialog creates a %s token in the chosen Main Monster Zone and position',async kind=>{
  vi.stubGlobal('ResizeObserver',class {observe(){} disconnect(){}});
  vi.stubGlobal('fetch',vi.fn(async()=>Response.json({cards:[{id:900001002,name:'Fixture Token',type:'Token',frameType:'token',atk:100,def:200}]})));
  function Tokens() {
    const [room,setRoom]=useState(tapRoom),current=useRef(room);current.current=room;
    const [queue]=useState(()=>createRoomMutationQueue(()=>current.current,async a=>{const next=applyTap(current.current,a);current.current=next;setRoom(next);return next;}));
    const layers=useLayers();
    const tokens=tokenUi.useTokens({room,act:queue.action,live:true,extraZones:false,layers,info:()=>undefined});
    return <><button type="button" onClick={()=>tokens.create(0)}>Zone menu token</button>{tokens.node}<output data-testid="token-board">{JSON.stringify(room.state.seats[0].twin)}</output></>;
  }
  render(<Tokens/>);fireEvent.click(screen.getByRole('button',{name:'Zone menu token'}));
  if(kind==='generic'){
    fireEvent.click(screen.getByRole('button',{name:'Generic token'}));fireEvent.click(screen.getByRole('button',{name:'Defense'}));
  }else{
    fireEvent.change(screen.getByTestId('token-search'),{target:{value:'Fixture'}});
    fireEvent.click(await screen.findByRole('button',{name:'Fixture Token · ATK 100 / DEF 200'}));
  }
  fireEvent.change(screen.getByTestId('token-zone'),{target:{value:'m5'}});fireEvent.click(screen.getByRole('button',{name:'Create token'}));
  await act(async()=>{await Promise.resolve();});
  expect(JSON.parse(screen.getByTestId('token-board').textContent!)).toEqual([expect.objectContaining({zone:'monster',slot:5,faceUp:true,position:kind==='generic'?'defense':'attack',token:kind==='generic'?{atk:0,def:0,artId:73915052}:{atk:100,def:200,artId:900001002}})]);
});

describe('remote table Tap reads', () => {
  const detect = vi.fn();
  const read = vi.fn();
  const listeners = new Set<() => void>();

  afterEach(() => {
    cleanup();
    listeners.clear();
    clearZoneGrid();
    localStorage.clear();
    publishFieldScan({ seat: null, enabled: false, scanning: false, ready: false });
    vi.restoreAllMocks();
  });

  const card = { id: 900001101, name: "Tap latency fixture", type: "Normal Monster", level: 7, atk: 2500, def: 2100, effectText: "The ultimate wizard in terms of attack and defense." };
  const oldField = { id: 900001102, name: "Perfect Toon World", type: "Spell Card", race: "Field", effectText: "" };
  const newField = { ...oldField, id: 900001103, name: "Replacement Field Spell" };
  const quad = [{ x: .44, y: .35 }, { x: .56, y: .35 }, { x: .56, y: .65 }, { x: .44, y: .65 }];
  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const source = { attach: () => () => undefined };
  const setDetection = () => undefined;
  let departureClock = 0;
  // Board-write fixtures mock the watcher, so explicitly supply its confirmed mat.
  const publishMat = () => publishZoneGrid({ ownSeat: 0, format: "normal", tracks: [], placed: true,
    calibration: createFieldCalibration([{x:0,y:0},{x:1,y:1}], {playerSide:"bottom",mirrored:false}) });

  async function setup(tap: boolean, { tournament = false, weak = false, detector = 0, reader = 0, write = 0, preread = false, departures = false, previous, twins, fieldSwap = false, unsurePreread = false, viewer = false, watcherProps, phones } :
    { tournament?: boolean; weak?: boolean; detector?: number; reader?: number; write?: number | Promise<void>; preread?: boolean; departures?: boolean; previous?: RemoteActionProposal; twins?: TwinCard[]; fieldSwap?: boolean; unsurePreread?: boolean; viewer?: boolean; watcherProps?: { suppressTapDepartures: boolean }; phones?: ReturnType<typeof videoHub.useVideoHub>['phones'] } = {}) {
    vi.restoreAllMocks();
    if (weak) vi.spyOn(navigator, "hardwareConcurrency", "get").mockReturnValue(2);
    let room = tapRoom();
    if (tournament) room = { ...room, tournamentMatchId: 1, detectionDefault: "auto" };
    if (departures && tap) {
      saveTapChoice("switch", 1);
      writeGridPref(true, true, 1);
      saveFieldCalibration("tap-test:1:0", createFieldCalibration([{x:0,y:0},{x:1,y:1}], {playerSide:"bottom",mirrored:false}),
        phones?.length ? DESKTOP_COMPANION_CAMERA_KEY : "", {placed:true});
    }
    if (twins) room.state.seats[0].twin = twins;
    if (previous) room = applyTap(room, previous);
    room.lastEventAt = room.startedAt = Date.now();
    if (viewer) room = { ...room, mySeat: 1 };
    const post = vi.fn(async action => {
      await (typeof write === 'number' ? pause(write) : write);
      room = applyTap(room, action, fieldSwap ? { spellTrapPlay: { field: true } } : undefined);
      ctl = { ...ctl, room };
      for (const listener of listeners) listener();
      return room;
    });
    const queue = createRoomMutationQueue(() => room, post);
    let ctl = { room, ...queue } as remoteRoom.RoomController;
    detect.mockReset().mockImplementation(async () => {
      await pause(detector);
      return { status: "ready", cards: [{ quad, kind: "face-up", refined: true, confidence: .98 }], ms: detector };
    });
    const firstCard = fieldSwap ? oldField : card;
    let paper: 'front' | 'back' | 'hand' | 'mat' | 'replacement' = 'front';
    const paperCard = () => paper === 'replacement' ? newField : firstCard;
    read.mockReset().mockImplementation(async (): Promise<recognition.ReadResult> => {
      await pause(reader);
      const { id, name } = paperCard();
      return { reader: "vision", frames: 1, note: "", tier: "sure", guesses: [{ cardId: id, name, score: .98 }] };
    });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => Response.json(url === "/api/cards/resolve" ? { cards: fieldSwap ? [oldField, newField] : [card] } : {})));
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.stubGlobal("createImageBitmap", async (frame: HTMLCanvasElement) => ({ width: frame.width, height: frame.height, close() {} }));
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { value: () => undefined, configurable: true });
    const drawImage = vi.fn();
    let frozenAt: number | undefined;
    const getImageData = (_x: number, _y: number, width: number, height: number) => {
      const data = new Uint8ClampedArray(width * height * 4);
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const inside = paper !== 'mat' && x / width >= .44 && x / width <= .56 && y / height >= .35 && y / height <= .65;
        const value = inside ? paper === 'back' ? 45 : paper === 'replacement' ? (x / width < .50 ? 25 : 230) : y / height < .45 ? 220 : 65 : 120;
        const index = (y * width + x) * 4;
        data.set(paper === 'hand' && x / width > .45 && y / height > .45 ? [210,155,122,255] : [value,value,value,255], index);
      }
      return { width, height, data };
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage, getImageData } as unknown as CanvasRenderingContext2D);
    const peek = vi.fn(async (): Promise<recognition.PeekAnswer> => ({
      status: "ready", peek: { cardId: paperCard().id, name: paperCard().name, tier: unsurePreread ? "not sure" : "sure", faceDown: false, covered: false },
    }));
    const { result } = renderHookHub();
    const ownSource = { ...source, local: true };
    const readBoard = vi.fn<typeof result.readBoard>();
    const feedHub = { ...result, read, peek, readBoard, cameraOn: departures, ...(phones ? { phones } : {}), sourceFor: (seat: number) => seat === 0 ? (viewer ? source : ownSource) as never : null };
    vi.spyOn(videoHub, 'useVideoHub').mockReturnValue(feedHub);
    vi.spyOn(videoHub, 'VideoHubProvider').mockImplementation(({ children }) => <>{children}</>);
    vi.spyOn(remoteRoom, 'useRemoteRoom').mockImplementation(() => useSyncExternalStore(listener => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    }, () => ctl));
    if (!departures) vi.spyOn(watcher, 'AutoFieldWatcher').mockReturnValue(<></>);
    if (watcherProps) {
      const Real = watcher.AutoFieldWatcher;
      vi.spyOn(watcher, 'AutoFieldWatcher').mockImplementation(props => <Real {...props} {...watcherProps} />);
    }
    vi.spyOn(scanReview, 'PhoneScanReview').mockReturnValue(<></>);
    if (!preread) vi.spyOn(tapPreread, 'watchTapFeed').mockReturnValue({
      hit: () => undefined, stop: () => undefined,
    });
    vi.spyOn(recognition, 'attachOwnFeed').mockImplementation(() => undefined);
    vi.spyOn(recognition, 'detachOwnFeed').mockImplementation(() => undefined);
    vi.spyOn(recognition, 'ownFeedFrames').mockResolvedValue([]);
    vi.spyOn(recognition, 'detectCards').mockImplementation(detect);
    publishFieldScan({ seat: 0, enabled: !tap, loaded: true, scanning: false, ready: true, setDetection });
    await loadCards([firstCard.id]);
    const view = render(<RemoteTableScreen slug={room.slug} hybridEnabled={false} />);
    const area = screen.getByTestId("feed-0");
    const video = view.container.querySelector("video")!;
    Object.defineProperties(area, { clientWidth: { value: 1280 }, clientHeight: { value: 720 } });
    Object.defineProperties(video, { videoWidth: { value: 1280 }, videoHeight: { value: 720 }, readyState: { value: 2 } });
    if (preread) Object.defineProperty(video, "currentTime", { get: () => frozenAt ?? performance.now() / 1000 });
    fireEvent.loadedMetadata(video);
    if (preread && !departures) await waitFor(() => expect(peek).toHaveBeenCalled(), { timeout: 2500 });
    return { area, drawImage, post, peek, readBoard,
      reconnect: () => { ctl = { ...ctl, reconnecting: true }; for (const listener of listeners) listener(); },
      unmount: view.unmount, takePaper: () => { paper = 'mat'; }, swapPaper: () => { paper = 'replacement'; },
      returnPaper: () => { paper = 'front'; }, flipPaper: () => { paper = 'back'; }, coverWithHand: () => { paper = 'hand'; },
      freezeVideo: () => { frozenAt = video.currentTime; }, resumeVideo: () => { frozenAt = undefined; }, rerender: () => { ctl = { ...ctl }; for (const listener of listeners) listener(); }, turnOffCamera: () => {
        feedHub.cameraOn = false;
        ctl = { ...ctl };
        for (const listener of listeners) listener();
      } };
  }

  it.each([true, false])("shows the loading popup and cached details before the board write finishes (Tap: %s)", async tap => {
    publishMat();
    const write = Promise.withResolvers<void>();
    const { area, drawImage, post } = await setup(tap, { write: write.promise });
    performance.clearMeasures("remote-tap-to-frame");
    performance.clearMeasures("remote-tap-to-name");
    performance.clearMeasures("remote-tap-to-image");
    performance.clearMeasures("remote-tap-to-card-data");
    try {
      fireEvent.click(area, { clientX: 640, clientY: 360 });
      expect(screen.getByRole("dialog", { name: "Reading card" })).toHaveAttribute("aria-busy", "true");
      expect(screen.getByTestId("click-flash")).toHaveStyle({ left: "640px", top: "360px" });
      expect(drawImage).toHaveBeenCalledWith(expect.any(HTMLVideoElement), 381, 101, 518, 518, 0, 0, 518, 518);
      expect(await screen.findByTestId("popover-name")).toHaveTextContent(card.name);
      expect(within(screen.getByTestId("card-popover")).getByText(card.effectText)).toBeInTheDocument();
      expect(screen.getByTestId("big-art")).toHaveAttribute("src", expect.stringContaining(String(card.id)));
      expect(detect).not.toHaveBeenCalled();
      expect(performance.getEntriesByName("remote-tap-to-frame")).toHaveLength(1);
      expect(performance.getEntriesByName("remote-tap-to-name")).toHaveLength(1);
      expect(performance.getEntriesByName("remote-tap-to-card-data")).toHaveLength(1);
      expect(post).toHaveBeenCalledTimes(1);
      expect(post.mock.calls[0][0]).toMatchObject({ type: "twin.place", cam: { by: "player", ui: tap ? "tap-read" : "identify" } });
      if (tap) expect(post.mock.calls[0][0]).not.toHaveProperty("confirmIdentity");
      else expect(post.mock.calls[0][0]).toHaveProperty("confirmIdentity", true);
      fireEvent.load(screen.getByTestId("big-art"));
      expect(performance.getEntriesByName("remote-tap-to-image").at(-1)?.duration).toBeLessThan(1000);
      expect(within(screen.getByTestId("card-popover")).queryByRole("button", { name: "Wrong card?" })).toBeNull();
    } finally {
      await act(async () => { write.resolve(); await post.mock.results[0]?.value; });
    }
    expect(screen.getByTestId("popover-name")).toHaveTextContent(card.name);
    expect(performance.getEntriesByName("remote-tap-to-name")).toHaveLength(1);
  });

  it.each(['graveyard','banished'] as const)("opens the %s from a sure camera tap without a grid or a board write", async zone => {
    const { area, post } = await setup(true, { previous: { type: "twin.place", actorSeat: 0, seat: 0, zone,
      card: { ...placementCard(), cardId: card.id, name: card.name } } });
    fireEvent.click(area, { clientX: 640, clientY: 360 });
    expect(await screen.findByRole("dialog", { name: new RegExp(zone, 'i') })).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  it.each([[true, 0], [true, 1], [false, 0]] as const)("reads a card in a pile region with automatic piles off and changes nothing (Tap: %s, saved pile cards: %s)", async (tap, saved) => {
    setAutoPiles(false);
    const { area, post } = await setup(tap, saved ? { previous: { type: "twin.place", actorSeat: 0, seat: 0, zone: "graveyard",
      card: { ...placementCard(), cardId: card.id, name: card.name } } } : {});
    const calibration = createFieldCalibration([{x:0,y:0},{x:1,y:1}], {playerSide:'bottom',mirrored:false});
    // The mat lies so that the fixture's card, in the middle of the picture, is on the Graveyard.
    const cell = fieldZoneCells().find(cell => cell.zone === "GY")!, dx = .5 - cell.x - cell.w / 2, dy = .5 - cell.y - cell.h / 2;
    const moved = createFieldCalibration([{x:dx,y:dy},{x:1+dx,y:1+dy}], {playerSide:'bottom',mirrored:false});
    expect(calibration.orientation).toEqual(moved.orientation);
    act(() => { publishOwnMat(0, moved); if (!tap) publishZoneGrid({ ownSeat: 0, format: "normal", calibration: moved, placed: true, tracks: [] }); });
    try {
      fireEvent.click(area, { clientX: 640, clientY: 360 });
      expect(await screen.findByTestId("popover-name")).toHaveTextContent(card.name);
      expect((await screen.findAllByText(card.effectText)).length).toBeGreaterThan(0);
      await act(async () => { await pause(300); });
      expect(screen.queryByRole("dialog", { name: /graveyard/i })).toBeNull();
      expect(post).not.toHaveBeenCalled();
    } finally { publishOwnMat(0, undefined); clearZoneGrid(); }
  });

  it("saves a confirmed front read for the existing face-down S5 twin", async () => {
    const { area, post } = await setup(false, { previous: { type: "twin.place", actorSeat: 0, seat: 0, zone: "spell-trap",
      card: { ref: "glare", slot: 5, faceUp: false, position: "attack" } } });
    const calibration = createFieldCalibration([{x:0,y:0},{x:1,y:1}], {playerSide:'bottom',mirrored:false});
    const cell = fieldZoneCells().find(cell => cell.zone === "S5")!;
    act(() => publishZoneGrid({ ownSeat: 0, format: "normal", calibration, placed: true, tracks: [] }));
    try {
      fireEvent.click(area, {clientX: (cell.x + cell.w / 2) * 1280, clientY: (cell.y + cell.h / 2) * 720});
      fireEvent.click(await screen.findByRole("button", { name: "Wrong card?" }));
      fireEvent.click(await screen.findByRole("option", { name: new RegExp(card.name) }));
      await waitFor(() => expect(post).toHaveBeenCalledOnce());
      expect(post.mock.calls[0][0]).toMatchObject({ type: "twin.flip", cardRef: "glare", cardId: card.id, faceUp: true, confirmIdentity: true });
      const saved = await act(async () => await post.mock.results[0].value);
      expect(saved.state.seats[0].twin).toEqual([expect.objectContaining({
        ref: "glare", zone: "spell-trap", slot: 5, faceUp: true, cardId: card.id, name: card.name,
        identityConfirmed: expect.objectContaining({ slot: 5 }),
      })]);
    } finally { clearZoneGrid(); }
  });

  it("keeps an Auto-detect name click on the existing copy when the camera position is uncalibrated", async () => {
    const twin = { ref: "paper", cardId: card.id, name: card.name, slot: 3, faceUp: true, position: "attack" as const };
    const { area, post } = await setup(false, { previous: { type: "twin.place", actorSeat: 0, seat: 0, zone: "monster", source: "auto", card: twin } });
    fireEvent.click(area, { clientX: 640, clientY: 360 });
    await waitFor(() => expect(post).toHaveBeenCalledOnce());
    expect(post.mock.calls[0][0]).toMatchObject({ type: "card.identified", cardRef: twin.ref, zone: "monster", slot: 3 });
    const saved = await act(async () => await post.mock.results[0].value);
    expect(saved.state.seats[0].twin).toEqual([expect.objectContaining(twin)]);
  });

  it("closes an optimistic name popup when the table returns no card in the requested cell", async () => {
    publishMat();
    const twin = { ref: "paper", cardId: card.id, name: card.name, slot: 3, faceUp: false, position: "defense" as const };
    const { area, post } = await setup(true, { previous: { type: "twin.place", actorSeat: 0, seat: 0, zone: "monster", card: twin } });
    fireEvent.click(area, { clientX: 640, clientY: 360 });
    await waitFor(() => expect(post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "twin.place", zone: "monster", card: expect.objectContaining({ slot: 1 }) }), undefined));
    const saved = await act(async () => await post.mock.results[0].value);
    expect(saved.state.seats[0].twin).toEqual([expect.objectContaining(twin)]);
    expect(await screen.findByText("Card not found here")).toBeInTheDocument();
    expect(screen.queryByTestId("card-popover")).toBeNull();
  });

  it("gives control to the only opponent in one click from the Tap camera view", async () => {
    const { post } = await setup(true, { previous: { type: "twin.place", actorSeat: 0, seat: 0, zone: "monster",
      card: { ...placementCard(), cardId: card.id, name: card.name } } });
    fireEvent.click(within(screen.getByTestId("wc-cards-0")).getByRole("button", { name: new RegExp(card.name) }));
    fireEvent.click(await screen.findByRole("button", { name: "Give control →" }));
    await waitFor(() => expect(post).toHaveBeenCalledWith(expect.objectContaining({
      type: "twin.control", cardRef: "paper", toSeat: 1, zone: "monster", slot: 1,
    }), expect.any(String)));
  });

  it("keeps background reads local, uses the cached name immediately and reports a departure within one second", async () => {
    publishMat();
    const { area, post, takePaper, returnPaper } = await setup(true, { preread: true });
    expect(post).not.toHaveBeenCalled();
    expect(detect.mock.calls[0][0].width).toBeLessThan(1280);
    const observed = vi.fn();
    const stop = tapPreread.onTapFieldDeparture(observed);
    performance.clearMeasures("remote-tap-to-name");
    fireEvent.click(area, { clientX: 640, clientY: 360 });
    try {
      expect(screen.getByTestId("popover-name")).toHaveTextContent(card.name);
      expect(read).not.toHaveBeenCalled();
      expect(performance.getEntriesByName("remote-tap-to-name")[0]?.duration).toBeLessThan(1000);
      await waitFor(() => expect(post).toHaveBeenCalledOnce());
      expect(post.mock.calls[0][0]).toMatchObject({ type: "twin.place", cam: { by: "player", ui: "tap-read" } });
      expect(post.mock.calls[0][0]).not.toHaveProperty("confirmIdentity");
      const saved = await act(async () => await post.mock.results[0].value);
      const ref = saved.state.seats[0].twin[0].ref;
      const liftedAt = performance.now();
      takePaper();
      await waitFor(() => expect(observed).toHaveBeenCalledWith(expect.objectContaining({ ref, seat: 0, present: false })));
      expect(observed.mock.calls[0][0].at - liftedAt).toBeLessThan(1000);
      returnPaper();
      await waitFor(() => expect(observed).toHaveBeenLastCalledWith(expect.objectContaining({ ref, present: true })));
      expect(post).toHaveBeenCalledOnce();
    } finally { stop(); }
  });

  it("a viewer's confirmed read of the other seat never asks again, and a new card there offers Replace and Keep", async () => {
    const { area, post } = await setup(true, { viewer: true });
    const weak = (guess: { id: number; name: string }) => ({ reader: "vision", frames: 1, tier: "not sure", note: "", guesses: [{ cardId: guess.id, name: guess.name, score: .84 }] }) as recognition.ReadResult;
    read.mockResolvedValue(weak(card));
    fireEvent.click(area, { clientX: 640, clientY: 360 });
    fireEvent.click(await screen.findByTestId("confirm-card"));
    await waitFor(() => expect(post).toHaveBeenCalledOnce());
    expect(post.mock.calls[0][0]).toMatchObject({ type: "card.identified" });
    expect(post.mock.calls[0][0]).not.toHaveProperty("cardRef");
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(area, { clientX: 640, clientY: 360 });
    expect(await screen.findByTestId("popover-name")).toHaveTextContent(card.name);
    expect(screen.queryByTestId("confirm-card")).toBeNull();
    read.mockResolvedValue(weak(newField));
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(area, { clientX: 640, clientY: 360 });
    const prompt = await screen.findByRole("group", { name: "Different card here?" });
    fireEvent.click(within(prompt).getByRole("button", { name: "Keep" }));
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(area, { clientX: 640, clientY: 360 });
    expect(await screen.findByTestId("popover-name")).toHaveTextContent(card.name);
    expect(screen.queryByRole("group", { name: "Different card here?" })).toBeNull();
    expect(screen.queryByTestId("confirm-card")).toBeNull();
  });

  it("reads a swapped Field Spell at the same Tap spot and sends the earlier spell to the GY", async () => {
    publishMat();
    const { area, post, swapPaper } = await setup(true, { preread: true, fieldSwap: true });
    fireEvent.click(area, { clientX: 640, clientY: 360 });
    expect(screen.getByTestId("popover-name")).toHaveTextContent(oldField.name);
    expect(read).not.toHaveBeenCalled();
    await waitFor(() => expect(post).toHaveBeenCalledOnce());
    const first = await act(async () => await post.mock.results[0].value);
    fireEvent.keyDown(document, { key: "Escape" });
    swapPaper();
    fireEvent.click(area, { clientX: 640, clientY: 360 });
    await waitFor(() => expect(screen.getByTestId("popover-name")).toHaveTextContent(newField.name));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    const latest = await act(async () => await post.mock.results[1].value);
    expect(latest.state.seats[0].twin).toEqual([
      expect.objectContaining({ ref: first.state.seats[0].twin[0].ref, cardId: oldField.id, zone: "graveyard" }),
      expect.objectContaining({ cardId: newField.id, zone: "field" }),
    ]);
  });

  it.each([false, true])("asks before accepting a different Field Spell in Tap (changed appearance tracked: %s)", async preread => {
    publishMat();
    const { area, post, swapPaper } = await setup(true, { fieldSwap: true, preread, unsurePreread: true });
    const cropQuad = quad.map(({ x, y }) => ({ x: (x * 1280 - 381) / 518, y: (y * 720 - 101) / 518 }));
    read.mockResolvedValueOnce({ reader: "vision", frames: 1, tier: "not sure", note: "", guesses: [
      { cardId: oldField.id, name: oldField.name, score: .84 },
    ], outline: { quad: cropQuad, kind: "face-up", confidence: .98, partial: false } });
    fireEvent.click(area, { clientX: 640, clientY: 360 });
    fireEvent.click(await screen.findByTestId("confirm-card"));
    await waitFor(() => expect(post).toHaveBeenCalledOnce());
    const first = await act(async () => await post.mock.results[0].value);
    expect(first.state.seats[0].twin[0].identityConfirmed).toBeDefined();
    expect(Object.keys(sessionStorage).some(key => sessionStorage.getItem(key)?.includes('"confirmed":true'))).toBe(true);
    fireEvent.keyDown(document, { key: "Escape" });
    read.mockClear();
    fireEvent.click(area, { clientX: 640, clientY: 360 });
    expect(screen.getByTestId("popover-name")).toHaveTextContent(oldField.name);
    expect(read).not.toHaveBeenCalled();
    if (preread) {
      fireEvent.keyDown(document, { key: "Escape" });
      const observed = vi.fn();
      const stop = tapPreread.onTapFieldDeparture(observed);
      try {
        swapPaper();
        await waitFor(() => expect(observed).toHaveBeenCalledWith(expect.objectContaining({
          ref: first.state.seats[0].twin[0].ref, present: false, clearMatSince: undefined,
        })));
        fireEvent.click(area, { clientX: 640, clientY: 360 });
        expect(screen.getByRole("dialog", { name: "Reading card" })).toHaveAttribute("aria-busy", "true");
        expect(screen.queryByTestId("popover-name")).toBeNull();
      } finally { stop(); }
    } else {
      swapPaper();
      fireEvent.click(screen.getByRole("button", { name: "Read again" }));
    }
    const prompt = await screen.findByRole("group", { name: "Different card here?" });
    expect(read).toHaveBeenCalledOnce();
    expect(prompt).toHaveAttribute("data-testid", "tap-different-field-card");
    expect(prompt).toHaveTextContent(newField.name);
    fireEvent.click(within(prompt).getByRole("button", { name: "Keep" }));
    expect(post).toHaveBeenCalledOnce();
    expect(screen.getByTestId("popover-name")).toHaveTextContent(oldField.name);
    fireEvent.click(screen.getByRole("button", { name: "Read again" }));
    fireEvent.click(within(await screen.findByRole("group", { name: "Different card here?" })).getByRole("button", { name: "Replace" }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    const latest = await act(async () => await post.mock.results[1].value);
    expect(latest.state.seats[0].twin).toEqual([
      expect.objectContaining({ ref: first.state.seats[0].twin[0].ref, cardId: oldField.id, zone: "graveyard" }),
      expect.objectContaining({ cardId: newField.id, zone: "field" }),
    ]);
  });

  it.each([false, true])("reads a frozen board without guessing positions (opponent: %s)", async viewer => {
    const { area, post, readBoard } = await setup(false, { viewer });
    readBoard.mockResolvedValue({ status: "ready", near: [{ index: 0, side: "near", quad, cardId: card.id, name: card.name, tier: "sure", faceDown: false, covered: false }], far: [], ms: 1 });
    fireEvent.keyDown(area, { key: "f" });
    fireEvent.click(await screen.findByTestId("read-board"));
    await waitFor(() => expect(post).toHaveBeenCalledOnce());
    const [action] = post.mock.calls[0];
    expect(action).toMatchObject({ type: "cards.identified", seat: 0, cards: [{ cardId: card.id }] });
    expect(action.cards[0]).not.toHaveProperty("zone");
    expect(action.cards[0]).not.toHaveProperty("slot");
  });

  it("keeps an equipped monster in S4 on Read board", async () => {
    const { area, post, readBoard } = await setup(false, { twins: [
      monster("target"), { ...monster(), cardId: card.id, name: card.name, zone: "spell-trap", slot: 4, equippedTo: { seat: 0, ref: "target" } },
    ] });
    const calibration = createFieldCalibration([{x:0,y:0},{x:1,y:1}], {playerSide:"bottom",mirrored:false});
    const cell = fieldZoneCells().find(cell => cell.zone === "S4")!;
    const outline = quad.map(({ x, y }) => ({ x: x - .5 + cell.x + cell.w / 2, y: y - .5 + cell.y + cell.h / 2 }));
    readBoard.mockResolvedValue({ status: "ready", near: [{ index: 0, side: "near", quad: outline, cardId: card.id, name: card.name, tier: "sure", faceDown: false, covered: false }], far: [], ms: 1 });
    act(() => publishZoneGrid({ ownSeat: 0, format: "normal", calibration, placed: true, tracks: [] }));
    try {
      fireEvent.keyDown(area, { key: "f" });
      fireEvent.click(await screen.findByTestId("read-board"));
      await waitFor(() => expect(post).toHaveBeenCalled());
      expect(post.mock.calls[0][0]).toMatchObject({ type: "twin.place", zone: "spell-trap", card: { ref: "paper", slot: 4 } });
    } finally { clearZoneGrid(); }
  });

  it("uses the displayed companion frame on an Auto miss and marks a Best match", async () => {
    const { area, post } = await setup(false, { phones: [{ id: "pc", seat: 0, userId: 1, paired: true, mode: "video", kind: "desktop" }] });
    act(() => publishZoneGrid({ ownSeat: 0, format: "normal", tracks: [], localRead: { onSlow: vi.fn() } }));
    try {
      read.mockResolvedValueOnce({ reader: "vision", tier: "not sure", agreed: true, guesses: [{ cardId: card.id, name: card.name, score: .9 }] });
      fireEvent.click(area, { clientX: 640, clientY: 360 });
      expect(await screen.findByTestId("card-best-match")).toHaveTextContent("Best match");
      expect(read.mock.calls[0][6].crop.frame).toBeInstanceOf(HTMLCanvasElement);
      expect(post).not.toHaveBeenCalled();
    } finally { clearZoneGrid(); }
  });

  it("keeps cached Tap answers and Rescan available without saved zones", async () => {
    vi.useFakeTimers({toFake:["setTimeout","clearTimeout","performance"]});
    vi.advanceTimersByTime(departureClock += 20_000);
    saveTapChoice("switch", 1);
    const { area, peek, post } = await setup(false, { preread: true, departures: true });
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(currentZoneGrid().placed).toBe(false);
    expect(peek).toHaveBeenCalledOnce();
    fireEvent.click(area, {clientX:640, clientY:360});
    expect(screen.getByTestId("card-popover")).toHaveTextContent(card.name);
    expect(read).not.toHaveBeenCalled();
    expect(post.mock.calls.filter(([action]) => action.type !== "detection.mode")).toEqual([]);
    act(() => { expect(tapPreread.rescanTapField(0)).toBe(true); });
    await act(() => vi.advanceTimersByTimeAsync(4000));
  });

  it("shows the tournament's CPU fallback in both Tap explanations despite a personal opt-out", async () => {
    setCommandDeckUiPref("classic");
    saveTapChoice("switch", 1);
    await setup(false, { tournament: true, departures: true, weak: true });
    expect(await screen.findByTestId("tap-off-reason")).toHaveTextContent("this computer looked slow");
    expect(screen.getByTestId("field-watcher-details")).toHaveTextContent("this computer looked slow");
  });

  it("silently switches a weak camera owner to Tap without running a background scan", async () => {
    const { peek } = await setup(false, { departures: true, preread: true, weak: true });
    await waitFor(() => expect(readTapReason(1)).toBe("slow"));
    expect(autoDetectOptedIn(1)).toBe(false);
    expect(screen.queryByTestId("tap-identify-offer")).toBeNull();
    expect(peek).not.toHaveBeenCalled();
  });

  it.each(["old zones hidden", "overlay without zones"])("reads and labels locally without board writes (%s)", async scenario => {
    vi.useFakeTimers({toFake:["setTimeout","clearTimeout","performance"]});
    vi.advanceTimersByTime(departureClock += 20_000);
    if (scenario === "old zones hidden") {
      saveFieldCalibration("tap-test:1:0", createFieldCalibration([{x:0,y:0},{x:.35,y:.35}], {playerSide:"bottom",mirrored:false}), "", {placed:true});
    } else writeGridPref(true, true, 1);
    const { area, post, takePaper, peek, freezeVideo, resumeVideo } = await setup(false, { preread: true, departures: true });
    const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    await advance(2000);
    expect(currentZoneGrid().calibration).toBeUndefined();
    expect(screen.queryByText(/Set up playmat zones|Move into one zone|Calibrate zones/i)).toBeNull();
    expect(screen.getByTestId("local-read-stats")).toHaveTextContent("2500/2100");
    freezeVideo();
    await advance(2000);
    expect(screen.queryByTestId("local-read-stats")).toBeNull();
    resumeVideo();
    await advance(500);
    expect(screen.getByTestId("local-read-stats")).toHaveTextContent("2500/2100");
    fireEvent.click(area, {clientX:640, clientY:360});
    expect(screen.getByTestId("card-popover")).toHaveTextContent(card.name);
    expect(read).not.toHaveBeenCalled();
    await advance(3500);
    expect(detect).toHaveBeenCalledOnce();
    expect(peek).toHaveBeenCalledOnce();
    takePaper();
    await advance(1000);
    expect(screen.queryByTestId("local-read-stats")).toBeNull();
    expect(post.mock.calls.map(([action]) => action.type).filter(type => type !== "detection.mode")).toEqual([]);
  });

  it('drops and blocks quiet Tap departure lines while suppressed (virtual board off), and a desktop webcam faces me', async () => {
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance']});
    departureClock += 20_000;
    vi.advanceTimersByTime(departureClock);
    const watcherProps = { suppressTapDepartures: false };
    const { area, takePaper, returnPaper, rerender } = await setup(true, { preread: true, departures: true, watcherProps,
      phones: [{ id: 'pc', seat: 0, userId: 1, paired: true, mode: 'video', kind: 'desktop' }] });
    const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    const quietLine = () => screen.queryByRole('group', {name:/left — choose where it went/});
    await advance(1800);
    expect(currentZoneGrid().defaultSide).toBe('top');
    fireEvent.click(area, {clientX:640, clientY:360});
    await advance(20);
    takePaper();
    await advance(800);
    expect(quietLine()).toBeNull();
    fireEvent.click(screen.getByTestId('log-button'));
    expect(quietLine()).not.toBeNull();
    watcherProps.suppressTapDepartures = true;
    act(rerender);
    await advance(20);
    expect(quietLine()).toBeNull();
    returnPaper();
    await advance(1800);
    takePaper();
    await advance(1800);
    expect(quietLine()).toBeNull();
  });

  it.each(['clear mat', 'hidden tab', 'camera off'] as const)('shows a quiet Tap departure line with no countdown and no default (%s)', async scenario => {
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance']});
    departureClock += 20_000;
    vi.advanceTimersByTime(departureClock);
    const { area, post, peek, takePaper, returnPaper, turnOffCamera } = await setup(true, { preread: true, departures: true });
    let hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    const moves = () => post.mock.calls.filter(([proposal]) => proposal.type === 'twin.move');
    await advance(1800);
    expect(peek).toHaveBeenCalled();
    fireEvent.click(area, {clientX:640, clientY:360});
    await advance(20);
    expect(post.mock.calls.some(([proposal]) => proposal.type === 'twin.place')).toBe(true);
    takePaper();
    await advance(800);
    expect(screen.queryByTestId('notice-prompt')).toBeNull();
    expect(screen.queryByRole('group', {name:/left — choose where it went/})).toBeNull();
    fireEvent.click(screen.getByTestId('log-button'));
    const quietLine = () => screen.queryByRole('group', {name:/left — choose where it went/});
    const chips = quietLine()!;
    expect(chips.closest('[data-notice-history]')).not.toBeNull();
    expect(chips).toHaveTextContent('left — choose where it went');
    // One quiet line: the destinations stay closed until the player opens it.
    expect(within(chips).queryByRole('button', {name:'Hand'})).toBeNull();
    if (scenario === 'hidden tab') {
      const visibility = (value: boolean) => act(() => { hidden = value; document.dispatchEvent(new Event('visibilitychange')); });
      visibility(true);
      await advance(6000);
      visibility(false);
    }
    if (scenario === 'camera off') {
      vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
        matches: query === '(max-width: 900px)', addEventListener: vi.fn(), removeEventListener: vi.fn(),
      })));
      act(turnOffCamera);
    }
    // No countdown and no automatic destination, however long the line waits: the camera writes nothing in Tap mode.
    await advance(12_000);
    expect(moves()).toHaveLength(0);
    expect(chips).toHaveTextContent('left — choose where it went');
    expect(chips).not.toHaveTextContent(/ in \d s/);
    if (scenario === 'hidden tab') {
      fireEvent.click(within(chips).getByRole('button', {name:'Dismiss'}));
      await advance(20);
      expect(quietLine()).toBeNull();
      expect(moves()).toHaveLength(0);
      // The card comes back and leaves again: a dismissed line must not hide the new departure.
      returnPaper();
      await advance(1800);
      takePaper();
      await advance(1800);
      expect(quietLine()).not.toBeNull();
    }
    if (scenario === 'clear mat') {
      fireEvent.click(within(chips).getByRole('button', {name:'Choose'}));
      fireEvent.click(within(chips).getByRole('button', {name:'Hand'}));
      await advance(20);
      expect(moves()).toEqual([[expect.objectContaining({zone:'hand', confirmed:true}), expect.any(String)]]);
      expect(quietLine()).toBeNull();
    }
    if (scenario === 'camera off') {
      fireEvent.click(within(chips).getByRole('button', {name:'Choose'}));
      fireEvent.click(within(chips).getByRole('button', {name:'Hand'}));
      await advance(20);
      expect(moves()).toEqual([[expect.objectContaining({zone:'hand', confirmed:true}), expect.any(String)]]);
      expect(quietLine()).toBeNull();
    }
  });

  it("keeps a sure read of an existing twin unconfirmed", async () => {
    const twin = { ref: "paper", cardId: card.id, name: card.name, slot: 1, faceUp: true, position: "attack" as const, bestMatch: true };
    const { area, post } = await setup(true, { previous: { type: "twin.place", actorSeat: 0, seat: 0, zone: "monster", source: "auto", card: twin } });
    fireEvent.click(area, { clientX: 640, clientY: 360 });
    await screen.findByTestId("popover-name");
    expect(post.mock.calls[0][0]).toMatchObject({
      type: "card.identified", cardRef: twin.ref, source: "auto", cam: { by: "player", ui: "tap-read" },
    });
    await act(async () => { await post.mock.results[0].value; });
    const saved = await post.mock.results[0].value;
    expect(saved.state.seats[0].twin[0]).not.toHaveProperty("identityConfirmed");
    expect(saved.state.seats[0].twin[0]).not.toHaveProperty("bestMatch");
    expect(saved.state.undo?.actionId).toBe(saved.events[1].id);
  });

  it("keeps a single announced decision above Settings and Info and restores Review focus", async () => {
    const { area, rerender } = await setup(true);
    const live = screen.getByRole("status", {name:"Card detection updates"});
    expect(live).toBeEmptyDOMElement();
    fireEvent.click(screen.getByTestId("log-button"));
    fireEvent.click(screen.getByTestId("drawer-tab-settings"));
    const dismiss = vi.fn();
    vi.mocked(watcher.AutoFieldWatcher).mockImplementation(({dock}) => <FieldWatcherUI host={area} enabled
      statusLabel="Watching"
      prompts={[]} pending={false} onChoose={()=>{}} onDismiss={()=>{}} dock={dock}
      decisions={[{key:"token",prompt:"Token in M2",node:<button data-notice-dismiss="" onClick={dismiss}>Dismiss</button>}]}/>);
    act(rerender);
    const line = await screen.findByTestId("notice-prompt");
    expect(live).toContainElement(line);
    expect(live).toHaveTextContent("Token in M2");
    expect(screen.getAllByRole("status", {name:"Card detection updates"})).toHaveLength(1);
    fireEvent.click(screen.getByTestId("drawer-tab-info"));
    expect(line).toBeVisible();
    const review = within(line).getByRole("button",{name:"Review"});
    review.focus();
    fireEvent.click(review);
    expect(screen.getByTestId("log-drawer")).toHaveAttribute("data-tab","log");
    const close = screen.getByTestId("drawer-close");
    close.focus();
    fireEvent.click(close);
    await waitFor(()=>expect(review).toHaveFocus());
    fireEvent.click(within(line).getByRole("button",{name:"Dismiss"}));
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it("holds Review until the picked token zone and stats are confirmed", async () => {
    const { rerender, post } = await setup(true);
    const useTokens = tokenUi.useTokens;
    let tokens!: ReturnType<typeof useTokens>;
    vi.spyOn(tokenUi,'useTokens').mockImplementation(props => tokens = useTokens(props));
    act(rerender);
    act(() => { tokens.start({name:"Token", artId:73915052, atk:0, def:0, position:"attack", left:1, confirm:true}); });
    act(() => { tokens.placeAt(1,"m3",undefined); });
    fireEvent.change(screen.getByTestId("token-atk"), {target:{value:"1500"}});
    const question = document.createElement("div");
    question.dataset.noticePrompt = "Where did this card go?";
    await act(async () => { document.querySelector("[data-notice-history]")!.append(question); });
    expect(screen.queryByRole("button",{name:"Review"})).toBeNull();
    fireEvent.click(screen.getByTestId("token-create"));
    expect(await screen.findByRole("button",{name:"Review"})).toBeEnabled();
    await waitFor(() => expect(post.mock.calls[0][0]).toMatchObject({seat:1,card:{slot:3,token:{atk:1500}}}));
  });

  it("shows connection loss once over an open drawer and clears it after five seconds", async () => {
    const { reconnect, rerender } = await setup(true);
    fireEvent.click(screen.getByTestId("log-button"));
    vi.useFakeTimers();
    act(reconnect);
    expect(screen.getByTestId("notice-failure")).toHaveTextContent("Reconnecting");
    act(()=>vi.advanceTimersByTime(4900));
    act(rerender);
    expect(screen.getByTestId("notice-failure")).toBeVisible();
    act(()=>vi.advanceTimersByTime(100));
    expect(screen.queryByTestId("notice-failure")).toBeNull();
    expect(screen.getByTestId("log-drawer")).toHaveAttribute("aria-hidden","false");
  });

  it("reports the cause of a failed identify transaction", async () => {
    publishMat();
    const { area, post } = await setup(true);
    const cause = new Error("Table write failed");
    post.mockRejectedValueOnce(cause);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    fireEvent.click(area, { clientX: 640, clientY: 360 });
    expect(await screen.findByTestId("notice-failure")).toHaveTextContent("The table did not accept this card. Nothing was placed.");
    expect(screen.getByTestId("popover-name")).toBeVisible();
    expect(warn).toHaveBeenCalledWith(expect.any(String), cause);
  });

  it.each([true, false])("keeps the agreed match on the appropriate read path (Tap: %s)", async tap => {
    publishMat();
    const { area, post } = await setup(tap);
    read.mockResolvedValue({ reader: "vision", frames: 2, tier: "not sure", agreed: true, note: "",
      guesses: [{ cardId: card.id, name: card.name, score: .98 }] });
    fireEvent.click(area, { clientX: 640, clientY: 360 });
    if (tap) {
      expect(await screen.findByTestId("recognition-tray")).toBeInTheDocument();
      expect(post).not.toHaveBeenCalled();
      expect(detect).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId("confirm-card"));
      await screen.findByTestId("popover-name");
      expect(post.mock.calls[0][0]).toMatchObject({ type: "twin.place", cam: { by: "player", ui: "identify" }, confirmIdentity: true });
      await act(async () => { await post.mock.results[0].value; });
      fireEvent.keyDown(document, { key: "Escape" });
      read.mockClear().mockResolvedValue({ reader: "vision", frames: 1, tier: "low match", note: "", guesses: [] });
      fireEvent.click(area, { clientX: 640, clientY: 360 });
      expect(screen.getByTestId("popover-name")).toHaveTextContent(card.name);
      expect(screen.getByRole("button", { name: "Read again" })).toBeVisible();
      expect(read).not.toHaveBeenCalled();
    } else {
      expect(await screen.findByTestId("popover-name")).toHaveTextContent(card.name);
      expect(detect).not.toHaveBeenCalled();
      expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: "twin.place", card: expect.objectContaining({
        cardId: card.id, bestMatch: true,
      }) }), undefined);
    }
  });

  it("closing the loading popup cancels the tap and discards its late result", async () => {
    const { area, post } = await setup(true, { reader: 35 });
    fireEvent.click(area, { clientX: 640, clientY: 360 });
    fireEvent.click(screen.getByRole("button", { name: "Cancel read" }));
    await act(async () => { await pause(50); });
    expect(screen.queryByTestId("popover-name")).toBeNull();
    expect(screen.queryByTestId("recognition-tray")).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it("stops loading and offers manual search when the tap reader stalls", async () => {
    const { area, post } = await setup(true, { reader: 2000 });
    fireEvent.click(area, { clientX: 640, clientY: 360 });
    expect(screen.getByRole("dialog", { name: "Reading card" })).toBeInTheDocument();
    expect(await screen.findByRole("textbox", { name: "Search any card" }, { timeout: 1650 })).toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: "Reading card" })).toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it("answers a tap on an empty spot with a short note and no search popup", async () => {
    const { area, post } = await setup(true);
    read.mockResolvedValue({ reader: "vision", frames: 1, guesses: [], note: "", noCard: true });
    fireEvent.click(area, { clientX: 640, clientY: 360 });
    expect(await screen.findByText("No card found")).toBeInTheDocument();
    expect(screen.queryByTestId("recognition-tray")).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Reading card" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Search any card" })).toBeNull();
    await waitFor(() => expect(screen.queryByText("No card found")).toBeNull(), { timeout: 3000 });
    expect(post).not.toHaveBeenCalled();
  });

  it("keeps a search result for a face-down tap private", async () => {
    const { area, post } = await setup(true);
    read.mockResolvedValue({ reader: "vision", frames: 1, guesses: [], note: "", faceDown: true });
    fireEvent.click(area, { clientX: 640, clientY: 360 });
    expect(await screen.findByText("Face-down card")).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Search any card" }), { target: { value: card.name } });
    fireEvent.click(await screen.findByTestId("confirm-card"));
    expect(await screen.findByTestId("card-last-read")).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  it("keeps the virtual board toggle hidden while VIRTUAL_FIELD_ENABLED is false", async () => {
    await setup(true);
    expect(screen.queryByTestId("view-board")).toBeNull();
  });

  it.runIf(Boolean(process.env.REMOTE_TAP_BENCHMARK))("measures live webcam clicks in jsdom", async () => {
    publishMat();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
    const paths = ["auto", "tap", "cached"] as const;
    const results = Object.fromEntries(paths.map(path => [path, { frame: [] as number[], name: [] as number[], details: [] as number[] }])) as
      Record<typeof paths[number], { frame: number[]; name: number[]; details: number[] }>;
    for (let i = 0; i < 8; i++) {
      for (const path of paths) {
        const { area, post, unmount } = await setup(path !== "auto", { detector: 150, reader: 120, write: 180, preread: path === "cached" });
        performance.clearMeasures("remote-tap-to-frame");
        performance.clearMeasures("remote-tap-to-name");
        performance.clearMeasures("remote-tap-to-card-data");
        const started = performance.now();
        const name = new Promise<number>(resolve => {
          const observer = new MutationObserver(() => {
            if (screen.queryByTestId("popover-name")) { observer.disconnect(); resolve(performance.now()); }
          });
          observer.observe(document.body, { childList: true, subtree: true });
        });
        fireEvent.click(area, { clientX: 640, clientY: 360 });
        const ended = await name;
        results[path].name.push(ended - started);
        expect(within(screen.getByTestId("card-popover")).getByText(card.effectText)).toBeInTheDocument();
        results[path].frame.push(performance.getEntriesByName("remote-tap-to-frame")[0]!.duration);
        results[path].details.push(performance.getEntriesByName("remote-tap-to-card-data")[0]!.duration);
        await waitFor(() => expect(post).toHaveBeenCalled());
        await act(async () => { await post.mock.results[0]!.value; });
        unmount();
      }
    }
    const stats = (samples: number[]) => {
      const sorted = [...samples].sort((a, b) => a - b);
      const median = (sorted[3]! + sorted[4]!) / 2;
      return { medianMs: Math.round(median), minMs: Math.round(sorted[0]!), maxMs: Math.round(sorted[7]!) };
    };
    const summary = paths.map(path => [path, { frame: stats(results[path].frame), name: stats(results[path].name), details: stats(results[path].details) }]);
    writeFileSync(process.env.REMOTE_TAP_BENCHMARK!, JSON.stringify(Object.fromEntries(summary), null, 2));
  }, 30_000);
});
