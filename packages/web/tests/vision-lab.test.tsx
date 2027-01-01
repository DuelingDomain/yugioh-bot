// @vitest-environment jsdom
import React from "react";
import { flushSync } from "react-dom";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DetectedQuad, FieldTrack, RecognitionResult } from "@yugidraft/vision";
import { SWRConfig } from "swr";
import type { RemoteRoom, TwinCard } from "@yugidraft/shared/remote";

vi.mock("next/navigation",()=>({useRouter:()=>({push:vi.fn()})}));
vi.mock("socket.io-client",()=>({io:()=>{
  const socket={connected:false,on:()=>socket,connect:()=>{},disconnect:()=>{},emit:()=>{}};
  return socket;
}}));

const state = vi.hoisted(() => ({
  initialSource: null as "photo" | "camera" | null, feedHub: null as any, feedDetect: vi.fn(), fieldWatch:null as any, roomHook:null as any,
  createRecognizer: vi.fn(), recognize: vi.fn(), detectCards: vi.fn(), dispose: vi.fn(), askAI: vi.fn(), recordFeedback:vi.fn(),
  hitTestQuad: vi.fn(), snapshot: vi.fn(), loadPhoto: vi.fn(), startCamera: vi.fn(), stop: vi.fn(),
}));

vi.mock("@yugidraft/vision", async importOriginal => ({
  ...await importOriginal<typeof import("@yugidraft/vision")>(),
  createRecognizer: state.createRecognizer,
  hitTestQuad: state.hitTestQuad,
  isPhysicalEntry: () => true,
  yugioh: { id: "yugioh", metaUrl: "/test/vision-meta.json", embedding: { id: "test-model" }, cardBack: { cardId: "card-back", imageUrl: "/test/back.jpg" } },
}));
vi.mock("../app/dev/vision-lab/use-vision-source", async () => {
  const { useRef, useState } = await import("react");
  return {
    useVisionSource: (onReset: () => void) => {
      const [source, setSource] = useState(state.initialSource);
      const videoRef = useRef<HTMLVideoElement>(null);
      return {
        source, videoRef, photoUrl: source === "photo" ? "blob:test-photo" : null,
        preparing: false, frameCount: source ? 1 : 0,
        dimensions: source ? { width: 640, height: 480 } : { width: 0, height: 0 }, error: null,
        snapshot: state.snapshot,
        loadPhoto: async (file: File) => { onReset(); state.loadPhoto(file); setSource("photo"); },
        startCamera: async () => { onReset(); state.startCamera(); setSource("camera"); },
        stop: () => { onReset(); state.stop(); setSource(null); },
      };
    },
  };
});

import { VisionLab } from "../app/dev/vision-lab/vision-lab";

