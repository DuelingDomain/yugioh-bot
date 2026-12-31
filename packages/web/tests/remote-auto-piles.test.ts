// @vitest-environment jsdom
import {afterEach,beforeEach,expect,it} from 'vitest';
import type {RemoteActionProposal,TwinCard} from '@yugidraft/shared/remote';
import {createFieldCalibration,fieldZoneCells} from '@yugidraft/vision';
import {AUTO_PILES_KEY,autoPilesEnabled,parkedCardsDue,PARKED_CARD_MS,pileRegionAt,setAutoPiles} from '../src/lib/remote/auto-piles';
import {fieldCameraWriteAllowed} from '../src/lib/remote/field-proposals';

beforeEach(()=>{localStorage.clear();setAutoPiles(undefined);});
afterEach(()=>{localStorage.clear();setAutoPiles(undefined);});

const cam={by:'camera' as const,seenAt:1,sentAt:1};
const write=(value:object)=>value as RemoteActionProposal;
const pileWrites=[
  write({type:'twin.place',actorSeat:0,seat:0,zone:'banished',source:'auto',cam,card:{ref:'a',cardId:1,name:'A',faceUp:true,position:'attack'}}),
  write({type:'twin.move',actorSeat:0,seat:0,cardRef:'a',zone:'graveyard',source:'auto',cam}),
  write({type:'twin.detach',actorSeat:0,seat:0,cardRef:'a',zone:'graveyard',source:'auto',cam}),
  write({type:'card.identified',actorSeat:0,seat:0,cardId:1,name:'A',zone:'graveyard',source:'vision',cam}),
  write({type:'pile.order',actorSeat:0,seat:0,zone:'graveyard',refs:['a'],source:'auto',cam}),
];

it('refuses camera pile writes by default, keeps player and field writes, and one saved choice brings them back',()=>{
  expect(autoPilesEnabled()).toBe(false);
  for(const action of pileWrites){
    expect(fieldCameraWriteAllowed(action,true)).toBe(false);
    expect(fieldCameraWriteAllowed({...action,cam:{by:'player',sentAt:1}} as RemoteActionProposal,true)).toBe(true);
  }
  expect(fieldCameraWriteAllowed(write({type:'twin.move',actorSeat:0,seat:0,cardRef:'a',zone:'departing',fieldDeparture:true,source:'auto',cam}),true)).toBe(true);
  localStorage.setItem(AUTO_PILES_KEY,'1');setAutoPiles(undefined);
  for(const action of pileWrites)expect(fieldCameraWriteAllowed(action,true)).toBe(true);
});

it('takes a parked card off the board after its wait, and gives a full wait to one that came back',()=>{
  const parked:TwinCard={ref:'a',zone:'departing',faceUp:true,position:'attack'},field:TwinCard={...parked,ref:'b',zone:'monster',slot:1};
  const since=new Map<string,number>();
  expect(parkedCardsDue([parked,field],since,0)).toEqual([]);
  expect(parkedCardsDue([parked,field],since,PARKED_CARD_MS)).toEqual([parked]);
  parkedCardsDue([{...parked,zone:'monster',slot:2}],since,PARKED_CARD_MS);
  expect(parkedCardsDue([parked],since,PARKED_CARD_MS+1)).toEqual([]);
});

it('finds the pile regions of a mat and nothing on the rest of it',()=>{
  const calibration=createFieldCalibration([{x:0,y:0},{x:1,y:1}],{playerSide:'bottom',mirrored:false});
  const at=(zone:string)=>{const cell=fieldZoneCells().find(cell=>cell.zone===zone)!;return {x:cell.x+cell.w/2,y:cell.y+cell.h/2};};
  expect(pileRegionAt(at('GY'),calibration,'normal')).toBe('graveyard');
  expect(pileRegionAt(at('BANISHED'),calibration,'normal')).toBe('banished');
  expect(pileRegionAt(at('M3'),calibration,'normal')).toBeUndefined();
  expect(pileRegionAt(at('GY'),undefined,'normal')).toBeUndefined();
});
