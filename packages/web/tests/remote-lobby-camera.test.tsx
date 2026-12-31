// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { RemoteRoom } from '@yugidraft/shared/remote';
import type { RoomController } from '../src/components/remote/ui/use-remote-room';

const state=vi.hoisted(()=>({hub:{} as any}));
vi.mock('swr',()=>({default:()=>({data:{decks:[]}})}));
vi.mock('../src/components/remote/ui/video-hub',()=>({useVideoHub:()=>state.hub}));
vi.mock('../src/components/remote/ui/lobby-camera-preview',()=>({default:({mode}:{mode:string})=><div data-testid="preview-mode">{mode}</div>}));
import { RemoteLobbyRoom } from '../src/components/remote/ui/lobby';

afterEach(cleanup);

it('shows the history and video disclosure to a casual invite guest',()=>{
 const room={slug:'invite-guest',mySeat:1,createdBy:16,solo:false,seatCount:2,state:{match:{bestOf:3}},seats:[{seat:0,userId:16,displayName:'Host',ready:false},{seat:1,userId:17,displayName:'Guest',ready:false}]} as RemoteRoom;
 const ctl={operation:vi.fn(),busy:false,realtime:'Connected'} as unknown as RoomController;
 state.hub={health:()=>({label:'Off'}),sourceFor:()=>null,rosterReady:false,manual:()=>false,phones:[]};
 render(<RemoteLobbyRoom room={room} ctl={ctl}/>);
 expect(screen.getByText('Remote match history and board-state replays are kept with no time limit by default. Video is not recorded.')).toBeVisible();
 // A recorded table (the server sets recordingEnabled for seated players) says so in plain words instead.
 cleanup();
 render(<RemoteLobbyRoom room={{...room,recordingEnabled:true}} ctl={ctl}/>);
 expect(screen.getByTestId('lobby-recording-notice')).toHaveTextContent('This duel is recorded for card-reader tests (video only, no audio).');
 expect(screen.queryByText(/Video is not recorded/)).toBeNull();
});

// "No camera" and the phone are hidden, so a saved choice of either falls back to the webcam.
it.each([['manual','webcam'],['phone','webcam']] as const)('waits for the saved %s camera choice before mounting the preview (%s)',(mode,expected)=>{
 const room={slug:'saved-choice',mySeat:0,createdBy:16,solo:true,seatCount:2,state:{match:{bestOf:1}},seats:[{seat:0,userId:16,displayName:'Smoke',ready:false}]} as RemoteRoom;
 const ctl={operation:vi.fn(),busy:false,realtime:'Connected'} as unknown as RoomController;
 state.hub={health:()=>({label:'Off'}),sourceFor:()=>null,rosterReady:false,manual:()=>false,phones:[]};
 const view=render(<RemoteLobbyRoom room={room} ctl={ctl}/>);
 expect(screen.queryByTestId('preview-mode')).toBeNull();
 state.hub={health:()=>({label:'Off'}),sourceFor:()=>null,rosterReady:true,manual:()=>mode==='manual',phones:mode==='phone'?[{seat:0,paired:true}]:[]};
 view.rerender(<RemoteLobbyRoom room={room} ctl={ctl}/>);
 expect(screen.getByTestId('preview-mode')).toHaveTextContent(expected);
});

it('starts a tournament table in its assigned mode or uses each player’s saved choice', async () => {
  const { useFieldWatcher } = await import('../src/lib/remote/use-field-watcher');
  const { saveTapChoice } = await import('../src/lib/remote/tap-offer');
  const open = (detectionDefault: RemoteRoom['detectionDefault'], playerId: number, duelKey = 'tournament-detection-test') =>
    renderHook(() => useFieldWatcher({
      owner: false, active: false, seatKey: `tournament:${playerId}:0`, duelKey,
      playerId, detectionDefault, create: async () => null, onEvent: () => {},
    }));
  try {
    saveTapChoice('keep', 101);
    const tap = open('tap', 101);
    expect(tap.result.current.enabled).toBe(false);
    const auto = open('auto', 102);
    expect(auto.result.current.enabled).toBe(true);
    expect(open('player', 101).result.current.enabled).toBe(true);
    expect(open('player', 102).result.current.enabled).toBe(false);
    act(() => auto.result.current.setEnabled(false));
    auto.unmount();
    expect(open('auto', 102).result.current.enabled).toBe(false);
    expect(open('auto', 102, 'another-table').result.current.enabled).toBe(true);
  } finally {
    localStorage.clear();
    sessionStorage.clear();
  }
});

it('with voice recognition off the dock hides say hints and keeps the confirm chip', async () => {
  const {VoxSection,UndoSection}=await import('../src/components/remote/ui/dock');
  const noop=()=>{};
  const {container}=render(<>
    <VoxSection recognition={false} transcript={{text:'',live:false,result:'',ignored:false}} samples={[]} proposal={{id:-1,title:'Dark Magician attacks',sub:'',confirmLabel:'Declare'}} onConfirm={noop} onCancel={noop} onSample={noop}/>
    <UndoSection recognition={false} label='' enabled={false} flash={0} histOpen={false} onUndo={noop} onHist={noop}/>
  </>);
  expect(container.textContent).not.toMatch(/\bsay\b|listening/i);
  expect(screen.getByTestId('proposal-confirm').textContent).toContain('Declare');
});