const quads: DetectedQuad[] = [
  { quad: [{ x: .1, y: .1 }, { x: .4, y: .1 }, { x: .4, y: .9 }, { x: .1, y: .9 }], kind: "face-up", confidence: .95, partial: false },
  { quad: [{ x: .6, y: .2 }, { x: .9, y: .2 }, { x: .9, y: .8 }, { x: .6, y: .8 }], kind: "face-down", confidence: .87, partial: true },
];
const committedBack={detector:.43,pixel:'down',pixelConfidence:.9,sd:null,backDistance:null,positive:true,basis:'pixels',decision:'committed'};
const cards = [
  { cardId: "46986414", passcode: 46986414, frameClass: "Normal", name: "Dark Magician" },
  { cardId: "89631139", passcode: 89631139, frameClass: "Normal", name: "Blue-Eyes White Dragon" },
  { cardId: "83764718", passcode: 83764718, frameClass: "Spell", name: "Monster Reborn" },
  { cardId: "55144522", passcode: 55144522, frameClass: "Spell", name: "Pot of Greed" },
  { cardId: "12580477", passcode: 12580477, frameClass: "Spell", name: "Raigeki" },
];
const zoneEntries=[
  {cardId:'41420027',passcode:41420027,frameClass:'Trap',name:'Solemn Judgment'},
  {cardId:'69299029',passcode:69299029,frameClass:'Spell',name:'Treasures of the Kings'},
  {cardId:'23995346',passcode:23995346,frameClass:'Fusion',name:'Blue-Eyes Ultimate Dragon'},
  {cardId:'16178681',passcode:16178681,frameClass:'Pendulum',name:'Odd-Eyes Pendulum Dragon'},
  {cardId:'900000101',passcode:900000101,frameClass:'Pendulum',name:'Extra Deck Pendulum fixture'},
  {cardId:'900000102',passcode:900000102,frameClass:'Normal',name:'Unknown full type fixture'},
];
const catalogFacts=[
  ...cards.map((card,i)=>({id:card.passcode,name:card.name,type:i<2?(i?'Dragon / Normal Monster':'Spellcaster / Normal Monster'):'Spell Card',frameType:i<2?'normal':'spell',effectText:'Fixture card text'})),
  ...zoneEntries.slice(0,-1).map((card,i)=>({id:card.passcode,name:card.name,type:['Trap Card','Spell Card','Dragon / Fusion Monster','Dragon / Pendulum Effect Monster','Dragon / Xyz Pendulum Effect Monster'][i],frameType:['trap','spell','fusion','effect_pendulum','xyz_pendulum'][i],...(i===1?{race:'Field'}:{}),effectText:i===1?'You can only activate 1 "Treasures of the Kings" per turn.':'Fixture card text'})),
];
const result: RecognitionResult = {
  candidates: cards.map((card, i) => ({ cardId: card.cardId, score: .9 - i * .05 })), tier: "not sure", backend: "wasm", cropJpeg: "test-crop-only",
  quality: { sharpness: 123.45, detected: true, cornersFound: true, framesUsed: 1, selectedFrameIndices: [0], fallback: false },
  timingsMs: { sharpness: 1, detect: 2, warp: 3, embed: 4, search: 5, total: 15 },
};
type TestBitmap = ImageBitmap & { close: ReturnType<typeof vi.fn>; label: string };
const bitmap = (label: string): TestBitmap => ({ label, width: 640, height: 480, close: vi.fn() }) as unknown as TestBitmap;
const snapshots: TestBitmap[] = [];
const clones: TestBitmap[] = [];
const createBitmap = vi.fn();
const createObjectURL = vi.fn();
const revokeObjectURL = vi.fn();
const fetcher = vi.fn();
const previewName = "Recognize a card: click its center in the image, or press Enter to use the image center";
const preview = () => screen.getByRole("button", { name: previewName });
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
};

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  // Most cases here are about automatic piles; the default (off) has its own cases.
  setAutoPiles(true);
  state.fieldWatch=null;state.roomHook=null;
  state.initialSource = "photo";
  snapshots.length = 0; clones.length = 0;
  state.createRecognizer.mockImplementation(() => ({ recognize: state.recognize, detectCards: state.detectCards, dispose: state.dispose, askAI: state.askAI,recordFeedback:state.recordFeedback }));
  state.recognize.mockResolvedValue(result);state.recordFeedback.mockResolvedValue({id:"sample"});
  state.detectCards.mockResolvedValue(quads);
  state.hitTestQuad.mockReturnValue(1);
  state.snapshot.mockImplementation(async () => {
    const frame = bitmap(`snapshot-${snapshots.length}`); snapshots.push(frame); return [frame];
  });
  createBitmap.mockReset().mockImplementation(async () => {
    const clone = bitmap(`clone-${clones.length}`); clones.push(clone); return clone;
  });
  createObjectURL.mockReturnValue("blob:test-frozen");
  const OriginalURL = URL;
  vi.stubGlobal("URL", class extends OriginalURL {
    static createObjectURL = createObjectURL;
    static revokeObjectURL = revokeObjectURL;
  });
  vi.stubGlobal("createImageBitmap", createBitmap);
  fetcher.mockReset().mockImplementation(async (url,init) => {
    if(String(url).endsWith('/api/cards/resolve')){const body=JSON.parse(init.body),ids=body.lookupIds??body.customCardIds??[];return Response.json({cards:catalogFacts.filter(card=>ids.includes(card.id))});}
    return Response.json(String(url).includes("remote-vision/feedback")?{enabled:false,askedAt:1,collectionEnabled:true}:{entries:cards});
  });
  vi.stubGlobal("fetch", fetcher);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(callback => callback(new Blob(["fixture"], { type: "image/jpeg" })));
});
afterEach(() => { cleanup(); setAutoPiles(undefined); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function renderLab() {
  render(<VisionLab />);
  // Wait for metadata so the assertions exercise named candidates, not placeholder IDs.
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
  await act(async () => undefined);
  vi.spyOn(preview(), "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, top: 0, left: 0, right: 640, bottom: 480, width: 640, height: 480, toJSON: () => ({}) });
}
async function recognizeCenter() {
  fireEvent.click(screen.getByRole("button", { name: "Recognize center card" }));
  const dialog=await screen.findByRole("dialog", { name: "Card matches" });
  await waitFor(()=>expect(dialog).toHaveAttribute('aria-busy','false'));
  return dialog;
}
async function freeze() {
  fireEvent.click(screen.getByRole("button", { name: "Freeze & outline cards" }));
  await screen.findByRole("button", { name: "Read card 1" });
}

describe("vision lab source and selected cards", () => {
  it("enables recognition after a photo loads without loading models automatically", async () => {
    state.initialSource = null;
    await renderLab();
    expect(screen.getByRole("button", { name: "Recognize center card" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Freeze & outline cards" })).toBeDisabled();
    const file = new File(["test image"], "cards.jpg", { type: "image/jpeg" });
    fireEvent.change(screen.getByLabelText("Upload a card photo"), { target: { files: [file] } });
    expect(state.loadPhoto).toHaveBeenCalledWith(file);
    expect(await screen.findByText("Uploaded photo")).toBeVisible();
    expect(screen.getByRole("button", { name: "Recognize center card" })).toBeEnabled();
    expect(screen.getByRole("img", { name: "Uploaded card photo" })).toHaveAttribute("src", "blob:test-photo");
    expect(state.createRecognizer).not.toHaveBeenCalled();
    expect(state.askAI).not.toHaveBeenCalled();
    expect(fetcher.mock.calls.some(c=>c[0]==="/test/vision-meta.json")).toBe(true);
  });

  it("freezes a source and exposes each detected quad as a gold-outline card control", async () => {
    await renderLab(); await freeze();
    expect(state.detectCards).toHaveBeenCalledWith(clones[1]);
    expect(state.recognize).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Detected card outlines")).toHaveAttribute("viewBox", "0 0 640 480");
    expect(screen.getByRole("button", { name: "Read card 1" })).toHaveAttribute("points", "64,48 256,48 256,432 64,432");
    expect(screen.getByRole("button", { name: "Read card 2 (face down) (partial)" })).toHaveAttribute("tabindex", "0");
    expect(screen.getByText(/2 detected cards · gold outlines/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Resume" })).toBeEnabled();
    expect(clones[1].close).toHaveBeenCalledTimes(1);
    expect(snapshots[0].close).toHaveBeenCalledTimes(1);
    expect(clones[0].close).not.toHaveBeenCalled();
  });

  it("preserves the exact pointer-selected quad through the primary recognition rerun", async () => {
    await renderLab(); await freeze();
    fireEvent.click(preview(), { detail: 1, clientX: 450, clientY: 240 });
    await screen.findByRole("dialog", { name: "Card matches" });
    expect(state.hitTestQuad).toHaveBeenCalledWith(quads, { x: 450 / 640, y: .5 }, { width: 640, height: 480 });
    expect(state.recognize.mock.calls[0][1]).toEqual({ clickPoint: { x: 450 / 640, y: .5 }, k: 5, includeCrop: true, deferAICrop:true, includeFeedback:false, includeRaw:false, earlyExit:true, card: quads[1] });
    expect(state.recognize.mock.calls[0][1].card).toBe(quads[1]);
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Recognize selected card" }));
    await waitFor(() => expect(state.recognize).toHaveBeenCalledTimes(2));
    expect(state.recognize.mock.calls[1][1].card).toBe(quads[1]);
    expect(state.recognize.mock.calls[1][1].clickPoint).toEqual({ x: 450 / 640, y: .5 });
  });

  it("lets an outline keyboard activation select its own exact quad once", async () => {
    await renderLab(); await freeze();
    fireEvent.keyDown(screen.getByRole("button", { name: "Read card 1" }), { key: "Enter" });
    await screen.findByRole("dialog", { name: "Card matches" });
    expect(state.recognize).toHaveBeenCalledTimes(1);
    expect(state.recognize.mock.calls[0][1].card).toBe(quads[0]);
    expect(state.recognize.mock.calls[0][1].clickPoint).toEqual({ x: .25, y: .5 });
    expect(state.hitTestQuad).not.toHaveBeenCalled();
  });
});

describe('live card inspection and owner capture',()=>{
  it('opens a loading popup immediately, keeps the camera live, and flashes the detected card',async()=>{
    state.initialSource='camera';const pending=deferred<RecognitionResult>();state.recognize.mockReturnValueOnce(pending.promise);
    await renderLab();fireEvent.click(preview(),{detail:1,clientX:160,clientY:240});
    const dialog=screen.getByRole('dialog',{name:'Card matches'});
    expect(dialog).toHaveAttribute('aria-busy','true');expect(within(dialog).getByText('Reading card…')).toBeVisible();
    expect(document.querySelector('video')).not.toHaveAttribute('hidden');
    expect(screen.getByRole('button',{name:'Freeze & outline cards'})).toBeInTheDocument();
    await waitFor(()=>expect(state.recognize).toHaveBeenCalled());
    expect(state.recognize.mock.calls[0][1]).toMatchObject({clickPoint:{x:.25,y:.5},maxFrames:1,deferAICrop:true});
    await act(async()=>{pending.resolve({...result,detectedCard:quads[0]});await pending.promise;});
    expect(screen.getByLabelText('Selected card outline').querySelector('polygon')).toHaveAttribute('points','64,48 256,48 256,432 64,432');
    expect(state.detectCards).not.toHaveBeenCalled();expect(state.stop).not.toHaveBeenCalled();
    expect(snapshots[0].close).toHaveBeenCalledTimes(1);
  });
  it('shows a full-size route image, complete text and stats, and top-five pick buttons when unsure',async()=>{
    fetcher.mockImplementation(async(url)=>Response.json(String(url).includes('/api/cards/resolve')?{cards:[{id:46986414,name:'Dark Magician',effectText:'The ultimate wizard in terms of attack and defense.\nFull card text stays readable.',type:'Normal Monster',attribute:'DARK',level:7,atk:2500,def:2100}]}:String(url).includes('feedback')?{enabled:false,askedAt:1,collectionEnabled:true}:{entries:cards}));
    await renderLab();const dialog=await recognizeCenter();
    const image=within(dialog).getByRole('img',{name:'Dark Magician'});
    expect(image).toHaveAttribute('src','/api/cards/46986414/image');expect(image).toHaveAttribute('width','360');
    expect(await within(dialog).findByText(/Full card text stays readable/)).toBeVisible();
    expect(within(dialog).getByText('ATK 2500')).toBeVisible();expect(within(dialog).getByText('DEF 2100')).toBeVisible();
    expect(within(dialog).getByText('Level 7')).toBeVisible();expect(within(dialog).getByText('not sure')).toBeVisible();
    expect(within(dialog).getAllByRole('button',{name:/Pick match/})).toHaveLength(5);
  });
  it('lets an owner confirm a correct sure top-1 without a consent prompt, then pause capture with the toggle',async()=>{
    const feedback={embedding:[1,0],gameId:'yugioh',modelId:'m',modelSha256:'a'.repeat(64),indexVersion:'v1',layoutKey:'l',space:'art-box' as const,deltaVersion:'v'};
    state.recognize.mockResolvedValue({...result,tier:'sure',feedback});
    fetcher.mockImplementation(async(url,init)=>Response.json(String(url).includes('feedback')?{enabled:init?.method==='PATCH'?JSON.parse(init.body).enabled:true,isAdmin:true,askedAt:null,collectionEnabled:true}:{entries:cards}));
    await renderLab();expect(screen.getByRole('checkbox',{name:'Save to training set'})).toBeChecked();
    expect(screen.getByText('Saving to training set')).toBeVisible();expect(screen.queryByRole('button',{name:'No thanks'})).toBeNull();
    expect(fetcher.mock.calls.some(([,init])=>init?.method==='PATCH')).toBe(false);
    const dialog=await recognizeCenter();expect(state.recognize.mock.calls[0][1].includeFeedback).toBe(true);
    expect(within(dialog).queryByRole('button',{name:/Pick match/})).toBeNull();
    fireEvent.click(within(dialog).getByRole('button',{name:'Confirm'}));
    expect(state.recordFeedback).toHaveBeenCalledWith(expect.objectContaining({feedback}),'46986414','pick');
    await screen.findByText('Recognition sample saved.');
    fireEvent.click(screen.getByRole('checkbox',{name:'Save to training set'}));
    await waitFor(()=>expect(screen.getByRole('checkbox',{name:'Save to training set'})).not.toBeChecked());
    await recognizeCenter();fireEvent.keyDown(window,{key:'2'});expect(state.recordFeedback).toHaveBeenCalledTimes(1);
  });
  it('does not reopen a dismissed loading popup or display stale results after Stop',async()=>{
    const pending=deferred<RecognitionResult>();state.recognize.mockReturnValueOnce(pending.promise);
    await renderLab();fireEvent.click(screen.getByRole('button',{name:'Recognize center card'}));
    expect(screen.getByRole('dialog',{name:'Card matches'})).toBeVisible();
    await waitFor(()=>expect(state.recognize).toHaveBeenCalled());fireEvent.keyDown(window,{key:'Escape'});
    await act(async()=>{pending.resolve(result);await pending.promise;});expect(screen.queryByRole('dialog')).toBeNull();
    const stopped=deferred<RecognitionResult>();state.recognize.mockReturnValueOnce(stopped.promise);
    fireEvent.click(screen.getByRole('button',{name:'Recognize center card'}));await waitFor(()=>expect(state.recognize).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button',{name:'Stop'}));await act(async()=>{stopped.resolve(result);await stopped.promise;});
    expect(screen.queryByRole('dialog')).toBeNull();expect(screen.getByText('No card recognized yet')).toBeVisible();
  });
  it('ignores live-camera letterboxing and reports a click with no detected card without saving a fallback',async()=>{
    state.initialSource='camera';await renderLab();
    vi.mocked(preview().getBoundingClientRect).mockReturnValue({x:0,y:0,top:0,left:0,right:800,bottom:480,width:800,height:480,toJSON:()=>({})});
    fireEvent.click(preview(),{detail:1,clientX:30,clientY:240});expect(state.snapshot).not.toHaveBeenCalled();expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(preview(),{detail:1,clientX:240,clientY:240});
    const dialog=await screen.findByRole('dialog');
    expect(await within(dialog).findByText('No card detected under this click.')).toBeVisible();
    expect(state.recognize.mock.calls[0][1].clickPoint).toEqual({x:.25,y:.5});
    expect(within(dialog).queryByRole('button',{name:'Confirm'})).toBeNull();expect(state.recordFeedback).not.toHaveBeenCalled();
    expect(document.querySelector('video')).not.toHaveAttribute('hidden');
  });
  it('keeps confirmation available when full card text cannot load and aborts details on dismissal',async()=>{
    const pending=deferred<Response>();let signal:AbortSignal|undefined;
    fetcher.mockImplementation(async(url,init)=>{
      if(String(url).includes('/api/cards/resolve')){signal=init.signal;return pending.promise;}
      return Response.json(String(url).includes('feedback')?{enabled:false,askedAt:1,collectionEnabled:true}:{entries:cards});
    });
    await renderLab();const dialog=await recognizeCenter();expect(within(dialog).getByRole('button',{name:'Confirm'})).toBeEnabled();
    fireEvent.keyDown(window,{key:'Escape'});expect(signal?.aborted).toBe(true);
    await act(async()=>{pending.resolve(Response.json({cards:[]}));await pending.promise;});expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('pauses capture immediately while the owner preference request is still in flight',async()=>{
    const pending=deferred<Response>();
    state.recognize.mockResolvedValue({...result,feedback:{embedding:[1,0]}});
    fetcher.mockImplementation(async(url,init)=>{
      if(String(url).includes('feedback'))return init?.method==='PATCH'?pending.promise:Response.json({enabled:true,isAdmin:true,askedAt:1,collectionEnabled:true});
      return Response.json({entries:cards});
    });
    await renderLab();const dialog=await recognizeCenter();
    fireEvent.click(screen.getByRole('checkbox',{name:'Save to training set'}));fireEvent.click(within(dialog).getByRole('button',{name:'Confirm'}));
    expect(state.recordFeedback).not.toHaveBeenCalled();
    await act(async()=>{pending.resolve(Response.json({enabled:false,isAdmin:true,askedAt:1,collectionEnabled:true}));await pending.promise;});
  });
  it('waits for the owner preference before preparing a read so an early confirmation retains evidence',async()=>{
    const pending=deferred<Response>();
    fetcher.mockImplementation(async(url)=>String(url).includes('feedback')?pending.promise:Response.json({entries:cards}));
    await renderLab();expect(screen.getByRole('button',{name:'Recognize center card'})).toBeDisabled();
    fireEvent.click(preview(),{detail:1,clientX:160,clientY:240});expect(state.recognize).not.toHaveBeenCalled();
    await act(async()=>{pending.resolve(Response.json({enabled:true,isAdmin:true,askedAt:null,collectionEnabled:true}));await pending.promise;});
    await recognizeCenter();expect(state.recognize.mock.calls[0][1].includeFeedback).toBe(true);
  });
  it('allows local recognition in the public lab when no authenticated feedback preference is available',async()=>{
    fetcher.mockImplementation(async(url)=>String(url).includes('feedback')?Response.json({error:'unauthorized'},{status:401}):Response.json({entries:cards}));
    await renderLab();await recognizeCenter();expect(state.recognize.mock.calls[0][1].includeFeedback).toBe(false);
  });
});

describe("vision lab match keyboard controls", () => {
  it("confirms the numbered candidate, closes the popover, and restores preview focus", async () => {
    await renderLab(); const dialog = await recognizeCenter();
    expect(dialog).toHaveFocus();
    fireEvent.keyDown(window, { key: "2" });
    expect(screen.queryByRole("dialog", { name: "Card matches" })).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Confirmed: Blue-Eyes White Dragon");
    expect(preview()).toHaveFocus();
    expect(screen.getByRole("button", { name: "Export 1 confirmation" })).toBeEnabled();
  });

  it("moves through popover buttons with arrows and restores preview focus on Escape", async () => {
    await renderLab(); const dialog = await recognizeCenter();
    const buttons = within(dialog).getAllByRole("button");
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(buttons[0]).toHaveFocus();
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(buttons[1]).toHaveFocus();
    fireEvent.keyDown(window, { key: "ArrowUp" });
    expect(buttons[0]).toHaveFocus();
    fireEvent.keyDown(window, { key: "ArrowUp" });
    expect(buttons[buttons.length - 1]).toHaveFocus();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Card matches" })).not.toBeInTheDocument();
    expect(preview()).toHaveFocus();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it.each([{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { isComposing: true }, { repeat: true }])("preserves modified or composing shortcuts: %j", async (modifier) => {
    await renderLab(); const dialog = await recognizeCenter();
    for (const key of ["2", "ArrowDown", "Escape"]) {
      const event = new KeyboardEvent("keydown", { key, ...modifier, bubbles: true, cancelable: true });
      fireEvent(window, event);
      expect(event.defaultPrevented).toBe(false);
      expect(dialog).toHaveFocus();
      expect(dialog).toBeInTheDocument();
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    }
  });

  it("preserves digits typed into correction search", async () => {
    await renderLab(); const dialog = await recognizeCenter();
    const search = screen.getByRole("searchbox", { name: "Wrong card? Find it by name or passcode" });
    search.focus();
    const event = new KeyboardEvent("keydown", { key: "2", bubbles: true, cancelable: true });
    fireEvent(search, event);
    expect(event.defaultPrevented).toBe(false);
    expect(search).toHaveFocus(); expect(dialog).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});

describe("vision lab bitmap ownership", () => {
  it.each(["frozen", "detection"] as const)("closes a delayed %s clone after Stop without calling a disposed recognizer", async (stage) => {
    await renderLab(); await recognizeCenter();
    fireEvent.keyDown(window, { key: "Escape" });
    const pendingClone = deferred<ImageBitmap>();
    const delayed = bitmap(`delayed-${stage}`);
    const frozen = bitmap("frozen");
    if (stage === "detection") createBitmap.mockResolvedValueOnce(frozen);
    createBitmap.mockImplementationOnce(() => pendingClone.promise);
    fireEvent.click(screen.getByRole("button", { name: "Freeze & outline cards" }));
    await waitFor(() => expect(createBitmap).toHaveBeenCalledTimes(stage === "detection" ? 2 : 1));
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(state.dispose).toHaveBeenCalledTimes(1);
    await act(async () => { pendingClone.resolve(delayed); await pendingClone.promise; });
    await waitFor(() => expect(delayed.close).toHaveBeenCalledTimes(1));
    expect(state.detectCards).not.toHaveBeenCalled();
    expect(state.createRecognizer).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText("Detected card outlines")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Freeze & outline cards" })).toBeDisabled();
    expect(snapshots[1].close).toHaveBeenCalledTimes(1);
    if (stage === "detection") expect(frozen.close).toHaveBeenCalledTimes(1);
  });

  it("closes the detection clone, frozen frame, and snapshot if recognizer initialization fails", async () => {
    state.createRecognizer.mockImplementationOnce(() => { throw new Error("Model initialization failed"); });
    await renderLab();
    fireEvent.click(screen.getByRole("button", { name: "Freeze & outline cards" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Model initialization failed");
    expect(clones).toHaveLength(2);
    expect(clones[0].close).toHaveBeenCalledTimes(1);
    expect(clones[1].close).toHaveBeenCalledTimes(1);
    expect(snapshots[0].close).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:test-frozen");
    expect(state.detectCards).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Detected card outlines")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Freeze & outline cards" })).toBeEnabled();
  });
});

 it('records an opted-in search correction with its recognition evidence, and leaves default-off confirmations local',async()=>{
  const feedback={embedding:[1,0],gameId:'yugioh',modelId:'m',modelSha256:'a'.repeat(64),indexVersion:'v1',layoutKey:'l',space:'art-box' as const,deltaVersion:'v'};
  state.recognize.mockResolvedValue({...result,feedback});
  await renderLab();await recognizeCenter();
  fireEvent.click(screen.getAllByRole('button',{name:'Confirm match 1: Dark Magician'})[0]);
  expect(state.recordFeedback).not.toHaveBeenCalled();
  cleanup();
  fetcher.mockImplementation(async(url)=>Response.json(String(url).includes('remote-vision/feedback')?{enabled:true,askedAt:1,collectionEnabled:true}:{entries:cards}));
  render(<VisionLab/>);await act(async()=>undefined);await recognizeCenter();
  fireEvent.change(screen.getByRole('searchbox'),{target:{value:'Monster'}});
  fireEvent.click(screen.getByRole('button',{name:'Monster Reborn'}));
  expect(state.recordFeedback).toHaveBeenCalledWith(expect.objectContaining({feedback}),'83764718','search');
  await screen.findByText('Recognition sample saved.');
 });
it('shows the default-off consent prompt once under React StrictMode',async()=>{
  let asked=false;
  fetcher.mockImplementation(async(url,init)=>{
    if(!String(url).includes('/api/remote-vision/feedback'))return Response.json({entries:cards});
    if(init?.method==='PATCH'){const body=JSON.parse(init.body);if(body.asked){const prompted=!asked;asked=true;return Response.json({enabled:false,askedAt:1,collectionEnabled:true,prompted});}return Response.json({enabled:body.enabled,askedAt:1,collectionEnabled:true});}
    return Response.json({enabled:false,askedAt:asked?1:null,collectionEnabled:true});
  });
  render(<React.StrictMode><VisionLab/></React.StrictMode>);
  await screen.findByRole('button',{name:'No thanks'});
  expect(fetcher.mock.calls.filter(([,init])=>init?.method==='PATCH'&&JSON.parse(init.body).asked)).toHaveLength(1);
  fireEvent.click(screen.getByRole('button',{name:'No thanks'}));
  await waitFor(()=>expect(screen.queryByRole('button',{name:'No thanks'})).toBeNull());expect(state.recordFeedback).not.toHaveBeenCalled();
});


// Field watcher lifecycle shares this existing browser test file.
import { useFieldWatcher } from "../src/lib/remote/use-field-watcher";
import { setAutoPiles } from "../src/lib/remote/auto-piles";
import { FieldCalibrationControl } from "../src/components/remote/field-calibration";

describe('field calibration modal',()=>{
  it('prewarms during first-run grid adjustment and restores saved calibration for each seat and camera',async()=>{
    localStorage.clear();localStorage.setItem('dd-remote-tap-offer:v1:local','keep');
    const {createFieldCalibration,mapFieldZone}=await import('@yugidraft/vision'),create=vi.fn(async()=>null),video=document.createElement('video');Object.defineProperties(video,{videoWidth:{value:1280},videoHeight:{value:720}});
    const tilt=({x,y}:{x:number;y:number})=>({x:(.12+.78*x+.06*y)/(1+.12*x+.28*y),y:(.08+.06*x+.85*y)/(1+.12*x+.28*y)}),aspect=86/59,pitch=1.25,halfW=.136/(2*pitch),halfH=(1/3)*aspect/(2*(aspect+pitch-1));
    const {onMat}=await import('../../vision/src/field-zones'),projected=createFieldCalibration([{x:0,y:0},{x:1,y:0},{x:1,y:1},{x:0,y:1}].map(tilt)),roundtrip=onMat(tilt({x:.5,y:.78}),projected);expect(roundtrip.x).toBeCloseTo(.5,7);expect(roundtrip.y).toBeCloseTo(.78,7);
    const {createTwoCardCalibration,fieldMatPoint}=await import('@yugidraft/vision');
    const markers=[.228,.772].map((x,i)=>{const y=i?5/6:.5,quad=[{x:x-halfW,y:y-halfH},{x:x+halfW,y:y-halfH},{x:x+halfW,y:y+halfH},{x:x-halfW,y:y+halfH}].map(tilt);return {kind:i?'face-up':'face-down',confidence:.99,partial:false,quad:[...quad.slice(i?3:1),...quad.slice(0,i?3:1)]} as DetectedQuad;});
    const inferred=createTwoCardCalibration(markers,0);for(const point of [{x:.228,y:.5},{x:.5,y:.78},{x:.09,y:.28},{x:.91,y:.4}]){const actual=fieldMatPoint(point,inferred),expected=tilt(point);expect(actual.x).toBeCloseTo(expected.x,7);expect(actual.y).toBeCloseTo(expected.y,7);}expect(()=>createTwoCardCalibration([...markers,markers[0]])).toThrow(/two/i);expect(()=>createTwoCardCalibration(markers.map(card=>({...card,quad:[card.quad[0]]})))).toThrow(/corner|quad|card/i);
    const detect=vi.fn(async(frame:HTMLCanvasElement)=>{expect([frame.width,frame.height]).toEqual([1280,720]);return markers;});
    const capture=vi.spyOn(HTMLCanvasElement.prototype,'toDataURL').mockReturnValue('data:image/jpeg;base64,fixture');
    function Guided({seat='guided-seat',device='camera-a'}:{seat?:string;device?:string}){
      const watch=useFieldWatcher({overlay:'lab',owner:true,active:true,seatKey:seat,deviceKey:device,create,onEvent:()=>{}}),[open,setOpen]=React.useState(false);
      return <><button onClick={()=>setOpen(true)}>Recalibrate</button><output data-testid="saved-grid">{JSON.stringify(watch.calibration)}</output>{watch.calibrationNeeded||open?<FieldCalibrationControl video={video} initialCalibration={watch.calibration} detectCalibrationCards={detect} onSave={grid=>{watch.setCalibration(grid);setOpen(false);}} onCancel={()=>{if(!watch.calibration)watch.setEnabled(false);setOpen(false);}}/>:null}</>;
    }
    try{
      const view=render(<Guided/>),modal=await screen.findByRole('dialog',{name:'Calibrate field zones'});expect(create).toHaveBeenCalledOnce();expect(within(modal).getByText('Move the field grid over your mat')).toBeVisible();
      const surface=within(modal).getByTestId('field-move');vi.spyOn(surface,'getBoundingClientRect').mockReturnValue({left:0,top:0,width:800,height:450,right:800,bottom:450,x:0,y:0,toJSON:()=>({})});const gridPoints=()=>modal.querySelector('polygon[data-zone="M1"]')!.getAttribute('points');
      expect(within(modal).getByRole('button',{name:'Save calibration'})).toBeDisabled();fireEvent.click(within(modal).getByTestId('camera-my-view'));
      const before=gridPoints();fireEvent.keyDown(surface,{key:'ArrowRight'});expect(gridPoints()).not.toBe(before);
      fireEvent.click(within(modal).getByRole('button',{name:'Use cards in M1 and S5'}));await waitFor(()=>expect(detect).toHaveBeenCalledOnce());fireEvent.click(await within(modal).findAllByRole('button',{name:'This is the monster'}).then(buttons=>buttons[0]));await waitFor(()=>expect(within(modal).queryByRole('button',{name:'This is the monster'})).toBeNull());
      // Check zones: M1 and S5 are lit, the rows were in order (no swap question), and Shift moves the grid toward the player, back, and says so when it would leave the picture.
      expect(within(modal).getByTestId('calibration-check')).toBeVisible();expect(Array.from(modal.querySelectorAll('polygon[data-lit]')).map(n=>(n as SVGPolygonElement).dataset.zone).sort()).toEqual(['M1','S5']);expect(within(modal).queryByTestId('calibration-swap-ask')).toBeNull();
      const m1=gridPoints();fireEvent.click(within(modal).getByRole('button',{name:'Shift one row toward you'}));await waitFor(()=>expect(gridPoints()).not.toBe(m1));fireEvent.click(within(modal).getByRole('button',{name:'Shift one row away from you'}));await waitFor(()=>expect(gridPoints()!.replace(/\d+\.\d+/g,n=>Number(n).toFixed(2))).toBe(m1!.replace(/\d+\.\d+/g,n=>Number(n).toFixed(2))));fireEvent.click(within(modal).getByRole('button',{name:'Shift one row away from you'}));expect(await within(modal).findByText(/would leave the picture/)).toBeVisible();
      const polygons=Array.from(modal.querySelectorAll<SVGPolygonElement>('polygon[data-zone]'));expect(polygons.map(node=>node.dataset.zone)).toEqual(expect.arrayContaining(['FIELD','EXTRA','GY','BANISHED','DECK','EMZ1','EMZ2','M1','M2','M3','M4','M5','S1','S2','S3','S4','S5']));
      const gridHeight=Number(modal.querySelector<SVGPolygonElement>('polygon[data-zone]')!.ownerSVGElement!.getAttribute('viewBox')!.split(' ')[3]),centers=polygons.map(node=>({zone:node.dataset.zone,quad:node.getAttribute('points')!.trim().split(/\s+/).map(pair=>{const [x,y]=pair.split(',').map(Number);return {x:x/1000,y:y/gridHeight};})}));fireEvent.click(within(modal).getByRole('button',{name:'Save calibration'}));await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());await waitFor(()=>expect(create).toHaveBeenCalledTimes(2));
      const saved=JSON.parse(screen.getByTestId('saved-grid').textContent!),grid=createFieldCalibration(saved.corners,saved.orientation);saved.corners.forEach((point:{x:number;y:number},i:number)=>{expect(point.x).toBeCloseTo(inferred.corners[i].x,7);expect(point.y).toBeCloseTo(inferred.corners[i].y,7);});for(const cell of centers)expect(mapFieldZone({kind:'face-up',confidence:1,partial:false,quad:cell.quad},grid).zone).toBe(cell.zone);
      view.unmount();const again=render(<Guided/>);await waitFor(()=>expect(create).toHaveBeenCalledTimes(3));expect(screen.queryByRole('dialog')).toBeNull();fireEvent.click(screen.getByRole('button',{name:'Recalibrate'}));expect(screen.getByRole('dialog')).toBeVisible();fireEvent.click(screen.getByRole('button',{name:'Cancel calibration'}));
      again.rerender(<Guided device="camera-b"/>);await screen.findByRole('dialog');expect(create).toHaveBeenCalledTimes(4);again.rerender(<Guided device="camera-a"/>);await waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());again.rerender(<Guided seat="another-seat"/>);await screen.findByRole('dialog');
    }finally{capture.mockRestore();localStorage.clear();}
  });
  it('escapes feed containment, traps focus, closes with Escape and restores its opener',()=>{
    function CalibrationHarness(){
      const [open,setOpen]=React.useState(false);
      return <div data-testid="small-calibration-feed"><button type="button" onClick={()=>setOpen(true)}>Calibrate zones</button>{open?<FieldCalibrationControl video={null} onSave={()=>setOpen(false)} onCancel={()=>setOpen(false)}/>:null}</div>;
    }
    render(<CalibrationHarness/>);
    const opener=screen.getByRole('button',{name:'Calibrate zones'});opener.focus();fireEvent.click(opener);
    const modal=screen.getByRole('dialog',{name:'Calibrate field zones'});
    expect(screen.getByTestId('small-calibration-feed')).not.toContainElement(modal);
    expect(modal).toHaveAttribute('aria-modal','true');expect(modal).toHaveFocus();
    const stops=Array.from(modal.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),[tabindex="0"]')),first=stops[0],last=stops[stops.length-1];
    last.focus();fireEvent.keyDown(last,{key:'Tab'});expect(first).toHaveFocus();
    modal.focus();fireEvent.keyDown(modal,{key:'Tab',shiftKey:true});expect(last).toHaveFocus();
    fireEvent.keyDown(modal,{key:'Escape'});expect(screen.queryByRole('dialog')).toBeNull();expect(opener).toHaveFocus();
  });
});

describe('field watcher presentation',()=>{
  it('uses feed toolbar slots and shows one announced body prompt with a readable zone',async()=>{
    const {FieldWatcherUI}=await import('../src/components/remote/field-watcher-ui');
    const host=document.createElement('div');host.innerHTML='<span data-field-watcher-status-slot></span><div data-feed-toolbar><span data-field-watcher-controls></span></div>';document.body.append(host);
    const choose=vi.fn(),dismiss=vi.fn();
    const prompts=[{id:'first',zone:'M2',candidates:[{id:'46986414',label:'Dark Magician'}]},{id:'second',zone:'S4',candidates:[{id:'83764718',label:'Monster Reborn'}]},{id:'third',zone:'EMZ1',candidates:[]}];
    try{
      const ui=(enabled:boolean)=><FieldWatcherUI host={host} enabled={enabled} statusLabel={enabled?"Watching field":"Tap to identify"} prompts={enabled?prompts:[]} pending={false} onChoose={choose} onDismiss={dismiss}/>;
      const view=render(ui(true));
      expect(host.querySelector('[data-field-watcher-controls]')).toBeEmptyDOMElement();
      expect(screen.queryByText(/Set up playmat zones|Recalibrate/)).toBeNull();
      expect(host.querySelector('[data-field-watcher-status-slot]')).toContainElement(screen.getByTestId('field-watcher-status'));
      expect(screen.getAllByTestId('field-watcher-prompt')).toHaveLength(1);
      const prompt=screen.getByTestId('field-watcher-prompt');expect(host).not.toContainElement(prompt);
      expect(prompt).toHaveAccessibleDescription(/Main Monster Zone 2/);expect(within(prompt).getByText('+2 more')).toBeVisible();
      expect(screen.getByRole('status',{name:'Card detection updates'})).toHaveTextContent('New card needs a choice');
      expect(screen.queryByRole('button',{name:'Monster Reborn'})).toBeNull();
      fireEvent.click(within(prompt).getByRole('button',{name:'Dark Magician'}));expect(choose).toHaveBeenCalledWith('first','46986414');
      fireEvent.click(within(prompt).getByRole('button',{name:'Dismiss'}));expect(dismiss).toHaveBeenCalledWith('first');
      view.rerender(ui(false));expect(screen.queryByRole('button',{name:/playmat zones|calibrate/i})).toBeNull();
      // The top-right switch already shows the off state.
      const deck=document.createElement('div');deck.setAttribute('data-cd-watcher-status','');document.body.append(deck);
      host.querySelector('[data-field-watcher-status-slot]')!.remove();view.rerender(ui(false));
      expect(screen.queryByTestId('field-watcher-status')).toBeNull();
      view.unmount();deck.remove();
    }finally{host.remove();}
  });
  it('keeps prompt choices and dismissal disabled while an action is pending',async()=>{
    const {FieldWatcherUI}=await import('../src/components/remote/field-watcher-ui');
    const host=document.createElement('div');host.innerHTML='<span data-field-watcher-status-slot></span><div data-feed-toolbar><span data-field-watcher-controls></span></div>';document.body.append(host);
    try{
      render(<FieldWatcherUI host={host} enabled statusLabel="Watching field" prompts={[{id:'first',zone:'GY',candidates:[{id:'46986414',label:'Dark Magician'}]}]} pending onChoose={()=>{}} onDismiss={()=>{}}/>);
      expect(screen.queryByRole('button',{name:'Recalibrate'})).toBeNull();
      const prompt=screen.getByTestId('field-watcher-prompt');expect(prompt).toHaveAttribute('aria-busy','true');
      for(const button of within(prompt).getAllByRole('button'))expect(button).toBeDisabled();
    }finally{host.remove();}
  });
  it('keeps a measured bottom-edge prompt inside the viewport when its feed is only 96 pixels tall',async()=>{
    const {FieldWatcherUI}=await import('../src/components/remote/field-watcher-ui');
    vi.stubGlobal('innerWidth',640);vi.stubGlobal('innerHeight',400);
    const host=document.createElement('div');document.body.append(host);
    vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockImplementation(function(this:HTMLElement){
      const bounds=this.dataset.testid==='field-watcher-prompt'?{left:0,top:0,width:300,height:330}:{left:20,top:80,width:240,height:96};
      return {...bounds,x:bounds.left,y:bounds.top,right:bounds.left+bounds.width,bottom:bounds.top+bounds.height,toJSON:()=>({})};
    });
    try{
      render(<FieldWatcherUI host={host} enabled statusLabel="Watching field" prompts={[{id:'bottom',zone:'S5',quad:[{x:.8,y:.7},{x:.9,y:.7},{x:.9,y:.99},{x:.8,y:.99}],candidates:cards.map(card=>({id:card.cardId,label:card.name}))}]} pending={false} onChoose={()=>{}} onDismiss={()=>{}}/>);
      const prompt=screen.getByTestId('field-watcher-prompt'),top=Number.parseFloat(prompt.style.top),left=Number.parseFloat(prompt.style.left);
      expect(host).not.toContainElement(prompt);expect(top).toBeGreaterThanOrEqual(8);expect(top+330).toBeLessThanOrEqual(392);
      expect(left).toBeGreaterThanOrEqual(8);expect(left+300).toBeLessThanOrEqual(632);
      expect(within(prompt).getAllByRole('button')).toHaveLength(6);
    }finally{host.remove();}
  });
  it('places destination and Undo notices above the existing feed toolbar in the body layer',async()=>{
    const {FieldWatcherUI}=await import('../src/components/remote/field-watcher-ui');
    const host=document.createElement('div');host.innerHTML='<div data-feed-toolbar></div>';document.body.append(host);
    vi.spyOn(HTMLElement.prototype,'getBoundingClientRect').mockImplementation(function(this:HTMLElement){
      const bounds=this.dataset.testid==='departure-ui'?{left:0,top:0,width:300,height:72}:this.hasAttribute('data-feed-toolbar')?{left:20,top:300,width:400,height:26}:{left:20,top:60,width:400,height:280};
      return {...bounds,x:bounds.left,y:bounds.top,right:bounds.left+bounds.width,bottom:bounds.top+bounds.height,toJSON:()=>({})};
    });
    try{
      render(<FieldWatcherUI host={host} enabled statusLabel="Watching field" prompts={[]} pending={false} onChoose={()=>{}} onDismiss={()=>{}} noticeTestId="departure-ui" notice={<>Card left the field <button type="button">GY</button><button type="button">Undo</button></>}/>);
      const notice=screen.getByTestId('departure-ui');expect(host).not.toContainElement(notice);
      expect(Number.parseFloat(notice.style.top)+72).toBeLessThanOrEqual(292);
      expect(within(notice).getByRole('button',{name:'Undo'})).toBeEnabled();
    }finally{host.remove();}
  });
});
it('keeps Ask AI available when the large source crop is deferred in the worker',async()=>{
  state.recognize.mockResolvedValue({...result,aiCropJpeg:undefined,aiCropToken:'scoped-crop-1'});
  state.askAI.mockResolvedValue({name:null,match:null});await renderLab();await recognizeCenter();
  expect(screen.getByRole('button',{name:'Ask AI'})).toBeEnabled();
  fireEvent.click(screen.getByRole('button',{name:'Ask AI'}));
  await waitFor(()=>expect(state.askAI).toHaveBeenCalledWith(expect.objectContaining({aiCropToken:'scoped-crop-1'}),expect.any(Object)));
});
it('desktop outlined clicks read the exact held frame once without resampling or redetecting',async()=>{
  const {readCard,disposeRecognizer}=await import('../src/components/remote/ui/recognizer');
  const first=document.createElement('canvas'),second=document.createElement('canvas');first.width=second.width=640;first.height=second.height=480;
  try {
    await readCard(null,{x:.25,y:.5},{decklist:[],seen:[]},new AbortController().signal,quads[0],[first,second]);
    expect(createBitmap).toHaveBeenCalledTimes(1);expect(createBitmap).toHaveBeenCalledWith(first);
    expect(state.recognize).toHaveBeenCalledWith(expect.any(Array),expect.objectContaining({card:quads[0],maxFrames:1,deferAICrop:true}));
    expect(state.detectCards).not.toHaveBeenCalled();
  }finally{disposeRecognizer();}
});
import { HoloField } from "../src/components/remote/ui/holo-field";
import { cellsFor, foundationZone, hasExtraZones } from "../src/components/remote/ui/model";
it('renders two interactive EMZ above the main row only for Advanced and Domain',()=>{
  const twin=[{ref:'extra-right',zone:'extra-monster',slot:2,faceUp:false,position:'attack' as const}];
  const onRv=vi.fn(),onAttack=vi.fn();
  const props={seat:0,name:'Owner',twin,info:()=>undefined,rv:'m4' as const,onRv,picking:true,warnRefs:new Set<string>(),onActivate:vi.fn(),onAttack,onInspect:vi.fn()};
  const view=render(<HoloField {...props} extraZones={hasExtraZones("normal")}/>);
  expect(screen.getByRole('button',{name:/Extra Monster zone left: empty/i})).toBeVisible();
  const right=screen.getByRole('button',{name:/Extra Monster zone right: face-down/i});
  expect(right).toHaveAttribute('data-zone','e2');
  fireEvent.keyDown(screen.getByRole('button',{name:/Monster zone 4: empty/i}),{key:'ArrowUp'});
  expect(onRv).toHaveBeenCalledWith('e2');fireEvent.keyDown(right,{key:'a'});expect(onAttack).toHaveBeenCalledWith('e2',twin[0]);
  expect(cellsFor(twin, true).e2.card?.ref).toBe('extra-right');
  expect(foundationZone('e2')).toEqual({zone:'extra-monster',slot:2});
  for(const format of ['domain','genesys','genesys-domain'] as const) {
    view.rerender(<HoloField {...props} extraZones={hasExtraZones(format)}/>);
    expect(screen.queryAllByRole('button',{name:/Extra Monster zone/i})).toHaveLength(format==='domain'?2:0);
  }
});
it('automatic zone proposals draw defense cards in the existing main, spell and EMZ cells',async()=>{
  const {fieldPlacementProposals}=await import('../src/lib/remote/field-proposals');
  const {default:styles}=await import('../src/components/remote/ui/remote-ui.module.css');
  for(const [zone,key] of [['M4','m4'],['S3','s3'],['EMZ1','e1'],['EMZ2','e2']] as const) {
    const track={id:`auto-${zone}`,zone,position:'defense',faceDown:false} as import('@yugidraft/vision').FieldTrack;
    const placed=fieldPlacementProposals({track,seat:0,cardId:46986414,name:'Dark Magician'}).find(p=>p.type==='twin.place')!;
    const twin=[{...placed.card,zone:placed.zone,faceUp:true,position:'defense' as const}];
    expect(cellsFor(twin,true)[key].card?.ref).toBe(track.id);
    const view=render(<HoloField seat={0} name="Owner" twin={twin} extraZones info={()=>undefined} rv={key} onRv={()=>{}} picking={false} warnRefs={new Set()} onActivate={()=>{}} onAttack={()=>{}} onInspect={()=>{}}/>);
    const cell=view.getByTestId('field-0').querySelector(`[data-zone="${key}"]`)!;
    expect(cell).toHaveAttribute('aria-label',expect.stringContaining('Dark Magician'));
    expect(cell).toHaveClass(styles.def);
    view.unmount();
  }
});
it('the watcher starts only for the active camera owner with Auto-detect on',async()=>{
  localStorage.clear();localStorage.setItem('dd-field-watcher:v1:test-seat',JSON.stringify({calibration:{version:1,corners:[{x:0,y:0},{x:1,y:0},{x:1,y:1},{x:0,y:1}],orientation:{playerSide:'bottom',mirrored:false}}}));const create=vi.fn(async()=>null),onEvent=vi.fn();
  const hook=renderHook(({owner})=>useFieldWatcher({overlay:'lab',owner,active:true,playerId:101,seatKey:'test-seat',sourceKey:'camera',create,onEvent}),{initialProps:{owner:false}});
  expect(hook.result.current.enabled).toBe(true);
  expect(create).not.toHaveBeenCalled();
  hook.rerender({owner:true});await waitFor(()=>expect(create).toHaveBeenCalledOnce());
  act(()=>hook.result.current.setEnabled(false));
  hook.unmount();const again=renderHook(()=>useFieldWatcher({owner:true,active:true,playerId:101,seatKey:'test-seat',create,onEvent}));await act(async()=>undefined);
  expect(again.result.current.enabled).toBe(false);expect(create).toHaveBeenCalledOnce();again.unmount();localStorage.clear();
});
it('restores detection across tables and seats for the same player',async()=>{
  const {stateMode,ownDetectionMode}=await import('../src/lib/remote/tournament-detection');
  const options={owner:false,active:true,playerId:101,seatKey:'t-seat',create:vi.fn(async()=>null),onEvent:vi.fn()};
  const hook=renderHook(()=>useFieldWatcher(options));expect(hook.result.current.enabled).toBe(true);
  act(()=>hook.result.current.setEnabled(false));
  hook.unmount();
  const next=renderHook(()=>useFieldWatcher({...options,duelKey:'new-table',seatKey:'different-seat'}));
  expect(next.result.current.enabled).toBe(false);next.unmount();
  const other=renderHook(()=>useFieldWatcher({...options,playerId:102}));
  expect(other.result.current.enabled).toBe(true);other.unmount();
  expect([stateMode({detection:{0:{mode:'tap',at:1}}},0),stateMode({detection:{}},1),stateMode({},0)]).toEqual(['tap',undefined,undefined]);
  expect([ownDetectionMode({ownsSource:true,cameraOn:true,enabled:true}),ownDetectionMode({ownsSource:true,cameraOn:true,enabled:false}),ownDetectionMode({ownsSource:true,cameraOn:false,enabled:true}),ownDetectionMode({ownsSource:false,cameraOn:true,enabled:true})]).toEqual(['auto','tap','manual','manual']);localStorage.clear();
});
it('the watcher hook discards resource setup that resolves after unmount',async()=>{
  localStorage.clear();localStorage.setItem('dd-remote-tap-offer:v1:local','keep');localStorage.setItem('dd-field-watcher:v1:late-seat',JSON.stringify({calibration:{version:1,corners:[{x:0,y:0},{x:1,y:0},{x:1,y:1},{x:0,y:1}],orientation:{playerSide:'bottom',mirrored:false}}}));const ready=deferred<null>(),create=vi.fn(()=>ready.promise);
  const hook=renderHook(()=>useFieldWatcher({overlay:'lab',owner:true,active:true,seatKey:'late-seat',create,onEvent:vi.fn()}));await waitFor(()=>expect(create).toHaveBeenCalledOnce());
  hook.unmount();await act(async()=>{ready.resolve(null);await ready.promise;});localStorage.clear();
});

const noFieldBacks=vi.hoisted(()=>[] as never[]);
vi.mock('../src/components/remote/ui/video-hub',()=>({useVideoHub:()=>({devices:[],cameraId:'',setRescanHandler:()=>undefined,...state.feedHub}),useFieldBacks:()=>noFieldBacks,useTapSeat:()=>false}));
vi.mock('../src/components/remote/ui/recognizer',async importOriginal=>{
 const original=await importOriginal<typeof import('../src/components/remote/ui/recognizer')>();
 return {...original,attachOwnFeed:()=>{},detachOwnFeed:()=>{},detectCards:state.feedDetect,ownFeedFrames:vi.fn(async()=>[]),ownFieldResources:(...args:Parameters<typeof original.ownFieldResources>)=>state.fieldWatch?Promise.resolve({entries:state.fieldWatch.entries??cards,cpuBusy:()=>false}):original.ownFieldResources(...args)};
});
vi.mock('../src/lib/remote/use-field-watcher',async importOriginal=>{
 const original=await importOriginal<typeof import('../src/lib/remote/use-field-watcher')>(),react=await import('react');
 return {...original,useFieldWatcher:(options:Parameters<typeof original.useFieldWatcher>[0])=>{
  if(!state.fieldWatch)return original.useFieldWatcher(options);
  const fixture=state.fieldWatch;fixture.onEvent=options.onEvent;
  react.useEffect(()=>{void options.create().then(config=>{fixture.config=config;fixture.ready=true;});},[]);
  const zonesReady=fixture.zonesOn===undefined||fixture.zonesOn&&fixture.watch.placed;
  return {...fixture.watch,tracking:fixture.watch.enabled&&zonesReady,zonesReady,getTracks:()=>fixture.watch.snapshot.tracks};
 }};
});

it.each(['face-down restart','face-down restart needs flip','different-card restart','face-down moved restart','different-card moved restart','unbound same-spot swap','second copy with hidden first track','automatic second copy with hidden first track'])('round 2 NB1/NS2: resolves %s without duplicating or stealing a twin',async scenario=>{
 const {AutoFieldWatcher}=await import('../src/components/remote/field-watcher');
 const {createRoomMutationQueue}=await import('../src/lib/remote/room-mutations');
 const {ygoModule}=await import('@yugidraft/shared/remote');
 const faceDown=scenario.startsWith('face-down'),secondCopy=scenario.includes('second copy'),automatic=scenario.startsWith('automatic'),unbound=scenario.startsWith('unbound'),moved=scenario.includes('moved');
 const old={ref:'old-twin',zone:'monster',slot:2,faceUp:!faceDown||scenario==='face-down restart needs flip',cardId:46986414,name:'Dark Magician',position:'attack' as const};
 let room:any={guildId:'g',slug:'round2',mySeat:0,lastSeq:0,status:'active',seats:[{seat:0,userId:1}],events:[],state:ygoModule.initialState({seatCount:2})};room.state.seats[0].twin=[old];
 const track:any={id:faceDown?old.ref:'candidate',zone:secondCopy?'M3':'M2',card:quads[0],faceDown,position:'attack',state:automatic||faceDown?'identified':'prompt',...(automatic?{cardId:cards[0].cardId}:{}),visible:true,removed:false,firstSeen:0,seenAt:undefined as number|undefined,get lastSeen(){return this.seenAt??performance.now()-1;},set lastSeen(value:number){this.seenAt=value;}};
 const tracks=secondCopy||unbound?[{...track,id:old.ref,zone:'M2',state:'identified',visible:false,cardId:'46986414'},track]:[track];
 const confirm=vi.fn((id:string,cardId?:string,ref?:string)=>{const i=tracks.findIndex(t=>t.id===ref&&t.id!==id);if(i>=0)tracks.splice(i,1);Object.assign(track,{id:ref??id,cardId,state:'identified'});});
 const fixture:any={ready:false,watch:{enabled:true,setEnabled:vi.fn(),setCalibration:vi.fn(),snapshot:{status:'watching',tracks,metrics:{detectorMs:1,dutyPercent:1}},getTrack:(id:string)=>tracks.find(t=>t.id===id),confirm,forget:vi.fn(),isRemoved:()=>false,dismiss:vi.fn()}};state.fieldWatch=fixture;
 const source={local:true};state.feedHub={phones:[],cameraOn:true,sourceFor:()=>source,publishFieldTracks:vi.fn()};
 const post=vi.fn(async(proposal:any,key=`r2-${room.lastSeq+1}`)=>{
  const action={...proposal,idempotencyKey:key},seq=room.lastSeq+1;
  room={...room,lastSeq:seq,state:ygoModule.reduce(room.state,action),events:[...room.events,{id:key,seq,actorSeat:proposal.actorSeat,userId:null,at:0,action}]};return room;
 });
 const queue=createRoomMutationQueue(()=>room,post);
 const host=document.createElement('div');host.dataset.testid='feed-box-0';host.innerHTML='<span data-field-watcher-status-slot></span><div data-feed-toolbar><span data-field-watcher-controls></span></div>';document.body.append(host);
 try{
  render(<AutoFieldWatcher room={room} transaction={queue.transaction}/>);await waitFor(()=>expect(fixture.ready).toBe(true));
  const chosen=secondCopy?cards[0]:cards[1];
  if(faceDown&&moved)track.zone='M3';
  await act(async()=>fixture.onEvent({type:automatic||faceDown?'placed':'prompt',track:{...track},...(!secondCopy&&!unbound?{bindRef:old.ref}:{}),source:'auto',reason:unbound?'changed':'restart',...(!faceDown?{result:{...result,candidates:[{cardId:chosen.cardId,score:.99}]}}:{})}));
  if(moved)track.zone='M3';
  if(!automatic&&!faceDown)fireEvent.click(await screen.findByRole('button',{name:new RegExp(chosen.name)}));
  await waitFor(()=>expect(confirm).toHaveBeenCalledOnce());expect(screen.queryByTestId('field-watcher-prompt')).toBeNull();
  expect(room.state.seats[0].twin).toHaveLength(1);
  const target=room.state.seats[0].twin.find((c:any)=>c.ref===old.ref);
  expect(target.faceUp).toBe(!faceDown);if(!faceDown)expect(target.cardId).toBe(Number(chosen.cardId));
  expect(confirm).toHaveBeenCalledWith(faceDown?old.ref:'candidate',faceDown?undefined:chosen.cardId,old.ref,!automatic&&!faceDown);
  expect(post.mock.calls.map(([p])=>p.type)).toEqual([...(faceDown?(old.faceUp?['twin.flip']:[]):secondCopy?[]:['card.identified']),...((faceDown&&!old.faceUp)||moved||secondCopy?['twin.move']:[])]);
  if(moved)expect(target.slot).toBe(3);
  if(secondCopy)expect(target.slot).toBe(3);
 }finally{cleanup();host.remove();state.fieldWatch=null;}
});

vi.mock('next/navigation',()=>({useRouter:()=>({push:()=>{}})}));
vi.mock('swr',async importOriginal=>{
 const original=await importOriginal<typeof import('swr')>();
 return {...original,default:(...args:Parameters<typeof original.default>)=>state.roomHook??original.default(...args)};
});
it.each(['hung action','hung recovery','hung action and recovery'])('round 2 NS1: %s times out, shows an error and releases the shared queue',async scenario=>{
 const {useRemoteRoom}=await import('../src/components/remote/ui/use-remote-room');
 vi.useFakeTimers();
 const timeout=vi.spyOn(AbortSignal,'timeout').mockImplementation(ms=>{const controller=new AbortController();setTimeout(()=>controller.abort(new DOMException('The operation timed out','TimeoutError')),ms);return controller.signal;});
 const room:any={slug:'timeout-room',lastSeq:0,status:'active'},signals:AbortSignal[]=[];
 const mutate=vi.fn((update?:any)=>update?Promise.resolve(typeof update==='function'?update(room):update):new Promise(()=>{}));
 state.roomHook={data:room,mutate};
 fetcher.mockImplementation((url,init)=>{
  const action=String(url).endsWith('/actions');
  if(action&&JSON.parse(init.body).action.type==='phase.advance')return Promise.resolve(Response.json({...room,lastSeq:2}));
  if((action&&scenario!=='hung recovery')||(!action&&scenario!=='hung action'))return new Promise((_resolve,reject)=>{const signal=init?.signal;if(signal){signals.push(signal);signal.addEventListener('abort',()=>reject(signal.reason),{once:true});}});
  return Promise.resolve(action?Response.json({error:'Rejected action'},{status:409}):Response.json({...room,lastSeq:1}));
 });
 let done=false,first:any;const hook=renderHook(()=>useRemoteRoom(room.slug));
 try{
  await act(async()=>{void hook.result.current.action({type:'lp.change',actorSeat:0,seat:0,delta:-100,reason:'damage'}).then(value=>{done=true;first=value;});});
  expect(done).toBe(false);
  await act(async()=>{await vi.advanceTimersByTimeAsync(scenario==='hung recovery'?10001:45_000);});
  expect(done).toBe(true);expect(first).toBeNull();expect(hook.result.current.error).toMatch(/Could not reach|Rejected action/i);
  expect(signals.every(signal=>signal.aborted)).toBe(true);expect(timeout).toHaveBeenCalledWith(10000);expect(mutate.mock.calls.every(args=>args.length>0)).toBe(true);
  let next:any;await act(async()=>{next=await hook.result.current.action({type:'phase.advance',actorSeat:0});});expect(next.lastSeq).toBe(2);expect(hook.result.current.error).toBe('');
  expect(JSON.parse(fetcher.mock.calls.at(-1)![1].body).baseSeq).toBe(scenario==='hung action'?1:0);
 }finally{hook.unmount();state.roomHook=null;vi.useRealTimers();}
});
describe('remote room navigation',()=>{
  it.each(['action response','failed action refresh'])('does not reuse an old room sequence after a late %s',async phase=>{
    const {useRemoteRoom}=await import('../src/components/remote/ui/use-remote-room');
    const {ygoModule}=await import('@yugidraft/shared/remote');
    const room=(slug:string,lastSeq:number):RemoteRoom=>({
      slug,lastSeq,guildId:'test',gameId:'ygo',seatCount:2,status:'active',solo:true,createdBy:1,createdAt:1,
      startedAt:1,endedAt:null,lastEventAt:1,endReason:null,idleWarningAt:null,seats:[],mySeat:0,
      state:ygoModule.initialState({seatCount:2}),events:[],
    });
    const old=room('old',50),current=room('current',2),late=deferred<Response>(),posts:{path:string;baseSeq:number}[]=[];
    fetcher.mockImplementation(async(path:string,options?:RequestInit)=>{
      if(options?.method==='POST'){
        posts.push({path,baseSeq:JSON.parse(options.body as string).baseSeq});
        if(path==='/api/remote/old/actions')return phase==='action response'?late.promise:Response.json({error:'stale action'},{status:409});
        return Response.json({...current,lastSeq:3});
      }
      if(path==='/api/remote/old')return late.promise;
      throw new Error(`Unexpected request ${path}`);
    });
    const cache=new Map(),fallback={'remote:old':old,'remote:current':current};
    const wrapper=({children}:{children:React.ReactNode})=><SWRConfig value={{provider:()=>cache,fallback,revalidateOnMount:false,revalidateOnFocus:false,revalidateOnReconnect:false}}>{children}</SWRConfig>;
    const hook=renderHook(({slug})=>useRemoteRoom(slug),{initialProps:{slug:'old'},wrapper});
    const proposal={type:'phase.set',actorSeat:0,phase:'main1'} as const;
    let pending!:Promise<RemoteRoom|null>;
    act(()=>{pending=hook.result.current.action(proposal,'old-action');});
    await waitFor(()=>expect(posts).toEqual([{path:'/api/remote/old/actions',baseSeq:50}]));
    if(phase==='failed action refresh')await waitFor(()=>expect(fetcher.mock.calls.some(([path,options])=>path==='/api/remote/old'&&!options?.method)).toBe(true));
    hook.rerender({slug:'current'});
    expect(hook.result.current.room?.slug).toBe('current');
    await act(async()=>{late.resolve(Response.json({...old,lastSeq:51}));await pending;});
    await act(async()=>{await hook.result.current.action(proposal,'current-action');});
    expect(posts.at(-1)).toEqual({path:'/api/remote/current/actions',baseSeq:2});
    expect(hook.result.current.room?.slug).toBe('current');
    hook.unmount();
  });
});

async function typedWatcherFixture(entry:{cardId:string;passcode:number;name:string},zone:string,twins:any[]=[],type:'placed'|'prompt'|'moved'='placed',bindRef?:string,beforePost?:(proposal:any)=>Promise<void|false>,diagnosticsAllowed=false){
 const {AutoFieldWatcher}=await import('../src/components/remote/field-watcher'),{createRoomMutationQueue}=await import('../src/lib/remote/room-mutations'),{ygoModule}=await import('@yugidraft/shared/remote');
 const reviewingPile={current:null as 'graveyard'|'banished'|null};
 let room:any={guildId:'g',slug:'typed-zone',mySeat:0,lastSeq:0,status:'active',format:{id:'normal'},seats:[{seat:0,userId:1}],events:[],state:ygoModule.initialState({seatCount:2})};room.state.seats[0].twin=twins;
 const track:any={id:type==='moved'?twins[0].ref:'physical-typed',zone,card:quads[0],cardId:entry.cardId,faceDown:false,position:'attack',state:type==='prompt'?'prompt':'identified',visible:true,removed:false,firstSeen:0,seenAt:undefined as number|undefined,get lastSeen(){return this.seenAt??performance.now()-1;},set lastSeen(value:number){this.seenAt=value;}};
 const confirm=vi.fn((id:string,cardId?:string,ref?:string)=>Object.assign(track,{id:ref??id,cardId,state:'identified'}));
 const fixture:any={entries:[...cards,...zoneEntries,entry],ready:false,watch:{enabled:true,setEnabled:vi.fn(),setCalibration:vi.fn(),snapshot:{status:'watching',tracks:[track],metrics:{detectorMs:1,dutyPercent:1}},getTrack:(id:string)=>track.id===id?track:undefined,confirm,forget:vi.fn(),isRemoved:()=>false,dismiss:vi.fn()}};state.fieldWatch=fixture;
 let source={local:true};state.feedHub={phones:[],cameraOn:true,sourceFor:()=>source,publishFieldTracks:vi.fn()};
 const post=vi.fn(async(proposal:any,key=`typed-${room.lastSeq+1}`)=>{if(await beforePost?.(proposal)===false)return null;
  const fieldPlay=proposal.type==='twin.place'&&proposal.card.cardId===69299029?{spellTrapPlay:{field:true as const,activationLimit:'Treasures of the Kings'}}:undefined;
  const action={...proposal,idempotencyKey:key},seq=room.lastSeq+1;
  const next=ygoModule.reduce(room.state,action,fieldPlay);
  if(next===room.state)return room;
  room={...room,lastSeq:seq,state:next,events:[...room.events,{id:key,seq,actorSeat:proposal.actorSeat,userId:null,at:0,action}]};if(fixture.refreshAfterPosts)flushSync(()=>view.rerender(watcher()));return room;});
 fixture.watch.getSnapshot=()=>fixture.watch.snapshot;
 const queue=createRoomMutationQueue(()=>room,post),host=document.createElement('div');host.dataset.testid='feed-box-0';host.innerHTML='<span data-field-watcher-status-slot></span><div data-feed-toolbar><span data-field-watcher-controls></span></div>';document.body.append(host);
 const watcher=()=> <AutoFieldWatcher dock={fixture.dock} room={room} transaction={queue.transaction} diagnosticsAllowed={diagnosticsAllowed} reviewingPile={reviewingPile}/>;
 let view=render(watcher());await waitFor(()=>expect(fixture.ready).toBe(true));
 return {reviewingPile,addTrack(values:any){const added=Object.assign(Object.create(Object.getPrototypeOf(track),Object.getOwnPropertyDescriptors(track)),values),tracks=fixture.watch.snapshot.tracks;tracks.push(added);fixture.watch.getTrack=(id:string)=>tracks.find((t:any)=>t.id===id);confirm.mockImplementation((id:string,cardId?:string,ref?:string)=>Object.assign(tracks.find((t:any)=>t.id===id)??track,{id:ref??id,cardId,state:'identified'}));view.rerender(watcher());return added;},refreshAfterPosts(){fixture.refreshAfterPosts=true;},refresh(){view.rerender(watcher());},setTwins(twins:any[]){room={...room,lastSeq:room.lastSeq+1,state:{...room.state,seats:room.state.seats.map((seat:any,i:number)=>i===0?{...seat,twin:twins}:seat)}};view.rerender(watcher());},async restart(){view.unmount();fixture.ready=false;view=render(watcher());await waitFor(()=>expect(fixture.ready).toBe(true));},switchCamera(){source={local:true};view.rerender(watcher());},action:queue.action,known:()=>fixture.config.getKnownCards(),track,post,confirm,room:()=>room,async emit(event:any={}){await act(async()=>fixture.onEvent({type,track:{...track},source:'auto',...(bindRef?{bindRef}:{}),result:{...result,candidates:[{cardId:entry.cardId,score:.99}]},...event}));},dispose(){cleanup();host.remove();state.fieldWatch=null;}};
}

it('keeps uncertain held cards in order while History is hidden',async()=>{
 const fixture=await typedWatcherFixture(cards[0],'M2');
 const dock=document.createElement('div');dock.hidden=true;document.body.append(dock);
 try{
  state.fieldWatch.dock=dock;fixture.refresh();
  vi.useFakeTimers();
  for(const card of cards.slice(0,2))act(()=>state.fieldWatch.config.onHeldUnsure({id:card.cardId,lifted:true,candidates:[{cardId:card.cardId}]}));
  await act(()=>vi.advanceTimersByTimeAsync(15000));
  dock.hidden=false;
  expect(screen.getByTestId('held-pick-card')).toHaveTextContent(cards[0].name);
  fireEvent.click(screen.getByTestId('held-pick-none'));
  expect(screen.getByTestId('held-pick-card')).toHaveTextContent(cards[1].name);
  fireEvent.click(screen.getByTestId('held-pick-none'));
  expect(screen.queryByTestId('held-pick')).toBeNull();
 }finally{vi.useRealTimers();dock.remove();fixture.dispose();}
});

it('only offers a restored sync hold with saved zones and the overlay on',async()=>{
 const key='dd-remote-sync-hold:typed-zone:0';
 sessionStorage.setItem(key,'1');
 const fixture=await typedWatcherFixture(cards[0],'M2');
 try{
  for(const [zonesOn,placed] of [[true,false],[true,true],[false,true]]){
   state.fieldWatch.zonesOn=zonesOn;
   Object.assign(state.fieldWatch.watch,{placed,calibrationNeeded:!placed});
   fixture.refresh();
   const status=screen.getByTestId('field-watcher-status');
   if(zonesOn&&placed){
    expect(status).toHaveTextContent('sync board');
    expect(screen.getByRole('button',{name:'Sync board to camera'})).toBeEnabled();
   }else{
    expect(status).not.toHaveTextContent(/sync board/i);
    expect(status).not.toHaveAttribute('data-attention');
    expect(screen.queryByTestId('sync-board-hold')).toBeNull();
   }
  }
 }finally{sessionStorage.removeItem(key);fixture.dispose();}
});

async function chooseHand(fixture:Awaited<ReturnType<typeof typedWatcherFixture>>,ref:string){
 const calls=fixture.post.mock.calls.length;
 const button=screen.getByRole('button',{name:'Hand'});
 expect(button).toBeEnabled();
 expect(fixture.room().state.seats[0].twin.find((card:any)=>card.ref===ref)?.zone).not.toBe('hand');
 await act(async()=>{fireEvent.click(button);});
 expect(fixture.post).toHaveBeenCalledTimes(calls+1);
 expect(fixture.post).toHaveBeenLastCalledWith(expect.objectContaining({
  type:'twin.move',cardRef:ref,zone:'hand',cam:expect.objectContaining({by:'player'}),
 }),expect.anything());
 expect(fixture.room().state.seats[0].twin.find((card:any)=>card.ref===ref)?.zone).toBe('hand');
}

it.each([['GY','graveyard',false],['BANISHED','banished',true]] as const)(
  'removes an unread %s entry and forgets the physical track even when the camera reports it again', async (zone, destination, alias) => {
    const unknown = {ref: 'pile-unknown', zone: destination, faceUp: true, position: 'attack'};
    const survivor = {...unknown, ref: 'pile-known', cardId: cards[1].passcode, name: cards[1].name};
    const fixture = await typedWatcherFixture(cards[0], zone, [survivor, unknown], 'prompt', unknown.ref);
    const watch = state.fieldWatch.watch;
    try {
      state.fieldWatch.recordEvents = true;
      Object.assign(fixture.track, {id: alias ? 'physical-typed' : unknown.ref, cardId: undefined, restSince: 0});
      watch.getSnapshot = () => watch.snapshot;
      watch.forget.mockImplementation((id: string) => {
        watch.snapshot.tracks = watch.snapshot.tracks.filter((track: {id: string}) => track.id !== id);
        watch.getTrack = (id: string) => watch.snapshot.tracks.find((track: {id: string}) => track.id === id);
      });
      await fixture.emit({reason: 'uncertain', result: undefined});
      await act(async () => {
        await fixture.action({type: 'twin.remove', actorSeat: 0, seat: 0, cardRef: unknown.ref});
        fixture.refresh();
      });
      expect(fixture.room().state.seats[0].twin).toEqual([survivor]);
      expect(watch.forget).toHaveBeenCalledExactlyOnceWith(fixture.track.id);

      const firstSeen = performance.now() + 2500;
      watch.snapshot.pileTouchedAt = {[zone]: firstSeen};
      await fixture.emit({reason: 'uncertain', bindRef: undefined, result: undefined, track: {...fixture.track, firstSeen}});
      expect(fixture.post.mock.calls.map(([proposal]) => proposal.type)).toEqual(['twin.remove']);
      expect(fixture.room().state.seats[0].twin).toEqual([survivor]);
    } finally { fixture.dispose(); }
  }
);

it('names an unread Graveyard entry in place from the pile viewer', async () => {
  const {PileViewer} = await import('../src/components/remote/ui/pile-viewer');
  const unknown: TwinCard = {ref: 'pile-unknown', zone: 'graveyard', faceUp: true, position: 'attack'};
  const fixture = await typedWatcherFixture(cards[0], 'GY', [unknown], 'prompt', unknown.ref);
  try {
    vi.stubGlobal('matchMedia', () => ({matches: false, addEventListener() {}, removeEventListener() {}}));
    fetcher.mockImplementation(async () => Response.json({cards: [catalogFacts[0]]}));
    const props = {seat: 0, name: 'Player', mine: true, zone: 'graveyard' as const, onZone: vi.fn(), info: () => undefined,
      onClose: vi.fn(), onOpenCard: vi.fn(), onName: (card: TwinCard, cardId: number, name: string) => {
        void fixture.action({type: 'card.identified', actorSeat: 0, seat: 0, source: 'typed', cardRef: card.ref, cardId, name});
      }};
    const viewer = render(<PileViewer {...props} twin={fixture.room().state.seats[0].twin}/>);
    fireEvent.change(screen.getByRole('textbox', {name: 'Name this card'}), {target: {value: cards[0].name}});
    fireEvent.click(await screen.findByTestId('pile-name-pick'));
    const named = {...unknown, cardId: cards[0].passcode, name: cards[0].name};
    await waitFor(() => expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining(named)]));
    viewer.rerender(<PileViewer {...props} twin={fixture.room().state.seats[0].twin}/>);
    expect(screen.getByTestId('pile-card')).toHaveTextContent(named.name);
  } finally { fixture.dispose(); }
});

const physicalHintsKey='dd-field-physical:v1:g:typed-zone:0';
it.each([['GY','graveyard',false],['BANISHED','banished',true]] as const)(
  'removes an unread %s entry and forgets the physical track even when the camera reports it again', async (zone, destination, alias) => {
    const unknown = {ref: 'pile-unknown', zone: destination, faceUp: true, position: 'attack'};
    const survivor = {...unknown, ref: 'pile-known', cardId: cards[1].passcode, name: cards[1].name};
    const fixture = await typedWatcherFixture(cards[0], zone, [survivor, unknown], 'prompt', unknown.ref);
    const watch = state.fieldWatch.watch;
    try {
      Object.assign(fixture.track, {id: alias ? 'physical-typed' : unknown.ref, cardId: undefined, restSince: 0});
      watch.getSnapshot = () => watch.snapshot;
      watch.forget.mockImplementation((id: string) => {
        watch.snapshot.tracks = watch.snapshot.tracks.filter((track: {id: string}) => track.id !== id);
        watch.getTrack = (id: string) => watch.snapshot.tracks.find((track: {id: string}) => track.id === id);
      });
      await fixture.emit({reason: 'uncertain', result: undefined});
      await act(async () => {
        await fixture.action({type: 'twin.remove', actorSeat: 0, seat: 0, cardRef: unknown.ref});
        fixture.refresh();
      });
      expect(fixture.room().state.seats[0].twin).toEqual([survivor]);
      expect(watch.forget).toHaveBeenCalledExactlyOnceWith(fixture.track.id);

      const firstSeen = performance.now() + 2500;
      watch.snapshot.pileTouchedAt = {[zone]: firstSeen};
      await fixture.emit({reason: 'uncertain', bindRef: undefined, result: undefined, track: {...fixture.track, firstSeen}});
      expect(fixture.post.mock.calls.map(([proposal]) => proposal.type)).toEqual(['twin.remove']);
      expect(fixture.room().state.seats[0].twin).toEqual([survivor]);
    } finally { fixture.dispose(); }
  }
);

it.each(['Tap mode','field card with a stand-in','known hand card with a stand-in'] as const)('accepts a New card? pile notice with %s',async scenario=>{
 const card=cards[0],existing={ref:'from-field',zone:'monster',slot:3,cardId:card.passcode,name:card.name,faceUp:true,position:'attack'};
 const tap=scenario==='Tap mode',fromHand=scenario==='known hand card with a stand-in';
 const standIn={ref:'physical-typed',zone:'graveyard',faceUp:true,position:'attack'};
 const twins=fromHand?[standIn]:tap?[existing]:[existing,standIn];
 const fixture=await typedWatcherFixture(card,'GY',twins,'prompt');
 const watch=state.fieldWatch.watch;
 try {
  if(!tap){
   watch.getTrack=(id:string)=>watch.snapshot.tracks.find((track:FieldTrack)=>track.id===id);
   fixture.confirm.mockImplementation((id:string,cardId?:string,ref?:string)=>{
    watch.snapshot.tracks=watch.snapshot.tracks.map((track:FieldTrack)=>track.id===id?{...track,id:ref??id,cardId,state:'identified'}:track);
   });
  }
  if(fromHand){
   await act(async()=>{await fixture.action({type:'hand.reveal',actorSeat:0,cardId:card.passcode});fixture.refresh();});
   fixture.post.mockClear();
  }
  await fixture.emit({reason:'pile',result:{...result,tier:'low match',candidates:[{cardId:card.cardId,score:.62}]}});
  if(tap){
   watch.enabled=false;watch.getTrack=()=>undefined;watch.snapshot={...watch.snapshot,tracks:[]};
   await act(async()=>fixture.refresh());
  }
  const prompt=screen.getByTestId('field-watcher-prompt');
  expect(prompt).toHaveTextContent('New card?');
  expect(within(prompt).getByRole('button',{name:`Move Dark Magician from ${fromHand?'hand':'M3'}`})).toBeVisible();
  expect(within(prompt).getByRole('button',{name:'Remove a GY card…'})).toBeVisible();
  await act(async()=>{fireEvent.keyDown(prompt,{key:'Enter'});});
  expect(fixture.post.mock.calls.map(([proposal])=>proposal)).toEqual([
   expect.objectContaining(fromHand?{type:'twin.place',zone:'graveyard',card:expect.objectContaining({cardId:card.passcode})}:
    {type:'twin.move',cardRef:existing.ref,zone:'graveyard'}),
   ...(tap?[]:[expect.objectContaining({type:'twin.remove',cardRef:standIn.ref})]),
  ]);
  expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining({cardId:card.passcode,zone:'graveyard',...(!fromHand?{ref:existing.ref}:{})})]);
  if(!tap){
   const acceptedRef=fixture.room().state.seats[0].twin[0].ref;
   expect(watch.getTrack(acceptedRef)?.cardId).toBe(card.cardId);
   const [[,acceptedId],[,removedId]]=fixture.post.mock.calls;
   fixture.room().state.undo.at=Date.now();
   fixture.refresh();
   fireEvent.click(await screen.findByRole('button',{name:'Undo'}));
   await waitFor(()=>expect(fixture.room().state.seats[0].twin).toEqual(twins));
   expect(fixture.post.mock.calls.slice(2).map(([proposal])=>proposal)).toEqual([
    expect.objectContaining({type:'undo',targetActionId:removedId}),
    expect.objectContaining({type:'undo',targetActionId:acceptedId}),
   ]);
   expect(watch.getTrack(standIn.ref)).toMatchObject({zone:'GY',cardId:undefined});
   expect(watch.getTrack(acceptedRef)).toBeUndefined();
  }
 } finally { fixture.dispose(); }
});

it.each([['GY','graveyard'],['BANISHED','banished']] as const)('keeps all three %s entries when the stack is lifted and returned',async(zone,pile)=>{
 const members=cards.slice(0,3).map((card,i)=>({ref:`pile-${i}`,zone:pile,cardId:card.passcode,name:card.name,faceUp:true,position:'attack'}));
 const fixture=await typedWatcherFixture(cards[2],zone,members);
 let now=performance.now();
 vi.useFakeTimers();
 const clock=vi.spyOn(performance,'now').mockImplementation(()=>now);
 try{
  const watch=state.fieldWatch.watch;
  watch.getSnapshot=()=>watch.snapshot;
  const order=()=>fixture.room().state.seats[0].twin.filter((card:any)=>card.zone===pile).map((card:any)=>card.ref);
  Object.assign(fixture.track,{id:members[2].ref,removed:true,visible:false});
  Object.assign(watch.snapshot,{missingPiles:[zone],pileClearSince:{[zone]:now}});
  await act(async()=>fixture.refresh());
  await act(async()=>{now+=12_000;await vi.advanceTimersByTimeAsync(12_000);});
  expect(order()).toEqual(['pile-0','pile-1','pile-2']);

  Object.assign(watch.snapshot,{missingPiles:[],pileClearSince:{},pileTouchedAt:{[zone]:now}});
  await act(async()=>fixture.refresh());
  const unread=fixture.addTrack({id:'unread-return',state:'prompt',cardId:undefined,pileReturn:true,removed:false,visible:true,firstSeen:now,lastSeen:now,restSince:now});
  await fixture.emit({type:'prompt',reason:'pile',track:{...unread},result:undefined});
  expect(order()).toEqual(['pile-0','pile-1','pile-2']);
  expect(screen.getByTestId('field-watcher-prompt')).toHaveTextContent('New card?');
  Object.assign(unread,{removed:true,visible:false});
  const returned=fixture.addTrack({id:'returning-top',removed:false,visible:true,firstSeen:now,lastSeen:now,restSince:now});
  await fixture.emit({track:{...returned}});
  expect(order()).toEqual(['pile-0','pile-1','pile-2']);
  expect(fixture.confirm).toHaveBeenCalledWith('returning-top',cards[2].cardId,'pile-2',false);

  Object.assign(returned,{removed:true,visible:false});
  const lower=fixture.addTrack({id:'new-top',cardId:cards[0].cardId,pileReturn:true,removed:false,visible:true,firstSeen:now,lastSeen:now,restSince:now});
  await fixture.emit({track:{...lower},result:{...result,tier:'sure',candidates:[{cardId:cards[0].cardId,score:.99}]}});
  await act(async()=>{now+=12_000;await vi.advanceTimersByTimeAsync(12_000);});
  expect(order()).toEqual(['pile-1','pile-2','pile-0']);
  expect(fixture.post.mock.calls.map(([proposal])=>proposal.type)).toEqual(['pile.order']);
 }finally{fixture.dispose();clock.mockRestore();vi.useRealTimers();}
});

it.each([['M4','monster'],['BANISHED','banished']] as const)('a lower GY reveal preserves the top ref moving to %s',async(zone,destination)=>{
 const members=[cards[2],cards[1],cards[0]].map((card,i)=>({ref:`pile-${i}`,zone:'graveyard',cardId:card.passcode,name:card.name,faceUp:true,position:'attack'}));
 const fixture=await typedWatcherFixture(cards[0],zone,members);
 try{
  const now=performance.now(),watch=state.fieldWatch.watch;
  watch.getSnapshot=()=>watch.snapshot;
  Object.assign(fixture.track,{visible:false,firstSeen:now,lastSeen:now,restSince:now});
  const lower=fixture.addTrack({id:'revealed',zone:'GY',cardId:cards[1].cardId,visible:true});
  await fixture.emit({track:{...lower},result:{...result,tier:'sure',candidates:[{cardId:cards[1].cardId,score:.99}]}});
  expect(fixture.post).not.toHaveBeenCalled();
  fixture.track.visible=true;
  await fixture.emit();
  expect(fixture.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({type:'twin.move',cardRef:'pile-2',zone:destination,...(zone==='M4'?{slot:4}:{})}),expect.any(String));
  expect(fixture.room().state.seats[0].twin).toEqual([members[0],members[1],expect.objectContaining({ref:'pile-2',zone:destination})]);
 }finally{fixture.dispose();}
});

it.each(['reorder','bound reorder','clear','return'] as const)('moves the same non-top GY ref with recent %s evidence',async evidence=>{
 const members=cards.slice(0,3).map((card,i)=>({ref:`pile-${i}`,zone:'graveyard',cardId:card.passcode,name:card.name,faceUp:true,position:'attack'}));
 const fixture=await typedWatcherFixture(cards[1],'M4',members);
 try{
  const now=performance.now(),watch=state.fieldWatch.watch;
  watch.getSnapshot=()=>watch.snapshot;
  Object.assign(fixture.track,{firstSeen:now,lastSeen:now,restSince:now});
  if(evidence==='reorder'||evidence==='bound reorder'){
   await act(async()=>{await fixture.action({type:'pile.order',source:'auto',actorSeat:0,seat:0,zone:'graveyard',cardRefs:['pile-0','pile-2','pile-1']});});
   await act(async()=>{await fixture.action({type:'pile.order',source:'auto',actorSeat:0,seat:0,zone:'graveyard',cardRefs:['pile-0','pile-1','pile-2']});});
   fixture.room().events.at(-1).at=Date.now();
   fixture.addTrack({id:'pile-2',zone:'GY',cardId:cards[2].cardId});
   fixture.post.mockClear();
  }else if(evidence==='clear')watch.snapshot.pileClearSince={GY:now};
  else watch.snapshot.pileReturnedAt={GY:now};
  await act(async()=>fixture.refresh());
  await fixture.emit(evidence==='bound reorder'?{fromRef:'pile-1'}:{});
  expect(fixture.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({type:'twin.move',cardRef:'pile-1',zone:'monster',slot:4}),expect.any(String));
  expect(fixture.room().state.seats[0].twin).toHaveLength(3);
 }finally{fixture.dispose();}
});

it.each([['GY','graveyard','Graveyard','GY'],['BANISHED','banished','banished pile','Banish']] as const)(
 'offers Hand first after a lower %s reveal and disables its source pile',async(zone,pile,pileName,button)=>{
 const members=cards.slice(0,3).map((card,i)=>({ref:`pile-${i}`,zone:pile,cardId:card.passcode,name:card.name,faceUp:true,position:'attack'}));
 const fixture=await typedWatcherFixture(cards[1],zone,zone==='GY'?
   [...members,{ref:'unread-field-card',zone:'monster',slot:4,faceUp:true,position:'attack'}]:members);
 let now=performance.now();
 vi.useFakeTimers();
 const clock=vi.spyOn(performance,'now').mockImplementation(()=>now);
 try{
  const watch=state.fieldWatch.watch;
  watch.getSnapshot=()=>watch.snapshot;
  Object.assign(fixture.track,{firstSeen:now,lastSeen:now,restSince:now});
  const unread=zone==='GY'?fixture.addTrack({id:'unread-field-card',zone:'M4',cardId:undefined,state:'candidate'}):undefined;
  if(zone==='BANISHED')watch.snapshot.pileTouchedAt={BANISHED:now+600};
  await act(async()=>fixture.refresh());
  await fixture.emit({result:{...result,tier:'sure',candidates:[{cardId:cards[1].cardId,score:.99}]}});
  await act(async()=>{now+=1100;await vi.advanceTimersByTimeAsync(1100);});
  expect(screen.queryByTestId('field-departure-toast')).toBeNull();
  if(unread)unread.visible=false;
  await act(async()=>{now+=600;await vi.advanceTimersByTimeAsync(600);});
  expect(fixture.post).not.toHaveBeenCalled();
  const notice=screen.getByTestId('field-departure-toast');
  expect(notice).toHaveTextContent(`${cards[2].name} left the ${pileName} · choose destination`);
  expect(within(notice).getAllByRole('button')[0]).toHaveTextContent('Hand');
  expect(within(notice).getByRole('button',{name:button})).toBeDisabled();
  if(zone==='BANISHED')expect(within(notice).getByRole('button',{name:'Banish face-down'})).toBeDisabled();
  await act(async()=>{fireEvent.click(within(notice).getByRole('button',{name:'Hand'}));});
  expect(fixture.room().state.seats[0].twin).toContainEqual(expect.objectContaining({ref:'pile-2',zone:'hand'}));
 }finally{fixture.dispose();clock.mockRestore();vi.useRealTimers();}
});

it.each(['unread outline','recent pile touch'] as const)('waits for %s before prompting for a GY top moving to the field',async(evidence)=>{
 const members=[cards[1],cards[0]].map((card,i)=>({ref:`pile-${i}`,zone:'graveyard',cardId:card.passcode,name:card.name,faceUp:true,position:'attack'}));
 const fixture=await typedWatcherFixture(cards[1],'GY',members);
 let now=performance.now();
 vi.useFakeTimers();
 const clock=vi.spyOn(performance,'now').mockImplementation(()=>now);
 const advance=(ms:number)=>act(async()=>{now+=ms;await vi.advanceTimersByTimeAsync(ms);});
 try{
  const watch=state.fieldWatch.watch;
  watch.getSnapshot=()=>watch.snapshot;
  Object.assign(fixture.track,{firstSeen:now,lastSeen:now,restSince:now});
  const destination=fixture.addTrack({id:'destination',zone:'M4',state:'candidate',cardId:undefined,visible:evidence==='unread outline'});
  if(evidence==='recent pile touch')watch.snapshot.pileTouchedAt={GY:now+600};
  await fixture.emit({result:{...result,tier:'sure',candidates:[{cardId:cards[1].cardId,score:.99}]}});
  await advance(1100);
  expect(screen.queryByTestId('field-departure-toast')).toBeNull();

  Object.assign(destination,{state:'identified',cardId:cards[0].cardId,visible:true,lastSeen:now,restSince:now});
  await fixture.emit({track:{...destination},result:{...result,tier:'sure',candidates:[{cardId:cards[0].cardId,score:.99}]}});
  await advance(1000);
  expect(screen.queryByTestId('field-departure-toast')).toBeNull();
  expect(fixture.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({type:'twin.move',cardRef:'pile-1',zone:'monster',slot:4}),expect.any(String));
 }finally{fixture.dispose();clock.mockRestore();vi.useRealTimers();}
});

it.each(['Still here','Hand'])('keeps Undo with its placement and asks the next pile after %s',async answer=>{
 const members=cards.slice(1).map((card,i)=>({ref:`pile-${i}`,zone:i<2?'graveyard':'banished',cardId:card.passcode,name:card.name,faceUp:true,position:'attack'}));
 const fixture=await typedWatcherFixture(cards[1],'GY',members);
 const dock=document.createElement('div');document.body.append(dock);
 let now=performance.now();
 vi.useFakeTimers();
 const clock=vi.spyOn(performance,'now').mockImplementation(()=>now);
 const read=(track:typeof fixture.track)=>fixture.emit({track:{...track},result:{...result,tier:'sure',candidates:[{cardId:track.cardId,score:.99}]}});
 try{
  state.fieldWatch.dock=dock;fixture.refresh();
  Object.assign(fixture.track,{firstSeen:now,lastSeen:now,restSince:now});
  await read(fixture.track);
  const other=fixture.addTrack({id:'other',zone:'BANISHED',cardId:cards[3].cardId});
  await read(other);
  await act(async()=>{now+=1100;await vi.advanceTimersByTimeAsync(1100);});
  const first=screen.getByTestId('field-departure-toast');
  expect(first).toHaveTextContent(cards[2].name);
  await read(fixture.addTrack({id:'placement',zone:'M2',cardId:cards[0].cardId,firstSeen:now,lastSeen:now,restSince:now}));
  fixture.refresh();
  expect(within(first).queryByRole('button',{name:'Undo'})).toBeNull();
  const undo=within(dock).getByRole('button',{name:'Undo'});
  expect(undo.parentElement).toHaveTextContent(cards[0].name);
  await act(async()=>{fireEvent.click(undo);});
  expect(fixture.room().state.seats[0].twin).toEqual(members);
  expect(first).toHaveTextContent(cards[2].name);
  if(answer==='Hand')await act(async()=>{now+=11000;await vi.advanceTimersByTimeAsync(11000);});
  const unread=answer==='Hand'?fixture.addTrack({id:'unread',zone:'M4',cardId:undefined,state:'candidate',lastSeen:now}):undefined;
  if(unread)other.visible=false;
  await act(async()=>{fireEvent.click(within(first).getByRole('button',{name:answer}));});
  if(unread){
   unread.visible=false;
   await act(async()=>{now+=300;await vi.advanceTimersByTimeAsync(300);});
   expect(screen.queryByText(new RegExp(cards[4].name+' left the'))).toBeNull();
   other.visible=true;
   await act(async()=>{now+=300;await vi.advanceTimersByTimeAsync(300);});
  }
  const second=screen.getByTestId('field-departure-toast');
  expect(second).toHaveTextContent(cards[4].name);
  expect(within(second).queryByRole('button',{name:'Undo'})).toBeNull();
 }finally{dock.remove();fixture.dispose();clock.mockRestore();vi.useRealTimers();}
});

it('asks for every missing card top first, pauses destinations offline and clears questions when piles turn off',async()=>{
 const members=cards.slice(1).map((card,i)=>({ref:`pile-${i}`,zone:'graveyard',cardId:card.passcode,name:card.name,faceUp:true,position:'attack'}));
 const fixture=await typedWatcherFixture(cards[1],'GY',members);
 vi.useFakeTimers();
 try{
  Object.assign(fixture.track,{firstSeen:0,restSince:0});
  await fixture.emit({result:{...result,tier:'sure',candidates:[{cardId:cards[1].cardId,score:.99}]}});
  await act(()=>vi.advanceTimersByTimeAsync(1100));
  const question=()=>screen.getByTestId('field-departure-toast');
  expect(question()).toHaveTextContent(cards[4].name);
  state.feedHub.cameraOn=false;fixture.refresh();
  expect(within(question()).getByRole('button',{name:'Hand'})).toBeDisabled();
  state.feedHub.cameraOn=true;fixture.refresh();
  await act(async()=>{fireEvent.click(within(question()).getByRole('button',{name:'Hand'}));});
  expect(question()).toHaveTextContent(cards[3].name);
  expect(fixture.room().state.seats[0].twin).toContainEqual(expect.objectContaining({ref:'pile-3',zone:'hand'}));
  act(()=>setAutoPiles(false));
  await act(()=>vi.advanceTimersByTimeAsync(1500));
  expect(screen.queryByTestId('field-departure-toast')).toBeNull();
 }finally{fixture.dispose();vi.useRealTimers();}
});

it('rechecks the order above a reveal before asking and again when Hand runs',async()=>{
 const members=cards.slice(1,4).map((card,i)=>({ref:`pile-${i}`,zone:'graveyard',cardId:card.passcode,name:card.name,faceUp:true,position:'attack'}));
 const fixture=await typedWatcherFixture(cards[1],'GY',members);
 vi.useFakeTimers();
 try{
  fixture.track.restSince=0;
  await fixture.emit({result:{...result,tier:'sure',candidates:[{cardId:cards[1].cardId,score:.99}]}});
  fixture.setTwins([members[2],members[0],members[1]]);
  await act(()=>vi.advanceTimersByTimeAsync(1100));
  const question=screen.getByTestId('field-departure-toast');
  expect(question).toHaveTextContent(cards[2].name);
  // The transaction sees the new order before the view refreshes.
  await fixture.action({type:'pile.order',actorSeat:0,seat:0,zone:'graveyard',cardRefs:['pile-2','pile-1','pile-0']});
  await act(async()=>{fireEvent.click(within(question).getByRole('button',{name:'Hand'}));});
  expect(fixture.post).toHaveBeenCalledOnce();
  expect(screen.queryByTestId('field-departure-toast')).toBeNull();
 }finally{fixture.dispose();vi.useRealTimers();}
});

it('drops the previous card’s destinations when an automatic reorder replaces its notice',async()=>{
 const members=cards.slice(1).map((card,i)=>({ref:`pile-${i}`,zone:i<2?'graveyard':'banished',cardId:card.passcode,name:card.name,faceUp:true,position:'attack'}));
 const fixture=await typedWatcherFixture(cards[1],'GY',members);
 const dock=document.createElement('div');document.body.append(dock);
 vi.useFakeTimers();
 try{
  state.fieldWatch.dock=dock;fixture.refresh();
  Object.assign(fixture.track,{firstSeen:0,lastSeen:0,restSince:0});
  await fixture.emit({result:{...result,tier:'sure',candidates:[{cardId:cards[1].cardId,score:.99}]}});
  await act(()=>vi.advanceTimersByTimeAsync(1100));
  await act(async()=>{fireEvent.click(within(screen.getByTestId('field-departure-toast')).getByRole('button',{name:'Hand'}));});
  const lower=fixture.addTrack({id:'returned',zone:'BANISHED',cardId:cards[3].cardId,pileReturn:true,restSince:0});
  await fixture.emit({track:{...lower},result:{...result,tier:'sure',candidates:[{cardId:cards[3].cardId,score:.99}]}});
  fixture.refresh();
  expect(dock).toHaveTextContent(`${cards[3].name} on top of the banished pile`);
  expect(within(dock).queryByRole('button',{name:'Deck'})).toBeNull();
  expect(screen.queryByTestId('field-departure-toast')).toBeNull();
 }finally{dock.remove();fixture.dispose();vi.useRealTimers();}
});

it('keeps separate placement and pile reorder notices with their own Undo targets',async()=>{
 const members=cards.slice(1,3).map((card,i)=>({ref:`pile-${i}`,zone:'graveyard',cardId:card.passcode,name:card.name,faceUp:true,position:'attack'}));
 const fixture=await typedWatcherFixture(cards[0],'M2',members);
 const dock=document.createElement('div');document.body.append(dock);
 try{
  state.fieldWatch.dock=dock;fixture.refresh();
  await fixture.emit();fixture.refresh();
  const placed=fixture.room().state.undo.actionId;
  const lower=fixture.addTrack({id:'returned',zone:'GY',cardId:cards[1].cardId,pileReturn:true,restSince:0});
  await fixture.emit({track:{...lower},result:{...result,tier:'sure',candidates:[{cardId:cards[1].cardId,score:.99}]}});
  fixture.refresh();
  const buttons=within(dock).getAllByRole('button',{name:'Undo'});
  expect(buttons).toHaveLength(2);
  expect(buttons.filter(button=>button.parentElement?.textContent?.includes(cards[0].name))).toHaveLength(1);
  const undo=buttons.find(button=>button.parentElement?.textContent?.includes(cards[0].name))!;
  await act(async()=>{fireEvent.click(undo);});
  expect(fixture.post.mock.calls.at(-1)?.[0]).toMatchObject({type:'undo',targetActionId:placed});
 }finally{dock.remove();fixture.dispose();}
});

it('keeps a dismissed pile departure quiet across new sightings until the top returns',async()=>{
 const members=cards.slice(1,3).map((card,i)=>({ref:`pile-${i}`,zone:'graveyard',cardId:card.passcode,name:card.name,faceUp:true,position:'attack'}));
 const fixture=await typedWatcherFixture(cards[1],'GY',members);
 let now=performance.now();
 vi.useFakeTimers();
 const clock=vi.spyOn(performance,'now').mockImplementation(()=>now);
 const advance=(ms:number)=>act(async()=>{now+=ms;await vi.advanceTimersByTimeAsync(ms);});
 const read=(track:typeof fixture.track)=>fixture.emit({track:{...track},result:{...result,tier:'sure',candidates:[{cardId:track.cardId,score:.99}]}});
 const sighting=(id:string,cardId:string)=>({id,cardId,firstSeen:now,lastSeen:now,restSince:now,visible:true});
 try{
  const watch=state.fieldWatch.watch;
  watch.getSnapshot=()=>watch.snapshot;
  Object.assign(fixture.track,sighting('lower-first',cards[1].cardId));
  await act(async()=>fixture.refresh());
  await read(fixture.track);
  await advance(1100);
  expect(screen.getByTestId('field-departure-toast')).toBeInTheDocument();
  await advance(15000);
  const before=fixture.post.mock.calls.length;
  fireEvent.click(within(screen.getByTestId('field-departure-toast')).getByRole('button',{name:'Still here'}));
  expect(screen.queryByTestId('field-departure-toast')).toBeNull();
  expect(fixture.post).toHaveBeenCalledTimes(before);

  fixture.track.visible=false;
  const lower=fixture.addTrack(sighting('lower-again',cards[1].cardId));
  await read(lower);
  await advance(1100);
  expect(screen.queryByTestId('field-departure-toast')).toBeNull();

  lower.visible=false;
  const top=fixture.addTrack(sighting('top-returns',cards[2].cardId));
  await read(top);
  top.visible=false;
  await read(fixture.addTrack(sighting('lower-after-return',cards[1].cardId)));
  await advance(1100);
  expect(screen.getByTestId('field-departure-toast')).toBeInTheDocument();
 }finally{fixture.dispose();clock.mockRestore();vi.useRealTimers();}
});

it.each(['placed','moved'] as const)('sends a known card to the Extra Deck from a %s track',async(type)=>{
 const entry=zoneEntries[2];
 const card={ref:'known-extra',zone:'monster',slot:1,cardId:entry.passcode,name:entry.name,faceUp:true,position:'attack'};
 const fixture=await typedWatcherFixture(entry,'EXTRA',[card],type);
 try{
  await fixture.emit();
  expect(fixture.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({type:'twin.move',cardRef:card.ref,zone:'extra'}),expect.any(String));
  expect(fixture.room().state.seats[0].twin).toMatchObject([{ref:card.ref,zone:'extra'}]);
 }finally{fixture.dispose();}
});

it.each(['same sighting','fanned','new top'] as const)('honors a manual pile order according to the next %s',async scenario=>{
 const members=cards.slice(0,3).map((card,i)=>({ref:`pile-${i}`,zone:'graveyard',cardId:card.passcode,name:card.name,faceUp:true,position:'attack'}));
 const fixture=await typedWatcherFixture(cards[1],'GY',members);
 try{
  const watch=state.fieldWatch.watch,now=performance.now();
  watch.getSnapshot=()=>watch.snapshot;
  if(scenario==='fanned')watch.snapshot.fannedPiles=['GY'];
  await fixture.action({type:'pile.order',actorSeat:0,seat:0,zone:'graveyard',cardRefs:['pile-0','pile-1','pile-2']});
  fixture.room().events.at(-1).at=Date.now()-4500;
  fixture.post.mockClear();
  Object.assign(fixture.track,{pileReturn:true,firstSeen:scenario==='same sighting'?now-5000:now,restSince:now,lastSeen:now});
  await act(async()=>fixture.refresh());
  await fixture.emit({result:{...result,tier:'sure',candidates:[{cardId:cards[1].cardId,score:.99}]}});
  if(scenario==='new top')expect(fixture.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({type:'pile.order',cardRefs:['pile-0','pile-2','pile-1']}),expect.any(String));
  else expect(fixture.post).not.toHaveBeenCalled();
 }finally{fixture.dispose();}
});

it('moves only the GY top when its matching destination settles',async()=>{
 const members=cards.slice(0,3).map((card,i)=>({ref:`pile-${i}`,zone:'graveyard',cardId:card.passcode,name:card.name,faceUp:true,position:'attack'}));
 const fixture=await typedWatcherFixture(cards[0],'M4',[members[1],members[2],members[0]]);
 try{
  const now=performance.now(),watch=state.fieldWatch.watch;
  watch.getSnapshot=()=>watch.snapshot;
  Object.assign(fixture.track,{firstSeen:now,lastSeen:now,restSince:now});
  Object.assign(watch.snapshot,{missingPiles:['GY'],pileClearSince:{GY:now}});
  await act(async()=>fixture.refresh());
  await fixture.emit();
  expect(fixture.room().state.seats[0].twin).toEqual([members[1],members[2],expect.objectContaining({ref:'pile-0',zone:'monster',slot:4})]);
  expect(fixture.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({type:'twin.move',cardRef:'pile-0',zone:'monster'}),expect.any(String));
 }finally{fixture.dispose();}
});

it('forgets the camera track when a player removal hold releases',async()=>{
 const old={ref:'removed-by-player',zone:'monster',slot:1,cardId:46986414,faceUp:true,position:'attack'};
 const fixture=await typedWatcherFixture(cards[0],'M1',[old],'moved');
 const watch=state.fieldWatch.watch;
 const clock=vi.spyOn(performance,'now');
 try{
  const started=performance.now();
  Object.assign(fixture.track,{restSince:started-100});
  await fixture.emit({type:'reading'});
  await act(async()=>{await fixture.action({type:'twin.remove',actorSeat:0,seat:0,cardRef:old.ref});});
  Object.assign(fixture.track,{removed:true,visible:false});
  await fixture.emit({type:'removed'});
  expect(watch.forget).not.toHaveBeenCalled();
  clock.mockReturnValue(started+1600);
  await fixture.emit({type:'removed'});
  expect(watch.forget).toHaveBeenCalledExactlyOnceWith(old.ref,{suppress:false});
 }finally{clock.mockRestore();fixture.dispose();}
});

it.each(['move','replace'] as const)('holds a physical card on a controlled proxy zone until the player can %s',async resolution=>{
 const {judgeMove}=await import('../src/components/remote/ui/placement');
 const proxy={ref:'given',cardId:cards[0].passcode,name:cards[0].name,ownerSeat:1,zone:'monster',slot:4,faceUp:true,position:'attack'} as const;
 const message='This zone has Dark Magician (proxy). Move your card to a free zone.';
 const fixture=await typedWatcherFixture(cards[0],'M4',[proxy]);
 try{
  await fixture.emit();
  const prompt=await screen.findByTestId('proxy-clash');
  expect(prompt).toHaveTextContent(message);
  expect(fixture.post).not.toHaveBeenCalled();
  expect(judgeMove({card:{...proxy,ref:'paper',ownerSeat:undefined,slot:2},info:undefined,land:{zone:'monster',slot:4},twin:[proxy],extraZones:true})).toEqual({kind:'refuse',message:message.replace('Move your card to a free zone.','Drop your card in a free zone.')});
  expect(prompt).toHaveTextContent(/Free zones: .*M2/);
  expect(prompt).not.toHaveTextContent('M4');
  if(resolution==='move'){
   Object.assign(fixture.track,{zone:'M2',revision:1});
   await fixture.emit({type:'moved'});
  }else{
   fireEvent.click(within(prompt).getByRole('button',{name:'Remove proxy and place here'}));
   await waitFor(()=>expect(fixture.post).toHaveBeenCalledWith(expect.objectContaining({type:'twin.remove',cardRef:proxy.ref}),expect.anything()));
  }
  await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());
  expect(fixture.room().state.seats[0].twin).toEqual([
   ...(resolution==='move'?[proxy]:[]),expect.objectContaining({cardId:cards[0].passcode,zone:'monster',slot:resolution==='move'?2:4}),
  ]);
  fixture.refresh();
  expect(screen.queryByTestId('proxy-clash')).toBeNull();
 }finally{fixture.dispose();}
});

it.each(['moved','removed'] as const)('leaves a proxy marker out of Card notices until the track is %s',async change=>{
 const proxy={ref:'given',cardId:cards[0].passcode,name:cards[0].name,ownerSeat:1,zone:'monster',slot:4,faceUp:true,position:'attack'} as const;
 const fixture=await typedWatcherFixture(cards[0],'M4',[proxy,{...proxy,ref:'other-given',slot:3}]);
 try{
  await fixture.emit();
  fireEvent.click(within(await screen.findByTestId('proxy-clash')).getByRole('button',{name:'Leave it (marker)'}));
  Object.assign(fixture.track,{position:'defense',revision:1});
  await fixture.emit({type:'moved'});
  expect(screen.queryByTestId('proxy-clash')).toBeNull();
  expect(screen.getByTestId('field-watcher-status')).toHaveTextContent('Watching field');
  expect(fixture.post).not.toHaveBeenCalled();
  if(change==='removed'){
   Object.assign(fixture.track,{removed:true,visible:false});
   await fixture.emit({type:'removed'});
   Object.assign(fixture.track,{removed:false,visible:true});
  }else fixture.track.zone='M3';
  fixture.track.revision=2;
  await fixture.emit({type:change==='removed'?'placed':'moved'});
  expect(await screen.findByTestId('proxy-clash')).toBeInTheDocument();
 }finally{fixture.dispose();}
});

describe('a field update that did not save',()=>{
 it.each(['the card leaves','the write saves later'])('is silent during its retries, and its Retry banner goes away when %s',async ending=>{
  let fail=true;
  const fixture=await typedWatcherFixture(cards[0],'M2',[],'placed',undefined,async()=>{if(fail)return false;});
  try{
   vi.useFakeTimers({toFake:['setTimeout','clearTimeout','setInterval','clearInterval']});
   const advance=async(ms:number)=>{await act(async()=>{await vi.advanceTimersByTimeAsync(ms);});};
   await fixture.emit();await advance(500);
   expect(fixture.post).toHaveBeenCalled();
   expect(document.body.textContent).not.toMatch(/Could not save/);
   await advance(3000);
   expect(screen.getByRole('button',{name:'Retry field update'})).toBeInTheDocument();
   if(ending==='the card leaves')fixture.track.removed=true;
   else{fail=false;await fixture.emit();}
   await advance(2500);
   expect(screen.queryByRole('button',{name:'Retry field update'})).toBeNull();
   expect(document.body.textContent).not.toMatch(/Could not save/);
  }finally{vi.useRealTimers();fixture.dispose();}
 });
 it('tries again by itself with the same key when the connection is back',async()=>{
  const {noteOutage,noteReachable,OutageGaveUpError}=await import('../src/lib/remote/outage');
  let down=true;
  const fixture=await typedWatcherFixture(cards[0],'M2',[],'placed',undefined,async()=>{if(down)throw new OutageGaveUpError();});
  try{
   vi.useFakeTimers({toFake:['setTimeout','clearTimeout','setInterval','clearInterval','Date']});
   const advance=async(ms:number)=>{await act(async()=>{await vi.advanceTimersByTimeAsync(ms);});};
   noteOutage(new TypeError('Failed to fetch'));
   // The write waits about three minutes for the connection, then gives up.
   await fixture.emit();await advance(200_000);
   expect(screen.queryByRole('button',{name:'Retry field update'})).toBeNull();
   down=false;await act(async()=>{noteReachable();});await advance(100);
   const placed=fixture.post.mock.calls.filter(([proposal])=>proposal.type==='twin.place');
   expect(new Set(placed.map(call=>call[1])).size).toBe(1);
   expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining({cardId:cards[0].passcode,zone:'monster',slot:2})]);
  }finally{vi.useRealTimers();noteReachable();fixture.dispose();}
 });
});
it.each(['Undo','Retry field update'])('keeps %s available alongside an actionable proxy clash',async notice=>{
 const proxy={ref:'given',cardId:cards[0].passcode,name:cards[0].name,ownerSeat:1,zone:'monster',slot:4,faceUp:true,position:'attack'} as const;
 const fixture=await typedWatcherFixture(cards[0],'M2',[proxy],'placed',undefined,async()=>{if(notice==='Retry field update')return false;});
 try{
  await fixture.emit();
  if(notice==='Undo'){
   await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());
   fixture.room().state.undo.at=Date.now();
   fixture.refresh();
  }
  // The Retry banner comes after the silent retries.
  expect(await screen.findByRole('button',{name:notice},{timeout:4000})).toBeInTheDocument();
  const clashing=fixture.addTrack({id:'clashing',zone:'M4'});
  await fixture.emit({track:{...clashing}});
  expect(screen.getByRole('button',{name:notice})).toBeInTheDocument();
  const clash=screen.getByTestId('proxy-clash');
  expect(clash.parentElement).toHaveAttribute('data-notice-prompt',expect.stringContaining('Proxy'));
  expect(screen.getByTestId('field-watcher-status')).toHaveTextContent(notice==='Undo'?'1 card needs you':'2 cards need you');
  fireEvent.click(within(clash).getByRole('button',{name:'Leave it (marker)'}));
  expect(screen.queryByTestId('proxy-clash')).toBeNull();
  expect(screen.getByRole('button',{name:notice})).toBeEnabled();
 }finally{fixture.dispose();}
});

it.each([['GY','graveyard'],['BANISHED','banished']] as const)('records a card moved from a proxy zone into %s',async(zone,pile)=>{
 const proxy={ref:'given',cardId:cards[0].passcode,name:cards[0].name,ownerSeat:1,zone:'monster',slot:4,faceUp:true,position:'attack'} as const;
 const fixture=await typedWatcherFixture(cards[0],'M4',[proxy]);
 const realNow=performance.now.bind(performance),clock=vi.spyOn(performance,'now').mockImplementation(()=>realNow()+3000);
 try{
  fixture.track.firstSeen=performance.now();
  await fixture.emit();
  expect(await screen.findByTestId('proxy-clash')).toBeInTheDocument();
  const {watch}=state.fieldWatch;
  watch.getSnapshot=()=>({...watch.snapshot,pileTouchedAt:{[zone]:performance.now()}});
  fixture.refresh();
  Object.assign(fixture.track,{zone,revision:1});
  await fixture.emit({type:'moved'});
  await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());
  expect(fixture.room().state.seats[0].twin).toEqual([proxy,expect.objectContaining({zone:pile,cardId:cards[0].passcode})]);
  expect(screen.queryByTestId('proxy-clash')).toBeNull();
 }finally{clock.mockRestore();fixture.dispose();}
});

it.each([false,true])('flips a projected Trap in place even when the physical monster row is full: %s',async full=>{
 const old={ref:'projected-trap',zone:'spell-trap',slot:4,cardId:41420027,name:'Solemn Judgment',faceUp:true,position:'attack'};
 const others=full?Array.from({length:5},(_,i)=>({ref:`monster-${i}`,zone:'monster',slot:i+1,cardId:46986414,faceUp:true,position:'attack'})):[];
 sessionStorage.setItem(physicalHintsKey,JSON.stringify({[old.ref]:'M4'}));
 const fixture=await typedWatcherFixture(zoneEntries[0],'M4',[old,...others],'moved');
 try{
  Object.assign(fixture.track,{faceDown:true,cardId:undefined,revision:1});
  await fixture.emit({type:'flipped'});
  await waitFor(()=>expect(fixture.room().state.seats[0].twin[0]).toMatchObject({...old,faceUp:false}));
  expect(fixture.post.mock.calls.map(([proposal])=>proposal.type)).toEqual(['twin.flip']);
  Object.assign(fixture.track,{faceDown:false,cardId:'41420027',revision:2});
  await fixture.emit({type:'placed'});
  await waitFor(()=>expect(fixture.room().state.seats[0].twin[0]).toMatchObject(old));
  expect(fixture.room().state.seats[0].twin).toHaveLength(1+others.length);
  expect(fixture.post.mock.calls.some(([proposal])=>proposal.type==='twin.move'||proposal.type==='twin.place')).toBe(false);
 }finally{fixture.dispose();}
});
it('hides a known Set moved to a different mat cell that projects to the same slot',async()=>{
 const entry=cards[0];
 const known={ref:'known-set',zone:'monster',slot:2,cardId:entry.passcode,faceUp:false,position:'defense',publicIdentity:true,knownFaceDown:true};
 const fixture=await typedWatcherFixture(entry,'EMZ1',[known],'moved');
 try{
  Object.assign(fixture.track,{faceDown:true,cardId:undefined,revision:1});
  await fixture.emit();
  await waitFor(()=>expect(fixture.post).toHaveBeenCalledOnce());
  expect(fixture.post).toHaveBeenCalledWith(expect.objectContaining({type:'twin.move',cardRef:known.ref,zone:'monster',slot:2,faceUp:false,physicalZoneChanged:true}),expect.anything());
  expect(fixture.room().state.seats[0].twin[0]).not.toHaveProperty('publicIdentity');
  expect(fixture.room().state.seats[0].twin[0]).not.toHaveProperty('knownFaceDown');
 }finally{fixture.dispose();}
});
it('replaces a known Set on a sure read of a different card after Best match clears',async()=>{
 const entry=zoneEntries[0],old={ref:'known-set',zone:'spell-trap',slot:4,cardId:83764718,name:'Monster Reborn',faceUp:false,position:'attack'};
 const fixture=await typedWatcherFixture(entry,'S4',[old],'moved');
 try{
  Object.assign(fixture.track,{restSince:performance.now(),bestMatch:true});
  await fixture.emit({type:'placed'});
  expect(fixture.post).not.toHaveBeenCalled();

  fixture.track.bestMatch=undefined;
  await fixture.emit({type:'placed',result:{...result,tier:'sure',candidates:[{cardId:entry.cardId,score:.99}]}});
  expect(fixture.post).toHaveBeenCalledOnce();
  const placement=fixture.post.mock.calls[0][0];
  expect(placement).toMatchObject({type:'twin.place',zone:'spell-trap',vacatedRef:old.ref,card:{cardId:entry.passcode,slot:4,faceUp:true}});
  expect(placement.card.ref).not.toBe(old.ref);
  expect(fixture.room().state.seats[0].twin).toMatchObject([
   {ref:old.ref,zone:'departing',departedFrom:{zone:'spell-trap',slot:4}},
   {ref:placement.card.ref,zone:'spell-trap',slot:4},
  ]);
  await chooseHand(fixture,old.ref);
 }finally{fixture.dispose();}
});
it.each([
 ['graveyard',undefined],['hand',undefined],['deck',undefined],['extra',undefined],['banished',undefined],
 ['spell-trap',3],['spell-trap',undefined],
] as const)('camera absence preserves a separate %s copy at slot %s',async(zone,slot)=>{
 const timers:(()=>void)[]=[],interval=setInterval;
 const clock=vi.spyOn(Date,'now'),schedule=vi.spyOn(globalThis,'setInterval').mockImplementation((callback:any,delay?:number,...args:any[])=>{if(delay===500)timers.push(callback);return interval(callback,delay,...args);});
 const kept={ref:'visible-copy',zone:'spell-trap',slot:4,cardId:41420027,name:'Solemn Judgment',faceUp:true,position:'attack'};
 const other={...kept,ref:'separate-copy',zone,slot};
 const fixture=await typedWatcherFixture(zoneEntries[0],'M4',[kept,other],'moved');
 try{
  const at=Date.now();await act(async()=>{for(const tick of timers)tick();});clock.mockReturnValue(at+6500);await act(async()=>{for(const tick of timers)tick();});
  expect(fixture.post).not.toHaveBeenCalled();
  expect(fixture.room().state.seats[0].twin).toEqual([kept,other]);
 }finally{fixture.dispose();clock.mockRestore();schedule.mockRestore();}
});
it('board re-sync: one undoable fix per change, Undo is left alone, a failed write is quiet and tried again',async()=>{
 const timers:(()=>void)[]=[],interval=setInterval;
 const schedule=vi.spyOn(globalThis,'setInterval').mockImplementation((callback:any,delay?:number,...args:any[])=>{if(delay===4000||delay===8000)timers.push(callback);return interval(callback,delay,...args);});
 const solemn={ref:'solemn',zone:'spell-trap',slot:4,cardId:41420027,name:'Solemn Judgment',faceUp:true,position:'attack'};
 let fail=false;
 const fixture=await typedWatcherFixture(zoneEntries[0],'S2',[solemn],'moved',undefined,async()=>{if(fail)throw new Error('Physical field slot is occupied');});
 const resync=async()=>{await act(async()=>{for(const tick of timers)tick();});};
 const moves=()=>fixture.post.mock.calls.filter(([proposal])=>proposal.type==='twin.move');
 try{
  // The last full detector pass saw the card in S2; the board has it in S4.
  fixture.track.lastSeen=3000;
  state.fieldWatch.watch.getSnapshot=()=>({status:'watching',tracks:[{...fixture.track}],lastFullAt:fixture.track.lastSeen,metrics:{detectorMs:1,dutyPercent:1}});
  fixture.refresh();await resync();
  await waitFor(()=>expect(fixture.room().state.seats[0].twin[0]).toMatchObject({zone:'spell-trap',slot:2}));
  await waitFor(()=>expect(fixture.post.mock.calls.map(([proposal])=>proposal.type)).toEqual(['twin.move','log.note']));
  expect(moves()[0][0].cam.observedAt).toBe(Math.round(performance.timeOrigin+fixture.track.lastSeen));
  // The log note is no undo step: the newest undo entry is the fix itself.
  const newest=[...fixture.room().state.undoHistory].sort((a:any,b:any)=>b.order-a.order)[0];
  expect(newest.action).toMatchObject({type:'twin.move',cardRef:'solemn',slot:2});
  // The player undoes it, then plays on (the board changes). The camera still shows S2,
  // but re-sync leaves the card in S4.
  await act(async()=>{await fixture.post({type:'undo',actorSeat:0,targetActionId:newest.actionId});});fixture.refresh();
  await act(async()=>{await fixture.post({type:'twin.place',actorSeat:0,seat:0,zone:'monster',card:{ref:'other',slot:1,cardId:46986414,name:'Dark Magician',faceUp:true,position:'attack'}});});fixture.refresh();
  expect(fixture.room().state.seats[0].twin[0]).toMatchObject({zone:'spell-trap',slot:4});
  await resync();await resync();
  expect(moves()).toHaveLength(1);
  // A new physical change (S3) is the camera's again. A refused write shows no notice and no Retry banner ...
  fail=true;Object.assign(fixture.track,{zone:'S3',lastSeen:6000});fixture.refresh();await resync();
  await waitFor(()=>expect(moves()).toHaveLength(4));
  await act(async()=>{await new Promise(resolve=>setTimeout(resolve,400));});
  expect(document.body.textContent).not.toMatch(/Retry field update|occupied/);
  // ... and the next cycle tries it again.
  fail=false;await resync();
  await waitFor(()=>expect(fixture.room().state.seats[0].twin[0]).toMatchObject({zone:'spell-trap',slot:3}));
  const now=performance.now()+4000,clock=vi.spyOn(performance,'now').mockReturnValue(now);
  try{
   const back={id:'fw-hidden-set',zone:'S5',card:{...quads[0],kind:'face-down'},faceDown:true,cardId:undefined,visible:false,firstSeen:now-5000,lastSeen:now-2000,setEvidence:committedBack};
   fixture.addTrack(back);
   fixture.addTrack({...back,id:'fw-stale-set',zone:'M3',lastSeen:now-3001});
   const watch=state.fieldWatch.watch;
   watch.getSnapshot=()=>({...watch.snapshot,lastFullAt:now-100});
   fixture.refresh();
   await resync();
   expect(fixture.room().state.seats[0].twin.filter((c:any)=>!c.faceUp)).toEqual([expect.objectContaining({ref:back.id,zone:'spell-trap',slot:5})]);
   // A stale, invisible but committed track remains when a player moves its card to Hand.
   // It must not be re-placed after the recent-departure window expires.
   fixture.setTwins(fixture.room().state.seats[0].twin.map((c:any)=>c.ref===back.id?{...c,zone:'hand',slot:undefined,
     departedFrom:{zone:'spell-trap',slot:5,at:Date.now()-5000}}:c));
   const writes=fixture.post.mock.calls.length;
   await resync();
   expect(fixture.post.mock.calls).toHaveLength(writes);
   expect(fixture.room().state.seats[0].twin.find((c:any)=>c.ref===back.id).zone).toBe('hand');
  }finally{clock.mockRestore();}
 }finally{fixture.dispose();schedule.mockRestore();}
});
it('repairs an absent duplicate at the same precise physical field slot',async()=>{
 const timers:(()=>void)[]=[],interval=setInterval;
 const clock=vi.spyOn(Date,'now'),schedule=vi.spyOn(globalThis,'setInterval').mockImplementation((callback:any,delay?:number,...args:any[])=>{if(delay===500)timers.push(callback);return interval(callback,delay,...args);});
 const kept={ref:'visible-copy',zone:'spell-trap',slot:4,cardId:41420027,name:'Solemn Judgment',faceUp:true,position:'attack'};
 const fixture=await typedWatcherFixture(zoneEntries[0],'M4',[kept,{...kept,ref:'same-slot-ghost'}],'moved');
 try{
  const at=Date.now();await act(async()=>{for(const tick of timers)tick();});clock.mockReturnValue(at+6500);await act(async()=>{for(const tick of timers)tick();});
  expect(fixture.post).toHaveBeenCalledWith(expect.objectContaining({type:'twin.merge',keepRef:kept.ref,removeRef:'same-slot-ghost'}),expect.anything());
  expect(fixture.room().state.seats[0].twin).toEqual([kept]);
 }finally{fixture.dispose();clock.mockRestore();schedule.mockRestore();}
});
it('creates a third simultaneous physical copy with all three witnesses in copyProof',async()=>{
 const twins=[1,2].map(slot=>({ref:`copy-${slot}`,zone:'spell-trap',slot,cardId:41420027,name:'Solemn Judgment',faceUp:true,position:'attack'}));
 const fixture=await typedWatcherFixture(zoneEntries[0],'M4',twins,'placed',undefined,async proposal=>{proposal.at=Date.now();});
 try{
  fixture.track.lastSeen=performance.now();
  fixture.track.card={...fixture.track.card,quad:fixture.track.card.quad.map((point:any)=>({...point,x:point.x*.3}))};
  const witnesses=twins.map((card,index)=>({...fixture.track,id:card.ref,zone:`S${card.slot}`,card:{...fixture.track.card,quad:fixture.track.card.quad.map((point:any)=>({...point,x:point.x+(index+1)*.3}))}}));
  state.fieldWatch.watch.snapshot.tracks.push(...witnesses);
  state.fieldWatch.watch.getTrack=(id:string)=>state.fieldWatch.watch.snapshot.tracks.find((track:any)=>track.id===id);
  fixture.refresh();await fixture.emit();await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());
  expect(fixture.post.mock.calls[0][0]).toMatchObject({type:'twin.place',source:'auto',copyProof:{simultaneousQuads:3}});
  expect(fixture.room().state.seats[0].twin).toHaveLength(3);
 }finally{fixture.dispose();}
});
it.each([1,2])('timestamps a new camera copy behind server time with %s existing copies and a rounded HTTP Date',async count=>{
 const {remoteApi}=await import('../src/components/remote/ui/api');
 const at=Math.floor(Date.now()/1000)*1000+200,clock=vi.spyOn(Date,'now').mockReturnValue(at);
 fetcher.mockResolvedValueOnce(Response.json({}, {headers:{date:new Date(at).toUTCString()}}));
 await remoteApi('/copy-proof-clock');
 let fixture:Awaited<ReturnType<typeof typedWatcherFixture>>|undefined;
 try{
  const twins=Array.from({length:count},(_,i)=>({ref:`copy-${i+1}`,zone:'spell-trap',slot:i+1,cardId:41420027,name:'Solemn Judgment',faceUp:true,position:'attack'}));
  fixture=await typedWatcherFixture(zoneEntries[0],'M4',twins,'placed',undefined,async proposal=>{proposal.at=at;});
  fixture.track.lastSeen=performance.now();
  fixture.track.card={...fixture.track.card,quad:fixture.track.card.quad.map((point:any)=>({...point,x:point.x*.3}))};
  const track=fixture.track;
  state.fieldWatch.watch.snapshot.tracks.push(...twins.map((card,index)=>({...track,id:card.ref,zone:`S${card.slot}`,card:{...track.card,quad:track.card.quad.map((point:any)=>({...point,x:point.x+(index+1)*.3}))}})));
  state.fieldWatch.watch.getTrack=(id:string)=>state.fieldWatch.watch.snapshot.tracks.find((item:any)=>item.id===id);
  fixture.refresh();await fixture.emit();await waitFor(()=>expect(fixture!.confirm).toHaveBeenCalledOnce());
  const proof=fixture.post.mock.calls[0][0].copyProof;
  expect(proof.simultaneousQuads).toBe(count+1);expect(proof.at).toBeLessThanOrEqual(at);expect(proof.at).toBeGreaterThanOrEqual(at-5000);
  expect(fixture.room().state.seats[0].twin).toHaveLength(count+1);
 }finally{
  fixture?.dispose();clock.mockReturnValue(Math.floor(at/1000)*1000+999);
  fetcher.mockResolvedValueOnce(Response.json({}, {headers:{date:new Date(at).toUTCString()}}));
  await remoteApi('/copy-proof-clock-reset');clock.mockRestore();
 }
});
const physicalQuad=(row:'M'|'S'):DetectedQuad=>({kind:'face-up',confidence:.99,partial:false,quad:[{x:.588,y:row==='M'?.42:.72},{x:.668,y:row==='M'?.42:.72},{x:.668,y:row==='M'?.58:.88},{x:.588,y:row==='M'?.58:.88}]});
async function readRestart(known:()=>any[],outlines:DetectedQuad[],winner:(card:DetectedQuad)=>string){
 const {createFieldWatcher,yugioh}=await import('@yugidraft/vision');let at=0;
 const recognize=vi.fn(async(_frames:any,opts:any)=>({...result,tier:'sure' as const,candidates:[{cardId:winner(opts.card),score:.99}]}));
 const crop={width:120,height:176,data:new Uint8ClampedArray(120*176*4)};
 for(let py=0;py<crop.height;py++)for(let px=0;px<crop.width;px++){
  const x=px/crop.width,y=py/crop.height;
  const rgb=x<.06||x>.94||y<.04||y>.96?[25,25,25]:x>.12&&x<.88&&y>.18&&y<.70?[60+140*x,40+130*y,70+80*Math.sin(35*x)*Math.cos(30*y)]:x>.10&&x<.90&&y>.76&&y<.92?(y%.035<.012?[65,55,45]:[220,210,180]):[35,145,120];
  crop.data.set([...rgb,255],(py*crop.width+px)*4);
 }
 const reader=createFieldWatcher({profile:yugioh,recognizer:{detectCards:async()=>structuredClone(outlines),recognize},buffer:{sample:async()=>({at,frame:{width:200,height:200,data:new Uint8ClampedArray(160000)} as ImageData})},getKnownCards:known,getPriors:()=>({decklist:cards.map(c=>c.cardId)}),now:()=>at,hidden:()=>false,analyze:()=>({crop:()=>crop,motion:()=>0,sharpness:()=>20,appearance:()=>Array(12).fill(.2),halo:()=>Array(192).fill(.2)}),clone:async frame=>frame});
 const events:any[]=[];reader.subscribe(event=>events.push(event));try{for(let i=0;i<12;i++){at+=333;await reader.tick();}return {events,recognize};}finally{reader.dispose();}
}
describe('typed watcher zone projection',()=>{
 it('places a plain monster seen in S4 directly in M4 without asking',async()=>{
  const fixture=await typedWatcherFixture(cards[0],'S4');
  try{
   await fixture.emit();
   await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());
   expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining({zone:'monster',slot:4})]);
   expect(fixture.known()[0].zone).toBe('S4');
   expect(screen.queryByTestId('monster-in-st')).toBeNull();
  }finally{fixture.dispose();}
 });
 it.each([false,true])('requires confirmation of a Field Spell replacement unless the old cell was seen empty (empty: %s)',async empty=>{
  const old={ref:'confirmed-field',cardId:76375913,name:'Perfect Toon World',zone:'field',faceUp:true,position:'attack',identityConfirmed:{seat:0,zone:'field'}};
  const fixture=await typedWatcherFixture(zoneEntries[1],'FIELD',[old]);
  try{
   Object.assign(fixture.track,{id:old.ref,restSince:0});
   await fixture.emit();
   expect(fixture.post).not.toHaveBeenCalled();
   if(empty)state.fieldWatch.watch.snapshot.emptyProofAt={FIELD:performance.now()-100};
   await fixture.emit({result:{...result,tier:'sure',candidates:[{cardId:zoneEntries[1].cardId,score:.99}]}});
   if(!empty){
    await screen.findByText(/Different card here\?/);
    expect(fixture.room().state.seats[0].twin).toEqual([old]);
    await act(async()=>fireEvent.click(screen.getByRole('button',{name:'Replace'})));
   }
   await waitFor(()=>expect(fixture.room().state.seats[0].twin).toEqual([
    expect.objectContaining({ref:old.ref,cardId:old.cardId,zone:'graveyard'}),
    expect.objectContaining({cardId:zoneEntries[1].passcode,zone:'field'}),
   ]));
  }finally{fixture.dispose();}
 });
 it.each([
  ['Solemn Judgment in monster row',0,'M4','spell-trap',4],
  ['Field Spell in occupied Field Zone',1,'FIELD','field',undefined],
  ['Field Spell re-read on the previous Field Spell ref',1,'FIELD','field',undefined],
  ['Fusion monster in Extra Monster Zone',2,'EMZ1','extra-monster',1],
  ['Pendulum at left edge',3,'S1','spell-trap',1],
  ['Pendulum at right edge',3,'S5','spell-trap',5],
  ['Pendulum in middle Spell/Trap Zone (an exception card: kept, Check zone)',3,'S3','spell-trap',3],
  ['Extra Deck Pendulum in Extra Monster Zone',4,'EMZ2','extra-monster',2],
 ] as const)('places %s in its legal row',async(name,index,observed,zone,slot)=>{
  const field=index===1,previous={ref:'previous-field',cardId:76375913,zone:'field',faceUp:true,position:'attack'};
  const fixture=await typedWatcherFixture(zoneEntries[index],observed,field?[previous]:[]);
  if(field)fixture.track.restSince=0;
  if(name.includes('re-read'))Object.assign(fixture.track,{id:previous.ref,bestMatch:true});
  try{
   await fixture.emit(field?{result:{...result,tier:'sure',candidates:[{cardId:zoneEntries[index].cardId,score:.99}]}}:undefined);await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());
   expect(fixture.room().state.seats[0].twin).toEqual([
    ...(field?[{...previous,zone:'graveyard'}]:[]),expect.objectContaining({zone,...(slot?{slot}:{}),cardId:zoneEntries[index].passcode}),
   ]);
   expect(fixture.post).toHaveBeenCalledOnce();
   if(field){
    await act(async()=>{await fixture.action({type:'twin.move',actorSeat:0,seat:0,cardRef:fixture.track.id,zone:'graveyard'});});
    Object.assign(fixture.track,{id:'repeat-field',zone:'S3'});
    await fixture.emit();await screen.findByText('Treasures of the Kings: only 1 activation per turn');
    expect(fixture.post).toHaveBeenCalledTimes(2);
   }
  }finally{fixture.dispose();}
 });
 it.each([['EMZ1',2],['EMZ2',4]] as const)('corrects a main-deck monster at %s to its aligned main column',async(observed,slot)=>{
  const fixture=await typedWatcherFixture(cards[0],observed);try{await fixture.emit();await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());expect(fixture.room().state.seats[0].twin[0]).toMatchObject({zone:'monster',slot});}finally{fixture.dispose();}
 });
 it('waits for an already-started catalog prefetch before committing the legal row',async()=>{
  const {loadCards}=await import('../src/components/remote/ui/catalog'),ready=deferred<Response>();
  const entry={cardId:'900000103',passcode:900000103,frameClass:'Trap',name:'Prefetched trap fixture'};
  fetcher.mockImplementation(async(url,init)=>String(url).endsWith('/api/cards/resolve')?ready.promise:Response.json({entries:cards}));
  const prefetch=loadCards([entry.passcode]),fixture=await typedWatcherFixture(entry,'M4');
  try{await fixture.emit();expect(fixture.post).not.toHaveBeenCalled();await act(async()=>{ready.resolve(Response.json({cards:[{id:entry.passcode,name:entry.name,type:'Trap Card',frameType:'trap',effectText:''}]}));await prefetch;});await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());expect(fixture.room().state.seats[0].twin[0]).toMatchObject({zone:'spell-trap',slot:4});expect(fetcher).toHaveBeenCalledTimes(1);}finally{fixture.dispose();}
 });
 it('uses the latest physical column when a card moves during full-type loading',async()=>{
  const ready=deferred<Response>(),entry={cardId:'900000104',passcode:900000104,frameClass:'Trap',name:'Moving trap fixture'};
  fetcher.mockImplementation(async(url)=>String(url).endsWith('/api/cards/resolve')?ready.promise:Response.json({entries:cards}));
  const fixture=await typedWatcherFixture(entry,'M4');try{await fixture.emit();fixture.track.zone='M5';await act(async()=>{ready.resolve(Response.json({cards:[{id:entry.passcode,name:entry.name,type:'Trap Card',frameType:'trap',effectText:''}]}));await ready.promise;});await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());expect(fixture.room().state.seats[0].twin[0]).toMatchObject({zone:'spell-trap',slot:5});}finally{fixture.dispose();}
 });
 it.each(['new placement','bound identity correction'])('follows a physical move during %s HTTP with the same ref',async scenario=>{
  const ready=deferred<void>(),bound=scenario==='bound identity correction',initialType=bound?'card.identified':'twin.place';
  const old={ref:'bound-save-race',zone:'monster',slot:4,cardId:46986414,name:'Old identity',faceUp:true,position:'attack'};
  const fixture=await typedWatcherFixture(zoneEntries[0],'M4',bound?[old]:[],bound?'prompt':'placed',bound?old.ref:undefined,async proposal=>{if(proposal.type===initialType)await ready.promise;});
  try{
   await fixture.emit();if(bound){const button=await screen.findByRole('button',{name:/Solemn Judgment.*Spell\/Trap Zone 4/i});await waitFor(()=>expect(button).toBeEnabled());fireEvent.click(button);}
   await waitFor(()=>expect(fixture.post).toHaveBeenCalledOnce());const first=fixture.post.mock.calls[0][0];expect(first.type).toBe(initialType);if(!bound)expect(first).toMatchObject({zone:'spell-trap',card:{slot:4}});
   fixture.track.zone='M5';fixture.track.card={...fixture.track.card,quad:fixture.track.card.quad.map((point:any)=>({...point,x:point.x+.128}))};
   await act(async()=>{ready.resolve();await ready.promise;});await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());
   expect(fixture.post.mock.calls.map(([proposal])=>proposal.type)).toEqual([initialType,'twin.move']);
   expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining({ref:bound?old.ref:'physical-typed',zone:'spell-trap',slot:5,cardId:41420027})]);
   expect(JSON.parse(sessionStorage.getItem(physicalHintsKey)!)).toEqual({[bound?old.ref:'physical-typed']:'M5'});
  }finally{ready.resolve();fixture.dispose();}
 });
 it('chooses the nearest free Spell/Trap slot when the physical column is occupied',async()=>{
  const fixture=await typedWatcherFixture(zoneEntries[0],'M4',[{ref:'other',zone:'spell-trap',slot:4,cardId:55144522,faceUp:true,position:'attack'}]);
  try{await fixture.emit();await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());expect(fixture.room().state.seats[0].twin.find((card:any)=>card.ref==='physical-typed')).toMatchObject({zone:'spell-trap',slot:3});}finally{fixture.dispose();}
 });
 it('annotates a prompt with its legal destination and applies that same projection',async()=>{
  const fixture=await typedWatcherFixture(zoneEntries[0],'M4',[],'prompt');try{await fixture.emit();const button=await screen.findByRole('button',{name:/Solemn Judgment.*Spell\/Trap Zone 4/i});await waitFor(()=>expect(button).toBeEnabled());fireEvent.click(button);await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());expect(fixture.room().state.seats[0].twin[0]).toMatchObject({zone:'spell-trap',slot:4});}finally{fixture.dispose();}
 });
 it.each(['candidate revalidation','new revision'])('hides stale choice UI during %s',async scenario=>{
  const fixture=await typedWatcherFixture(zoneEntries[0],'M4',[],'prompt');try{await fixture.emit();await screen.findByTestId('field-watcher-prompt');if(scenario==='candidate revalidation')Object.assign(fixture.track,{state:'candidate',visible:false});else fixture.track.revision=1;fixture.refresh();expect(screen.queryByTestId('field-watcher-prompt')).toBeNull();expect(fixture.post).not.toHaveBeenCalled();}finally{fixture.dispose();}
 });
 it('disables a prompt choice when its legal row has no free slot',async()=>{
  const occupied=Array.from({length:5},(_,i)=>({ref:`s${i}`,zone:'spell-trap',slot:i+1,cardId:55144522,faceUp:true,position:'attack'}));
  const fixture=await typedWatcherFixture(zoneEntries[0],'M4',occupied,'prompt');try{await fixture.emit();const button=await screen.findByRole('button',{name:/Solemn Judgment/i});await waitFor(()=>expect(button).toBeDisabled());expect(fixture.post).not.toHaveBeenCalled();}finally{fixture.dispose();}
 });
 it('abstains when the full type is unavailable instead of using an index-frame guess',async()=>{
  // The lookup takes a real 20 ms and ends empty: after it failed, a new emit abstains (it must not look "still loading" again and place at the camera row).
  const {loadCards}=await import('../src/components/remote/ui/catalog');
  fetcher.mockImplementation(async(url)=>String(url).endsWith('/api/cards/resolve')?new Promise<Response>(resolve=>setTimeout(()=>resolve(Response.json({cards:[]})),20)):Response.json({entries:cards}));
  const fixture=await typedWatcherFixture(zoneEntries[5],'M4');await loadCards([zoneEntries[5].passcode]);try{await fixture.emit();await screen.findByText(/Card type is unknown/);expect(fixture.post).not.toHaveBeenCalled();expect(fixture.confirm).not.toHaveBeenCalled();}finally{fixture.dispose();}
 });
 it('places a Main Deck monster in its own row while its facts are still loading, without abstaining',async()=>{
  const pending=deferred<Response>(),entry={cardId:'900000105',passcode:900000105,frameClass:'Normal',name:'Slow facts monster fixture'};
  fetcher.mockImplementation(async(url)=>String(url).endsWith('/api/cards/resolve')?pending.promise:Response.json({entries:cards}));
  const fixture=await typedWatcherFixture(entry,'M2');
  try{await fixture.emit();await waitFor(()=>expect(fixture.post).toHaveBeenCalledOnce());expect(fixture.post.mock.calls[0][0]).toMatchObject({type:'twin.place',zone:'monster',card:{slot:2}});expect(screen.queryByText(/Card type is unknown/)).toBeNull();await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());}finally{pending.resolve(Response.json({cards:[]}));fixture.dispose();}
 });
 it('keeps a manual move bound until the physical card changes column',async()=>{
  const {announceManualMove}=await import('../src/lib/remote/manual-moves');
  const fixture=await typedWatcherFixture(zoneEntries[0],'M4');
  try{
   await fixture.emit();await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());
   const card=fixture.room().state.seats[0].twin[0];
   fixture.setTwins([{...card,zone:'spell-trap',slot:3}]);
   act(()=>announceManualMove({slug:'typed-zone',seat:0,ref:card.ref}));
   await fixture.emit({type:'moved'});expect(fixture.post).toHaveBeenCalledOnce();
   expect(fixture.room().state.seats[0].twin[0]).toMatchObject({ref:card.ref,zone:'spell-trap',slot:3});
   fixture.track.zone='M5';await fixture.emit({type:'moved'});
   await waitFor(()=>expect(fixture.post).toHaveBeenCalledTimes(2));
   expect(fixture.room().state.seats[0].twin[0]).toMatchObject({ref:card.ref,zone:'spell-trap',slot:5});
  }finally{fixture.dispose();}
 });
 it('corrects a live move while keeping the bound ref independent of its physical row',async()=>{
  const old={ref:'bound-spell',zone:'spell-trap',slot:4,cardId:41420027,name:'Solemn Judgment',faceUp:true,position:'attack'};
  const fixture=await typedWatcherFixture(zoneEntries[0],'M5',[old],'moved');try{await fixture.emit();await waitFor(()=>expect(fixture.post).toHaveBeenCalledOnce());expect(fixture.post).toHaveBeenCalledWith(expect.objectContaining({type:'twin.move',cardRef:old.ref,zone:'spell-trap',slot:5}),expect.anything());expect(fixture.room().state.seats[0].twin).toHaveLength(1);}finally{fixture.dispose();}
 });
 it('resolves an old illegal same-spot twin before projecting the corrected destination',async()=>{
  const old={ref:'reserved-spell',zone:'monster',slot:4,cardId:46986414,name:'Old mistaken identity',faceUp:true,position:'attack'};
  const fixture=await typedWatcherFixture(zoneEntries[0],'M4',[old],'prompt',old.ref);try{await fixture.emit();fireEvent.click(await screen.findByRole('button',{name:/Solemn Judgment/i}));await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());expect(fixture.room().state.seats[0].twin).toHaveLength(1);expect(fixture.room().state.seats[0].twin[0]).toMatchObject({ref:old.ref,cardId:41420027,zone:'spell-trap',slot:4});expect(fixture.post.mock.calls.some(([proposal])=>proposal.type==='twin.place')).toBe(false);}finally{fixture.dispose();}
 });
 it('retains the owner twin identity at a projected physical spot after camera restart',async()=>{
  const fixture=await typedWatcherFixture(zoneEntries[0],'M4');try{
   await fixture.emit();await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());fixture.switchCamera();await fixture.restart();
   expect(JSON.parse(sessionStorage.getItem(physicalHintsKey)!)).toEqual({'physical-typed':'M4'});
   expect(fixture.known()).toEqual([expect.objectContaining({id:'physical-typed',zone:'M4',cardId:'41420027'})]);expect(fixture.known()[0]).not.toHaveProperty('card');
   const restarted=await readRestart(fixture.known,[physicalQuad('M')],()=>'41420027');
   expect(restarted.events.some(event=>event.type==='prompt'||event.type==='placed')).toBe(false);expect(restarted.recognize).toHaveBeenCalledOnce();
   expect(restarted.events.find(event=>event.type==='moved')?.track).toMatchObject({id:'physical-typed',cardId:'41420027'});
   expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining({ref:'physical-typed',cardId:41420027,zone:'spell-trap',slot:4})]);
  }finally{fixture.dispose();}
 });
 it('does not shift a physical S4 card to another slot when a projected M4 card holds Spell/Trap Zone 4',async()=>{
  const fixture=await typedWatcherFixture(zoneEntries[0],'M4');try{
   await fixture.emit();await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());const second=fixture.addTrack({id:'physical-s4',zone:'S4',cardId:cards[2].cardId,state:'identified'});await fixture.emit({track:{...second}});
   await screen.findByText(/Spell\/Trap Zone 4 is occupied/);expect(fixture.confirm).toHaveBeenCalledOnce();
   expect(fixture.room().state.seats[0].twin.map((card:any)=>[card.ref,card.slot])).toEqual([['physical-typed',4]]);
  }finally{fixture.dispose();}
 });
 it('does not steal a projected M4 reference for an unrelated physical S4 prompt',async()=>{
  const fixture=await typedWatcherFixture(zoneEntries[0],'M4');try{
   await fixture.emit();await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());const second=fixture.addTrack({id:'new-s4',zone:'S4',cardId:undefined,state:'prompt'});await fixture.emit({type:'prompt',track:{...second},result:{...result,candidates:[{cardId:cards[2].cardId,score:.99}]}});
   expect(await screen.findByRole('button',{name:/Monster Reborn.*Spell\/Trap Zone 4 is occupied/i})).toBeDisabled();
   expect(fixture.post).toHaveBeenCalledOnce();expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining({ref:'physical-typed',cardId:41420027,slot:4})]);
  }finally{fixture.dispose();}
 });
 it('keeps a prompt choice through the wait for a stale occupant to leave',async()=>{
  const fixture=await typedWatcherFixture(zoneEntries[0],'M4');try{
   await fixture.emit();await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());Object.assign(fixture.track,{id:'new-s4',zone:'S4',cardId:undefined,state:'prompt'});await fixture.emit({type:'prompt',result:{...result,candidates:[{cardId:cards[2].cardId,score:.99},{cardId:cards[3].cardId,score:.98}]}});
   fireEvent.click(await screen.findByRole('button',{name:/Monster Reborn/i}));await waitFor(()=>expect(screen.getByRole('button',{name:/Pot of Greed/i})).toBeEnabled());fireEvent.click(screen.getByRole('button',{name:/Pot of Greed/i}));
   expect(fixture.post).toHaveBeenCalledOnce();
   await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledTimes(2),{timeout:4000});
   expect(fixture.post.mock.calls[1][0]).toMatchObject({type:'twin.place',vacatedRef:'physical-typed',card:{cardId:55144522,slot:4}});
   expect(fixture.room().state.seats[0].twin.find((card:TwinCard)=>card.ref==='physical-typed')?.zone).toBe('departing');
   await chooseHand(fixture,'physical-typed');
   expect(fixture.post.mock.calls.map(([proposal])=>proposal.type)).toEqual(['twin.place','twin.place','twin.move']);
   expect(fixture.room().state.seats[0].twin).toEqual(expect.arrayContaining([expect.objectContaining({ref:'physical-typed',zone:'hand'}),expect.objectContaining({ref:'new-s4',cardId:55144522,zone:'spell-trap',slot:4})]));
  }finally{fixture.dispose();}
 });
 it.each(['prompt','automatic'] as const)('reuses an unread restart reservation without simultaneous second-copy proof via %s',async mode=>{
  const old={ref:'reserved-unread',zone:'spell-trap',slot:4,cardId:41420027,name:'Solemn Judgment',faceUp:true,position:'attack'};
  sessionStorage.setItem(physicalHintsKey,JSON.stringify({[old.ref]:'M4'}));const fixture=await typedWatcherFixture(zoneEntries[0],'S4',[old],mode==='prompt'?'prompt':'placed');try{
   const first={...fixture.track,id:'fw-unread-first',zone:'M4',state:'candidate',cardId:undefined,visible:false,removed:false};state.fieldWatch.watch.snapshot.tracks.unshift(first);fixture.refresh();
   await fixture.emit();if(mode==='prompt')fireEvent.click(await screen.findByRole('button',{name:/Solemn Judgment/}));await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());
   expect(fixture.post.mock.calls.map(([proposal])=>proposal.type)).toEqual(['card.identified']);expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining(old)]);expect(first).toMatchObject({id:'fw-unread-first',state:'candidate',cardId:undefined});expect(fixture.confirm).toHaveBeenCalledWith('physical-typed','41420027',old.ref,mode==='prompt');
  }finally{fixture.dispose();}
 });
 it('updates physical hints when a real move projects to the same virtual slot',async()=>{
  const fixture=await typedWatcherFixture(zoneEntries[0],'M4');try{await fixture.emit();await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());expect(fixture.known()[0].zone).toBe('M4');fixture.track.zone='S4';await fixture.emit({type:'moved'});await waitFor(()=>expect(JSON.parse(sessionStorage.getItem(physicalHintsKey)!)).toEqual({'physical-typed':'S4'}));expect(fixture.post).toHaveBeenCalledOnce();await fixture.restart();expect(fixture.known()[0].zone).toBe('S4');}finally{fixture.dispose();}
 });
 it.each([false,true])('rechecks a briefly hidden face-up move within 500 ms (new revision: %s)',async changed=>{
  const old={ref:'briefly-hidden-move',zone:'spell-trap',slot:4,cardId:41420027,name:'Solemn Judgment',faceUp:true,position:'attack'};
  const fixture=await typedWatcherFixture(zoneEntries[0],'S4',[old],'moved');
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance']});
  try{
   Object.assign(fixture.track,{zone:'S2',visible:false,revision:1});
   await fixture.emit({track:{...fixture.track,visible:true}});
   await act(async()=>{await vi.advanceTimersByTimeAsync(200);});
   expect(fixture.post).not.toHaveBeenCalled();
   Object.assign(fixture.track,{visible:true,revision:changed?2:1});
   await act(async()=>{await vi.advanceTimersByTimeAsync(299);});
   if(changed)expect(fixture.post).not.toHaveBeenCalled();
   else expect(fixture.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({type:'twin.move',cardRef:old.ref,zone:'spell-trap',slot:2}),expect.anything());
  }finally{fixture.dispose();vi.useRealTimers();}
 });
 it('saves the latest physical row after a live move HTTP returns the matching virtual destination',async()=>{
  const ready=deferred<void>(),fixture=await typedWatcherFixture(zoneEntries[0],'M4',[],'placed',undefined,async proposal=>{if(proposal.type==='twin.move')await ready.promise;});try{
   await fixture.emit();await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());fixture.track.zone='M5';await fixture.emit({type:'moved'});await waitFor(()=>expect(fixture.post).toHaveBeenCalledTimes(2));fixture.track.zone='S5';await act(async()=>{ready.resolve();await ready.promise;});await waitFor(()=>expect(JSON.parse(sessionStorage.getItem(physicalHintsKey)!)).toEqual({'physical-typed':'S5'}));expect(fixture.room().state.seats[0].twin[0]).toMatchObject({zone:'spell-trap',slot:5});
  }finally{ready.resolve();fixture.dispose();}
 });
 it('prunes removed refs and keeps pile hints dormant until the same ref returns to the field',async()=>{
  const fixture=await typedWatcherFixture(zoneEntries[0],'M4');try{
   await fixture.emit();await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());const card=fixture.room().state.seats[0].twin[0];card.zone='graveyard';delete card.slot;fixture.refresh();expect(fixture.known()[0].zone).toBe('GY');expect(JSON.parse(sessionStorage.getItem(physicalHintsKey)!)).toEqual({'physical-typed':'M4'});
   card.zone='spell-trap';card.slot=4;fixture.refresh();expect(fixture.known()[0].zone).toBe('M4');fixture.setTwins([]);await waitFor(()=>expect(JSON.parse(sessionStorage.getItem(physicalHintsKey)!)).toEqual({}));
  }finally{fixture.dispose();}
 });
 it('prunes a physical hint immediately when Undo removes its placement',async()=>{
  const fixture=await typedWatcherFixture(zoneEntries[0],'M4');try{await fixture.emit();await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());fixture.room().state.undo.at=Date.now();fixture.refresh();fireEvent.click(await screen.findByRole('button',{name:'Undo'}));await waitFor(()=>expect(fixture.room().state.seats[0].twin).toEqual([]));expect(JSON.parse(sessionStorage.getItem(physicalHintsKey)!)).toEqual({});expect(fixture.known()).toEqual([]);}finally{fixture.dispose();}
 });
 it.each(['restored departure','failed departure Undo','placement Undo'] as const)('marks an owner-restored track only after successful server Undo: %s',async mode=>{
  const ready=deferred<void>(),placement=mode==='placement Undo',old={ref:'undo-departed',zone:'spell-trap',slot:4,cardId:41420027,name:'Solemn Judgment',faceUp:true,position:'attack'};
  const fixture=await typedWatcherFixture(zoneEntries[0],'M4',placement?[]:[old],placement?'placed':'moved',undefined,async proposal=>{if(proposal.type==='undo'){await ready.promise;if(mode==='failed departure Undo')return false;}});
  const dismiss=vi.fn((ref:string)=>{expect(ref).toBe(old.ref);expect(fixture.room().state.seats[0].twin.find((card:any)=>card.ref===ref)).toMatchObject({zone:'spell-trap',slot:4});});state.fieldWatch.watch.dismiss=dismiss;
  try{
   if(!placement){Object.assign(fixture.track,{removed:true,visible:false});state.fieldWatch.watch.isRemoved=(id:string)=>id===old.ref;
    const at=performance.now();
    fixture.addTrack({id:'undo-gy',zone:'GY',removed:false,visible:true,firstSeen:at,lastSeen:at,restSince:at});
    fixture.refresh();}
   await fixture.emit({type:placement?'placed':'removed'});await waitFor(()=>expect(fixture.post).toHaveBeenCalledOnce(),{timeout:6000});await act(async()=>{await fixture.post.mock.results[0].value;});fixture.room().state.undo.at=Date.now();fixture.refresh();fireEvent.click(await screen.findByRole('button',{name:'Undo'}));await waitFor(()=>expect(fixture.post).toHaveBeenCalledTimes(2));expect(dismiss).not.toHaveBeenCalled();
   await act(async()=>{ready.resolve();await fixture.post.mock.results[1].value;});
   if(mode==='restored departure'){await waitFor(()=>expect(dismiss).toHaveBeenCalledExactlyOnceWith(old.ref));expect(fixture.track).toMatchObject({removed:true,visible:false});}
   else{expect(dismiss).not.toHaveBeenCalled();expect(fixture.room().state.seats[0].twin).toEqual(placement?[]:[expect.objectContaining({ref:old.ref,zone:'graveyard'})]);}
  }finally{ready.resolve();fixture.dispose();}
 },10_000);
 it.each(['the next full pass','the removal scan','the pixel-only removal check','positive proof without a removal event'] as const)('asks where a face-up M1 card went in under one second when %s shows empty mat',async scan=>{
  const entry=cards[0],old={ref:'lifted-monster',zone:'monster',slot:1,cardId:entry.passcode,name:entry.name,faceUp:true,position:'attack'};
  const fixture=await typedWatcherFixture(entry,'M1',[old],'moved');
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance']});
  try{
   const removedAt=performance.now(),removedFrameAt=removedAt-50,watch=state.fieldWatch.watch;
   Object.assign(fixture.track,{removed:true,visible:false,removedFrameAt});
   watch.isRemoved=()=>fixture.track.removed;
   watch.getSnapshot=()=>watch.snapshot;
   const pixelOnly=scan==='the pixel-only removal check';
   Object.assign(watch.snapshot,{blindZones:[],handZones:[],zoomDeparturePending:pixelOnly?['M1']:[],
    lastFullAt:pixelOnly?removedFrameAt-400:removedFrameAt});
   if(scan==='positive proof without a removal event')Object.assign(watch.snapshot,{missingTwins:[old.ref],emptyProofAt:{M1:removedAt}});
   fixture.refresh();
   if(scan!=='positive proof without a removal event')await fixture.emit({type:'removed',removedAt,...(pixelOnly?{reason:'empty'}:{})});
   if(scan==='the next full pass'){
    await act(async()=>{await vi.advanceTimersByTimeAsync(200);});
    watch.snapshot.lastFullAt=performance.now();
   }
   await act(async()=>{await vi.advanceTimersByTimeAsync(removedAt+999-performance.now());});
   expect(fixture.post).not.toHaveBeenCalled();
   expect(fixture.room().state.seats[0].twin).toEqual([old]);
   await chooseHand(fixture,old.ref);
  }finally{fixture.dispose();vi.useRealTimers();}
 });
 it.each([false,true])('flips a settled zoom back before the old front track is removed (projected: %s)',async projected=>{
  const old={ref:'zoom-flip',zone:'spell-trap',slot:4,cardId:41420027,name:'Solemn Judgment',faceUp:true,position:'attack'};
  const zone=projected?'M4':'S4';
  if(projected)sessionStorage.setItem(physicalHintsKey,JSON.stringify({[old.ref]:zone}));
  const fixture=await typedWatcherFixture(zoneEntries[0],zone,[old],'moved');
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance']});
  try{
   await act(async()=>{await vi.advanceTimersByTimeAsync(5000);});
   const now=performance.now();
   Object.assign(fixture.track,{visible:false,lastSeen:now-300});
   const back=fixture.addTrack({id:'fresh-zoom-back',cardId:undefined,faceDown:true,visible:true,firstSeen:now-100,lastSeen:now,restSince:now-100,
    card:{...fixture.track.card,kind:'face-down'},setEvidence:{...committedBack,basis:'zoom'}});
   await fixture.emit({type:'placed',track:{...back},evidence:{basis:'zoom',settledAt:now-100}});
   expect(fixture.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({type:'twin.flip',cardRef:old.ref,faceUp:false}),expect.anything());
   expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining({...old,faceUp:false})]);
  }finally{fixture.dispose();vi.useRealTimers();sessionStorage.removeItem(physicalHintsKey);}
 });
 it.each(['earlier GY touch','hand over the slot','an unread candidate before the back appears','a blind cell before the back appears','no full scan during CPU guard','a back candidate','pixels only','zoom pending'] as const)('holds a slow in-place Set after removal with %s',async scenario=>{
  const old={ref:'slow-set',zone:'spell-trap',slot:4,cardId:41420027,name:'Solemn Judgment',faceUp:true,position:'attack'};
  const fixture=await typedWatcherFixture(zoneEntries[0],'S4',[old],'moved');
  vi.useFakeTimers();
  try{
   const advance=(ms:number)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms);});
   await advance(5000);
   const removedAt=performance.now(),earlierPile=scenario==='earlier GY touch',cpu=scenario==='no full scan during CPU guard',watch=state.fieldWatch.watch;
   const unread=scenario==='an unread candidate before the back appears',blind=scenario==='a blind cell before the back appears';
   Object.assign(fixture.track,{lastSeen:removedAt-2400,removed:true,visible:false});
   watch.isRemoved=()=>fixture.track.removed;
   watch.getSnapshot=()=>watch.snapshot;
   Object.assign(watch.snapshot,{pileTouchedAt:earlierPile?{GY:removedAt-2100}:{},blindZones:[],handZones:scenario==='hand over the slot'||unread?['S4']:[],
    ...(cpu?{status:'budget',lastFullAt:removedAt-2400}:{}),...(scenario==='zoom pending'?{zoomPendingZones:['S4']}:{})});
   fixture.refresh();
   await fixture.emit({type:'removed',removedAt});
   if(unread||blind){
    await advance(700);
    if(unread)watch.snapshot.tracks.push({...fixture.track,id:'unread-outline',removed:false,state:'candidate',cardId:undefined});
    Object.assign(watch.snapshot,{blindZones:blind?['S4']:[],handZones:[],lastFullAt:performance.now()});
   }
   await advance(unread||blind?300:1000);
   expect(fixture.post).not.toHaveBeenCalled();
   const candidate=scenario==='a back candidate';
   Object.assign(watch.snapshot,{blindZones:candidate?[]:['S4'],blindSleeveAt:candidate?{}:{S4:performance.now()},handZones:[],lastFullAt:performance.now()});
   if(candidate)watch.snapshot.tracks.push({...fixture.track,id:'pending-back',removed:false,state:'candidate',firstSeen:removedAt,card:{...fixture.track.card,kind:'face-down'}});
   await advance(750);
   expect(fixture.post).not.toHaveBeenCalled();

   Object.assign(fixture.track,{faceDown:true,cardId:undefined,visible:true,removed:false,revision:1});
   await fixture.emit({type:'flipped'});
   await advance(1000);
   expect(fixture.post.mock.calls.map(([proposal])=>proposal.type)).toEqual(['twin.flip']);
   expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining({...old,faceUp:false})]);
   if(cpu){
    Object.assign(fixture.track,{removed:true,visible:false});
    Object.assign(watch.snapshot,{missingTwins:[old.ref],blindZones:[],lastFullAt:performance.now()});
    watch.scanNow=vi.fn(()=>{watch.snapshot.lastScanAt=performance.now();});
    fixture.refresh();
    await advance(1200);
    expect(watch.scanNow).toHaveBeenCalledExactlyOnceWith({gentle:true});
    expect(fixture.post).toHaveBeenCalledOnce();
    await chooseHand(fixture,old.ref);
   }
  }finally{fixture.dispose();vi.useRealTimers();}
 });
 it.each(['full pass','hand','zoom','forced zoom','candidate','sleeve'] as const)('defaults a same-slot departure at 5 s when waiting for %s',async evidence=>{
  const old={ref:'departed',zone:'spell-trap',slot:4,cardId:41420027,name:'Solemn Judgment',faceUp:true,position:'attack'};
  const fixture=await typedWatcherFixture(zoneEntries[0],'S4',[old],'moved');
  vi.useFakeTimers();
  try{
   const advance=(ms:number)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms);});
   await advance(5000);
   const removedAt=performance.now(),watch=state.fieldWatch.watch;
   Object.assign(fixture.track,{lastSeen:removedAt-400,removed:true,visible:false});
   watch.isRemoved=()=>true;
   watch.getSnapshot=()=>watch.snapshot;
   Object.assign(watch.snapshot,{lastFullAt:evidence==='full pass'?removedAt-100:removedAt+100,
    handZones:evidence==='hand'?['S4']:[],zoomPendingZones:evidence==='zoom'?['S4']:[],
    zoomDeparturePending:evidence==='forced zoom'?['S4']:[],
    blindSleeveAt:evidence==='sleeve'?{S4:removedAt+100}:{}});
   const candidate=evidence==='candidate'?fixture.addTrack({id:'pending-back',removed:false,state:'candidate',firstSeen:removedAt,card:{...fixture.track.card,kind:'face-down'}}):undefined;
   fixture.refresh();
   await fixture.emit({type:'removed',removedAt,reason:'empty'});
   await advance(1999);
   expect(screen.getByTestId('field-departures')).toHaveTextContent('→ GY in 4 s');
   expect(fixture.post).not.toHaveBeenCalled();
   if(candidate)candidate.removed=true;
   await advance(3000);
   expect(fixture.post).not.toHaveBeenCalled();
   await advance(1);
   expect(fixture.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    type:'twin.move',cardRef:old.ref,zone:'graveyard',source:'auto',fieldDeparture:true,
    cam:expect.objectContaining({by:'camera',ui:'departure-default'}),
   }),expect.any(String));
  }finally{fixture.dispose();vi.useRealTimers();}
 });
 it.each(['a back in another slot','motion beside a tracked pile','contact with a tracked pile','a back during the empty pile wait','an unsettled back','blind cell without a sleeve'] as const)('handles a departure with %s',async scenario=>{
  const old={ref:'real-removal',zone:'spell-trap',slot:4,cardId:41420027,name:'Solemn Judgment',faceUp:false,publicIdentity:true,position:'attack'};
  const fixture=await typedWatcherFixture(zoneEntries[0],'S4',[old],'moved');
  vi.useFakeTimers();
  try{
   let now=performance.now();
   vi.spyOn(performance,'now').mockImplementation(()=>now);
   const advance=(ms:number)=>act(async()=>{now+=ms;await vi.advanceTimersByTimeAsync(ms);});
   const removedAt=now,watch=state.fieldWatch.watch;
   Object.assign(fixture.track,{lastSeen:removedAt-1500,removedAt,removed:true,visible:false,faceDown:true});
   watch.isRemoved=()=>fixture.track.removed;
   watch.getSnapshot=()=>watch.snapshot;
   const nearPile=scenario==='motion beside a tracked pile',contact=scenario==='contact with a tracked pile';
   const cross=scenario==='a back in another slot'||nearPile,pile=scenario==='a back during the empty pile wait'||contact,unsettled=scenario==='an unsettled back';
   if(nearPile||contact)fixture.addTrack({id:'tracked-gy',zone:'GY',state:nearPile?'dismissed':'identified',removed:false,faceDown:false,visible:contact,firstSeen:removedAt-5000,
    card:{...fixture.track.card,kind:'face-up'}});
   Object.assign(watch.snapshot,{lastFullAt:removedAt-100,blindZones:['S4'],
    ...(pile||nearPile?{pileTouchedAt:{GY:removedAt-1400},pileContactAt:contact?{GY:removedAt-1400}:{}}:{})});
   const addBack=()=>fixture.addTrack({id:'cross-slot-back',zone:'S2',state:'candidate',removed:false,faceDown:true,cardId:undefined,firstSeen:now,
     card:{...fixture.track.card,kind:'face-down'}});
   fixture.refresh();
   await fixture.emit({type:'removed',removedAt});
   if(pile){
    await advance(900);
    expect(fixture.post).not.toHaveBeenCalled();
    addBack();
   }
   if(cross||unsettled){
    Object.assign(watch.snapshot,{blindZones:[],handZones:['S2']});
    await advance(1250);
    const back=addBack();
    watch.snapshot.lastFullAt=now;
    await advance(250);
    expect(fixture.post).not.toHaveBeenCalled();
    if(unsettled){
     await advance(299);
     expect(fixture.post).not.toHaveBeenCalled();
     back.removed=true;
     await advance(1);
     expect(fixture.post).not.toHaveBeenCalled();
     await chooseHand(fixture,old.ref);
     return;
    }
    Object.assign(back,{state:'identified',visible:true,lastSeen:now});
    await fixture.emit({type:'placed',track:{...back}});
    await advance(8000);
    fixture.refresh();
    Object.assign(back,{visible:false});
    await fixture.emit({type:'removed',removedAt,reason:'empty'});
    await advance(900);
    await advance(1300);
    expect(fixture.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({type:'twin.move',cardRef:old.ref,zone:'spell-trap',slot:2,faceUp:false}),expect.anything());
    expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining({ref:old.ref,slot:2,name:old.name,faceUp:false})]);
    const {projectRemoteState}=await import('@yugidraft/shared/remote');
    const publicCard=projectRemoteState(fixture.room().state,new Set([1])).seats[0].twin[0];
    expect(publicCard).not.toHaveProperty('name');
    expect(publicCard).not.toHaveProperty('cardId');
    return;
   }
   if(pile)await advance(1300);
   else {
    await advance(800);
    expect(fixture.post).not.toHaveBeenCalled();
    watch.snapshot.lastFullAt=now;
    await advance(250);
   }
   expect(fixture.post).not.toHaveBeenCalled();
   await chooseHand(fixture,old.ref);
  }finally{fixture.dispose();vi.mocked(performance.now).mockRestore();vi.useRealTimers();}
 });
 it.each(['early','late'] as const)('handles an %s confirmed Set slide beside an unchanged pile',async timing=>{
  const old={ref:'sliding-set',zone:'spell-trap' as const,slot:4,faceUp:false,position:'attack' as const};
  const fixture=await typedWatcherFixture(zoneEntries[0],'S4',[old],'moved');
  vi.useFakeTimers();
  try{
   const advance=(ms:number)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms);});
   await advance(5000);
   const watch=state.fieldWatch.watch,firstMiss=performance.now(),removedAt=firstMiss+400;
   Object.assign(fixture.track,{faceDown:true,removed:true,removedAt,removedFrameAt:firstMiss,setEvidence:committedBack});
   watch.getSnapshot=()=>watch.snapshot;
   watch.isRemoved=()=>fixture.track.removed;
   Object.assign(watch.snapshot,{lastFullAt:firstMiss,pileTouchedAt:{GY:firstMiss-400},pileContactAt:{GY:firstMiss-500}});
   fixture.addTrack({id:'gy-top',zone:'GY',faceDown:false,visible:true,removed:false,state:'identified',
    firstSeen:0,restSince:1000,lastSeen:firstMiss+600,cardId:'100'});
   await advance(400);
   await fixture.emit({type:'removed',removedAt,reason:'empty'});
   await advance(timing==='late'?2500:1450);
   expect(fixture.post).not.toHaveBeenCalled();
   const now=performance.now();
   const back=fixture.addTrack({id:'slide-back',zone:'S2',faceDown:true,visible:false,removed:false,state:'candidate',cardId:undefined,
    firstSeen:now,lastSeen:now,card:{...fixture.track.card,kind:'face-down'}});
   fixture.addTrack({id:'unsettled-gy',zone:'GY',faceDown:false,visible:false,removed:false,state:'candidate',
    firstSeen:now-200,lastSeen:now-200,cardId:undefined});
   await advance(timing==='late'?600:100);
   Object.assign(back,{state:'identified',visible:true,lastSeen:performance.now(),restSince:now,setEvidence:committedBack});
   expect(fixture.post).not.toHaveBeenCalled();
   await fixture.emit({type:'placed',track:{...back}});
   await advance(1000);
   expect(fixture.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    type:'twin.move',cardRef:old.ref,zone:'spell-trap',slot:2,faceUp:false,
   }),expect.anything());
  }finally{fixture.dispose();vi.useRealTimers();}
 });
 it('keeps an unnamed Set departure available for a choice while the other row keeps moving',async()=>{
  const old={ref:'lifted-set',zone:'spell-trap',slot:4,faceUp:false,position:'attack'};
  const fixture=await typedWatcherFixture(zoneEntries[0],'S4',[old],'moved');
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance']});
  try{
   const advance=(ms:number)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms);});
   await advance(5000);
   const watch=state.fieldWatch.watch,removedAt=performance.now();
   Object.assign(fixture.track,{faceDown:true,removed:true,visible:false,removedAt,removedFrameAt:removedAt,setEvidence:committedBack});
   watch.getSnapshot=()=>watch.snapshot;
   watch.isRemoved=()=>true;
   Object.assign(watch.snapshot,{lastFullAt:removedAt+1,lastFieldActivityAtByZone:{S3:removedAt},fieldActive:true});
   fixture.refresh();
   await fixture.emit({type:'removed',removedAt,reason:'empty'});
   for(let ms=0;ms<4900;ms+=100){
    watch.snapshot.lastFieldActivityAtByZone.M4=performance.now();
    if(ms===3000)expect(screen.getByRole('button',{name:'Hand'})).toBeEnabled();
    await advance(100);
   }
   expect(fixture.post).not.toHaveBeenCalled();
   await advance(1000);
   expect(fixture.post).not.toHaveBeenCalled();
   expect(screen.getByTestId('field-departures')).not.toHaveTextContent(/GY in/);
   expect(fixture.room().state.seats[0].twin).toEqual([old]);
   await chooseHand(fixture,old.ref);
  }finally{fixture.dispose();vi.useRealTimers();}
 });
 it('names an unnamed departure as it moves the bound card to the GY',async()=>{
  const entry=cards[0],old={ref:'lifted-set',zone:'monster',slot:1,faceUp:false,position:'defense'};
  const fixture=await typedWatcherFixture(entry,'M1',[old],'moved');
  try{
   Object.assign(fixture.track,{zone:'GY',faceDown:false,restSince:performance.now()});
   await fixture.emit({result:undefined});
   await waitFor(()=>expect(fixture.post).toHaveBeenCalledOnce());
   expect(fixture.post.mock.calls[0][0]).toMatchObject({type:'twin.move',zone:'graveyard',cardRef:old.ref,faceUp:true,cardId:entry.passcode});
   expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining({
    ref:old.ref,zone:'graveyard',faceUp:true,cardId:entry.passcode,name:entry.name,
   })]);
  }finally{fixture.dispose();}
 });
 it.each([false,true])('keeps the Set ref when row activity extends the departure deadline (empty proof: %s)',async emptyProof=>{
  const old={ref:'sliding-set',zone:'spell-trap',slot:4,faceUp:false,position:'attack'};
  const fixture=await typedWatcherFixture(zoneEntries[0],'S4',[old],'moved');
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance']});
  try{
   const watch=state.fieldWatch.watch,removedAt=performance.now();
   Object.assign(fixture.track,{faceDown:true,removed:true,visible:false,removedAt,removedFrameAt:removedAt,setEvidence:committedBack});
   watch.getSnapshot=()=>watch.snapshot;
   watch.isRemoved=()=>fixture.track.removed;
   Object.assign(watch.snapshot,{lastFullAt:removedAt+100,pileTouchedAt:{GY:removedAt-800}});
   fixture.refresh();
   await fixture.emit({type:'removed',removedAt,reason:'empty',...(emptyProof?{evidence:{basis:'pixel',emptyProofAt:removedAt}}:{})});
   await act(async()=>{await vi.advanceTimersByTimeAsync(500);});
   watch.snapshot.lastFieldActivityAtByZone={S2:performance.now()};
   await act(async()=>{await vi.advanceTimersByTimeAsync(1600);});
   expect(fixture.post).not.toHaveBeenCalled();
   watch.snapshot.pileTouchedAt={};
   const now=performance.now();
   const back=fixture.addTrack({id:'slide-back',zone:'S2',faceDown:true,removed:false,visible:true,cardId:undefined,
    firstSeen:now,lastSeen:now,restSince:now,card:{...fixture.track.card,kind:'face-down'},setEvidence:committedBack});
   await fixture.emit({type:'placed',track:{...back}});
   await act(async()=>{await vi.advanceTimersByTimeAsync(6000);});
   expect(fixture.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    type:'twin.move',cardRef:old.ref,zone:'spell-trap',slot:2,
   }),expect.anything());
  }finally{fixture.dispose();vi.useRealTimers();}
 });
 it('places a late cross-slot Set independently after the player chooses Hand',async()=>{
  const old={ref:'sliding-set',zone:'spell-trap',slot:4,faceUp:false,position:'attack'};
  const fixture=await typedWatcherFixture(zoneEntries[0],'S4',[old],'moved');
  vi.useFakeTimers();
  try{
   const advance=(ms:number)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms);});
   await advance(5000);
   const watch=state.fieldWatch.watch,firstMiss=performance.now(),removedAt=firstMiss+400;
   Object.assign(fixture.track,{faceDown:true,removed:true,visible:false,removedAt,removedFrameAt:firstMiss,setEvidence:committedBack});
   watch.getSnapshot=()=>watch.snapshot;
   watch.isRemoved=()=>fixture.track.removed;
   watch.snapshot.lastFullAt=firstMiss;
   fixture.refresh();
   await advance(400);
   await fixture.emit({type:'removed',removedAt,reason:'empty'});
   await advance(2650);
   expect(fixture.post).not.toHaveBeenCalled();
   await chooseHand(fixture,old.ref);
   await advance(250);
   const now=performance.now();
   const back=fixture.addTrack({id:'late-slide-back',zone:'S2',faceDown:true,removed:false,visible:true,cardId:undefined,firstSeen:now,lastSeen:now,restSince:now,
    card:{...fixture.track.card,kind:'face-down'},setEvidence:committedBack});
   await fixture.emit({type:'placed',track:{...back}});
   expect(fixture.post).toHaveBeenCalledTimes(2);
   expect(fixture.post).toHaveBeenLastCalledWith(expect.objectContaining({
    type:'twin.place',zone:'spell-trap',card:expect.objectContaining({slot:2,faceUp:false}),
   }),expect.anything());
  }finally{fixture.dispose();vi.useRealTimers();}
 });
 it('moves a new Set once the source is marked removed during the placement poll',async()=>{
  const old={ref:'sliding-set',zone:'spell-trap',slot:2,faceUp:false,position:'attack'};
  const fixture=await typedWatcherFixture(zoneEntries[0],'S2',[old],'moved');
  vi.useFakeTimers();
  try{
   const advance=(ms:number)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms);});
   await advance(5000);
   const watch=state.fieldWatch.watch,firstSeen=performance.now();
   watch.getSnapshot=(options?:{includeMissingSetLooks?:boolean})=>options?.includeMissingSetLooks?watch.snapshot:{...watch.snapshot,missingSetLooks:undefined};
   watch.isRemoved=()=>fixture.track.removed;
   Object.assign(fixture.track,{faceDown:true,visible:true,cardId:undefined});
   watch.snapshot.missingSetLooks=[old.ref];
   const back=fixture.addTrack({id:'early-back',zone:'S1',faceDown:true,cardId:undefined,firstSeen,lastSeen:firstSeen,restSince:firstSeen,
     card:{...fixture.track.card,kind:'face-down'},setEvidence:committedBack});
   await fixture.emit({type:'placed',track:{...back}});
   await advance(500);
   expect(fixture.post).not.toHaveBeenCalled();
   const removedAt=performance.now();
   Object.assign(fixture.track,{removed:true,visible:false,removedAt,removedFrameAt:removedAt});
   await fixture.emit({type:'removed',removedAt});
   await advance(250);
   expect(fixture.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({type:'twin.move',cardRef:old.ref,zone:'spell-trap',slot:1,faceUp:false}),expect.anything());
   await advance(2000);
   expect(fixture.post).toHaveBeenCalledTimes(1);
  }finally{fixture.dispose();vi.useRealTimers();}
 });
 it('keeps the departure uncommitted through a post-removal zoom when full scans miss a face-down twin',async()=>{
  const old={ref:'missed-set',zone:'spell-trap',slot:4,faceUp:false,position:'attack'};
  const fixture=await typedWatcherFixture(zoneEntries[0],'S4',[old],'moved');
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout','performance']});
  try{
   const advance=(ms:number)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms);});
   await advance(5000);
   const watch=state.fieldWatch.watch,removedAt=performance.now();
   Object.assign(fixture.track,{faceDown:true,cardId:undefined,removed:true,visible:false,removedAt,removedFrameAt:removedAt});
   watch.getSnapshot=()=>watch.snapshot;
   watch.isRemoved=()=>true;
   Object.assign(watch.snapshot,{lastFullAt:removedAt,missingTwins:[old.ref],zoomDeparturePending:['S4']});
   fixture.refresh();
   await fixture.emit({type:'removed',removedAt,reason:'empty'});
   await advance(1900);
   expect(screen.getByTestId('field-departures')).not.toHaveTextContent(/GY in/);
   expect(fixture.post).not.toHaveBeenCalled();
   Object.assign(watch.snapshot,{zoomDeparturePending:[],zoomCheckedAt:{S4:performance.now()}});
   await advance(100);
   expect(fixture.post).not.toHaveBeenCalled();
   await chooseHand(fixture,old.ref);
  }finally{fixture.dispose();vi.useRealTimers();}
 });
 it.each(['fresh zoom','still pending'])('settles a departure with stale full-scan hand evidence: %s',async scenario=>{
  const old={ref:'zoom-departure',zone:'spell-trap',slot:4,cardId:41420027,faceUp:true,position:'attack'};
  const fixture=await typedWatcherFixture(zoneEntries[0],'S4',[old],'moved');
  vi.useFakeTimers();
  try{
   const advance=(ms:number)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms);});
   await advance(5000);
   const removedAt=performance.now(),watch=state.fieldWatch.watch;
   Object.assign(fixture.track,{removed:true,visible:false});
   watch.getSnapshot=()=>watch.snapshot;
   watch.isRemoved=()=>true;
   Object.assign(watch.snapshot,{lastFullAt:removedAt-100,handZones:['S4'],zoomDeparturePending:['S4']});
   fixture.refresh();
   await fixture.emit({type:'removed',removedAt});
   await advance(700);
   expect(screen.getByTestId('field-departures')).not.toHaveTextContent(/GY in/);
   expect(fixture.post).not.toHaveBeenCalled();
   if(scenario==='fresh zoom'){
    Object.assign(watch.snapshot,{zoomDeparturePending:[],zoomCheckedAt:{S4:performance.now()}});
    await advance(200);
   }else{
    await advance(1299);
    expect(fixture.post).not.toHaveBeenCalled();
    await advance(1);
   }
   expect(fixture.post).not.toHaveBeenCalled();
   await chooseHand(fixture,old.ref);
  }finally{fixture.dispose();vi.useRealTimers();}
 });
 it.each(['recent','stale removal','held read','pile read','manual departure'] as const)('checks a committed Hand-to-Set return against its removal and later sightings: %s',async scenario=>{
  let resync:(()=>void)|undefined;
  const interval=setInterval;
  vi.spyOn(globalThis,'setInterval').mockImplementation((callback:any,delay?:number,...args:any[])=>{
   if(delay===4000||delay===8000)resync=callback;
   return interval(callback,delay,...args);
  });
  const old={ref:'rebound-set',zone:'hand',cardId:41420027,name:'Solemn Judgment',faceUp:true,position:'attack',publicIdentity:true,
   departedFrom:{zone:'spell-trap',slot:4,auto:scenario!=='manual departure',at:Date.now()-500}};
  const fixture=await typedWatcherFixture(zoneEntries[0],'S4',[old],'moved');
  try{
   let now=performance.now()+20_000;
   vi.spyOn(performance,'now').mockImplementation(()=>now);
   const removedAt=now-(scenario==='stale removal'?10_001:4000);
   const watch=state.fieldWatch.watch;
   fixture.room().state.seats[0].handCount=5;
   fixture.refreshAfterPosts();
   Object.assign(fixture.track,{card:{...fixture.track.card,kind:'face-down'},faceDown:true,cardId:undefined,visible:false,revision:1,lastSeen:now-3100,setEvidence:committedBack});
   if(scenario==='held read')await act(async()=>state.fieldWatch.config.onHeldCard({id:'held-bounce',cardId:'41420027',at:performance.timeOrigin+removedAt+1000,lifted:true}));
   if(scenario==='pile read')fixture.addTrack({id:'pile-bounce',zone:'GY',cardId:'41420027',firstSeen:removedAt-1000,lastSeen:removedAt+1000});
   await fixture.emit({type:'flipped',removedAt});
   await fixture.emit({type:'moved',removedAt});
   if(scenario!=='recent'){expect(fixture.post).not.toHaveBeenCalled();return;}
   await waitFor(()=>expect(fixture.post).toHaveBeenCalledOnce());
   const proposal=fixture.post.mock.calls[0][0];
   expect(proposal).toMatchObject({type:'twin.move',cardRef:old.ref,zone:'spell-trap',slot:4,faceUp:false});
   expect(proposal.setRef).toBeUndefined();
   expect(state.fieldWatch.watch.forget).not.toHaveBeenCalledWith(old.ref);
   expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining({ref:old.ref,faceUp:false,cardId:old.cardId})]);
   const {projectRemoteSnapshot,remoteUndoHistory}=await import('@yugidraft/shared/remote');
   const {shortUndoLabel}=await import('../src/components/remote/ui/undo-ui');
   const room=fixture.room();
   const projected=projectRemoteSnapshot({table:{...room,seats:[]},state:room.state,events:room.events},new Set([1]));
   expect(projected.state.seats[0].handCount).toBe(4);
   expect(projected.state.seats[0].twin).toEqual([expect.objectContaining({ref:old.ref,faceUp:false})]);
   expect(projected.state.seats[0].twin[0].cardId).toBeUndefined();
   expect(projected.events[0].action).toMatchObject({type:'twin.move',cardRef:old.ref,faceUp:false});
   const [entry]=remoteUndoHistory(room.state,0);
   expect(entry.cards).toEqual([`0:${old.ref}`]);

   await act(async()=>{await fixture.post({type:'undo',actorSeat:0,targetActionId:entry.actionId});});
   expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining({ref:old.ref,zone:'hand'})]);
   expect(fixture.room().state.seats[0].handCount).toBe(5);
   // The same back still rests there in a fresh full pass after the return window.
   Object.assign(fixture.track,{visible:true,firstSeen:now-5000});
   watch.getSnapshot=()=>{fixture.track.lastSeen=now;return {...watch.snapshot,lastFullAt:now};};
   fixture.refresh();
   now+=20_000;
   await act(async()=>{resync!();});
   expect(fixture.post.mock.calls.map(([p])=>p.type)).toEqual(['twin.move','undo']);
   expect(shortUndoLabel(entry,(_,ref)=>room.state.seats[0].twin.find((c:TwinCard)=>c.ref===ref)?.name,()=>'')).toBe('Solemn Judgment → S4');
  }finally{fixture.dispose();vi.restoreAllMocks();}
 });
 it.each([
  ['GY','graveyard',false,false,false],['BANISHED','banished',false,false,false],['BANISHED','banished',true,false,false],
  ['BANISHED','banished',false,true,false],['BANISHED','banished',true,true,false],['GY','graveyard',false,false,true],
 ] as const)('settles a departure to %s (%s, face-down %s, fresh rest %s, pile in review %s)',async(zone,destination,faceDown,fresh,review)=>{
  const entry=cards[0],old={ref:'incoming',zone:'monster',slot:1,cardId:entry.passcode,name:entry.name,faceUp:true,position:'attack'};
  const top={ref:'pile-top',zone:destination,cardId:83764718,name:'Monster Reborn',faceUp:true,position:'attack'};
  const fixture=await typedWatcherFixture(entry,'M1',[old,top],'moved');
  vi.useFakeTimers();
  try{
   const advance=(ms:number)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms);});
   await advance(5000);
   const watch=state.fieldWatch.watch,removedAt=performance.now();
   watch.getSnapshot=()=>({...watch.snapshot,tracks:[...watch.snapshot.tracks]});
   watch.isRemoved=(id:string)=>id===old.ref;
   Object.assign(fixture.track,{removed:true,visible:false,lastSeen:removedAt-100,removedAt});
   fixture.addTrack({id:top.ref,zone,cardId:'83764718',firstSeen:100,lastSeen:removedAt,restSince:100});
   Object.assign(watch.snapshot,{pileContactAt:{[zone]:removedAt+450},lastFullAt:removedAt,metrics:{...watch.snapshot.metrics,intervalMs:400}});
   await fixture.emit({type:'removed',reason:'empty',removedAt});
   await advance(900);
   expect(fixture.post).not.toHaveBeenCalled();
   if(review)fixture.reviewingPile.current=destination;
   fixture.addTrack({id:'new-pile-outline',zone,faceDown,cardId:!faceDown&&zone==='BANISHED'?entry.cardId:undefined,
    state:zone==='BANISHED'?'identified':'candidate',removed:false,visible:true,
    ...(faceDown?{setEvidence:committedBack}:{}),firstSeen:performance.now(),lastSeen:performance.now(),restSince:fresh?performance.now():100});
   if(review){
    const chip=screen.getByTestId('field-departures'),hand=within(chip).getByRole('button',{name:'Hand'});
    const disabled=vi.fn(),observer=new MutationObserver(disabled);
    observer.observe(hand,{attributes:true,attributeFilter:['disabled']});
    try{
     for(let i=0;i<3;i++)await advance(200);
     expect(fixture.post).not.toHaveBeenCalled();
     expect(disabled).not.toHaveBeenCalled();
     expect(hand).toBeEnabled();
     expect(chip).toHaveTextContent('left — choose where it went');
    }finally{observer.disconnect();}
    fixture.reviewingPile.current=null;
   }
   await advance(300);
   if(zone==='BANISHED'&&!fresh){
    await advance(3799);
    expect(screen.getByTestId('field-departures')).toHaveTextContent('→ GY in 1 s');
    expect(fixture.post).not.toHaveBeenCalled();
    await advance(1);
    expect(fixture.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
     type:'twin.move',cardRef:old.ref,zone:'graveyard',source:'auto',cam:expect.objectContaining({by:'camera',ui:'departure-default'}),
    }),expect.any(String));
    expect(fixture.room().state.seats[0].twin).toEqual([top,expect.objectContaining({ref:old.ref,zone:'graveyard'})]);
    return;
   }
   expect(fixture.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({type:'twin.move',cardRef:old.ref,zone:destination,faceUp:!faceDown,
    cam:expect.objectContaining({cell:{centre:{x:.25,y:.5},zone}})}),expect.anything());
   expect(fixture.room().state.seats[0].twin).toEqual([top,expect.objectContaining({ref:old.ref,zone:destination,faceUp:!faceDown})]);
  }finally{fixture.dispose();vi.useRealTimers();}
 });
 it('asks before a field card follows a cell-only Banished sighting and accepts the choice',async()=>{
  const entry=cards[0],old={ref:'field-mover',zone:'monster',slot:1,cardId:entry.passcode,name:entry.name,faceUp:true,position:'attack'};
  const fixture=await typedWatcherFixture(entry,'M1',[old],'moved');
  try{
   fixture.track.zone='BANISHED';
   await fixture.emit({result:undefined});
   expect(screen.getByRole('group',{name:`${old.name} left — choose where it went`})).not.toHaveTextContent(/GY in/);
   expect(fixture.post).not.toHaveBeenCalled();
   fireEvent.click(screen.getByRole('button',{name:'Banished'}));
   await waitFor(()=>expect(fixture.room().state.seats[0].twin[0].zone).toBe('banished'));
   expect(fixture.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({type:'twin.move',cardRef:old.ref,zone:'banished',
    cam:expect.objectContaining({by:'player'})}),expect.anything());
  }finally{fixture.dispose();}
 });
 it('defaults a confirmed field departure to the GY after five seconds without pile evidence',async()=>{
  const entry=cards[0],old={ref:'field-mover',zone:'monster',slot:1,cardId:entry.passcode,name:entry.name,faceUp:true,position:'attack'};
  const fixture=await typedWatcherFixture(entry,'M1',[old],'moved');
  vi.useFakeTimers();
  try{
   await act(async()=>{await vi.advanceTimersByTimeAsync(5000);});
   const watch=state.fieldWatch.watch,removedAt=performance.now();
   watch.getSnapshot=()=>({...watch.snapshot,lastFullAt:performance.now()});
   watch.isRemoved=(id:string)=>id===old.ref&&fixture.track.removed;
   Object.assign(fixture.track,{removed:true,visible:false,removedAt,lastSeen:removedAt-100});
   fixture.refresh();
   // Loss of an outline alone can be a hand or glare. Let a whole default
   // window pass before the camera gets a clear view of the old spot.
   await fixture.emit({type:'removed',removedAt});
   expect(screen.queryByText(/GY in/)).toBeNull();
   await act(async()=>{await vi.advanceTimersByTimeAsync(5000);});
   expect(fixture.post).not.toHaveBeenCalled();
   await fixture.emit({type:'removed',reason:'empty',removedAt,evidence:{basis:'pixel',emptyProofAt:removedAt}});
   await act(async()=>{await vi.advanceTimersByTimeAsync(4999);});
   expect(screen.getByTestId('field-departures')).toHaveTextContent('→ GY in 1 s');
   expect(fixture.post).not.toHaveBeenCalled();
   await act(async()=>{await vi.advanceTimersByTimeAsync(1);});
   expect(fixture.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    type:'twin.move',cardRef:old.ref,zone:'graveyard',source:'auto',cam:expect.objectContaining({by:'camera',ui:'departure-default'}),
   }),expect.any(String));
  }finally{fixture.dispose();vi.useRealTimers();}
 });
 it('announces Auto when a camera write resumes while the room still says Manual',async()=>{
  const entry=cards[0],old={ref:'field-mover',zone:'monster',slot:1,cardId:entry.passcode,name:entry.name,faceUp:true,position:'attack'};
  const fixture=await typedWatcherFixture(entry,'M1',[old],'moved');
  try{
   await fixture.action({type:'detection.mode',actorSeat:0,mode:'manual',reason:'start'});
   fixture.post.mockClear();
   fixture.track.zone='GY';await fixture.emit({result:undefined});
   await waitFor(()=>expect(fixture.room().state.detection[0].mode).toBe('auto'));
   expect(fixture.post.mock.calls.map(([proposal])=>proposal.type)).toEqual(['twin.move','detection.mode']);
   expect(fixture.room().state.seats[0].twin[0].zone).toBe('graveyard');
  }finally{fixture.dispose();}
 });
 it('a field departure goes to the GY without reordering an identified top',async()=>{
  // The empty-cell proof arrives 2.9 s after the card was last seen, 1.6 s after the other card settled on the GY.
  const removedLater=2900;
  const man={ref:'man',zone:'monster',slot:2,cardId:cards[0].passcode,name:cards[0].name,faceUp:true,position:'attack'};
  const fixture=await typedWatcherFixture(cards[0],'M2',[man],'moved');
  let now=performance.now();
  vi.useFakeTimers();
  try{
   vi.spyOn(performance,'now').mockImplementation(()=>now);
   const advance=(ms:number)=>act(async()=>{now+=ms;await vi.advanceTimersByTimeAsync(ms);});
   await advance(2500);
   const watch=state.fieldWatch.watch,leftAt=now;
   watch.getSnapshot=()=>watch.snapshot;watch.isRemoved=(id:string)=>id===man.ref&&fixture.track.removed;
   // The camera loses the card in its zone, then a different card settles on the GY.
   Object.assign(fixture.track,{removed:true,visible:false,lastSeen:leftAt});
   await advance(1300);
   const scorp=fixture.addTrack({id:'scorp',zone:'GY',cardId:cards[1].cardId,state:'identified',removed:false,visible:true,firstSeen:now,lastSeen:now,restSince:now});
   Object.assign(watch.snapshot,{lastFullAt:now,pileTouchedAt:{GY:now},pileContactAt:{GY:now}});
   await fixture.emit({type:'placed',track:{...scorp}});
   await advance(500);
   expect(fixture.room().state.seats[0].twin.map((c:any)=>c.zone)).toContain("graveyard");
   await advance(removedLater-1800+1);
   await fixture.emit({type:'removed',reason:'empty',removedAt:now});
   await advance(4999);
   expect(fixture.room().state.seats[0].twin.find((c:TwinCard)=>c.ref===man.ref)?.zone).toBe('monster');
   await advance(1);
   const moves=fixture.post.mock.calls.map(([p]:any[])=>p).filter((p:any)=>p.type==='twin.move'&&p.cardRef===man.ref);
   expect(moves).toEqual([expect.objectContaining({zone:'graveyard'})]);
   const gy=fixture.room().state.seats[0].twin.filter((c:any)=>c.zone==='graveyard');
   expect(gy.map((c:any)=>c.name)).toEqual([cards[1].name,cards[0].name]);
   expect(fixture.post.mock.calls.map(([p]:any[])=>p.type)).not.toContain('pile.order');
  }finally{fixture.dispose();vi.mocked(performance.now).mockRestore();vi.useRealTimers();}
 });
 it('a field card whose removal proof comes late after a Spell landed on the GY opens the destination picker, never the hand',async()=>{
  const landed=cards[2];
  const man={ref:'man',zone:'monster',slot:2,cardId:cards[0].passcode,name:cards[0].name,faceUp:true,position:'attack'};
  const fixture=await typedWatcherFixture(cards[0],'M2',[man],'moved');
  let now=performance.now();
  vi.useFakeTimers();
  try{
   vi.spyOn(performance,'now').mockImplementation(()=>now);
   const advance=(ms:number)=>act(async()=>{now+=ms;await vi.advanceTimersByTimeAsync(ms);});
   await advance(2500);
   const watch=state.fieldWatch.watch;
   watch.getSnapshot=()=>watch.snapshot;watch.isRemoved=(id:string)=>id===man.ref&&fixture.track.removed;
   Object.assign(fixture.track,{removed:true,visible:false,lastSeen:now});
   await advance(1300);
   // Another card lands on the GY 1.3 s after the field card was last seen; the camera cannot say which card is which.
   const track=fixture.addTrack({id:'landed',zone:'GY',cardId:landed.cardId,state:'identified',removed:false,visible:true,firstSeen:now,lastSeen:now,restSince:now});
   Object.assign(watch.snapshot,{lastFullAt:now,pileTouchedAt:{GY:now},pileContactAt:{GY:now}});
   await fixture.emit({type:'placed',track:{...track}});
   await advance(1600);
   await fixture.emit({type:'removed',reason:'empty',removedAt:now});
   await advance(1500);
   expect(screen.getByRole('group',{name:`${man.name} left — choose where it went`})).toHaveTextContent('→ GY in 4 s');
   expect(fixture.post.mock.calls.map(([p]:any[])=>p).filter((p:any)=>p.type==='twin.move'&&p.cardRef===man.ref)).toEqual([]);
   expect(fixture.room().state.seats[0].twin.find((c:any)=>c.ref===man.ref)?.zone).toBe('monster');
  }finally{fixture.dispose();vi.mocked(performance.now).mockRestore();vi.useRealTimers();}
 });
 it('two field cards sent to the GY one after the other each land there within 1 s of the pile sighting, newest on top',async()=>{
  const a={ref:'send-a',zone:'monster',slot:1,cardId:cards[0].passcode,name:cards[0].name,faceUp:true,position:'attack'},b={...a,ref:'send-b',slot:2,cardId:cards[1].passcode,name:cards[1].name};
  const fixture=await typedWatcherFixture(cards[0],'M1',[a,b],'moved');
  let now=performance.now();
  vi.useFakeTimers();
  try{
   vi.spyOn(performance,'now').mockImplementation(()=>now);
   const advance=(ms:number)=>act(async()=>{now+=ms;await vi.advanceTimersByTimeAsync(ms);});
   await advance(2500);
   const watch=state.fieldWatch.watch;
   watch.getSnapshot=()=>watch.snapshot;watch.isRemoved=(id:string)=>[a.ref,b.ref].includes(id)&&watch.getTrack(id)?.removed;
   const trackB=fixture.addTrack({id:b.ref,zone:'M2',cardId:cards[1].cardId,state:'identified',removed:false,visible:true,firstSeen:0,lastSeen:now});
   const gone=async(track:any,gy:string)=>{
    Object.assign(track,{removed:true,visible:false,lastSeen:now-200,removedAt:now});
    await fixture.emit({type:'removed',reason:'empty',removedAt:now,track:{...track}});
    await advance(500);
    const landed=fixture.addTrack({id:gy,zone:'GY',cardId:undefined,state:'candidate',removed:false,visible:true,firstSeen:now,lastSeen:now,restSince:now});
    Object.assign(watch.snapshot,{lastFullAt:now,pileTouchedAt:{GY:now},pileContactAt:{GY:now}});
    const seenAt=now;
    for(let waited=0;waited<1000&&!fixture.room().state.seats[0].twin.some((c:any)=>c.ref===track.id&&c.zone==='graveyard');waited+=100)await advance(100);
    expect(fixture.room().state.seats[0].twin.find((c:any)=>c.ref===track.id)?.zone).toBe('graveyard');
    expect(now-seenAt).toBeLessThanOrEqual(1000);
    return landed;
   };
   await gone(fixture.track,'gy-1');
   await advance(300);
   await gone(trackB,'gy-2');
   await advance(5000);
   const pile=fixture.room().state.seats[0].twin.filter((c:any)=>c.zone==='graveyard').map((c:any)=>c.ref);
   expect(pile.filter((ref:string)=>[a.ref,b.ref].includes(ref))).toEqual([a.ref,b.ref]);
   const moves=fixture.post.mock.calls.map(([p]:any[])=>p).filter((p:any)=>p.type==='twin.move');
   expect(moves).toEqual([a,b].map(card=>expect.objectContaining({cardRef:card.ref,zone:'graveyard',source:'auto'})));
  }finally{fixture.dispose();vi.mocked(performance.now).mockRestore();vi.useRealTimers();}
 });
 it('a pile card the camera shows right after a departure settles the move at once, and the stand-in goes (one card, one pile)',async()=>{
  const old={ref:'left-field',zone:'spell-trap',slot:4,cardId:41420027,name:'Solemn Judgment',faceUp:true,position:'attack'};
  const fixture=await typedWatcherFixture(zoneEntries[0],'M4',[old],'moved');
  try{
   Object.assign(fixture.track,{removed:true,visible:false});state.fieldWatch.watch.isRemoved=(id:string)=>id===fixture.track.id||id===old.ref;fixture.refresh();
   await fixture.emit({type:'removed'});
   expect(fixture.post).not.toHaveBeenCalled();
   const at=performance.now();
   fixture.addTrack({id:'fw-1',zone:'BANISHED',faceDown:true,cardId:undefined,state:'identified',visible:true,removed:false,
    firstSeen:at,restSince:at,setEvidence:committedBack});
   fixture.setTwins([old,{ref:'fw-1',zone:'banished',faceUp:false,position:'attack'}]);
   await waitFor(()=>expect(fixture.post.mock.calls.map(([p]:any[])=>p.type)).toEqual(['twin.move','twin.remove']),{timeout:700});
   expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining({ref:old.ref,zone:'banished',faceUp:false})]);
  }finally{fixture.dispose();}
 },10_000);
 it('leaves a completed hand departure alone when an unrelated unread pile card appears later',async()=>{
  const old={ref:'left-field',zone:'spell-trap',slot:4,cardId:41420027,name:'Solemn Judgment',faceUp:true,position:'attack'};
  const fixture=await typedWatcherFixture(zoneEntries[0],'M4',[old],'moved');
  try{
   Object.assign(fixture.track,{removed:true,visible:false});state.fieldWatch.watch.isRemoved=(id:string)=>id===fixture.track.id||id===old.ref;fixture.refresh();
   await fixture.emit({type:'removed'});
   await screen.findByRole('button',{name:'Hand'},{timeout:6000});
   expect(fixture.post).not.toHaveBeenCalled();
   expect(fixture.room().state.seats[0].twin).toEqual([old]);
   await chooseHand(fixture,old.ref);fixture.refresh();
   fixture.addTrack({id:'fw-1',zone:'GY',faceDown:false,cardId:undefined,state:'candidate',visible:true,removed:false,firstSeen:performance.now()});
   fixture.setTwins([...fixture.room().state.seats[0].twin,{ref:'fw-1',zone:'graveyard',faceUp:true,position:'attack'}]);
   expect(fixture.post.mock.calls.map(([p]:any[])=>p.type)).toEqual(['twin.move']);
   expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining({ref:old.ref,zone:'hand'}),expect.objectContaining({ref:'fw-1',zone:'graveyard'})]);
  }finally{fixture.dispose();}
 },15_000);
 it('an unread pile arrival after two completed hand departures needs no correction prompt',async()=>{
  const a={ref:'left-a',zone:'spell-trap',slot:4,cardId:41420027,name:'Solemn Judgment',faceUp:true,position:'attack'},b={...a,ref:'left-b',slot:3,cardId:55144522,name:'Pot of Greed'};
  const fixture=await typedWatcherFixture(zoneEntries[0],'M4',[a,b],'moved');
  try{
   state.fieldWatch.watch.isRemoved=()=>true;
   for(const old of [a,b]){
    Object.assign(fixture.track,{id:old.ref,removed:true,visible:false});fixture.refresh();
    await fixture.emit({type:'removed'});
    await screen.findByRole('group',{name:`${old.name} left — choose where it went`});
    await chooseHand(fixture,old.ref);fixture.refresh();
   }
   fixture.addTrack({id:'fw-1',zone:'GY',faceDown:false,cardId:undefined,state:'candidate',visible:true,removed:false,firstSeen:performance.now()});
   fixture.setTwins([...fixture.room().state.seats[0].twin,{ref:'fw-1',zone:'graveyard',faceUp:true,position:'attack'}]);
   expect(screen.queryByTestId('leave-choice')).toBeNull();
   expect(fixture.post.mock.calls.map(([p]:any[])=>p.type)).toEqual(['twin.move','twin.move']);
  }finally{fixture.dispose();}
 },20_000);
 it('keeps a departed card in its slot until the player chooses a destination',async()=>{
  const old={ref:'left-field',zone:'spell-trap',slot:4,cardId:41420027,name:'Solemn Judgment',faceUp:true,position:'attack'};
  const fixture=await typedWatcherFixture(zoneEntries[0],'M4',[old],'moved');
  try{
   Object.assign(fixture.track,{removed:true,visible:false});state.fieldWatch.watch.isRemoved=()=>true;fixture.refresh();
   await fixture.emit({type:'removed'});
   await screen.findByRole('button',{name:'Hand'},{timeout:6000});
   expect(fixture.post).not.toHaveBeenCalled();
   expect(fixture.room().state.seats[0].twin).toEqual([old]);
   const chip=screen.getByRole('group',{name:`${old.name} left — choose where it went`});
   fireEvent.click(within(chip).getByRole('button',{name:'More…'}));
   await act(async()=>{fireEvent.click(within(chip).getByRole('button',{name:'Banished face-down'}));});
   expect(fixture.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    type:'twin.move',cardRef:old.ref,zone:'banished',faceUp:false,cam:expect.objectContaining({by:'player'}),
   }),expect.anything());
   expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining({ref:old.ref,zone:'banished',faceUp:false})]);
  }finally{fixture.dispose();}
 },10_000);
 it('retains physical hints in memory when session storage is unavailable',async()=>{
  const blocked=vi.spyOn(Storage.prototype,'setItem').mockImplementation(()=>{throw new Error('Storage unavailable');});const fixture=await typedWatcherFixture(zoneEntries[0],'M4');try{await fixture.emit();await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());fixture.switchCamera();expect(fixture.known()[0].zone).toBe('M4');expect(sessionStorage.getItem(physicalHintsKey)).toBeNull();}finally{blocked.mockRestore();fixture.dispose();}
 });
 it('does not reuse another room\'s hints for the same ref',async()=>{
  sessionStorage.setItem('dd-field-physical:v1:g:another-room:0',JSON.stringify({old:'M4'}));const fixture=await typedWatcherFixture(zoneEntries[0],'M4',[{ref:'old',zone:'spell-trap',slot:4,cardId:41420027,faceUp:true,position:'attack'}]);try{expect(fixture.known()[0].zone).toBe('S4');}finally{fixture.dispose();}
 });
 it.each(['{','[]','{"old":"M99"}','{"old":{"zone":"M4","cardId":"41420027"}}'])('ignores invalid physical-hint storage %s without inferring a cross-row binding',async stored=>{
  sessionStorage.setItem(physicalHintsKey,stored);const fixture=await typedWatcherFixture(zoneEntries[0],'M4',[{ref:'old',zone:'spell-trap',slot:4,cardId:41420027,faceUp:true,position:'attack'}]);try{expect(fixture.known()[0]).toMatchObject({id:'old',zone:'S4'});expect(fixture.known()[0]).not.toHaveProperty('card');}finally{fixture.dispose();}
 });
});

// One integration scenario for the physical GY destination and its best-match twin.
it('a placed best match follows its physical card into GY with one ref and no prompt',async()=>{
 const fixture=await typedWatcherFixture(zoneEntries[0],'M4');
 try{
  fixture.track.bestMatch=true;await fixture.emit();await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());
  expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining({ref:fixture.track.id,zone:'spell-trap',slot:4,bestMatch:true})]);
  expect(screen.getByText(/Best match.*placed/)).toBeInTheDocument();
  // Legal by type: a Trap seen in M4 goes to S4, and the log line says why (one action, no prompt).
  expect(fixture.post.mock.calls[0][0]).toMatchObject({type:'twin.place',zoneRule:'Trap → S4'});
  fixture.track.zone='GY';await fixture.emit({type:'moved'});
  await waitFor(()=>expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining({ref:fixture.track.id,zone:'graveyard',bestMatch:true})]));
  expect(fixture.post.mock.calls.map(([action]:any)=>action.type)).toEqual(['twin.place','twin.move']);
  expect(screen.queryByTestId('field-watcher-prompt')).not.toBeInTheDocument();
 }finally{fixture.dispose();}
});


it.each([false,true])('field diagnostics require server-confirmed owner permission (%s)',async diagnosticsAllowed=>{
 const fixture=await typedWatcherFixture(zoneEntries[0],'M4',[],'prompt',undefined,undefined,diagnosticsAllowed);
 try {
  await fixture.emit({result:{cropJpeg:'local-diagnostic-crop',tier:'not sure',candidates:[{cardId:zoneEntries[0].cardId,score:.9}],timingsMs:{total:100}}});
  const uploads=fetcher.mock.calls.filter(([url])=>url==='/api/remote-vision/diagnostics');
  expect(uploads).toHaveLength(diagnosticsAllowed?1:0);
  expect(fixture.post).not.toHaveBeenCalled();
 }finally{fixture.dispose();}
});


it('keeps the track through a local read and an authoritative named placement',async()=>{
 const fixture=await typedWatcherFixture(zoneEntries[0],'M4');
 const watch=state.fieldWatch.watch;
 const forget=vi.fn(()=>{watch.snapshot.tracks=[];watch.getTrack=()=>undefined;});watch.forget=forget;
 try{
  fixture.refreshAfterPosts();
  Object.assign(fixture.track,{state:'candidate',cardId:undefined,visible:false});
  await fixture.emit({type:'reading'});
  expect(fixture.post).not.toHaveBeenCalled();
  expect(fixture.room().state.seats[0].twin).toEqual([]);
  fixture.refresh();
  Object.assign(fixture.track,{state:'identified',cardId:'41420027',visible:true});
  await fixture.emit({type:'placed'});
  await waitFor(()=>expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining({ref:'physical-typed',cardId:41420027,zone:'spell-trap',slot:4})]));
  expect(forget).not.toHaveBeenCalled();expect(fixture.confirm).toHaveBeenCalledOnce();
  fixture.setTwins([]);expect(forget).toHaveBeenCalledExactlyOnceWith('physical-typed');
 }finally{fixture.dispose();}
});
it.each(['auto-undo','player Undo','player removal'] as const)('blocks a placed card after its %s only when the player took it off',async removal=>{
 const rollback=removal==='auto-undo';
 let nudge=rollback;
 const fixture:Awaited<ReturnType<typeof typedWatcherFixture>>=await typedWatcherFixture(zoneEntries[0],'S3',[],'placed',undefined,async proposal=>{
  // The track changes once, while the placement is on its way to the server.
  if(nudge&&proposal.type==='twin.place'){nudge=false;Object.assign(fixture.track,{revision:1});}
 });
 const watch=state.fieldWatch.watch;
 watch.forget.mockImplementation((id:string)=>{watch.snapshot.tracks=watch.snapshot.tracks.filter((t:{id:string})=>t.id!==id);watch.getTrack=()=>undefined;});
 const placed=()=>fixture.room().state.seats[0].twin;
 try{
  fixture.refreshAfterPosts();
  await fixture.emit();
  if(!rollback){
   await waitFor(()=>expect(placed()).toHaveLength(1));
   const actionId=fixture.room().state.undo!.actionId;
   // Sent past the local queue (a second device): no local correction hold covers the card.
   await act(async()=>{await fixture.post(removal==='player Undo'
    ?{type:'undo',actorSeat:0,targetActionId:actionId,cam:{sentAt:1,by:'player',ui:'undo'}}
    :{type:'twin.remove',actorSeat:0,seat:0,cardRef:'physical-typed'});});
  }
  await waitFor(()=>expect(watch.forget).toHaveBeenCalled());
  expect(placed()).toEqual([]);
  if(rollback){
   expect(fixture.post).toHaveBeenCalledWith(expect.objectContaining({type:'undo',cam:expect.objectContaining({ui:'auto-undo'})}),expect.anything());
   expect(watch.forget).toHaveBeenCalledExactlyOnceWith('physical-typed',{suppress:false});
   // The card still rests in S3: the next read of it places it again.
   const again=fixture.addTrack({id:'physical-again',revision:0});
   await fixture.emit({track:{...again}});
   await waitFor(()=>expect(placed()).toEqual([expect.objectContaining({ref:'physical-again',zone:'spell-trap',slot:3})]));
  }else expect(watch.forget).toHaveBeenCalledExactlyOnceWith('physical-typed');
 }finally{fixture.dispose();}
});
it.each(['auto-undo','player Undo'] as const)('holds a flipped card after its %s only when the player undid it',async undo=>{
 const old={ref:'undone-flip',zone:'spell-trap',slot:4,cardId:41420027,name:'Solemn Judgment',faceUp:true,position:'attack'};
 const fixture=await typedWatcherFixture(zoneEntries[0],'S4',[old],'moved');
 try{
  fixture.refreshAfterPosts();
  await act(async()=>{await fixture.post({type:'twin.flip',actorSeat:0,seat:0,cardRef:old.ref,faceUp:false,source:'auto'});});
  const targetActionId=fixture.room().state.undo!.actionId;
  await act(async()=>{await fixture.post({type:'undo',actorSeat:0,targetActionId,cam:{sentAt:1,by:undo==='auto-undo'?'camera':'player',ui:undo==='auto-undo'?'auto-undo':'undo'}});});
  expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining({ref:old.ref,faceUp:true})]);
  fixture.post.mockClear();
  // The real card now rests face-down: the camera follows it unless the player holds the face.
  Object.assign(fixture.track,{faceDown:true,cardId:undefined,revision:1,setEvidence:committedBack});
  await fixture.emit({type:'flipped'});
  if(undo==='auto-undo')await waitFor(()=>expect(fixture.post).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({type:'twin.flip',cardRef:old.ref,faceUp:false}),expect.anything()));
  else expect(fixture.post).not.toHaveBeenCalled();
  expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining({ref:old.ref,faceUp:undo!=='auto-undo'})]);
 }finally{fixture.dispose();}
});
it('publishes a named card in its observed slot with one write',async()=>{
 const fixture=await typedWatcherFixture(cards[0],'M4');
 try{
  Object.assign(fixture.track,{state:'candidate',cardId:undefined,visible:false});
  await fixture.emit({type:'reading'});
  expect(fixture.post).not.toHaveBeenCalled();
  expect(fixture.room().state.seats[0].twin).toEqual([]);
  const ref=fixture.track.id;
  Object.assign(fixture.track,{state:'identified',cardId:cards[0].cardId,visible:true});
  await fixture.emit({type:'placed'});
  await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());
  expect(fixture.post.mock.calls.map(([proposal])=>proposal.type)).toEqual(['twin.place']);
  expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining({ref,cardId:46986414,zone:'monster',slot:4})]);
 }finally{fixture.dispose();}
});

it('the Debug profile row carries the card trace: stable, read start and end, source, tier and publish',async()=>{
  const {useFieldProfile}=await import("../src/lib/remote/field-profile");
  const {result}=renderHook(()=>useFieldProfile());
  act(()=>{window.dispatchEvent(new CustomEvent("remote-field-latency",{detail:{id:"s:7:placed",stage:"watcher",type:"placed",originAt:0,elapsedMs:0,
    stagesMs:{stable:120,embedStart:300,searchDone:520,commit:700},durationsMs:{readMs:210,embedCount:1,"hold.hand":80},notes:{source:"deck",tier:"sure"}}}));});
  expect(result.current.last?.trace).toEqual({stable:120,readStart:300,readEnd:520,publish:700,source:"deck",tier:"sure"});
});

it.each([['Set card',false],['Not a card',false],['Not a card',true]] as const)('an uncertain Set waits for the presence choice: %s (existing %s)',async(choice,existing)=>{
 const twins=existing?[{ref:'physical-typed',zone:'monster',slot:3,faceUp:false,position:'defense'}]:[];
 const f=await typedWatcherFixture(cards[0],'M3',twins,'prompt');
 const evidence={detector:.824,pixel:'unknown',pixelConfidence:0,sd:42.77,backDistance:null,positive:false,basis:'none',decision:'prompted'};
 Object.assign(f.track,{faceDown:true,cardId:undefined,setEvidence:evidence});
 const fixture=state.fieldWatch;
 fixture.watch.acceptSet=vi.fn(()=>{f.track.setEvidence={...evidence,basis:'player',decision:'committed'};return true;});
 fixture.watch.notACard=vi.fn(()=>{f.track.state='dismissed';f.track.visible=false;});
 try{
  await f.emit({reason:'card-presence',result:undefined});
  expect(screen.getByRole('group',{name:'Card here?'})).toBeTruthy();expect(f.post).not.toHaveBeenCalled();expect(f.room().state.seats[0].twin).toHaveLength(existing?1:0);
  fireEvent.keyDown(screen.getByRole('group',{name:'Card here?'}),{key:'Escape'});expect(fixture.watch.notACard).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:choice}));
  if(choice==='Not a card'){
   await waitFor(()=>expect(fixture.watch.notACard).toHaveBeenCalledWith(f.track.id));if(existing)await waitFor(()=>expect(f.post).toHaveBeenCalledWith(expect.objectContaining({type:'twin.remove',cam:expect.objectContaining({by:'player',ui:'not-a-card'})}),expect.any(String)));else expect(f.post).not.toHaveBeenCalled();expect(f.room().state.seats[0].twin).toHaveLength(0);
  }else{
   await waitFor(()=>expect(f.confirm).toHaveBeenCalledOnce());
   expect(f.room().state.seats[0].twin).toHaveLength(1);expect(f.room().state.seats[0].twin[0]).toMatchObject({zone:'monster',slot:3,faceUp:false,position:'defense'});
   expect(f.post.mock.calls[0][0]).toMatchObject({type:'twin.place',source:'auto',cam:{by:'player',ui:'set-card',set:{decision:'committed',basis:'player'}}});
  }
 }finally{f.dispose();}
});

it('Not a card remembers the physical region while Auto-detect is off',async()=>{
 const {loadSetMemory}=await import('../src/lib/remote/set-card-settings');
 const {result,unmount}=renderHook(()=>useFieldWatcher({owner:false,active:false,seatKey:'off-seat',duelKey:'off-duel',deviceKey:'off-camera',create:async()=>null,onEvent:()=>{}}));
 act(()=>result.current.notACard('old-phantom','M3'));
 expect(loadSetMemory('dd-field-set-memory:v1:off-seat:off-duel:off-camera').ignored).toMatchObject([{source:'player',clear:false}]);unmount();
});


it('shows a local Reading cue without a board write and suppresses it after manual removal',async()=>{
 const {useFieldGhosts}=await import('../src/lib/remote/field-ghosts');
 const ready=deferred<void>();let wait=true;
 const fixture=await typedWatcherFixture(cards[0],'M4',[],'placed',undefined,async proposal=>{if(wait&&proposal.type==='twin.place')await ready.promise;});
 const ghosts=renderHook(()=>useFieldGhosts('0'));
 try{
  Object.assign(fixture.track,{state:'candidate',cardId:undefined,visible:true,restSince:0});
  await fixture.emit({type:'reading'});
  expect(ghosts.result.current).toEqual([expect.objectContaining({id:'physical-typed',zone:'monster',slot:4,faceDown:false})]);
  expect(fixture.room().state.seats[0].twin).toHaveLength(0);
  expect(fixture.post).not.toHaveBeenCalled();
  Object.assign(fixture.track,{state:'identified',cardId:cards[0].cardId});
  await fixture.emit({type:'placed'});
  expect(fixture.post).toHaveBeenCalledOnce();
  expect(fixture.room().state.seats[0].twin).toHaveLength(0);
  await act(async()=>{wait=false;ready.resolve();await ready.promise;});
  await waitFor(()=>expect(fixture.room().state.seats[0].twin).toHaveLength(1));
  await act(async()=>{await fixture.action({type:'twin.remove',actorSeat:0,seat:0,cardRef:'physical-typed'});});fixture.refresh();
  Object.assign(fixture.track,{state:'candidate',cardId:undefined});
  await fixture.emit({type:'reading'});
  expect(ghosts.result.current).toEqual([]);expect(fixture.room().state.seats[0].twin).toHaveLength(0);
 }finally{ready.resolve();ghosts.unmount();fixture.dispose();}
});

it('an occupied zone gets one Changed here cue, opens manual actions, clears on a hold, and leaves camera placements running',async()=>{
 const {onManualZoneRequest}=await import('../src/lib/remote/manual-moves');
 const old={ref:'confirmed-zone',zone:'monster',slot:4,cardId:46986414,name:'Dark Magician',faceUp:true,position:'attack'};
 const field=document.createElement('div');field.dataset.testid='field-0';field.innerHTML='<div data-zone="m4"></div>';document.body.append(field);
 const request=vi.fn(),stop=onManualZoneRequest(request);
 const fixture=await typedWatcherFixture(cards[0],'M4',[old],'prompt');
 try{
  Object.assign(fixture.track,{state:'candidate',cardId:undefined,restSince:0,visible:true});fixture.refresh();
  const cue=await screen.findByRole('button',{name:'Changed here: Main Monster Zone 4'},{timeout:4000});
  expect(screen.getAllByTestId('zone-changed')).toHaveLength(1);expect(screen.queryByTestId('field-watcher-prompt')).toBeNull();expect(fixture.post).not.toHaveBeenCalled();
  fireEvent.click(cue);expect(request).toHaveBeenCalledWith({seat:0,zone:'M4',actions:true});
  Object.assign(fixture.track,{state:'identified',bestMatch:true,cardId:'89631139'});await fixture.emit({type:'placed'});expect(fixture.post).not.toHaveBeenCalled();
  await act(async()=>{await fixture.action({type:'twin.flip',actorSeat:0,seat:0,cardRef:old.ref,faceUp:false});});fixture.refresh();
  await waitFor(()=>expect(screen.queryByTestId('zone-changed')).toBeNull());
  Object.assign(fixture.track,{id:'normal-placement',zone:'M2',state:'identified',cardId:'89631139',faceDown:false,bestMatch:false});fixture.refresh();
  await fixture.emit({type:'placed',result:{...result,tier:'sure',candidates:[{cardId:'89631139',score:.99}]}});await waitFor(()=>expect(fixture.room().state.seats[0].twin.some((c:any)=>c.ref==='normal-placement'&&c.slot===2)).toBe(true));
 }finally{stop();fixture.dispose();field.remove();}
},20_000);

it('a sure correction of an unsure name is one identification, even when the new card type prefers another row',async()=>{
 const choices=[{cardId:41420027,name:'Solemn Judgment',score:.72},{cardId:46986414,name:'Dark Magician',score:.58}];
 const old={ref:'physical-typed',zone:'spell-trap',slot:4,faceUp:true,position:'attack',cardId:41420027,name:'Solemn Judgment',nameCandidates:choices};
 const fixture=await typedWatcherFixture(cards[0],'S4',[old]);
 try{
  await fixture.emit({result:{...result,tier:'sure',candidates:[{cardId:cards[0].cardId,score:.99}]}});
  await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());
  expect(fixture.post.mock.calls.map(([proposal])=>proposal.type)).toEqual(['card.identified']);
  expect(fixture.room().state.seats[0].twin).toEqual([expect.objectContaining({ref:old.ref,zone:'spell-trap',slot:4,cardId:46986414})]);
  expect(fixture.room().state.seats[0].twin[0].nameCandidates).toBeUndefined();
  await fixture.action({type:'undo',actorSeat:0,targetActionId:fixture.room().state.undo.actionId});
  expect(fixture.room().state.seats[0].twin[0]).toMatchObject({ref:old.ref,cardId:41420027,nameCandidates:choices});
 }finally{fixture.dispose();}
});

it('saves the watcher tentative candidates on the real twin through the owner action queue',async()=>{
 const fixture=await typedWatcherFixture(cards[0],'M4');
 try{
  Object.assign(fixture.track,{bestMatch:true,nameCandidates:[{cardId:cards[0].cardId,score:.72},{cardId:cards[1].cardId,score:.55}]});
  await fixture.emit({result:{...result,tier:'low match'}});
  await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledOnce());
  expect(fixture.post.mock.calls.map(([proposal])=>proposal.type)).toEqual(['twin.place']);
  expect(fixture.room().state.seats[0].twin[0].nameCandidates).toEqual([{cardId:46986414,name:'Dark Magician',score:.72},{cardId:89631139,name:'Blue-Eyes White Dragon',score:.55}]);
 }finally{fixture.dispose();}
});

it('withdraws an unanswered name question on a sure read and keeps a confirmed name on Keep',async()=>{
 for(const locked of [undefined,cards[1]]){
  const ref='physical-typed',location={zone:'monster',slot:4};
  const twins=locked?[{ref,...location,cardId:locked.passcode,name:locked.name,faceUp:true,position:'attack',identityConfirmed:{seat:0,...location}}]:[];
  const observed=locked?zoneEntries[1]:cards[0];
  const fixture=await typedWatcherFixture(observed,'M4',twins,'prompt');
  try{
   await fixture.emit({type:'prompt',reason:'uncertain',result:{...result,tier:'low match'}});
   if(locked){
    expect(screen.queryByTestId('field-watcher-prompt')).toBeNull();
    Object.assign(fixture.track,{state:'identified',cardId:observed.cardId,restSince:0});
    await fixture.emit({type:'placed',result:{...result,tier:'sure',candidates:[{cardId:observed.cardId,score:.99}]}});
    await screen.findByTestId('different-field-card');
    Object.assign(fixture.track,{revision:1});
    await fixture.emit({type:'placed',result:{...result,tier:'sure',candidates:[{cardId:observed.cardId,score:.99}]}});
    const replacement=await screen.findByTestId('different-field-card');
    fireEvent.click(within(replacement).getByRole('button',{name:'Keep'}));
    Object.assign(fixture.track,{revision:2});
    await fixture.emit({type:'placed',result:{...result,tier:'sure',candidates:[{cardId:observed.cardId,score:.99}]}});
    expect(screen.queryByTestId('different-field-card')).toBeNull();
    Object.assign(fixture.track,{revision:3,cardId:cards[0].cardId});
    await fixture.emit({type:'placed',result:{...result,tier:'sure',candidates:[{cardId:cards[0].cardId,score:.99}]}});
    expect(await screen.findByTestId('different-field-card')).toHaveTextContent(cards[0].name);
    expect(fixture.post).not.toHaveBeenCalled();
    expect(fixture.room().state.seats[0].twin).toEqual(twins);
    continue;
   }
   await screen.findByTestId('field-watcher-prompt');
   Object.assign(fixture.track,{state:'identified',cardId:observed.cardId});
   await fixture.emit({type:'placed',result:{...result,tier:'sure'}});
   await waitFor(()=>expect(fixture.confirm).toHaveBeenCalledExactlyOnceWith(ref,observed.cardId,ref,false));
   expect(fixture.track.cardId).toBe(observed.cardId);
   expect(screen.queryByTestId('field-watcher-prompt')).toBeNull();
   expect(fixture.post.mock.calls.map(([proposal])=>proposal.type)).toEqual(['twin.place']);
  }finally{fixture.dispose();}
 }
});

describe('DuelCam Activity field clearing',()=>{
 const man={ref:'man',zone:'monster',slot:2,cardId:cards[0].passcode,name:cards[0].name,faceUp:true,position:'attack'};
 const back={ref:'lifted-set',zone:'spell-trap',slot:4,faceUp:false,position:'attack'};
 async function activityFixture(run:(f:Awaited<ReturnType<typeof typedWatcherFixture>>,advance:(ms:number)=>Promise<void>,clock:()=>number)=>Promise<void>){
  const {setActivityRuntime}=await import('../src/lib/activity/runtime');
  setActivityRuntime({publicOrigin:'https://duel.test',navigate:()=>{},openExternal:()=>{}});
  // The server stamps the time of an action; the parked card's age comes from it.
  const fixture=await typedWatcherFixture(cards[0],'M2',[{...man},{...back}],'moved',undefined,async proposal=>{proposal.at=Date.now();});
  let now=performance.now();
  vi.useFakeTimers();
  try{
   vi.spyOn(performance,'now').mockImplementation(()=>now);
   const advance=async(ms:number)=>{for(let left=ms;left>0;left-=100)await act(async()=>{const step=Math.min(100,left);now+=step;await vi.advanceTimersByTimeAsync(step);});};
   await advance(2500);
   await run(fixture,advance,()=>now);
  }finally{fixture.dispose();vi.mocked(performance.now).mockRestore();vi.useRealTimers();setActivityRuntime(null);}
 }
 const zoneOf=(fixture:Awaited<ReturnType<typeof typedWatcherFixture>>,ref:string)=>fixture.room().state.seats[0].twin.find((c:any)=>c.ref===ref)?.zone;
 it.each([true,false])('with automatic piles off, clears a lifted card quietly with no pile entry, and Undo puts it back (DuelCam: %s)',async activity=>{
  const {RecentDepartures}=await import('../src/components/remote/ui/recent-departures'),{setActivityRuntime}=await import('../src/lib/activity/runtime');
  setAutoPiles(false);
  await activityFixture(async(fixture,advance,clock)=>{
   if(!activity){setActivityRuntime(null);fixture.refresh();}
   const watch=state.fieldWatch.watch;
   watch.getSnapshot=()=>watch.snapshot;watch.isRemoved=(id:string)=>id===man.ref&&fixture.track.removed;
   Object.assign(fixture.track,{removed:true,visible:false,lastSeen:clock()});
   // The camera reports an empty cell, or follows the card itself into the Graveyard.
   if(activity)await fixture.emit({type:'removed',reason:'empty',removedAt:clock(),track:{...fixture.track}});
   else{Object.assign(fixture.track,{removed:false,visible:true,zone:'GY'});await fixture.emit({type:'moved',track:{...fixture.track}});}
   // The card then shows on the Graveyard, and an unknown one on the Banished pile.
   const top=fixture.addTrack({id:'gy-man',zone:'GY',cardId:cards[0].cardId,faceDown:false,state:'identified',removed:false,visible:true,firstSeen:clock(),lastSeen:clock(),restSince:clock()});
   await fixture.emit({type:'placed',track:{...top}});
   await fixture.emit({type:'prompt',reason:'uncertain',result:undefined,track:{...top,id:'banished-unknown',zone:'BANISHED',cardId:undefined,state:'prompt'}});
   await advance(2000);
   expect(zoneOf(fixture,man.ref)).toBe('departing');
   await act(async()=>fixture.refresh());
   render(<RecentDepartures room={fixture.room()} seat={0} onAction={vi.fn()}/>);
   for(const id of ['recent-departures','field-departures','field-departure-toast','field-watcher-prompt'])expect(screen.queryByTestId(id)).toBeNull();
   await advance(11_000);
   expect(zoneOf(fixture,man.ref)).toBeUndefined();
   expect(zoneOf(fixture,back.ref)).toBe('spell-trap');
   const sent=fixture.post.mock.calls.map(([p]:any[])=>p);
   expect(sent.map((p:any)=>[p.type,p.zone])).toEqual([['twin.move','departing'],['twin.remove',undefined]]);
   const retired=fixture.room().events.at(-1);
   await act(async()=>{await fixture.action({type:'undo',actorSeat:0,targetActionId:retired.id});fixture.refresh();});
   await advance(500);
   expect(zoneOf(fixture,man.ref)).toBe('monster');
  });
 });
 it('with automatic piles off, an Xyz Monster that left takes its materials with it, and Undo brings all of them back',async()=>{
  setAutoPiles(false);
  await activityFixture(async(fixture,advance,clock)=>{
   const watch=state.fieldWatch.watch;
   const under='under-xyz';
   await act(async()=>{await fixture.action({type:'twin.place',actorSeat:0,seat:0,zone:'monster',card:{ref:under,slot:4,cardId:cards[1].passcode,name:cards[1].name,faceUp:true,position:'attack'}});fixture.refresh();});
   await act(async()=>{await fixture.action({type:'twin.attach',actorSeat:0,seat:0,cardRef:man.ref,kind:'xyz',materialRefs:[under]});fixture.refresh();});
   expect(zoneOf(fixture,under)).toBe('material');
   watch.getSnapshot=()=>watch.snapshot;watch.isRemoved=(id:string)=>id===man.ref&&fixture.track.removed;
   Object.assign(fixture.track,{removed:true,visible:false,lastSeen:clock()});
   await fixture.emit({type:'removed',reason:'empty',removedAt:clock(),track:{...fixture.track}});
   await advance(2000);await act(async()=>fixture.refresh());await advance(11_000);
   expect(fixture.room().state.seats[0].twin.map((c:any)=>c.ref)).toEqual([back.ref]);
   const retired=fixture.room().events.at(-1);
   await act(async()=>{await fixture.action({type:'undo',actorSeat:0,targetActionId:retired.id});fixture.refresh();});
   await advance(500);
   expect(zoneOf(fixture,man.ref)).toBe('monster');
   expect(fixture.room().state.seats[0].twin.find((c:any)=>c.ref===under)).toMatchObject({zone:'material',materialOf:man.ref});
  });
 });
 it('takes lifted cards off the field with no GY when the camera sees no GY card, with one "Left the field" chip',async()=>{
  const {RecentDepartures}=await import('../src/components/remote/ui/recent-departures');
  await activityFixture(async(fixture,advance,clock)=>{
   const watch=state.fieldWatch.watch;
   const set=fixture.addTrack({id:back.ref,zone:'S4',cardId:undefined,faceDown:true,removed:false,visible:true,firstSeen:0,lastSeen:clock()});
   watch.getSnapshot=()=>watch.snapshot;watch.isRemoved=(id:string)=>!!watch.getTrack(id)?.removed;
   for(const track of [fixture.track,set])Object.assign(track,{removed:true,visible:false,lastSeen:clock()});
   // One card with an empty-cell proof, one without any proof.
   await fixture.emit({type:'removed',reason:'empty',removedAt:clock(),track:{...fixture.track}});
   await fixture.emit({type:'removed',removedAt:clock(),track:{...set}});
   expect(screen.queryByTestId('field-departures')).toBeNull();
   await advance(1600);
   expect(zoneOf(fixture,man.ref)).toBe('departing');
   await advance(3000);
   expect(zoneOf(fixture,back.ref)).toBe('departing');
   await advance(20_000);
   const moves=fixture.post.mock.calls.map(([p]:any[])=>p).filter((p:any)=>p.type==='twin.move');
   expect(moves.map((p:any)=>p.zone)).toEqual(['departing','departing']);
   expect(screen.queryByTestId('field-departures')).toBeNull();
   expect(screen.queryByTestId('field-departure-toast')).toBeNull();

   const onAction=vi.fn();
   render(<RecentDepartures room={fixture.room()} seat={0} onAction={onAction}/>);
   const chip=within(screen.getByTestId('recent-departures'));
   fireEvent.click(chip.getByRole('button',{name:'Left the field (2)'}));
   const row=within(chip.getByRole('group',{name:`${man.name} left — choose where it went`}));
   expect(row.getByRole('button',{name:'Undo'})).toBeInTheDocument();
   fireEvent.click(row.getByRole('button',{name:'Hand'}));
   expect(onAction).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({type:'twin.move',cardRef:man.ref,zone:'hand',faceUp:false,fieldDeparture:true}));
  });
 });
 it('asks the compact destination question after Undo restores a parked Activity card',async()=>{
  await activityFixture(async fixture=>{
   const dock=document.createElement('div');document.body.append(dock);
   try{
    state.fieldWatch.dock=dock;
    await act(async()=>{
     await fixture.action({type:'twin.move',actorSeat:0,seat:0,cardRef:man.ref,fieldDeparture:true,source:'auto',zone:'departing'});
     await fixture.action({type:'twin.move',actorSeat:0,seat:0,cardRef:man.ref,fieldDeparture:true,confirmed:true,zone:'graveyard'});
     await fixture.action({type:'undo',actorSeat:0,targetActionId:fixture.room().events.at(-1).id});
     fixture.refresh();
    });
    const question=`${man.name} left — choose where it went`;
    const row=within(dock).getByRole('group',{name:question});
    expect(row).toHaveAttribute('data-notice-prompt',question);
    await act(async()=>{fireEvent.click(within(row).getByRole('button',{name:'Hand'}));});
    expect(zoneOf(fixture,man.ref)).toBe('hand');
   }finally{dock.remove();}
  });
 });
 it('moves a lifted card to the GY when the camera sees it arrive there',async()=>{
  await activityFixture(async(fixture,advance,clock)=>{
   const watch=state.fieldWatch.watch;
   watch.getSnapshot=()=>watch.snapshot;watch.isRemoved=(id:string)=>id===man.ref&&fixture.track.removed;
   Object.assign(fixture.track,{removed:true,visible:false,lastSeen:clock()});
   await fixture.emit({type:'removed',reason:'empty',removedAt:clock(),track:{...fixture.track}});
   await advance(2000);
   expect(zoneOf(fixture,man.ref)).toBe('departing');
   const top=fixture.addTrack({id:'gy-man',zone:'GY',cardId:cards[0].cardId,faceDown:false,state:'identified',removed:false,visible:true,firstSeen:clock(),lastSeen:clock(),restSince:clock()});
   Object.assign(watch.snapshot,{lastFullAt:clock(),pileTouchedAt:{GY:clock()},pileContactAt:{GY:clock()}});
   await fixture.emit({type:'placed',track:{...top}});
   await advance(1000);
   expect(zoneOf(fixture,man.ref)).toBe('graveyard');
   expect(screen.queryByTestId('field-departure-toast')).toBeNull();
  });
 });
});
