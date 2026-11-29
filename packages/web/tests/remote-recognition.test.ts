import { tapRoom } from "./tap-room-fixture";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { recognizeLocalCard } from "../src/components/remote/recognize-card";
import { applyRoomPatch, classifyPatch, createRepairScheduler, remoteChangeNeedsFetch } from "../src/lib/remote/room-mutations";

const ocr = { text: "Dark Magician\n46986414", terminate: vi.fn(), post: vi.fn(), fail: false };
const canvas = { toBlob: (callback: (blob: Blob) => void) => callback(new Blob(["local frame"])) } as HTMLCanvasElement;
beforeEach(() => {
  ocr.fail = false; ocr.text = "Dark Magician\n46986414";
  vi.stubGlobal("Worker", class {
    onmessage: ((event: { data: unknown }) => void) | null = null; onerror: (() => void) | null = null;
    terminate = ocr.terminate;
    postMessage(value: unknown) { ocr.post(value); queueMicrotask(() => { if (ocr.fail) this.onerror?.(); else this.onmessage?.({ data: { text: ocr.text } }); }); }
  });
});
afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); });

it('catalog display lookups opt in to full Extra Deck card facts',async()=>{
  const {loadCards,cardInfo}=await import('../src/components/remote/ui/catalog');
  const card={id:44508094,name:'Stardust Dragon',type:'Dragon / Synchro Effect Monster',frameType:'synchro',race:'Dragon',effectText:'Synchro fixture'};
  const fetcher=vi.fn().mockResolvedValue(Response.json({cards:[card]}));vi.stubGlobal('fetch',fetcher);await loadCards([44508094]);
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({lookupIds:[44508094]});expect(cardInfo(44508094)).toMatchObject(card);
});

it.each(['fetch','response body'] as const)('a hung catalog %s releases the shared action queue after ten seconds',async stage=>{
  vi.useFakeTimers();
  try {
    const {loadCards,cardInfo}=await import('../src/components/remote/ui/catalog'),{createRoomMutationQueue}=await import('../src/lib/remote/room-mutations');
    const id=stage==='fetch'?920000201:920000202,never=new Promise<never>(()=>{});let signal:AbortSignal|undefined,finished=false;
    const response=Response.json({cards:[]});response.json=()=>never;
    const fetcher=vi.fn(async(_url:string,options:RequestInit)=>{signal=options.signal??undefined;return stage==='fetch'?never:response;});vi.stubGlobal('fetch',fetcher);
    const room={lastSeq:0} as any,post=vi.fn(async()=>room),queue=createRoomMutationQueue(()=>room,post);
    const metadata=queue.transaction(async(_room,act)=>{await loadCards([id]);finished=true;if(cardInfo(id))await act({type:'phase.advance',actorSeat:0});});
    const manual=queue.action({type:'phase.advance',actorSeat:0});
    await vi.advanceTimersByTimeAsync(9_999);expect(fetcher).toHaveBeenCalledOnce();expect(finished).toBe(false);expect(post).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);expect(finished).toBe(true);expect(post).toHaveBeenCalledExactlyOnceWith({type:'phase.advance',actorSeat:0},expect.any(String));await Promise.all([metadata,manual]);expect(signal?.aborted).toBe(true);expect(cardInfo(id)).toBeUndefined();
    fetcher.mockResolvedValueOnce(Response.json({cards:[{id,name:'Recovered catalog fixture',type:'Trap Card',frameType:'trap',effectText:''}]}));await loadCards([id]);expect(cardInfo(id)).toMatchObject({id,type:'Trap Card'});expect(fetcher).toHaveBeenCalledTimes(2);
  }finally{vi.useRealTimers();}
});

it("reads a local frame and sends only the public passcode to the existing catalog", async () => {
  const fetcher = vi.fn().mockResolvedValue(Response.json({ cards: [{ id: 46986414, name: "Dark Magician" }] })); vi.stubGlobal("fetch", fetcher);
  expect(await recognizeLocalCard(canvas, new AbortController().signal)).toEqual([{ id: 46986414, name: "Dark Magician" }]);
  expect(ocr.post).toHaveBeenCalledWith({ image: expect.any(Blob) });
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ lookupIds: [46986414] });
  expect(ocr.terminate).toHaveBeenCalledOnce();
});

it("falls back to a read name and always terminates OCR after lookup failure", async () => {
  ocr.text = "Blue Eyes White Dragon";
  const fetcher = vi.fn().mockResolvedValue(Response.json({ error: "Catalog offline" }, { status: 503 })); vi.stubGlobal("fetch", fetcher);
  await expect(recognizeLocalCard(canvas, new AbortController().signal)).rejects.toThrow("Catalog offline");
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ fuzzyName: "Blue Eyes White Dragon", includeExtra: true });
  expect(ocr.terminate).toHaveBeenCalledOnce();
});

it("reports no match without a catalog request for a blank frame", async () => {
  ocr.text = ""; const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher);
  expect(await recognizeLocalCard(canvas, new AbortController().signal)).toEqual([]);
  expect(fetcher).not.toHaveBeenCalled(); expect(ocr.terminate).toHaveBeenCalledOnce();
});

it("cancels an in-flight scan and terminates the worker", async () => {
  const abort = new AbortController(); ocr.post.mockImplementationOnce(() => abort.abort());
  await expect(recognizeLocalCard(canvas, abort.signal)).rejects.toThrow(/cancelled/i);
  expect(ocr.terminate).toHaveBeenCalledOnce();
});

it("terminates its host even if startup fails before any OCR result", async () => {
  ocr.fail = true;
  await expect(recognizeLocalCard(canvas, new AbortController().signal)).rejects.toThrow(/could not start/i);
  expect(ocr.terminate).toHaveBeenCalledOnce();
});

it("releases child workers on a language-load error before Tesseract initialization resolves", async () => {
  const terminated = vi.fn(); const postMessage = vi.fn(); const close = vi.fn();
  const scope = { Worker: class { terminate = terminated; }, postMessage, close, addEventListener: vi.fn(), onmessage: null as null | ((event: unknown) => Promise<void>) };
  runInNewContext(readFileSync(new URL("../public/remote-ocr-worker.js", import.meta.url), "utf8"), {
    self: scope, importScripts: () => {}, Tesseract: { createWorker: async (_lang: string, _mode: number, options: { errorHandler: () => void }) => {
      new scope.Worker(); options.errorHandler(); return new Promise(() => {});
    } },
  });
  void scope.onmessage!({ data: { image: "frame" } });
  expect(terminated).toHaveBeenCalledOnce(); expect(postMessage).toHaveBeenCalledWith({ error: expect.any(String) }); expect(close).toHaveBeenCalledOnce();
});

// Media transport uses the same browser-safe recognition contract as the WS relay.
it("marks missing frames frozen at three seconds and recovers on the next frame", async () => {
  const { FrameHealth } = await import("../src/lib/remote/video-protocol");
  const health = new FrameHealth(100);
  expect(health.frozen(3099)).toBe(false);
  expect(health.frozen(3100)).toBe(true);
  health.frame(3200);
  expect(health.frozen(3201)).toBe(false);
});

it("binds media to authenticated seat metadata rather than names or track labels", async () => {
  const { participantSeat } = await import("../src/lib/remote/video-protocol");
  const members = [{ seat: 1, userId: 12 }];
  const metadata = JSON.stringify({ guildId: "g", tableId: "t", userId: 12, seat: 1 });
  expect(participantSeat("remote-user-12", metadata, "g", "t", members)).toBe(1);
  expect(participantSeat("forged", metadata, "g", "t", members)).toBeUndefined();
  expect(participantSeat("remote-user-12", metadata, "other", "t", members)).toBeUndefined();
  expect(participantSeat("remote-user-12", metadata, "g", "t", [])).toBeUndefined();
});

it("routes requests only to the raw feed owner and accepts one correlated bounded result", async () => {
  const { RecognitionChannel } = await import("../src/lib/remote/video-protocol");
  const sends: { message: unknown; destination?: number }[] = [];
  const result = vi.fn(); const recognize = vi.fn(async () => ({ candidates: [{ cardId: 1, name: "Card", score: 0.9 }], tier: "sure" as const, faceDown: false, covered: false }));
  let now = 0;
  const channel = new RecognitionChannel(1, async (message, destination) => { sends.push({ message, destination }); }, recognize, result, () => now);
  const request = { type: "recognition.request", requestId: "one", feedOwnerSeat: 1, x: 0.4, y: 0.5 } as const;
  await channel.receive(0, request);
  expect(recognize).toHaveBeenCalledWith(request);
  expect(sends[0]).toEqual({ message: { type: "recognition.result", requestId: "one", candidates: [{ cardId: 1, name: "Card", score: 0.9 }], tier: "sure", faceDown: false, covered: false }, destination: undefined });
  await channel.receive(1, sends[0].message);
  expect(result).toHaveBeenCalledTimes(1);
  now = 101; await channel.receive(1, sends[0].message);
  expect(result).toHaveBeenCalledTimes(1);
  await channel.receive(0, { ...request, requestId: "bad", x: 2 });
  expect(recognize).toHaveBeenCalledTimes(1);
  now = 202; await channel.request(0, 0.2, 0.3, "outgoing");
  expect(sends.at(-1)?.destination).toBe(0);
  await channel.receive(2, { type: "recognition.result", requestId: "outgoing", candidates: [], tier: "sure", faceDown: false, covered: false });
  expect(result).toHaveBeenCalledTimes(1);
  now = 10_203; await channel.receive(0, { type: "recognition.result", requestId: "outgoing", candidates: [], tier: "sure", faceDown: false, covered: false });
  expect(result).toHaveBeenCalledTimes(1);
  channel.close();
});

it("announces only correlation metadata, targets the owner, and broadcasts suggestions to every seat", async () => {
  const { RecognitionChannel } = await import("../src/lib/remote/video-protocol");
  const results = [vi.fn(), vi.fn(), vi.fn()]; const recognizers = [vi.fn(async () => ({ candidates: [], tier: "low match" as const, faceDown: false, covered: false })), vi.fn(async () => ({ candidates: [{ cardId: 2, name: "Card two", score: 1 }], tier: "sure" as const, faceDown: false, covered: false })), vi.fn(async () => ({ candidates: [], tier: "low match" as const, faceDown: false, covered: false }))];
  const queue: (() => Promise<void>)[] = [];
  const channels: InstanceType<typeof RecognitionChannel>[] = [];
  for (let seat = 0; seat < 3; seat++) channels.push(new RecognitionChannel(seat, async (message, destination, announcement) => {
    for (let receiver = 0; receiver < 3; receiver++) {
      if (receiver === seat || (destination !== undefined && receiver !== destination)) continue;
      queue.push(async () => {
        if (announcement && message.type === "recognition.request") channels[receiver].announce(seat, message.requestId, message.feedOwnerSeat);
        else await channels[receiver].receive(seat, message);
      });
    }
  }, recognizers[seat], results[seat]));
  await channels[0].request(1, 0.2, 0.8, "shared");
  while (queue.length) await queue.shift()!();
  expect(recognizers[0]).not.toHaveBeenCalled(); expect(recognizers[2]).not.toHaveBeenCalled();
  expect(recognizers[1]).toHaveBeenCalledOnce();
  for (const result of results) expect(result).toHaveBeenCalledWith({ type: "recognition.result", requestId: "shared", candidates: [{ cardId: 2, name: "Card two", score: 1 }], tier: "sure", faceDown: false, covered: false }, 1);
  channels.forEach(channel => channel.close());
});

it("sends a Rescan request to one seat, answers off or started, and keeps one request per 15 s per requester", async () => {
  const { RescanChannel } = await import("../src/lib/remote/video-protocol");
  let now = 1000; const started: number[] = []; let answer: "started" | "off" | "paused" | "busy" = "started";
  const channels: InstanceType<typeof RescanChannel>[] = [];
  for (let seat = 0; seat < 3; seat++) channels.push(new RescanChannel(seat, async (message, destination) => { void channels[destination].receive(seat, message); },
    from => { if (answer === "started") started.push(from); return answer; }, () => now, 200));
  expect(await channels[0].request(1)).toBe("started"); expect(started).toEqual([0]);
  expect(await channels[0].request(1)).toBe("limited");          // requester side: 15 s per seat
  expect(await channels[0].request(0)).toBe("unavailable");      // not yourself
  now += 15_000; answer = "off";
  expect(await channels[0].request(1)).toBe("off"); expect(started).toEqual([0]);
  now += 15_000; answer = "paused";                              // the other client waits on the sync hold or calibration
  expect(await channels[0].request(1)).toBe("paused");
  const lonely = new RescanChannel(0, async () => undefined, () => "started", () => now, 50);
  expect(await lonely.request(2)).toBe("unavailable");           // no answer in time
  [...channels, lonely].forEach(channel => channel.close());
});

it("parses activation with a named source and activation after identifying a card", async()=>{
  const {interpret,suggestCommands,trySaying}=await import("../src/components/remote/ui/grammar");
  const {ygoModule,remoteActionSchema}=await import("@yugidraft/shared/remote");
  let state=ygoModule.initialState({seatCount:2});
  for (const [index,name] of ["Trap Tracks","See You Later!","There Can Be Only One"].entries()) {
    state=ygoModule.reduce(state,remoteActionSchema.parse({type:"twin.place",actorSeat:0,seat:0,zone:"spell-trap",at:1000,
      idempotencyKey:`voice-fixture-${index}`,card:{ref:`source-${index}`,name,...(index===0 ? {cardId:70825459} : {}),slot:index+1,faceUp:true}}));
  }
  state=ygoModule.reduce(state,remoteActionSchema.parse({type:"card.identified",actorSeat:0,seat:0,cardRef:"source-0",cardId:70825459,name:"Trap Tracks",source:"voice",at:1001,idempotencyKey:"voice-fixture-identify"}));
  const ctx={state,players:[{seat:0,displayName:"Alice"}],me:0,trayOpen:false};
  expect(interpret("I activate Trap Tracks",ctx)).toMatchObject({kind:"effect",proposal:{type:"effect.activated",source:{name:"Trap Tracks"}}});
  expect(interpret("activate",ctx)).toMatchObject({kind:"effect",proposal:{source:{cardId:70825459}}});
  for (const text of ["effect","activate effect","Trap Tracks effect"]) {
    expect(interpret(text,ctx),text).toMatchObject({kind:"effect",proposal:{source:{cardId:70825459,cardRef:"source-0"}}});
  }
  expect(interpret("that effect is good",ctx)).toEqual({kind:"none"});
  expect(suggestCommands("that effect is good",ctx)).toEqual([]);
  // Fixed transcript corpus. Also used for the before/after report.
  const phrases: [string, string, string][] = [
    ["standby phase", "draw", "phase:standby"],
    ["stand by phase", "draw", "phase:standby"],
    ["stamby phase", "draw", "phase:standby"],
    ["stand bye phase", "draw", "phase:standby"],
    ["sandby phase", "draw", "phase:standby"],
    ["standby face", "draw", "phase:standby"],
    ["standby faze", "draw", "phase:standby"],
    ["standby fase", "draw", "phase:standby"],
    ["Moving to stand by phase.", "draw", "phase:standby"],
    ["Moving to Standby Phase", "draw", "phase:standby"],
    ["main phase two", "battle", "phase:main2"],
    ["main 2", "battle", "phase:main2"],
    ["mane phase", "standby", "phase:main1"],
    ["main face", "standby", "phase:main1"],
    ["main phase to", "battle", "phase:main2"],
    ["main phase too", "battle", "phase:main2"],
    ["main phase one", "standby", "phase:main1"],
    ["main phase won", "standby", "phase:main1"],
    ["main 1 phase", "standby", "phase:main1"],
    ["second main phase", "battle", "phase:main2"],
    ["main phase", "standby", "phase:main1"],
    ["main phase", "battle", "phase:main2"],
    ["battle phase", "main1", "phase:battle"],
    ["battle face", "main1", "phase:battle"],
    ["bottle phase", "main1", "phase:battle"],
    ["Go to battle fays", "main1", "phase:battle"],
    ["battel phase", "main1", "phase:battle"],
    ["go to battle", "main1", "phase:battle"],
    ["enter battle", "main1", "phase:battle"],
    ["battle step", "main1", "phase:battle"],
    ["end phase", "main2", "phase:end"],
    ["and phase", "main2", "phase:end"],
    ["in phase", "main2", "phase:end"],
    ["end face", "main2", "phase:end"],
    ["end fase", "main2", "phase:end"],
    ["back to draw phase", "end", "phase:draw"],
    ["back to drop phase", "end", "phase:draw"],
    ["back to draw face", "end", "phase:draw"],
    ["back to drow phase", "end", "phase:draw"],
    ["Please, go to the main phase!", "standby", "phase:main1"],
    ["set phase to main two", "battle", "phase:main2"],
    ["phase battle", "main1", "phase:battle"],
    ["end turn", "main2", "turn"],
    ["pass", "main2", "turn"],
    ["pass my turn", "main2", "turn"],
    ["next phase", "draw", "phase:standby"],
    ["next phase", "standby", "phase:main1"],
    ["next phase", "main1", "phase:battle"],
    ["next phase", "battle", "phase:main2"],
    ["next phase", "main2", "phase:end"],
    ["next phase", "end", "turn"],
    ["go back a phase", "main2", "phase:battle"],
    ["back to main phase one", "main2", "phase:main1"],
    ["undo", "main2", "undo"],
    ["set", "main1", "move"],
    ["graveyard", "main1", "move"],
    ["GY", "main1", "move"],
    ["banish Dark Magician", "main1", "move"],
    ["I activate Trap Tracks", "main1", "effect"],
    ["LP minus 1000", "main1", "lp:0:-1000"],
    ["life points plus 1000", "main1", "lp:0:1000"],
    ["my life points minus one thousand", "main1", "lp:0:-1000"],
    ["and my turn", "main2", "turn"],
    ["in turn", "main2", "turn"],
    ["Intern", "main2", "none"],
    ["bottle fase", "main1", "phase:battle"],
    ["stndby phase", "draw", "phase:standby"],
    ["mian phase", "standby", "phase:main1"],
    ["main fase", "battle", "phase:main2"],
    ["back to draw faze", "end", "phase:draw"],
    ["Um and now like I've placed uh Treasure of the Kings in the monster in the spell tr um in the field zone, and...", "main1", "quiet"],
    ["Um I put this in the monster zone two and now I think we can continue", "main1", "quiet"],
    ["I activate this because I think it can help with the battle phase later", "main1", "quiet"],
    ["And now I've placed Treasures of the Kings in the field zone", "main1", "quiet"],
    ["Like I said we should check the main phase rules after this game", "main1", "quiet"],
    ["Do you think I should set this in trap zone one or keep it", "main1", "quiet"],
    ["I was talking about the battle phase and the monster zone two", "main1", "quiet"],
    ["Um battle phase", "main1", "phase:battle"],
    ["uh standby", "draw", "phase:standby"],
    ["okay main phase two", "battle", "phase:main2"],
    ["so, end phase", "main2", "phase:end"],
    ["alright, back to draw phase", "end", "phase:draw"],
    ["and, battle phase", "main1", "phase:battle"],
    ["Um, uh, okay, so, alright, and, battle phase", "main1", "phase:battle"],
    ["um, and phase", "main2", "phase:end"],
    ["okay, and my turn", "main2", "turn"],
    ["okay, The main phase is next", "main1", "quiet"],
    ["so, main phase rules", "main1", "quiet"],
    ["battle um phase", "main1", "quiet"],
    ["Thanks for the game", "main1", "quiet"],
    ["The main phase is next", "main1", "quiet"],
    ["don't end turn", "main1", "quiet"],
    ["next phase later", "main1", "quiet"],
    ["Main phase rules are confusing", "main1", "quiet"],
    ["I activate this card every time my opponent starts talking about the next battle phase", "main1", "quiet"],
    ["We discussed monster zone two", "main1", "quiet"],
    ["I activate See You Later!", "main1", "effect"],
    ["I activate Trap Tracks when you summon a monster", "main1", "quiet"],
    ["I activate this card all the time during our games", "main1", "quiet"],
    ["I activate Trap Tracks and talk about the next battle phase", "main1", "quiet"],
    ["Main phase rules", "main1", "quiet"],
    ["main deck", "main1", "quiet"],
    ["I put like Trap Tracks in field zone", "main1", "quiet"],
  ];
  const label = (intent: ReturnType<typeof interpret>) => intent.kind === "phase" ? `phase:${intent.phase}` : intent.kind === "lp" ? `lp:${intent.seat}:${intent.delta}` : intent.kind;
  const rows = phrases.map(([text, phase, expected]) => {
    const context={...ctx,state:{...state,turn:2,phase,battleEntered:undefined}};
    const intent=interpret(text,context);
    const actual=expected === "quiet" ? (intent.kind === "none" && suggestCommands(text,context).length === 0 ? "quiet" : `${label(intent)}; suggestions=${suggestCommands(text,context).length}`) : label(intent);
    return {text,phase,expected,actual,pass:actual===expected};
  });
  expect(rows.filter(row=>!row.pass)).toEqual([]);
  for (const text of ["main deck", "battle damage", "don't end turn", "the main phase is next", "battle phase or end phase", "main phase three", "phase", "end phase dragon", "draw face down", "activate Battle Fader", "summon", "normal summon", "tribute", "special summon", "link", "xyz", "synchro", "fusion", "attach", "detach", "negate", "sandwich phase", "next phase later"]) {
    expect(interpret(text,ctx).kind,text).not.toBe("phase");
    expect(interpret(text,ctx).kind,text).not.toBe("turn");
  }
  expect(interpret("next phase",{...ctx,state:{...state,phase:"main1"}})).toEqual({kind:"phase",phase:"main2"});
  expect(interpret("main phase",{...ctx,state:{...state,phase:"main1",battleEntered:true}})).toEqual({kind:"phase",phase:"main2"});
  expect(interpret("next phase",{...ctx,state:{...state,seatCount:4,startedSeats:[0],phase:"main1"}})).toEqual({kind:"phase",phase:"main2"});
  expect(interpret("stamby phase",{...ctx,trayOpen:true})).toEqual({kind:"phase",phase:"standby"});
  expect(interpret("back to end phase",ctx).kind).toBe("none");
  const real={...ctx,cardNames:["Treasures of the Kings","Trap Tracks"]};
  const suggestions=suggestCommands("set in field",real);
  expect(suggestions.length).toBeGreaterThan(0);
  expect(suggestions.join(" ")).not.toMatch(/Dark Magician|Blue.Eyes|Imran/);
  expect(trySaying(ctx.players,0,real.cardNames).join(" ")).toContain("Treasures of the Kings");
  expect(trySaying(ctx.players,0).join(" ")).not.toMatch(/Dark Magician|Blue.Eyes|Imran/);
  expect(interpret("See You Later!",{...ctx,trayOpen:true}).kind).toBe("name");
  expect(interpret("I activate There Can Be Only One",ctx).kind).toBe("effect");
  expect(interpret("You're Finished!",{...ctx,trayOpen:true,cardNames:["You're Finished!"]}).kind).toBe("name");
  expect(interpret("And the Band Played On",{...ctx,trayOpen:true,cardNames:["And the Band Played On"]})).toEqual({kind:"name",name:"And the Band Played On"});
  expect(interpret("um, And the Band Played On",{...ctx,trayOpen:true,cardNames:["And the Band Played On"]})).toEqual({kind:"name",name:"And the Band Played On"});
  const {voiceCardNames}=await import("../src/components/remote/ui/model");
  const voiceRoom={state:{...state,seats:[{...state.seats[0],twin:[{ref:"new",name:"New board card"},{ref:"old",cardId:2}]}],undoHistory:[{cards:["0:old"]},{cards:["0:new"]}]},seats:[{seat:0,deck:{deck:{main:[3],extra:[],side:[]}}}]} as any;
  expect(voiceCardNames(voiceRoom,id=>({name:id===2?"Old board card":"Deck card"}))).toEqual(["Trap Tracks","New board card","Old board card","Deck card"]);
  const {createElement}=await import("react");
  const {renderToStaticMarkup}=await import("react-dom/server");
  const {VoxSection}=await import("../src/components/remote/ui/dock");
  const dock={transcript:{text:phrases.find(row=>row[2]==="quiet")![0],live:false,result:"Not understood",ignored:true},samples:[],proposal:null,onConfirm:()=>{},onCancel:()=>{},onSample:()=>{}};
  const chatterDock=renderToStaticMarkup(createElement(VoxSection,dock));
  expect(chatterDock).not.toContain("Did you mean"); expect(chatterDock).not.toContain("voice-suggestions");
  const proposalDock=renderToStaticMarkup(createElement(VoxSection,{...dock,transcript:{text:"LP minus 1000",live:false,result:"Needs a confirm",ignored:false},proposal:{id:1,title:"Alice −1000 LP",sub:"8000 to 7000",confirmLabel:"Apply"}}));
  expect(proposalDock).toContain("LP minus 1000"); expect(proposalDock).toContain("Alice −1000 LP");
});

it("new automatic placement records identity atomically with the twin for one Undo", async () => {
  const { fieldPlacementProposals, fieldReadingPlaceholder,rememberFieldObservation,observedFieldZone } = await import("../src/lib/remote/field-proposals");
  rememberFieldObservation('manual-room',0,'manual-ref','M3');
  expect(observedFieldZone('manual-room',0,'manual-ref')).toBe('M3');
  expect(observedFieldZone('another-room',0,'manual-ref')).toBeUndefined();
  expect(observedFieldZone('manual-room',1,'manual-ref')).toBeUndefined();
  const reading={ref:'fw-reader-1',zone:'monster',slot:3,faceUp:true,position:'attack'} as any;
  expect(fieldReadingPlaceholder([reading],'M3')).toBe(reading);
  for(const twin of [{...reading,faceUp:false},{...reading,cardId:46986414},{...reading,name:'Known'}, {...reading,ref:'manual'}, {...reading,slot:4}])expect(fieldReadingPlaceholder([twin],'M3')).toBeUndefined();
  expect(fieldReadingPlaceholder([{...reading,zone:'deck'}],'DECK')).toBeUndefined();
  const track = {id:"physical-1",zone:"M3",position:"defense",faceDown:false} as import("@yugidraft/vision").FieldTrack;
  const proposals = fieldPlacementProposals({track:{...track,bestMatch:true},seat:0,cardId:46986414,name:"Dark Magician"});
  expect(proposals[0]).toMatchObject({card:{bestMatch:true}});
  expect(proposals.map(p=>p.type)).toEqual(["twin.place"]);
  expect(proposals[0]).toMatchObject({source:"auto",zone:"monster",card:{ref:"physical-1",slot:3,position:"defense"}});
  const {ygoModule}=await import('@yugidraft/shared/remote');
  const placed=ygoModule.reduce(ygoModule.initialState({seatCount:2}),{...proposals[0],idempotencyKey:'best-match'} as any);
  expect(placed.seats[0].twin[0].bestMatch).toBe(true);
  const corrected=ygoModule.reduce(placed,{type:'card.identified',actorSeat:0,seat:0,cardRef:'physical-1',cardId:89631139,name:'Blue-Eyes White Dragon',source:'click',idempotencyKey:'explicit-correction'});
  expect(corrected.seats[0].twin[0]).toMatchObject({ref:'physical-1',cardId:89631139});expect(corrected.seats[0].twin[0].bestMatch).toBeUndefined();
});
it("automatic face-down placement sends no identity and an existing physical ref is never placed twice", async () => {
  const { fieldPlacementProposals } = await import("../src/lib/remote/field-proposals");
  const track = {id:"physical-1",zone:"S2",position:"attack",faceDown:true} as import("@yugidraft/vision").FieldTrack;
  expect(fieldPlacementProposals({track,seat:0,cardId:46986414,name:"Secret"})).toEqual([{type:"twin.place",source:"auto",actorSeat:0,seat:0,zone:"spell-trap",card:{ref:"physical-1",slot:2,faceUp:false,position:"attack"}}]);
  track.faceDown=false;
  expect(fieldPlacementProposals({track,seat:0,cardId:46986414,name:"Known",existing:true})).toHaveLength(1);
});

it("hit-tests owner and observer tracked copies locally and replaces moved/expired snapshots",async()=>{
  const {FieldTrackCache}=await import('../src/lib/remote/field-track-cache');let now=0;
  const owner=new FieldTrackCache(()=>now),observer=new FieldTrackCache(()=>now);
  const quad=[{x:.2,y:.2},{x:.4,y:.2},{x:.4,y:.5},{x:.2,y:.5}];
  const card={ref:'physical-a',cardId:46986414,name:'Dark Magician',quad};
  const packet={type:'field.tracks',cards:[card,{...card,ref:'physical-b',quad:quad.map(p=>({...p,x:p.x+.4}))}]};
  for(const cache of [owner,observer]){expect(cache.receive(1,packet)).toBe(true);expect(cache.hit(1,.3,.3)?.ref).toBe('physical-a');expect(cache.hit(1,.7,.3)?.ref).toBe('physical-b');expect(cache.hit(0,.3,.3)).toBeUndefined();}
  observer.receive(1,{...packet,cards:[{...card,quad:quad.map(p=>({...p,y:p.y+.4}))}]});
  expect(observer.hit(1,.3,.3)).toBeUndefined();expect(observer.hit(1,.3,.7)?.cardId).toBe(46986414);
  now=3001;expect(owner.hit(1,.3,.3)).toBeUndefined();
  observer.receive(1,packet);observer.clear(1);expect(observer.hit(1,.3,.3)).toBeUndefined();
});
it("rejects invalid geometry/pixels and exports only safe visible public tracks",async()=>{
  const {FieldTrackCache,fieldTrackMessage}=await import('../src/lib/remote/field-track-cache');
  const quad=[{x:.2,y:.2},{x:.4,y:.2},{x:.4,y:.5},{x:.2,y:.5}],cache=new FieldTrackCache();
  const track={id:'physical',cardId:'46986414',state:'identified',visible:true,faceDown:false,removed:false,zone:'M2',card:{kind:'face-up',confidence:.9,partial:false,quad}} as any;
  const entries=new Map([['46986414',{cardId:'46986414',passcode:46986414,name:'Dark Magician'}]]);
  const project=(tracks:any[],status='watching')=>fieldTrackMessage({status,tracks} as any,entries,[{id:'physical',zone:'M2',cardId:'46986414'}]);
  expect(project([track]).cards).toEqual([{ref:'physical',cardId:46986414,name:'Dark Magician',quad}]);
  expect(project([track],'busy').cards).toEqual(project([track]).cards);
  expect(project([{...track,visible:false}],'busy').cards).toEqual([]);
  for(const patch of [{visible:false},{faceDown:true},{removed:true},{state:'prompt'},{zone:'DECK'},{card:{...track.card,covered:true}},{card:{...track.card,kind:'face-down'}}])expect(project([{...track,...patch}]).cards).toEqual([]);
  expect(project([track],'stopped').cards).toEqual([]);
  expect(cache.receive(0,{...project([track]),jpeg:'private'})).toBe(false);
  expect(cache.receive(0,{type:'field.tracks',cards:[{ref:'x',cardId:1,quad:quad.map(p=>({...p,x:2}))}]})).toBe(false);
  expect(cache.receive(0,{type:'field.tracks',cards:[{ref:'x',cardId:1,quad:[quad[0],quad[0],quad[0],quad[0]]}]})).toBe(false);
});
it("automatic placement preserves calibrated main, spell and EMZ slots and DEF orientation",async()=>{
  const {fieldPlacementProposals}=await import('../src/lib/remote/field-proposals');
  for(const [zone,expected,slot] of [['M4','monster',4],['S3','spell-trap',3],['EMZ1','extra-monster',1],['EMZ2','extra-monster',2]] as const){
    const track={id:'physical',zone,position:'defense',faceDown:false} as import('@yugidraft/vision').FieldTrack;
    expect(fieldPlacementProposals({track,seat:1,cardId:46986414,name:'Dark Magician'})[0]).toMatchObject({actorSeat:1,seat:1,zone:expected,card:{ref:'physical',slot,position:'defense',faceUp:true}});
  }
});

it('cards that leave the field while a hand works the GY can go to the GY automatically',async()=>{
  const {fieldDepartureProposal,fieldGyDepartureProposal}=await import('../src/lib/remote/field-proposals');
  const monster=(ref:string,name:string)=>({ref,cardId:1,name,zone:'monster',slot:2,faceUp:true,position:'attack'}) as const;
  // Two monsters lifted in one carry each go to the GY.
  for(const card of [monster('a','Man with the Mark'),monster('b','Effect Veiler')])
    expect(fieldGyDepartureProposal(fieldDepartureProposal(card,0)!)).toMatchObject({cardRef:card.ref,zone:'graveyard',faceUp:true,name:card.name});
  // An Extra Deck default keeps its own destination.
  expect(fieldGyDepartureProposal(fieldDepartureProposal(monster('c','Y'),0,undefined,{type:'Xyz Monster'})!).zone).toBe('extra');
});

it('departures leave field zones once with a named atomic move and retain physical refs for destinations',async()=>{
  const {fieldDepartureProposal}=await import('../src/lib/remote/field-proposals');
  const {describeEvent}=await import('../src/components/remote/ui/describe');
  const card={ref:'physical',cardId:101,name:'Varudras',zone:'extra-monster',slot:2,faceUp:true,position:'defense'} as const;
  const proposal=fieldDepartureProposal(card,0);
  expect(proposal).toEqual({type:'twin.move',actorSeat:0,seat:0,cardRef:'physical',zone:'hand',source:'auto',name:'Varudras',position:'attack'});
  expect(describeEvent({actorSeat:0,action:proposal} as any,()=> 'Alice',()=>undefined)?.text).toContain('Varudras left the field');
  expect(fieldDepartureProposal({...card,zone:'spell-trap'},0)?.zone).toBe('hand');
  // A face-up Pendulum Monster the camera sees arrive in the Extra Deck goes there face-up, marked Pendulum (public).
  expect(fieldDepartureProposal({...card,zone:'spell-trap',slot:5},0,{zone:'extra',faceUp:true})).toMatchObject({zone:'extra',faceUp:true,pendulum:true});
  for(const zone of ['graveyard','banished'])expect(fieldDepartureProposal({...card,zone},0)).toMatchObject({cardRef:'physical',zone:'hand',faceUp:false});
  for(const zone of ['hand','extra','deck'])expect(fieldDepartureProposal({...card,zone},0)).toBeUndefined();
  expect(fieldDepartureProposal(card,0,'extra')).toMatchObject({zone:'extra',faceUp:false});
  // An Extra Deck monster the camera lost goes back to the Extra Deck (face-down), never to the hand.
  expect(fieldDepartureProposal(card,0,undefined,{type:'Xyz Monster'})).toMatchObject({zone:'extra',faceUp:false});
  expect(fieldDepartureProposal(card,0,undefined,{type:'Effect Monster'})).toMatchObject({zone:'hand'});
  expect(fieldDepartureProposal({...card,faceUp:false},0)?.name).toBeUndefined();
  // No camera evidence: the hand, even for a Pendulum Monster (the GY and the Extra Deck need the camera); a token is never moved by the camera.
  expect(fieldDepartureProposal({...card,token:true} as any,0)).toBeUndefined();
  // The player's choice from the tag: banish face-down keeps its own face state.
  expect(fieldDepartureProposal(card,0,{zone:'banished',faceUp:false})).toMatchObject({zone:'banished',faceUp:false});
  // Review r1: Rank-Up (an Xyz with materials under the new Xyz) is a summon; its materials are not counted alone.
  // A vanished card counts only while it is still out of view in the hand; Link takes the newest, up to its rating.
  const {fieldSummonMaterials}=await import('../src/lib/remote/field-summons');
  const m=(ref:string,zone:string,extra={})=>({ref,cardId:1,zone,faceUp:true,position:'attack',...extra}) as any;
  const xyz=[m('x','monster',{slot:3,materials:['p','q']}),m('p','material',{materialOf:'x'}),m('q','material',{materialOf:'x'})];
  expect(fieldSummonMaterials({kind:'xyz',covered:['x','p','q'],vanished:[],firstSeen:0,twins:xyz,removed:()=>true,now:0})).toEqual(['x']);
  const left=[m('a','hand',{departedFrom:{zone:'monster',at:1}}),m('b','hand',{departedFrom:{zone:'monster',at:2}}),m('c','hand')];
  const vanished=[{ref:'a',at:1000},{ref:'b',at:2000},{ref:'c',at:2500}];
  expect(fieldSummonMaterials({kind:'link',rating:1,covered:[],vanished,firstSeen:3000,twins:left,removed:()=>true,now:0})).toEqual(['b']);
  expect(fieldSummonMaterials({kind:'synchro',covered:[],vanished,firstSeen:3000,twins:left,removed:ref=>ref!=='a',now:0})).toBeUndefined();
  expect(fieldSummonMaterials({kind:'synchro',covered:[],vanished,firstSeen:3000,twins:left,removed:()=>true,now:0})).toEqual(['a','b']);
  // Review r2 N1: two monsters vanish and a Link-2 is placed 1 s later, inside the 2 s departure wait. Both are still on the
  // field in the twin (not in the hand yet): they are its materials, so none of them ever counts as a card in hand.
  const waiting=[m('a','monster',{slot:1}),m('b','monster',{slot:2}),m('c','monster',{slot:3})],pending=[{ref:'a',at:1000},{ref:'b',at:1200}];
  expect(fieldSummonMaterials({kind:'link',rating:2,covered:[],vanished:[],pending,firstSeen:2000,twins:waiting,removed:ref=>ref!=='c',now:0})).toEqual(['a','b']);
  expect(fieldSummonMaterials({kind:'link',rating:2,covered:[],vanished:[],pending,firstSeen:2000,twins:waiting,removed:ref=>ref==='a',now:0})).toEqual(['a']);
  expect(fieldSummonMaterials({kind:'synchro',covered:[],vanished:[],pending:[pending[0]],firstSeen:2000,twins:waiting,removed:()=>true,now:0})).toBeUndefined();
  // Review r2 N3: Q on P, the 5 s default sent P to the hand, then the Xyz came: P (just left, 30 s) and Q are its materials.
  const held=[m('p','hand',{departedFrom:{zone:'monster',slot:3,at:10_000,auto:true}}),m('q','monster',{slot:3})];
  expect(fieldSummonMaterials({kind:'xyz',covered:['p','q'],vanished:[],firstSeen:0,twins:held,removed:()=>false,now:25_000})).toEqual(['p','q']);
  expect(fieldSummonMaterials({kind:'xyz',covered:['p','q'],vanished:[],firstSeen:0,twins:held,removed:()=>false,now:45_000})).toBeUndefined();
  // Review r2 N2: the stack default runs only if the camera still sees the same stack when the 5 s hold ends.
  const {heldStackStillStacked}=await import('../src/lib/remote/field-summons');
  const below=m('p','monster',{slot:3}),stack={mover:{visible:true,removed:false,zone:'M3'},zone:'M3',under:['p'],below,location:{zone:'monster',slot:3}};
  expect(heldStackStillStacked(stack)).toBe(true);
  expect(heldStackStillStacked({...stack,mover:{...stack.mover,zone:'M4'}})).toBe(false);
  expect(heldStackStillStacked({...stack,under:[]})).toBe(false);
  expect(heldStackStillStacked({...stack,mover:{...stack.mover,under:'xyz'}})).toBe(false);
});
it('a corrected public physical ref replaces the watcher identity in every exported snapshot',async()=>{
  const {fieldTrackMessage}=await import('../src/lib/remote/field-track-cache');
  const quad=[{x:.2,y:.2},{x:.4,y:.2},{x:.4,y:.5},{x:.2,y:.5}];
  const snapshot={status:'watching',tracks:[{id:'same-ref',cardId:'1',state:'identified',visible:true,faceDown:false,removed:false,zone:'M2',card:{kind:'face-up',confidence:.9,quad}}]} as any;
  const entries=new Map([['1',{cardId:'1',passcode:1,name:'Old'}],['2',{cardId:'2',passcode:2,name:'Corrected'}]]);
  expect(fieldTrackMessage(snapshot,entries,[{id:'same-ref',zone:'M2',cardId:'2'}]).cards[0]).toMatchObject({ref:'same-ref',cardId:2,name:'Corrected'});
  expect(fieldTrackMessage(snapshot,entries,[{id:'same-ref',zone:'M2',faceDown:true}]).cards).toEqual([]);
});
it('track snapshots use the canonical catalog ID for Tokens and alternate image passcodes',async()=>{
  const {fieldTrackMessage}=await import('../src/lib/remote/field-track-cache');
  const quad=[{x:.2,y:.2},{x:.4,y:.2},{x:.4,y:.5},{x:.2,y:.5}];
  for(const passcode of [0,123]){
    const snapshot={status:'watching',tracks:[{id:'token',cardId:'100000001',state:'identified',visible:true,faceDown:false,removed:false,zone:'M2',card:{kind:'face-up',confidence:.9,quad}}]} as any;
    expect(fieldTrackMessage(snapshot,new Map([['100000001',{cardId:'100000001',passcode,name:'Token'}]]),[{id:'token',zone:'M2',cardId:'100000001'}]).cards[0].cardId).toBe(100000001);
  }
});
it('a tap-mode owner publishes only tapped, still-seen public face-up cards, and a viewer still checks the table before naming one',async()=>{
  const {tapFieldTrackMessage,FieldTrackCache,hitTrackedCards,publicTrackedTwin}=await import('../src/lib/remote/field-track-cache');
  const quad=[{x:.2,y:.2},{x:.4,y:.2},{x:.4,y:.5},{x:.2,y:.5}];
  const twin=(ref:string,patch:object)=>({ref,cardId:46986414,name:'Dark Magician',zone:'monster',slot:2,faceUp:true,...patch}) as any;
  const verified=[{ref:'up',zone:'monster',slot:2,quad},{ref:'set',zone:'monster',slot:3,quad},{ref:'hand',zone:'hand',quad},{ref:'moved',zone:'monster',slot:1,quad}];
  const twins=[twin('up',{}),twin('set',{slot:3,faceUp:false}),twin('hand',{zone:'hand',slot:undefined}),twin('moved',{slot:4})];
  const message=tapFieldTrackMessage(verified,twins);
  // Face-down, hand and moved cards stay out; the message keeps the tap flag.
  expect(message).toMatchObject({mode:'tap',cards:[{ref:'up',cardId:46986414,name:'Dark Magician'}]});
  expect(message.cards).toHaveLength(1);
  // One non-convex quad drops that card only.
  const bowtie=[{x:.2,y:.2},{x:.4,y:.5},{x:.4,y:.2},{x:.2,y:.5}];
  expect(tapFieldTrackMessage([{ref:'up',zone:'monster',slot:2,quad:bowtie},{ref:'other',zone:'monster',slot:4,quad}],[twin('up',{}),twin('other',{slot:4})]).cards.map(c=>c.ref)).toEqual(['other']);
  let now=0;const cache=new FieldTrackCache(()=>now);
  expect(cache.receive(1,message)).toBe(true);
  expect(cache.tap(1)).toBe(true);
  const hit=hitTrackedCards(cache.snapshot(1),.3,.3);
  expect(hit?.ref).toBe('up');
  expect(publicTrackedTwin(hit!,twins)).toMatchObject({ref:'up',cardId:46986414});
  // The table turned the card face down after the owner published: the viewer gets no name.
  expect(publicTrackedTwin(hit!,[twin('up',{faceUp:false})])).toBeUndefined();
});
it('Wrong card reacquires the same physical ref or rereads its bound frozen pixels',async()=>{
  const {trackedRereadTarget}=await import('../src/lib/remote/field-track-cache');
  const quad=[{x:.2,y:.2},{x:.4,y:.2},{x:.4,y:.5},{x:.2,y:.5}];
  const replacement={ref:'B',cardId:2,quad},moved={ref:'A',cardId:1,quad:quad.map(p=>({...p,x:p.x+.4}))};
  expect(trackedRereadTarget('A',[replacement,moved])?.x).toBeCloseTo(.7);expect(trackedRereadTarget('A',[replacement,moved])?.y).toBeCloseTo(.35);
  expect(trackedRereadTarget('A',[replacement])).toBeUndefined();
  const frame={} as HTMLCanvasElement;
  expect(trackedRereadTarget('A',[replacement],{x:.3,y:.35,frame})).toEqual({x:.3,y:.35,frames:[frame]});
});

it('GY and banished arrivals place either face; private piles and absent twins never broadcast after Undo',async()=>{
 const {fieldPlacementProposals}=await import('../src/lib/remote/field-proposals');
 const {fieldTrackMessage}=await import('../src/lib/remote/field-track-cache');
 for(const zone of ['DECK','EXTRA'])for(const faceDown of [false,true])expect(fieldPlacementProposals({track:{id:'a',zone,faceDown,position:'attack'} as any,seat:0,cardId:1})).toEqual([]);
 for(const [zone,destination] of [['GY','graveyard'],['BANISHED','banished']])for(const faceDown of [false,true]){
   const proposals=fieldPlacementProposals({track:{id:'a',zone,faceDown,position:'attack'} as any,seat:0,cardId:1});
   expect(proposals).toMatchObject([{type:'twin.place',source:'auto',zone:destination,card:{ref:'a',faceUp:!faceDown}}]);
   expect((proposals[0] as any).card.cardId).toBe(faceDown?undefined:1);
 }
 const quad=[{x:.2,y:.2},{x:.4,y:.2},{x:.4,y:.5},{x:.2,y:.5}];
 const snapshot={status:'watching',tracks:[{id:'a',cardId:'1',state:'identified',visible:true,faceDown:false,zone:'M2',card:{kind:'face-up',quad}}]} as any;
 const entries=new Map([['1',{cardId:'1',passcode:1,name:'A'}]]);
 expect(fieldTrackMessage(snapshot,entries,[]).cards).toEqual([]);
 expect(fieldTrackMessage(snapshot,entries,[{id:'a',zone:'DECK',cardId:'1'}]).cards).toEqual([]);
});
it('sideways cards: Defense, Set, banished and GY read from the mat; a pile never keeps the sideways pose',async()=>{
 const {createFieldCalibration,fieldMatPoint,fieldZoneCells,mapFieldZone,fieldOrientation}=await import('@yugidraft/vision');
 const {fieldPlacementProposals,fieldPileEvidence,fieldDepartureProposal,fieldTwinPosition,fieldPositionMatches}=await import('../src/lib/remote/field-proposals');
 const {ygoModule}=await import('@yugidraft/shared/remote');
 // Flat 16:9 camera, mat 86% x 90% of the picture, so one cell is card-shaped (59:86). A card is 95% of a cell wide.
 const W=1280,H=720,mw=.86*W,mh=.9*H,cal=createFieldCalibration([{x:.07,y:.05},{x:.93,y:.95}]),cells=fieldZoneCells('normal',1);
 // A card lying in `zone`, moved `dx`/`dy` of a cell off the cell centre and turned `tilt` degrees; sideways = a quarter turn.
 let serial=0;
 const lying=(zone:string,sideways:boolean,dx:number,dy:number,tilt:number,faceDown=false)=>{
  const c=cells.find(cell=>cell.zone===zone)!,cx=c.x+(.5+dx)*c.w,cy=c.y+(.5+dy)*c.h,cw=c.w*mw*.95,ch=cw*86/59,[w,h]=sideways?[ch,cw]:[cw,ch],a=tilt*Math.PI/180;
  const quad=[[-w/2,-h/2],[w/2,-h/2],[w/2,h/2],[-w/2,h/2]].map(([x,y])=>fieldMatPoint({x:cx+(x*Math.cos(a)-y*Math.sin(a))/mw,y:cy+(x*Math.sin(a)+y*Math.cos(a))/mh},cal));
  const card={kind:faceDown?'face-down':'face-up',confidence:.9,partial:false,quad} as any;
  return {id:`fw-${zone}-${++serial}`,zone:mapFieldZone(card,cal).zone,position:fieldOrientation(card,W,H,cal),faceDown,visible:true,removed:false,firstSeen:1000} as any;
 };
 let state=ygoModule.initialState({seatCount:2}),n=0;
 const place=(track:any,cardId?:number)=>{const proposals=fieldPlacementProposals({track,seat:0,cardId,name:cardId?'Card':undefined});expect(proposals).toHaveLength(1);state=ygoModule.reduce(state,{...proposals[0],at:1000,idempotencyKey:`sideways-${++n}`} as any);return proposals[0] as any;};
 const pile=(zone:string)=>state.seats[0].twin.filter(c=>c.zone===zone);
 // Hand-placed, off-centre and a few degrees turned, as on a real table: each card still lands in its own cell.
 for(const [dx,dy,tilt] of [[0,0,0],[.25,-.2,6],[-.25,.2,-6]]){
  const defense=lying('M3',true,dx,dy,tilt),set=lying('M4',true,dx,dy,tilt,true),banished=lying('BANISHED',true,dx,dy,tilt),graveyard=lying('GY',true,dx,dy,tilt);
  expect([defense.zone,defense.position,set.zone,set.position,banished.zone,graveyard.zone]).toEqual(['M3','defense','M4','defense','BANISHED','GY']);
  // The pile card is not a Defense Position monster of the Monster Zone next to it (GY sits beside M5, Banished beside the Extra Monster Zones).
  expect(lying('M3',false,dx,dy,tilt).position).toBe('attack');
 }
 // Field: a face-up Defense monster keeps its name and pose; a Set monster is face-down Defense with no name.
 expect(place(lying('M3',true,.2,0,5),46986414)).toMatchObject({zone:'monster',card:{slot:3,faceUp:true,position:'defense',cardId:46986414}});
 const setCard=place(lying('M4',true,.2,0,5,true),46986414);
 expect(setCard).toMatchObject({zone:'monster',card:{slot:4,faceUp:false,position:'defense'}});expect(setCard.card.cardId).toBeUndefined();
 // Piles: exactly one more card, same name, normal pile form (no Defense Position), face-down banished stays face-down and nameless.
 const up=place(lying('BANISHED',true,.2,-.2,5),89631139),gy=place(lying('GY',true,-.2,.2,-5),89631139),down=place(lying('BANISHED',true,0,0,0,true),89631139);
 expect([up.card.position,gy.card.position,down.card.position]).toEqual(['attack','attack','attack']);
 expect([up.card.faceUp,gy.card.faceUp,down.card.faceUp]).toEqual([true,true,false]);expect(down.card.cardId).toBeUndefined();
 expect([pile('banished').length,pile('graveyard').length]).toEqual([2,1]);
 expect(pile('banished').concat(pile('graveyard')).map(c=>c.position)).toEqual(['attack','attack','attack']);
 expect(pile('banished').filter(c=>c.faceUp).map(c=>c.cardId)).toEqual([89631139]);
 // A Defense monster that goes to the GY and is then seen there sideways needs no second write: its pile form already matches.
 const left={ref:'fw-M3',zone:'monster',faceUp:true,position:'defense',name:'Card'} as any;
 expect(fieldDepartureProposal(left,0,{zone:'graveyard'})).toMatchObject({zone:'graveyard',position:'attack'});
 // Old rows and Synchro/Link materials keep `defense` in a pile: the watcher sends no position-only move for them, sideways or upright; a field card still does.
 const needsMove=(zone:string,stored:string,track:any)=>!fieldPositionMatches(zone,stored,fieldTwinPosition(track));
 expect([true,false].map(sideways=>needsMove('graveyard','defense',lying('GY',sideways,.1,0,3)))).toEqual([false,false]);
 expect([true,false].map(sideways=>needsMove('banished','defense',lying('BANISHED',sideways,.1,0,3)))).toEqual([false,false]);
 expect(needsMove('monster','attack',lying('M3',true,.1,0,3))).toBe(true);
 // Seen-first rule: a face-down banished card is where a departed card went only when the camera saw it arrive; without it the card goes to the hand.
 const seen={...lying('BANISHED',true,.2,0,5,true),restSince:950,setEvidence:{decision:'committed'}} as import('@yugidraft/vision').FieldTrack,owns=(t:any)=>t.id,wait={ref:seen.id,zone:'banished',faceUp:false,position:'attack'} as any;
 expect(fieldPileEvidence({twins:[wait],tracks:[seen],lastSeen:900,owns})).toMatchObject({zone:'banished',faceUp:false});
 expect(fieldPileEvidence({twins:[],tracks:[],lastSeen:900,owns})).toBeUndefined();
});
it('review S5: cached receiver checks present public face-up twin and uses its corrected identity',async()=>{
 const {publicTrackedTwin}=await import('../src/lib/remote/field-track-cache');
 const cached={ref:'a',cardId:1,name:'Stale',quad:[]} as any;
 const twin={ref:'a',cardId:2,name:'Correct',faceUp:true,zone:'monster'} as any;
 expect(publicTrackedTwin(cached,[twin])).toEqual({ref:'a',cardId:2,name:'Correct'});
 for(const twins of [[],[{...twin,faceUp:false}],[{...twin,zone:'hand'}],[{...twin,zone:'deck'}],[{...twin,cardId:undefined}]])expect(publicTrackedTwin(cached,twins)).toBeUndefined();
});
it('review B3: manual and watcher transactions serialize copy checks against returned state before render',async()=>{
 const {createRoomMutationQueue}=await import('../src/lib/remote/room-mutations');
 for(const [first,second] of [['manual','watcher'],['watcher','manual']]){
 const stale=tapRoom();
 let server=stale;const posts:string[]=[];
 const queue=createRoomMutationQueue(()=>stale,async proposal=>{await Promise.resolve();posts.push(proposal.type);server={...server,lastSeq:server.lastSeq+1,state:{...server.state,seats:server.state.seats.map((s,i)=>i===0?{...s,twin:[...s.twin,{ref:(proposal as any).card.ref,cardId:1,zone:'monster',faceUp:true,position:'attack'}]}:s)}};return server;});
 const place=(ref:string)=>queue.transaction(async(room,act)=>{if(room.state.seats[0].twin.some(c=>c.cardId===1))return room;return act({type:'twin.place',actorSeat:0,seat:0,zone:'monster',card:{ref,cardId:1,faceUp:true,position:'attack'}});});
 await Promise.all([place(first),place(second)]);
 expect(posts).toEqual(['twin.place']);expect(server.state.seats[0].twin).toHaveLength(1);
 await queue.transaction(async(room)=>{expect(room.lastSeq).toBe(1);});
 }
});

it('queued phone retries preserve the caller idempotency key through action and transaction',async()=>{
 const {createRoomMutationQueue}=await import('../src/lib/remote/room-mutations');
 const {tapRoom}=await import('./tap-room-fixture');
 const room=tapRoom(),post=vi.fn(async()=>room);
 const queue=createRoomMutationQueue(()=>room,post);
 const proposal={type:'card.identified',actorSeat:0,seat:0,cardId:46986414,source:'camera'} as any;
 const key='phone-scan-physical-1';
 await queue.action(proposal,key);
 await queue.action(proposal,key);
 await queue.transaction(async(_,act)=>act(proposal,'phone-transaction-1'));
 expect(post.mock.calls).toEqual([[proposal,key],[proposal,key],[proposal,'phone-transaction-1']]);
});

it('queued evidence cannot apply or confirm an old name over replacement pixels',async()=>{
 const {fieldEvidenceMatches}=await import('../src/lib/remote/field-proposals');
 const {createRoomMutationQueue}=await import('../src/lib/remote/room-mutations');
 const event={type:'placed',track:{id:'physical',cardId:'A',state:'identified',visible:true,removed:false,revision:0}} as any;
 let current={...event.track},release!:()=>void;const blocker=new Promise<void>(done=>{release=done;});const posts:any[]=[];
 const queue=createRoomMutationQueue(()=>({lastSeq:0} as any),async proposal=>{posts.push(proposal);return null;});
 const slow=queue.transaction(async()=>{await blocker;});
 const placement=queue.transaction(async(_,act)=>{if(fieldEvidenceMatches(event,current))await act({type:'twin.place'} as any);});
 current={...current,revision:1,state:'candidate',cardId:undefined,visible:false};release();await Promise.all([slow,placement]);expect(posts).toEqual([]);
 for(const track of [undefined,{...event.track,visible:false},{...event.track,removed:true},{...event.track,revision:1},{...event.track,cardId:'B'}])expect(fieldEvidenceMatches(event,track)).toBe(false);
 expect(fieldEvidenceMatches(event,{...event.track,zone:'M4'})).toBe(true);
 expect(fieldEvidenceMatches({...event,type:'prompt'},{...event.track,state:'prompt'})).toBe(true);
 const now=vi.spyOn(performance,'now').mockReturnValue(5000);
 try{
   const back={...event.track,cardId:undefined,faceDown:true,visible:false,lastSeen:2000,setEvidence:{decision:'committed'}};
   const placed={...event,track:back};
   expect(fieldEvidenceMatches(placed,back)).toBe(true);
   for(const stale of [{lastSeen:1999},{removed:true},{setEvidence:{decision:'waiting'}}])
     expect(fieldEvidenceMatches(placed,{...back,...stale})).toBe(false);
 }finally{now.mockRestore();}
});

it('a replacement during the placement HTTP request rolls back the new twin and never confirms its name',async()=>{
 const {applyVerifiedFieldMutation}=await import('../src/lib/remote/field-proposals');
 const event={type:'placed',track:{id:'a',cardId:'A',state:'identified',visible:true,revision:0}} as any;
 let current={...event.track},placementId:string|undefined;const actions:any[]=[];
 const act=async(proposal:any,actionId?:string)=>{actions.push(proposal);if(proposal.type==='twin.place'){placementId=actionId;current={...current,revision:1,state:'candidate',cardId:undefined,visible:false};return {state:{undo:{actionId}}} as any;}return {state:{undo:null}} as any;};
 const result=await applyVerifiedFieldMutation(event,()=>current,act,{type:'twin.place',actorSeat:0,seat:0,zone:'monster',card:{ref:'a',cardId:1,faceUp:true}} as any);
 expect(result).toBeNull();expect(actions.map(a=>a.type)).toEqual(['twin.place','undo']);expect(placementId).toBeTruthy();expect(actions[1].targetActionId).toBe(placementId);
});

it('failed compensating Undo exposes a recoverable stale-placement error with the exact created ref',async()=>{
 const {applyVerifiedFieldMutation,StaleFieldPlacementError}=await import('../src/lib/remote/field-proposals');
 for(const networkFailure of [false,true]){
 const event={type:'placed',track:{id:'a',cardId:'A',state:'identified',visible:true,revision:0}} as any;let current={...event.track};
 const proposal={type:'twin.place',actorSeat:0,seat:0,zone:'monster',card:{ref:'a',cardId:1,faceUp:true}} as any;
 const result=applyVerifiedFieldMutation(event,()=>current,async action=>{if(action.type==='undo'){if(networkFailure)throw Error('offline');return null;}current={...current,visible:false,revision:1};return {state:{undo:{actionId:'superseded'}}} as any;},proposal);
 const error=await result.catch(error=>error);expect(error).toBeInstanceOf(StaleFieldPlacementError);expect(error.placement.card.ref).toBe('a');expect(error.message).toContain('Remove the stale placement');
 }
});

it('field legality: a normal Trap seen in M4 goes to S4 (legal by type), no Check zone',async()=>{
 const {projectFieldZone,hardFieldZone,freeFieldZones}=await import('../src/lib/remote/field-legality');
 // Owner, Infinite Impermanence in a Monster Zone: a Trap without Trap Monster facts goes to the same column's S/T zone.
 const result=projectFieldZone({zone:'M4',facts:{type:'Trap Card',frameType:'normal',race:'Normal'},twins:[]});
 expect(result).toEqual({zone:'S4',label:'Spell/Trap Zone 4',moved:'Trap → S4'});
 expect(projectFieldZone({zone:'M3',facts:{type:'Spell Card',race:'Quick-Play'},twins:[{ref:'busy',zone:'spell-trap',slot:3}]}).zone).toBe('S2');
 expect(hardFieldZone({type:'Trap Card'},'M3',[],'self')).toBe('S3');
 expect(projectFieldZone({zone:'EMZ1',facts:{type:'Trap Card'},twins:[]}).zone).toBe('S2');
 // A token holds its cell: a camera card in that cell stays there (the player is asked), any other target treats the cell as taken.
 const monster={type:'Normal Monster',frameType:'normal',race:'Warrior'},token={ref:'token',zone:'monster',slot:2,token:{atk:0,def:0}};
 expect(projectFieldZone({zone:'M2',facts:monster,twins:[token]}).zone).toBe('M2');
 expect(projectFieldZone({zone:'EMZ1',faceDown:true,twins:[token]}).zone).toBe('M1');
 // "Choose another zone" for a face-down card: the player picks from the free cells, and the token's cell is not one.
 expect(freeFieldZones([token],undefined,true).slice(0,4)).toEqual(['M1','M3','M4','M5']);
 // A known card sees only its own row.
 expect(freeFieldZones([token],monster)).toEqual(['M1','M3','M4','M5']);
 expect(freeFieldZones([token],{type:'Normal Trap Card'})).toEqual(['S1','S2','S3','S4','S5']);
});
it('keeps the Field Zone choice for a Field Spell unless a proxy occupies it',async()=>{
 const {freeFieldZones}=await import('../src/lib/remote/field-legality');
 const facts={type:'Spell Card',race:'Field'},field={ref:'field-spell',zone:'field'};
 expect(freeFieldZones([field],facts)).toEqual(['FIELD']);
 expect(freeFieldZones([{...field,ownerSeat:0}],facts)).toEqual([]);
});
it('field legality: occupied Spell/Trap columns (also a Trap Monster zone) use the nearest free column with lower-column ties',async()=>{
 const {projectFieldZone}=await import('../src/lib/remote/field-legality');
 const twins=[{ref:'occupied',zone:'spell-trap',slot:3}];
 expect(projectFieldZone({zone:'S3',facts:{type:'Spell Card'},twins}).zone).toBe('S2');
 expect(projectFieldZone({zone:'S3',facts:{type:'Spell Card'},twins:[...twins,{ref:'left',zone:'spell-trap',slot:2}]}).zone).toBe('S4');
 expect(projectFieldZone({zone:'S3',facts:{type:'Spell Card'},twins:[{ref:'apophis',zone:'monster',slot:3,trapZone:3}]}).zone).toBe('S2');
});
it('field legality: a full row abstains instead of overwriting a twin',async()=>{
 const {projectFieldZone}=await import('../src/lib/remote/field-legality');
 for(const [type,zone,seen] of [['Spell Card','spell-trap','S3'],['Normal Monster','monster','M3']] as const){
  const result=projectFieldZone({zone:seen,facts:{type},twins:[1,2,3,4,5].map(slot=>({ref:String(slot),zone,slot}))});
  expect(result.zone).toBeUndefined();expect(result.reason).toMatch(/no free|full/i);
 }
});
it('field legality: Field Spells use the Field Spell Zone even when it is occupied',async()=>{
 const {projectFieldZone,hardFieldZone}=await import('../src/lib/remote/field-legality');
 for(const facts of [{type:'Field Spell'},{type:'Spell Card',race:'Field'}]){
  expect(projectFieldZone({zone:'M4',facts,twins:[]})).toEqual({zone:'FIELD',label:'Field Spell Zone',moved:'Field Spell → Field Zone'});
  expect(hardFieldZone(facts,'S1',[],'self')).toBe('FIELD');
  const twins=[{ref:'field',zone:'field'}];
  for(const zone of ['S4','M4','FIELD'] as const){
   expect(projectFieldZone({zone,facts,twins})).toEqual({zone:'FIELD',label:'Field Spell Zone',...(zone==='FIELD'?{}:{moved:'Field Spell → Field Zone'})});
  }
 }
 expect(hardFieldZone({type:'Link Monster',frameType:'link'},'S2',[],'self')).toBeUndefined();
 expect(hardFieldZone({type:'Effect Monster'},'S2',[],'self')).toBeUndefined();
 expect(hardFieldZone({type:'Normal Spell Card'},'M2',[],'self')).toBe('S2');
 expect(projectFieldZone({zone:'S2',facts:{type:'Effect Monster'},twins:[]})).toMatchObject({zone:'S2',shiftTo:'M2',check:expect.stringMatching(/equipped or placed/)});
 expect(projectFieldZone({zone:'S2',facts:{type:'Effect Monster'},twins:[],equipped:true}).shiftTo).toBeUndefined();
 expect(hardFieldZone({type:'Union Effect Monster'},'S2',[],'self')).toBeUndefined();
});
it('field legality: Main Deck monsters in the extra row go to the same column\'s Main Monster Zone; Pendulums are plausible',async()=>{
 const {projectFieldZone}=await import('../src/lib/remote/field-legality');
 for(const type of ['Normal Monster','Ritual Effect Monster','Spellcaster / Normal Monster']){
  expect(projectFieldZone({zone:'EMZ1',facts:{type,frameType:'fusion'},twins:[]})).toEqual({zone:'M2',label:'Main Monster Zone 2',moved:'Monster → M2'});
 }
 expect(projectFieldZone({zone:'EMZ2',facts:{type:'Pendulum Effect Monster'},twins:[]})).toEqual({zone:'EMZ2',label:'Extra Monster Zone, right'});
});
it('field legality: genuine Extra Deck monsters including Pendulums can retain a free extra zone',async()=>{
 const {projectFieldZone}=await import('../src/lib/remote/field-legality');
 for(const type of ['Fusion Monster','Synchro Tuner Monster','Xyz Effect Monster','Link Monster','Pendulum Effect Fusion Monster','Synchro Pendulum Effect Monster','Xyz Pendulum Effect Monster']){
  expect(projectFieldZone({zone:'EMZ1',facts:{type,frameType:'normal'},twins:[]}).zone).toBe('EMZ1');
  expect(projectFieldZone({zone:'EMZ2',facts:{type},twins:[],format:'domain'}).zone).toBe('EMZ2');
 }
});
it('field legality: unavailable extra zones fall back to a free aligned main monster column',async()=>{
 const {projectFieldZone}=await import('../src/lib/remote/field-legality');
 const facts={type:'Fusion Monster'};
 for(const format of ['genesys','genesys-domain'] as const)expect(projectFieldZone({zone:'EMZ1',facts,twins:[],format}).zone).toBe('M2');
 expect(projectFieldZone({zone:'EMZ2',facts,twins:[{ref:'extra',zone:'extra-monster',slot:2},{ref:'main',zone:'monster',slot:4}]}).zone).toBe('M3');
});
it('field legality: only exception monsters stay in Spell/Trap zones (Artifact Set, Union/Equip); a plain monster like Ghost Belle stays with Check zone and offers M',async()=>{
 const {projectFieldZone}=await import('../src/lib/remote/field-legality');
 const belle=projectFieldZone({zone:'S2',facts:{type:'Effect Monster',effectText:'(Quick Effect): You can discard this card; negate the activation.'},twins:[]});
 expect(belle).toMatchObject({zone:'S2',shiftTo:'M2',check:expect.stringMatching(/equipped or placed/)});expect(belle.moved).toBeUndefined();
 expect(projectFieldZone({zone:'S3',facts:{type:'Effect Monster',effectText:'You can Set this card from your hand to your Spell & Trap Zone as a Spell.'},twins:[]})).toEqual({zone:'S3',label:'Spell/Trap Zone 3'});
 expect(projectFieldZone({zone:'S2',facts:{type:'Union Effect Monster'},twins:[]}).check).toBeUndefined();
 expect(projectFieldZone({zone:'S2',facts:{type:'Effect Monster'},twins:[],equipSource:true}).check).toBeUndefined();
 expect(projectFieldZone({zone:'S2',facts:{type:'Link Monster',frameType:'link'},twins:[]}).zone).toBe('S2');
});
it('field legality: Pendulum monsters keep outer spell/trap columns as scales; inner columns are marked',async()=>{
 const {projectFieldZone}=await import('../src/lib/remote/field-legality');
 const facts={type:'Pendulum Effect Monster'};
 for(const zone of ['S1','S5'] as const)expect(projectFieldZone({zone,facts,twins:[]})).toEqual({zone,label:`Spell/Trap Zone ${zone[1]}`});
 for(const zone of ['S2','S3','S4'] as const){const inner=projectFieldZone({zone,facts,twins:[]});expect(inner.zone).toBe(zone);expect(inner.check).toMatch(/1.*5/);}
});
it('field legality: Trap Monsters stay in the Monster Zone (type or Special Summon text)',async()=>{
 const {projectFieldZone}=await import('../src/lib/remote/field-legality');
 expect(projectFieldZone({zone:'M4',facts:{type:'Trap Monster',frameType:'effect'},twins:[]})).toEqual({zone:'M4',label:'Main Monster Zone 4'});
 expect(projectFieldZone({zone:'M3',facts:{type:'Trap Card',effectText:'Special Summon this card as a Normal Monster (Reptile/EARTH/Level 4/ATK 1600/DEF 1800). (This card is also still a Trap.)'},twins:[]})).toEqual({zone:'M3',label:'Main Monster Zone 3'});
});
it('field legality: missing or unrecognized full types abstain without trusting frames',async()=>{
 const {projectFieldZone}=await import('../src/lib/remote/field-legality');
 for(const facts of [undefined,{type:''},{type:'Unknown',frameType:'spell'},{type:'Skill Card',frameType:'effect'}]){
  const result=projectFieldZone({zone:'M4',facts,twins:[]});
  expect(result.zone).toBeUndefined();expect(result.label).toBe('Main Monster Zone 4');expect(result.reason).toMatch(/type.*unknown|unknown.*type/i);
 }
});
it('field legality: occupancy excludes the current physical ref and ignores unspecified row slots',async()=>{
 const {projectFieldZone}=await import('../src/lib/remote/field-legality');
 const twins=[{ref:'self',zone:'spell-trap',slot:4},{ref:'legacy',zone:'spell-trap'}];
 expect(projectFieldZone({zone:'S4',facts:{type:'Trap Card'},twins,ref:'self'}).zone).toBe('S4');
 expect(projectFieldZone({zone:'S4',facts:{type:'Trap Card'},twins}).zone).toBe('S3');
 expect(projectFieldZone({zone:'M2',facts:{type:'Spell Card',race:'Field'},twins:[{ref:'self',zone:'field'}],ref:'self'}).zone).toBe('FIELD');
});
it('field legality: face-down geometry can be retained without catalog facts',async()=>{
 const {projectFieldZone}=await import('../src/lib/remote/field-legality');
 expect(projectFieldZone({zone:'S4',faceDown:true,twins:[]})).toEqual({zone:'S4',label:'Spell/Trap Zone 4'});
 expect(projectFieldZone({zone:'M2',faceDown:true,twins:[{ref:'busy',zone:'monster',slot:2}]}).zone).toBe('M1');
});
it('field legality: face-down extra-row observations use aligned main zones in every format',async()=>{
 const {projectFieldZone}=await import('../src/lib/remote/field-legality');
 for(const format of ['normal','domain','genesys','genesys-domain'] as const){
  expect(projectFieldZone({zone:'EMZ1',faceDown:true,format,twins:[]}).zone).toBe('M2');
  expect(projectFieldZone({zone:'EMZ2',faceDown:true,format,twins:[]}).zone).toBe('M4');
 }
 expect(projectFieldZone({zone:'EMZ2',faceDown:true,twins:[{ref:'busy',zone:'monster',slot:4}]}).zone).toBe('M3');
});
it('field legality: nullable catalog race does not invent a Field Spell subtype',async()=>{
 const {projectFieldZone,manualFieldZoneWarning}=await import('../src/lib/remote/field-legality');
 const facts:import('../src/lib/remote/field-legality').FieldZoneFacts={type:'Spell Card',race:null};
 expect(projectFieldZone({zone:'S4',facts,twins:[]}).zone).toBe('S4');
 expect(manualFieldZoneWarning(facts,'spell-trap',4)).toBeUndefined();
 // ... and an unknown subtype is never "Check zone?" in FIELD.
 const {fieldZoneCheck,cardTypeLine,hardFieldZone}=await import('../src/lib/remote/field-legality');
 expect(fieldZoneCheck(facts,'field')).toBeUndefined();
 // Owner, Treasures of the Kings: our catalog row has no subtype; the engine cards.cdb type bits (Spell|Field) are
 // the first source, so it is a Field Spell: S1 goes to FIELD at once, FIELD gets no mark, the inspector says "Field Spell".
 const {applyEngineCardFacts}=await import('../../shared/src/services/engine-card-facts');
 const treasures=applyEngineCardFacts({type:'Spell Card',frameType:'spell',race:undefined as string|undefined,effectText:'This card\'s name becomes "Temple of the Kings" while in the Field Zone.'},{type:0x80002,level:0,def:0});
 expect(treasures.race).toBe('Field');expect(hardFieldZone(treasures,'S1',[],'self')).toBe('FIELD');
 expect(fieldZoneCheck(treasures,'field')).toBeUndefined();expect(cardTypeLine(treasures)).toBe('Field Spell');
 // Other type lines from the same resolver: a Quick-Play Spell, a Trap Monster (a Trap with a Level), a Link Monster.
 expect(cardTypeLine(applyEngineCardFacts({type:'Spell Card',frameType:'spell'},{type:0x10002,level:0,def:0}))).toBe('Quick-Play Spell');
 const apophis=applyEngineCardFacts({type:'Trap Card',frameType:'trap',effectText:'Fixture'},{type:0x20004,level:4,atk:1800,def:1400});
 expect(apophis).toMatchObject({atk:1800,def:1400,level:4});expect(cardTypeLine(apophis)).toBe('Continuous Trap · Trap Monster');expect(fieldZoneCheck(apophis,'monster',3)).toBeUndefined();
 expect(cardTypeLine(applyEngineCardFacts({type:'Link Monster',frameType:'link'},{type:0x4000021,level:2,def:0x28}))).toBe('Link-2 Monster');
});
it('field legality: pile observations remain unchanged for adapter policy',async()=>{
 const {projectFieldZone}=await import('../src/lib/remote/field-legality');
 for(const zone of ['GY','BANISHED','DECK','EXTRA'] as const)expect(projectFieldZone({zone,twins:[]}).zone).toBe(zone);
});
it('field legality: readable labels cover all geometric zone types',async()=>{
 const {fieldZoneLabel}=await import('../src/lib/remote/field-legality');
 for(const [zone,label] of [['M2','Main Monster Zone 2'],['S5','Spell/Trap Zone 5'],['EMZ1','Extra Monster Zone, left'],['EMZ2','Extra Monster Zone, right'],['FIELD','Field Spell Zone'],['GY','Graveyard'],['BANISHED','Banished cards'],['DECK','Deck'],['EXTRA','Extra Deck']] as const)expect(fieldZoneLabel(zone)).toBe(label);
});
it('field legality: manual move warnings identify incompatible public field destinations',async()=>{
 const {manualFieldZoneWarning}=await import('../src/lib/remote/field-legality');
 expect(manualFieldZoneWarning({type:'Spell Card'},'monster',4)).toMatch(/Spell.*Monster/i);
 expect(manualFieldZoneWarning({type:'Normal Monster',frameType:'fusion'},'extra-monster',1)).toMatch(/Fusion.*Synchro.*Xyz.*Link/i);
 expect(manualFieldZoneWarning({type:'Normal Monster'},'spell-trap',4)).toMatch(/Monster.*Spell\/Trap/i);
 expect(manualFieldZoneWarning({type:'Spell Card',race:'Field'},'spell-trap',3)).toMatch(/Field Spell Zone/i);
 expect(manualFieldZoneWarning({type:'Trap Card'},'field')).toMatch(/Field Spell Zone/i);
 expect(manualFieldZoneWarning(undefined,'monster',2)).toMatch(/type.*unknown|unknown.*type/i);
});
it('field legality: manual moves allow compatible types, Trap Monsters, and specified outer Pendulum scales',async()=>{
 const {manualFieldZoneWarning}=await import('../src/lib/remote/field-legality');
 for(const [type,zone,slot] of [['Spellcaster / Normal Monster','monster',4],['Fusion Monster','extra-monster',1],['Trap Card','spell-trap',3],['Trap Monster','monster',2],['Pendulum Effect Monster','spell-trap',1],['Pendulum Effect Monster','spell-trap',5]] as const)expect(manualFieldZoneWarning({type},zone,slot)).toBeUndefined();
 for(const slot of [undefined,2,3,4])expect(manualFieldZoneWarning({type:'Pendulum Effect Monster'},'spell-trap',slot)).toMatch(/1.*5/i);
 expect(manualFieldZoneWarning({type:'Spell Card',race:'Field'},'field')).toBeUndefined();
});
it('field legality: manual pile destinations always remain available',async()=>{
 const {manualFieldZoneWarning}=await import('../src/lib/remote/field-legality');
 for(const zone of ['graveyard','banished','deck','extra','hand','hand-reveal','GY','BANISHED','DECK','EXTRA'])expect(manualFieldZoneWarning(undefined,zone)).toBeUndefined();
});

it('back cache notifies immediately, returns stable snapshots and expires with one timer',async()=>{
 vi.useFakeTimers();let now=0;
 try{
  const {FieldTrackCache}=await import('../src/lib/remote/field-track-cache'),cache=new FieldTrackCache(()=>now),changed=vi.fn();
  const stop=cache.subscribe(changed),empty=cache.backs(0);expect(cache.backs(0)).toBe(empty);expect(vi.getTimerCount()).toBe(0);
  const quad=[{x:.2,y:.2},{x:.4,y:.2},{x:.4,y:.5},{x:.2,y:.5}];
  cache.receive(0,{type:'field.tracks',cards:[],backs:[{ref:'set',zone:'M2',quad}]});
  expect(changed).toHaveBeenCalledOnce();expect(cache.backs(0)).toBe(cache.backs(0));expect(vi.getTimerCount()).toBe(1);
  now=3001;await vi.advanceTimersByTimeAsync(3001);expect(cache.backs(0)).toBe(empty);expect(changed).toHaveBeenCalledTimes(2);expect(vi.getTimerCount()).toBe(0);stop();
 }finally{vi.useRealTimers();}
});

it.each(['twin.flip','card.identified'] as const)('a replacement during %s undoes its stale identity',async type=>{
 const {applyVerifiedFieldMutation}=await import('../src/lib/remote/field-proposals');
 const track={id:'set',revision:0,state:'identified',faceDown:false,visible:true,removed:false,cardId:'46986414'} as any;
 const event={type:'placed',track:{...track},source:'auto'} as any;
 const act=vi.fn(async(proposal:any,id?:string)=>{if(proposal.type===type)track.revision++;return {lastSeq:1,state:{undo:{actionId:id}}} as any;});
 expect(await applyVerifiedFieldMutation(event,()=>track,act,type==='twin.flip'?{type,actorSeat:0,seat:0,cardRef:'set',faceUp:true,cardId:46986414}:{type,actorSeat:0,seat:0,cardRef:'set',cardId:46986414,source:'auto'})).toBeNull();
 expect(act.mock.calls.map(([proposal])=>proposal.type)).toEqual([type,'undo']);
});

it('owner M3: stale revealed occupants yield to a fresh top match but visible quads keep their refs',async()=>{
 const {staleFieldOccupant}=await import('../src/lib/remote/field-proposals');
 const twins=[{ref:'mark',zone:'monster',slot:3,faceUp:false,publicIdentity:true},{ref:'fenrir',zone:'monster',slot:2,faceUp:true}] as any;
 expect(staleFieldOccupant(twins,[],'M3','kusanagi')?.ref).toBe('mark');
 const backing={id:'mark',zone:'M3',visible:true,removed:false,lastSeen:performance.now()} as any;
 expect(staleFieldOccupant(twins,[backing],'M3','kusanagi')).toBeUndefined();
 expect(staleFieldOccupant(twins,[{...backing,visible:false}],'M3','kusanagi')).toBeUndefined();
 expect(staleFieldOccupant(twins,[{...backing,visible:false,removed:true}],'M3','kusanagi')?.ref).toBe('mark');
 expect(staleFieldOccupant(twins,[{...backing,zone:'M4'}],'M3','kusanagi')).toBeUndefined();
 expect(staleFieldOccupant(twins,[backing,{id:'kusanagi',lastSeen:backing.lastSeen+33} as any],'M3','kusanagi')).toBeUndefined();
 expect(staleFieldOccupant(twins,[{...backing,visible:false},{id:'kusanagi',zone:'M3',lastSeen:backing.lastSeen+33,visible:true,removed:false} as any],'M3','kusanagi')?.ref).toBe('mark');
});
it('owner M3: candidate choices follow the physical row without projecting spells into S3',async()=>{
 const {fieldCandidateFitsZone}=await import('../src/lib/remote/field-legality');
 expect(fieldCandidateFitsZone('M3',{type:'Effect Monster'})).toBe(true);
 for(const type of ['Spell Card','Trap Card'])expect(fieldCandidateFitsZone('M3',{type})).toBe(false);
 expect(fieldCandidateFitsZone('S3',{type:'Effect Monster'})).toBe(false);
 expect(fieldCandidateFitsZone('S3',{type:'Spell Card'})).toBe(true);
 expect(fieldCandidateFitsZone('M3',undefined)).toBe(false);
 expect(fieldCandidateFitsZone('S3',{type:'Spell Card',race:'Field'})).toBe(false);
 expect(fieldCandidateFitsZone('FIELD',{type:'Spell Card',race:'Field'})).toBe(true);
});
it('the board follows a resting track of the other face with one flip; a weak or moving track does not speak',async()=>{
 const {fieldFaceProposal,fieldFaceWitness}=await import('../src/lib/remote/field-proposals');
 const at=10_000,down={state:'identified',zone:'S4',faceDown:true,position:'attack',removed:false,visible:false,lastSeen:at-100,restSince:at-700} as any;
 expect(fieldFaceWitness(down,at)).toBe(true);
 for(const other of [{restSince:undefined},{removed:true},{under:'top'},{zone:'GY'},{state:'candidate'},{lastSeen:at-2000},{faceDown:false}])expect(fieldFaceWitness({...down,...other},at)).toBe(false);
 expect(fieldFaceProposal({ref:'apophis',zone:'spell-trap',faceUp:true},down,0)).toEqual({type:'twin.flip',source:'auto',actorSeat:0,seat:0,cardRef:'apophis',faceUp:false,position:'attack'});
 expect(fieldFaceProposal({ref:'set',zone:'monster',faceUp:true},down,0)?.position).toBe('defense');
 expect(fieldFaceProposal({ref:'apophis',zone:'spell-trap',faceUp:false},down,0)).toBeUndefined();
 const up={...down,faceDown:false,cardId:'a'};
 expect(fieldFaceProposal({ref:'apophis',zone:'spell-trap',faceUp:false},up,0)).toBeUndefined();
 expect(fieldFaceProposal({ref:'apophis',zone:'spell-trap',faceUp:false},up,0,{cardId:89194033,name:'Apophis'})).toMatchObject({faceUp:true,cardId:89194033,name:'Apophis',source:'auto'});
});
it('the face check waits on still frames, limits repeated flips, keeps the player\'s hold and binds by ref only',async()=>{
 const {createFieldFaceCheck,FIELD_FACE_RELEASE_MS,FIELD_FACE_QUIET_MS,FIELD_FACE_CALM_MS}=await import('../src/lib/remote/field-face');
 const {fieldFaceProposal,fieldSetMove,applyFieldFaceFlip}=await import('../src/lib/remote/field-proposals');
 const track=(over:object={})=>({id:'c',state:'identified',zone:'S4',faceDown:true,position:'attack',removed:false,visible:false,lastSeen:0,restSince:0,revision:1,card:{confidence:.2},...over}) as any;
 const run=(check:ReturnType<typeof createFieldFaceCheck>,t:any,card:any,at:number,scan=false,freshZoom=false)=>check.due({at,seat:0,scan,tracks:[{...t,lastSeen:at}],twins:[card],refOf:x=>x.id,zoneOf:()=> 'S4',freshZoom:()=>freshZoom,identity:x=>x.cardId?{cardId:89194033,name:'Apophis'}:undefined});
 const up={ref:'c',zone:'spell-trap',faceUp:true} as any,down={...up,faceUp:false};
 // 600 ms of still frames, and a rest that starts later counts from there.
 let check=createFieldFaceCheck();
 expect(run(check,track({restSince:1000}),up,1000)).toEqual([]);expect(run(check,track({restSince:1000}),up,1500)).toEqual([]);
 expect(run(check,track({restSince:1000}),up,1650)[0].proposal).toMatchObject({type:'twin.flip',faceUp:false,source:'auto'});
 const zoomFront=track({visible:true,faceDown:false,cardId:'a',restSince:1000});
 expect(run(createFieldFaceCheck(),zoomFront,down,1000,false,true)[0]?.proposal).toMatchObject({type:'twin.flip',cardRef:'c',faceUp:true,cardId:89194033});
 const manuallySet=createFieldFaceCheck();manuallySet.hold('c',false);
 expect(run(manuallySet,zoomFront,down,1000,false,true)).toEqual([]);
 // Glare: a down and an up, then quiet. The level check picks the card up again after the quiet time; Scan field does not wait.
 check=createFieldFaceCheck();check.flipped('c',0);check.flipped('c',1300);
 expect(run(check,track(),up,5000)).toEqual([]);expect(run(check,track(),up,1300+FIELD_FACE_QUIET_MS-1)).toEqual([]);
 expect(run(check,track(),up,5000,true)).toHaveLength(1);expect(run(check,track(),up,1300+FIELD_FACE_QUIET_MS+700)).toHaveLength(1);
 // Steady glare: a second pair within a minute stops flips until the track rests in one face.
 check=createFieldFaceCheck();for(const at of [0,1300,12_000,13_300])check.flipped('c',at);
 expect(check.allows('c',50_000)).toBe(false);expect(run(check,track(),up,50_000)).toEqual([]);expect(run(check,track({faceDown:false,cardId:'a'}),up,52_000)).toEqual([]);
 expect(run(check,track(),up,53_000)).toEqual([]);expect(run(check,track(),up,53_000+FIELD_FACE_CALM_MS-1)).toEqual([]);expect(run(check,track(),up,53_000+FIELD_FACE_CALM_MS)).toHaveLength(1);
 check=createFieldFaceCheck();for(const at of [0,1300,12_000,13_300])check.flipped('c',at);expect(run(check,track(),up,20_000,true)).toHaveLength(1);expect(check.allows('c',20_000)).toBe(true);
 // The player set the card down while the camera says up: a false down for a moment does not end the hold, a resting change does.
 check=createFieldFaceCheck();check.hold('c',false);const front=track({faceDown:false,cardId:'a'});
 expect(run(check,front,down,1000)).toEqual([]);expect(run(check,track(),down,1100)).toEqual([]);
 expect(run(check,front,down,1200)).toEqual([]);expect(run(check,front,down,9000)).toEqual([]);expect(check.held('c')).toBe(true);
 run(check,track(),down,10_000);run(check,track(),down,10_000+FIELD_FACE_RELEASE_MS);expect(check.held('c')).toBe(false);
 // Scan field overrules a hold. A hold with no face takes the next track.
 check=createFieldFaceCheck();check.hold('c',true);expect(run(check,track(),up,5000)).toEqual([]);expect(run(check,track(),up,5000,true)).toHaveLength(1);
 check=createFieldFaceCheck();check.hold('c');expect(run(check,track(),up,5000)).toEqual([]);expect(check.held('c')).toBe(true);
 // Bound by ref only: a track never takes another card in its zone. A front with no read gives no work, so nothing is queued.
 check=createFieldFaceCheck();expect(run(check,track({id:'other',faceDown:false,cardId:'a'}),down,5000)).toEqual([]);
 expect(run(check,track({faceDown:false}),down,5000)).toEqual([]);
 // Failed writes wait, then stop until Scan field.
 check=createFieldFaceCheck();run(check,track(),up,5000);check.failed('c',5000);expect(run(check,track(),up,6000)).toEqual([]);expect(run(check,track(),up,7100)).toHaveLength(1);
 check.failed('c',7100);check.failed('c',7100);expect(run(check,track(),up,99_000)).toEqual([]);expect(run(check,track(),up,99_000,true)).toHaveLength(1);
 // An Xyz Monster needs a clear back. A tracked back clears an old Revealed and preserves an in-place Set or effect Set.
 const xyz={ref:'x',zone:'monster',faceUp:true,materials:['m']} as any;
 expect(fieldFaceProposal(xyz,track(),0)).toBeUndefined();expect(fieldFaceProposal(xyz,track({card:{confidence:.6}}),0)).toBeUndefined();
 expect(fieldFaceProposal(xyz,track({card:{confidence:.6},pixelsDown:true}),0)?.faceUp).toBe(false);
 expect(fieldFaceProposal(down,track(),0)).toBeUndefined();
 const revealed={...down,publicIdentity:true},known={...revealed,knownFaceDown:true};
 const scanBack={faceDown:true,position:'attack',identityUncertain:true} as const;
 expect(fieldFaceProposal(revealed,track(),0)).toMatchObject({faceUp:false,identityUncertain:true});
 expect(run(createFieldFaceCheck(),track(),revealed,5000,true)[0]?.proposal).toMatchObject({faceUp:false,identityUncertain:true});
 expect(run(createFieldFaceCheck(),track(),known,5000,true)).toEqual([]);
 expect(fieldFaceProposal(known,scanBack,0)).toMatchObject({faceUp:false,identityUncertain:true});
 const effectSet={...revealed,setBy:{name:'Trap Tracks'}};
 expect(fieldFaceProposal(effectSet,track(),0)).toBeUndefined();
 expect(fieldFaceProposal(effectSet,scanBack,0)).toBeUndefined();
 expect(fieldFaceProposal({...up,ownerSeat:1},track(),0)).toBeUndefined();
 expect(fieldSetMove({...up,slot:4},track(),0)).toBeUndefined();
 expect(fieldSetMove({...up,slot:2},track(),0)).toMatchObject({type:'twin.move',zone:'spell-trap',slot:4,faceUp:false,source:'auto'});
 expect(fieldSetMove({...up,slot:4},track(),0,true)).toMatchObject({type:'twin.move',slot:4,faceUp:false,physicalZoneChanged:true});
 // The write checks its evidence: a card that turned during the save gets no confirm, and a stale reveal is undone.
 const reveal=fieldFaceProposal(down,front,0,{cardId:89194033,name:'Apophis'})!;let now=front;
 const act=vi.fn(async(p:any,id?:string)=>{if(p.type==='twin.flip'){now={...front,revision:2};return {state:{undo:{actionId:id}}} as any;}return {state:{undo:null}} as any;});
 expect(await applyFieldFaceFlip(front,()=>now,act,reveal)).toBeNull();expect(act.mock.calls.map(([p])=>p.type)).toEqual(['twin.flip','undo']);
 act.mockClear();expect(await applyFieldFaceFlip(front,()=>now,act,reveal)).toBeNull();expect(act).not.toHaveBeenCalled();
 // A stale flip down that sent materials to the GY is undone too; a plain one stays for the check to settle.
 const flipDown=fieldFaceProposal(up,track(),0)!;let later=track();
 const actDown=vi.fn(async(p:any,id?:string)=>{if(p.type==='twin.flip'){later=track({revision:2});return {state:{undo:{actionId:id}}} as any;}return {state:{undo:null}} as any;});
 expect(await applyFieldFaceFlip(track(),()=>later,actDown,flipDown,true)).toBeNull();expect(actDown.mock.calls.map(([p])=>p.type)).toEqual(['twin.flip','undo']);
 actDown.mockClear();later=track();expect(await applyFieldFaceFlip(track(),()=>later,actDown,flipDown)).toBeNull();expect(actDown.mock.calls.map(([p])=>p.type)).toEqual(['twin.flip']);
});
it('camera writes retry with the same action key and expose a final failure',async()=>{
 const {retryFieldMutation}=await import('../src/lib/remote/field-proposals');
 const proposal={type:'twin.flip',actorSeat:0,seat:0,cardRef:'mark',faceUp:true} as const,room={lastSeq:2} as any;
 const failed=vi.fn(),post=vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(room);
 expect(await retryFieldMutation(post,proposal,'flip-key',()=>true,failed)).toBe(room);
 expect(post.mock.calls).toEqual([[proposal,'flip-key'],[proposal,'flip-key']]);expect(failed).toHaveBeenCalledOnce();
 post.mockReset().mockResolvedValue(null);
 await expect(retryFieldMutation(post,proposal,'flip-key',()=>true,failed)).rejects.toThrow(/save/i);
 post.mockClear();expect(await retryFieldMutation(post,proposal,'stale-key',()=>false,failed)).toBeNull();expect(post).not.toHaveBeenCalled();
});

it('quick setup: rows placed the wrong way round read as a mirrored mat, and Swap rows / Shift one row fix the grid',async()=>{
 const {createFieldCalibration,createTwoCardCalibration,fieldMatPoint,mapFieldZone,shiftFieldCalibrationRows,swapFieldCalibrationRows}=await import('@yugidraft/vision');
 const tilt=({x,y}:{x:number;y:number})=>{const w=1+.12*x+.28*y;/* Half-size mat in the middle of the picture, so a grid shifted by a row stays inside it. */return {x:.25+.5*(.12+.78*x+.06*y)/w,y:.25+.5*(.08+.06*x+.85*y)/w};},aspect=86/59,pitch=1.25,halfW=.136/(2*pitch),halfH=(1/3)*aspect/(2*(aspect+pitch-1));
 const truth=createFieldCalibration([{x:0,y:0},{x:1,y:0},{x:1,y:1},{x:0,y:1}].map(tilt),{playerSide:'bottom',mirrored:false});
 const card=(x:number,y:number)=>({kind:'face-up' as const,confidence:.99,partial:false,quad:[{x:x-halfW,y:y-halfH},{x:x+halfW,y:y-halfH},{x:x+halfW,y:y+halfH},{x:x-halfW,y:y+halfH}].map(tilt)});
 const zoneOf=(grid:ReturnType<typeof createFieldCalibration>,c:ReturnType<typeof card>)=>mapFieldZone(c,grid).zone;
 // Right placement: monster in M1 (middle row), spell/trap in S5 (row nearest the player).
 const right=createTwoCardCalibration([card(.228,.5),card(.772,5/6)],0);
 expect(right.orientation?.mirrored).toBe(false);expect(zoneOf(right,card(.228,.5))).toBe('M1');
 // Swapped rows ("front-left" monster in the row nearest the player): the fit is mirrored, which is the signal to ask.
 const monster=card(.228,5/6),spell=card(.772,.5),swapped=createTwoCardCalibration([monster,spell],0);
 expect(swapped.orientation?.mirrored).toBe(true);
 const fixed=swapFieldCalibrationRows(swapped);
 expect(fixed.orientation?.mirrored).toBe(false);expect(zoneOf(fixed,monster)).toBe('S1');expect(zoneOf(fixed,spell)).toBe('M5');
 for(const point of [{x:.3,y:.4},{x:.6,y:.8}]){const a=fieldMatPoint(point,fixed),b=fieldMatPoint(point,truth);expect(a.x).toBeCloseTo(b.x,6);expect(a.y).toBeCloseTo(b.y,6);}
 // One row away from the player (the same card now sits nearer to the player), and back toward the player.
 const down=shiftFieldCalibrationRows(right,-1);expect(zoneOf(down,card(.228,.5))).toBe('S1');expect(zoneOf(down,card(.228,1/6))).toBe('M1');
 expect(zoneOf(shiftFieldCalibrationRows(down,1),card(.228,.5))).toBe('M1');
});
it('zoneSpacing widens cells and shares centre assignment through persistence, orientation and transport',async()=>{
 const {fieldGridCells,straddledZones}=await import('../src/lib/remote/zone-grid');
 const {createFieldCalibration,fieldMatPoint,fieldZoneAt,mapFieldZone,onMat,zoneCellAt,FIELD_ZONE_PITCH,rotateFieldCalibration,mirrorFieldCalibration}=await import('@yugidraft/vision');
 const {remoteFieldTracksSchema}=await import('@yugidraft/shared/remote');
 const {FieldTrackCache}=await import('../src/lib/remote/field-track-cache');
 const points=[{x:0,y:0},{x:1,y:0},{x:1,y:1},{x:0,y:1}];
 for(const spacing of [.85,1,1.4])for(const playerSide of ['bottom','top','left','right'] as const){
  const calibration=createFieldCalibration(points,{playerSide,mirrored:false},spacing);
  const cells=fieldGridCells('normal',spacing),main=cells.filter(c=>/^M/.test(c.zone));
  expect(calibration.zoneSpacing).toBe(spacing);
  // Every zone but Banished is one slot of the same size; Banished lies sideways (wider than tall), as on the virtual board. EMZ sits right above M2 and M4.
  for(const c of cells.filter(c=>c.zone!=='BANISHED')){expect(c.w).toBeCloseTo(main[0].w);expect(c.h).toBeCloseTo(main[0].h);}
  const banished=cells.find(c=>c.zone==='BANISHED')!;expect(banished.w).toBeCloseTo(main[0].w*86/59);expect(banished.h).toBeCloseTo(main[0].h*59/86);
  expect(cells.find(c=>c.zone==='EMZ1')!.x).toBeCloseTo(main[1].x);expect(cells.find(c=>c.zone==='EMZ2')!.x).toBeCloseTo(main[3].x);
  expect(main[2].w).toBeCloseTo(FIELD_ZONE_PITCH*spacing);expect(main[3].x-main[2].x).toBeCloseTo(main[2].w);
  for(const cell of main.slice(1,4)){
   const x=cell.x+cell.w/2,y=cell.y+cell.h/2,hw=.4*cell.w,hh=.4*cell.h,quad=[[-hw,-hh],[hw,-hh],[hw,hh],[-hw,hh]].map(([dx,dy])=>fieldMatPoint({x:x+dx,y:y+dy},calibration));
   expect(mapFieldZone({quad,kind:'face-down',confidence:.9,partial:false},calibration).zone).toBe(cell.zone);
   expect(straddledZones(quad,calibration,cells)).toBeNull();
  }
  // Edited zones: M3 reaches over the right half of M2, and DECK moves off the mat. Assignment, the cells and the straddle check agree.
  const base=fieldGridCells('normal',1),m3=base.find(c=>c.zone==='M3')!,zones={M3:{x:m3.x-.5*m3.w,y:m3.y,w:1.5*m3.w,h:m3.h},DECK:{x:1.05,y:.56,w:.14,h:.44}};
  const edited=createFieldCalibration(points,{playerSide,mirrored:false},spacing,zones),editedCells=fieldGridCells('normal',edited);
  const read=(x:number,y:number,half:number)=>{const quad=[[-half,-.1],[half,-.1],[half,.1],[-half,.1]].map(([dx,dy])=>fieldMatPoint({x:x+dx,y:y+dy},edited));return {quad,kind:'face-down' as const,confidence:.9,partial:false};};
  // Overrides are stored at spacing 1 and follow the spacing like the other zones.
  const editedM3=editedCells.find(c=>c.zone==='M3')!;expect(editedM3.w).toBeCloseTo(zones.M3.w*spacing);expect(editedM3.x).toBeCloseTo(.5+(zones.M3.x-.5)*spacing);
  const m2=editedCells.find(c=>c.zone==='M2')!,deck=editedCells.find(c=>c.zone==='DECK')!,overlap=read(m2.x+.75*m2.w,m2.y+m2.h/2,.2*m2.w);
  expect(zoneCellAt(onMat({x:overlap.quad.reduce((t,p)=>t+p.x,0)/4,y:overlap.quad.reduce((t,p)=>t+p.y,0)/4},edited),editedCells)?.zone).toBe(mapFieldZone(overlap,edited).zone);
  expect(fieldZoneAt(onMat({x:overlap.quad.reduce((t,p)=>t+p.x,0)/4,y:overlap.quad.reduce((t,p)=>t+p.y,0)/4},edited),edited,'normal')).toBe('M2');expect(straddledZones(overlap.quad,edited,editedCells)).toBeNull();
  expect(mapFieldZone(read(deck.x+deck.w/2,deck.y+deck.h/2,.04),edited).zone).toBe('DECK');expect(mapFieldZone(read(.5+(.92-.5)*spacing,deck.y+deck.h/2,.04),edited).zone).not.toBe('DECK');
  expect(rotateFieldCalibration(calibration,180).zoneSpacing).toBe(spacing);expect(mirrorFieldCalibration(calibration).zoneSpacing).toBe(spacing);
  const message={type:'field.tracks',cards:[],calibration};expect(remoteFieldTracksSchema.safeParse(message).success).toBe(true);
  const cache=new FieldTrackCache();expect(cache.receive(0,message)).toBe(true);/* Legacy spacing from an old client is flattened to the whole-field fit on receipt. */expect(cache.calibration(0)?.zoneSpacing).toBe(1);expect(cache.calibration(0)?.zones).toBeUndefined();
 }
 expect(createFieldCalibration(points).zoneSpacing).toBe(1);
});

 it('serializes overlapping writes inside one transaction before choosing the next base sequence',async()=>{
 const {createRoomMutationQueue}=await import('../src/lib/remote/room-mutations');
 let room={lastSeq:0} as any,active=0,maxActive=0;const bases:number[]=[];
 const queue=createRoomMutationQueue(()=>room,async()=>{
  const base=room.lastSeq;bases.push(base);maxActive=Math.max(maxActive,++active);
  await new Promise(resolve=>setTimeout(resolve,10));
  room={lastSeq:base+1};active--;return room;
 });
 await queue.transaction(async(_,act)=>{await Promise.all([
  act({type:'phase.advance',actorSeat:0},'placeholder'),
  act({type:'phase.advance',actorSeat:0},'reveal'),
 ]);});
 expect(maxActive).toBe(1);expect(bases).toEqual([0,1]);expect(room.lastSeq).toBe(2);
});


it('one physical pile arrival stays one entry across 21 scans; a second field departure stays distinct',async()=>{
  const {ygoModule}=await import('../../shared/src/remote/games/ygo');
  const {remoteActionSchema}=await import('../../shared/src/remote/actions');
  let state=ygoModule.initialState({seatCount:2}),serial=0;
  const act=(input:Record<string,unknown>,context?:any)=>state=ygoModule.reduce(state,remoteActionSchema.parse({actorSeat:0,...(input.type==='undo'?{}:{seat:0}),at:++serial,idempotencyKey:`pile-scan-${serial}`,...input}),context);
  const card={cardId:100,name:'The Man with the Mark',faceUp:true};
  act({type:'twin.place',zone:'monster',card:{...card,ref:'physical-one',slot:3}});
  act({type:'twin.place',source:'auto',zone:'graveyard',card:{...card,ref:'arrival'}});
  const arrivalUndo=state.undo?.actionId;
  for(let i=0;i<21;i++)act({type:'twin.place',source:'auto',zone:'graveyard',card:{...card,ref:`rescan-${i}`}});
  expect(state.seats[0].twin).toEqual([expect.objectContaining({ref:'physical-one',zone:'graveyard'})]);
  act({type:'twin.place',source:'auto',zone:'graveyard',card:{...card,ref:'physical-one'}});
  expect(state.undo?.actionId).toBe(arrivalUndo);
  act({type:'twin.place',zone:'monster',anotherCopy:true,card:{...card,ref:'physical-two',slot:4}});
  act({type:'twin.move',source:'auto',cardRef:'physical-two',zone:'hand'});
  act({type:'twin.place',source:'auto',zone:'graveyard',card:{...card,ref:'second-arrival'}});
  expect(state.seats[0].twin.filter(c=>c.zone==='graveyard').map(c=>c.ref)).toEqual(['physical-one','physical-two']);
  act({type:'twin.place',source:'auto',zone:'banished',card:{...card,ref:'banished-top'}});
  act({type:'twin.place',source:'auto',zone:'banished',card:{...card,ref:'banished-rescan'}});
  expect(state.seats[0].twin.filter(c=>c.zone==='banished')).toHaveLength(1);
  // Historical events keep their accepted copy semantics; new events record the guard.
  act({type:'twin.place',source:'auto',zone:'banished',card:{...card,ref:'legacy-copy'}},{replay:true,twinPlacementGuard:3});
  expect(state.seats[0].twin.filter(c=>c.zone==='banished')).toHaveLength(2);
  act({type:'twin.place',source:'auto',zone:'banished',card:{...card,ref:'guarded-replay'}},{replay:true,twinPlacementGuard:3,pileArrivalGuard:1});
  expect(state.seats[0].twin.filter(c=>c.zone==='banished')).toHaveLength(2);
  act({type:'twin.remove',cardRef:'legacy-copy'});
  expect(state.seats[0].twin.filter(c=>c.zone==='banished')).toHaveLength(1);
  act({type:'undo',targetActionId:state.undo!.actionId});
  expect(state.seats[0].twin.filter(c=>c.zone==='banished')).toHaveLength(2);
});

// Native-frame replay for the owner regressions. Only the detector/read is fake.
async function ownerFieldRig(){
  const {createFieldWatcher,createFieldCalibration,yugioh}=await import('@yugidraft/vision');
  const quad=(x=.47,y=.30,down=false)=>({kind:down?'face-down' as const:'face-up' as const,confidence:.95,partial:false,quad:[{x,y},{x:x+.06,y},{x:x+.06,y:y+.156},{x,y:y+.156}]});
  const width=96,height=140,data=new Uint8ClampedArray(width*height*4);
  for(let py=0;py<height;py++)for(let px=0;px<width;px++){
    const x=px/width,y=py/height;
    const rgb=x<.06||x>.94||y<.04||y>.96?[25,25,25]:x>.12&&x<.88&&y>.18&&y<.70?[60+140*x,40+130*y,70+80*Math.sin(35*x)*Math.cos(30*y)]:x>.10&&x<.90&&y>.76&&y<.92?(y%.035<.012?[65,55,45]:[220,210,180]):[35,145,120];
    data.set([...rgb,255],(py*width+px)*4);
  }
  const front={width,height,data},back={width,height,data:new Uint8ClampedArray(data.length).fill(240)};
  const frame={width:160,height:90,data:new Uint8ClampedArray(160*90*4)} as ImageData;
  const spot=(c:{quad:{x:number;y:number}[]})=>`${c.quad[0].x}/${c.quad[0].y}`;
  const state={at:0,outlines:[quad()],absent:false,occluded:false,motion:0,extraMotion:0,halo:.45,down:false,reads:0,readWait:undefined as Promise<void>|undefined,tier:'sure' as import('@yugidraft/vision').RecognitionTier,identity:'100',embedding:[1,0],known:[] as import('@yugidraft/vision').KnownFieldCard[],events:[] as import('@yugidraft/vision').FieldEvent[],empty:new Set<string>(),faces:new Map<string,{id:string;look:number[];embedding:number[]}>()};
  const watcher=createFieldWatcher({profile:yugioh,calibration:createFieldCalibration([{x:0,y:0},{x:1,y:0},{x:1,y:1},{x:0,y:1}]),now:()=>state.at,hidden:()=>false,clone:async f=>f,
    getKnownCards:()=>state.known,getPriors:()=>({decklist:['100']}),buffer:{sample:async()=>({frame,at:state.at})},
    recognizer:{detectCards:async()=>structuredClone(state.outlines),recognize:async(_frames,opts)=>{state.reads++;if(state.readWait)await state.readWait;const face=opts?.card&&state.faces.get(spot(opts.card));return {candidates:[{cardId:face?.id??state.identity,score:.95}],tier:state.tier,quality:{detected:true,cornersFound:true,framesUsed:1,selectedFrameIndices:[0],sharpness:20,fallback:false},identityEmbedding:{space:'art-box',values:face?.embedding??state.embedding.slice()},timingsMs:{sharpness:0,detect:0,warp:0,embed:0,search:0,total:1},backend:'wasm'};}},
    analyze:()=>({crop:c=>state.down||c.kind==='face-down'?back:front,motion:c=>c.quad[0].x>.83?state.motion:c.quad[0].x<.16?state.extraMotion:0,occluded:c=>c.quad[0].x<.9&&state.occluded,sharpness:()=>20,
      appearance:c=>state.empty.has(spot(c))||state.absent&&c.quad[0].x===.47?Array(12).fill(.2):state.faces.get(spot(c))?.look??Array.from({length:12},(_,i)=>i%2?.6:.2),halo:()=>Array(192).fill(state.halo)}),
  });
  watcher.subscribe(e=>{state.events.push(e);if(e.type==='placed')watcher.confirm(e.track.id,e.track.cardId,e.track.id,false);});
  return {state,watcher,quad,async tick(count=1,ms=100){for(let i=0;i<count;i++){state.at+=ms;await watcher.tick();await Promise.resolve();}},dispose:()=>watcher.dispose()};
}

it('a flip beside a column boundary retains its settled zone through both face gates',async()=>{
  const r=await ownerFieldRig();
  try{
    r.state.outlines=[r.quad(.536)];await r.tick(8);
    const first=r.state.events.find(e=>e.type==='placed')!;expect(first.track.zone).toBe('M3');
    r.state.known=[{id:first.track.id,zone:'M3',cardId:'100'}];
    r.state.down=true;r.state.outlines=[r.quad(.541,.30,true)];await r.tick(8);
    expect(r.watcher.getSnapshot().tracks.find(t=>t.id===first.track.id)).toMatchObject({zone:'M3',faceDown:true});
    r.state.known=[{id:first.track.id,zone:'M3',cardId:'100',faceDown:true}];
    r.state.down=false;r.state.outlines=[r.quad(.539)];await r.tick(10);
    expect(r.watcher.getSnapshot().tracks.find(t=>t.id===first.track.id)).toMatchObject({zone:'M3',faceDown:false});
    expect(r.state.events.filter(e=>e.type==='moved'&&e.track.zone!=='M3')).toEqual([]);
  }finally{r.dispose();}
});

it('a pending identity transfer cannot send the source card to hand',async()=>{
  const r=await ownerFieldRig();let release:()=>void=()=>{};
  try{
    await r.tick(8);const first=r.state.events.find(e=>e.type==='placed')!;
    r.state.known=[{id:first.track.id,zone:'M3',cardId:'100'}];
    r.state.readWait=new Promise<void>(resolve=>{release=resolve;});
    r.state.empty.add('0.47/0.3');r.state.halo=.2;
    r.state.faces.set('0.7/0.3',{id:'100',look:Array.from({length:12},(_,i)=>i%2?.1:.9),embedding:[1,0]});r.state.outlines=[r.quad(.70)];
    await r.tick(8);
    expect(r.state.events.filter(e=>e.type==='removed')).toEqual([]);
    release();await r.tick(12);
    expect(r.state.events.filter(e=>e.type==='moved').at(-1)?.track).toMatchObject({id:first.track.id,removed:false});
  }finally{release();r.dispose();}
});

it('a low-confidence reveal keeps a usable identity prompt for the same Set ref',async()=>{
  const r=await ownerFieldRig();
  try{
    r.state.down=true;r.state.outlines=[r.quad(.47,.30,true)];await r.tick(8);
    const first=r.state.events.find(e=>e.type==='placed')!;
    r.state.known=[{id:first.track.id,zone:'M3',faceDown:true}];
    r.state.down=false;r.state.tier='low match';r.state.outlines=[r.quad()];await r.tick(12);
    expect(r.watcher.getSnapshot().tracks.find(t=>t.id===first.track.id)).toMatchObject({state:'prompt',zone:'M3',faceDown:false,visible:true});
    expect(r.state.events.filter(e=>e.type==='prompt')).toEqual([expect.objectContaining({track:expect.objectContaining({id:first.track.id}),reason:'uncertain'})]);
  }finally{r.dispose();}
});

it.each([undefined,'DECK','EXTRA'] as const)('a clear field departure clears an old hand halo and detects private destination=%s',async destination=>{
  const r=await ownerFieldRig();
  try{
    const pile=destination?r.quad(destination==='DECK'?.93:.03,.7,true):undefined;
    if(pile)r.state.outlines.push(pile);
    await r.tick(8);const first=r.state.events.find(e=>e.type==='placed')!;expect(first.track.zone).toBe('M3');
    r.state.known=[{id:first.track.id,zone:'M3',cardId:'100'}];
    r.state.occluded=true;r.state.absent=true;r.state.outlines=pile?[pile]:[];r.state.motion=destination==='DECK'?.2:0;r.state.extraMotion=destination==='EXTRA'?.2:0;
    await r.tick(4);expect(r.state.events.filter(e=>e.type==='removed')).toHaveLength(0);
    r.state.occluded=false;r.state.motion=0;r.state.extraMotion=0;r.state.halo=.2;await r.tick(8);
    const removed=r.state.events.filter(e=>e.type==='removed');expect(removed).toHaveLength(1);
    expect(removed[0]).toMatchObject({track:{id:first.track.id,removed:true},...(destination?{destination}:{})});
    const {fieldDepartureProposal}=await import('../src/lib/remote/field-proposals');
    const {describeEvent}=await import('../src/components/remote/ui/describe');
    const proposal=fieldDepartureProposal({ref:first.track.id,zone:'monster',slot:3,cardId:100,name:'Kashtira Fenrir',faceUp:true,position:'attack'},0,destination==='DECK'?'deck':destination==='EXTRA'?'extra':undefined)!;
    expect(proposal.zone).toBe(destination==='DECK'?'deck':destination==='EXTRA'?'extra':'hand');
    if(destination)expect(proposal.faceUp).toBe(false);
    if(destination==='DECK')expect(describeEvent({actorSeat:0,action:proposal} as any,()=> 'Alice',()=>undefined)?.text).toContain('returned to Deck');
    await r.tick(5);expect(r.state.events.filter(e=>e.type==='removed')).toHaveLength(1);
  }finally{r.dispose();}
});

it('an Xyz placed seconds after the monsters were lifted (or stacked, then lifted) takes the ones the hand holds, newest first',async()=>{
  const {fieldSummonMaterials}=await import('../src/lib/remote/field-summons');
  const inHand=(ref:string,at:number)=>({ref,zone:'hand',faceUp:false,position:'attack',departedFrom:{zone:'monster',slot:2,at,auto:true}}) as any;
  // Lifted M2 + M3, 8 s pass (outside the 5 s window), the Xyz is read in a new zone: both come back as materials.
  const twins=[inHand('m2',92_000),inHand('m3',92_100),inHand('old',50_000)];
  expect(fieldSummonMaterials({kind:'xyz',covered:[],vanished:[{ref:'m2',at:0},{ref:'m3',at:100}],firstSeen:8_000,twins,removed:()=>true,now:100_000})).toEqual(['m2','m3']);
  // Stack: M3 on M2, the 5 s hold lowered M2 to the hand, then both were lifted (no vanish entries at all).
  expect(fieldSummonMaterials({kind:'xyz',covered:[],vanished:[],firstSeen:0,twins,removed:()=>false,now:100_000})).toEqual(['m2','m3']);
});

it('the Attach to tag lists face-up Xyz Monsters of both sides, those that attach cards first',async()=>{
  const {xyzAttachTargets}=await import('../src/lib/remote/field-proposals');
  const xyz=(ref:string,name:string,zone='monster')=>({ref,name,zone,faceUp:true,cardId:ref}) as any;
  const facts=(c:any)=>({type:'Xyz Monster',effectText:c.ref==='infinity'?'Attach 1 monster as material.':'Draw 1 card.'});
  const seats=[{seat:0,twin:[xyz('plain','Plain Xyz'),{...xyz('syn','Synchro'),zone:'graveyard'}]},{seat:1,twin:[xyz('infinity','Cyber Dragon Infinity')]}];
  expect(xyzAttachTargets(seats,facts,'gone').map(t=>[t.seat,t.ref])).toEqual([[1,'infinity'],[0,'plain']]);
});

it('uses GY when both piles had contact, even if Banished was touched later',async()=>{
  const {changedPile}=await import('../src/lib/remote/field-proposals');
  const changed=(pileContactAt:{GY?:number;BANISHED?:number},since=1000)=>changedPile({pileContactAt} as import('@yugidraft/vision').FieldSnapshot,
    1000,since,[],t=>t.id,()=>undefined,()=>false,1000);
  expect(changed({GY:1000,BANISHED:1200})).toEqual({zone:'GY'});
  expect(changed({BANISHED:1200})).toEqual({zone:'BANISHED'});
  expect(changed({GY:400,BANISHED:1200},400)?.zone).toBe('GY');
  const gy={id:'new-gy',zone:'GY',visible:true,firstSeen:1000,restSince:1100,card:{kind:'face-up'}} as import('@yugidraft/vision').FieldTrack;
  const snapshot={pileContactAt:{BANISHED:1200},tracks:[gy]} as import('@yugidraft/vision').FieldSnapshot;
  expect(changedPile(snapshot,1000,1000,[],t=>t.id,()=>undefined,()=>false,1000)).toEqual({zone:'GY',ask:true});
});

it('rejects Banished evidence from a re-detected top, stale rest or an unconfirmed back',async()=>{
  const {fieldPileTrackEvidence}=await import('../src/lib/remote/field-proposals');
  const top={ref:'old',zone:'banished',faceUp:true,position:'attack',cardId:7} as const;
  const track={id:'new-box',zone:'BANISHED',state:'identified',visible:true,faceDown:false,removed:false,firstSeen:2000,restSince:2100,card:{kind:'face-up'}} as import('@yugidraft/vision').FieldTrack;
  const proof={twins:[top],lastSeen:2000,owns:(t:typeof track)=>t.id,cardId:'7'};
  expect(fieldPileTrackEvidence({...proof,tracks:[{...track,cardId:'7'}]})).toBeUndefined();
  expect(fieldPileTrackEvidence({...proof,cardId:'8',tracks:[{...track,cardId:'8',pileLookMatch:'old'}]})).toBeUndefined();
  expect(fieldPileTrackEvidence({...proof,cardId:'8',tracks:[{...track,cardId:'8',restSince:999}]})).toBeUndefined();
  expect(fieldPileTrackEvidence({...proof,tracks:[{...track,faceDown:true}]})).toBeUndefined();
  expect(fieldPileTrackEvidence({...proof,cardId:'8',tracks:[{...track,cardId:'8'}]})).toMatchObject({zone:'banished',faceUp:true});
});

it('requires a fresh read naming a different card on a Banished move',async()=>{
  const {fieldNamedBanish}=await import('../src/lib/remote/field-proposals');
  const track={id:'mover',zone:'BANISHED',state:'identified',visible:true,faceDown:false,cardId:'8',firstSeen:2000,lastSeen:2200,restSince:2100,card:{kind:'face-up'}} as import('@yugidraft/vision').FieldTrack;
  const moved={type:'moved',track,source:'auto'} as const,owns=(t:typeof track)=>t.id;
  const top={ref:'old',zone:'banished',faceUp:true,position:'attack',cardId:7} as const;
  const result={tier:'sure',candidates:[{cardId:'8',score:.95}],quality:{}} as import('@yugidraft/vision').RecognitionResult;
  expect(fieldNamedBanish(moved,track,[top],owns,[track])).toBe(false);
  expect(fieldNamedBanish({...moved,result},track,[{...top,cardId:8}],owns,[track])).toBe(false);
  expect(fieldNamedBanish({...moved,result},{...track,restSince:1900},[top],owns,[track])).toBe(false);
  expect(fieldNamedBanish({...moved,result},track,[top],owns,[track])).toBe(true);
});

it('camera evidence for a departed card: an unread GY top or a face-down banished card is where it went; two candidates are a guess',async()=>{
  const {fieldPileEvidence}=await import('../src/lib/remote/field-proposals');
  const track=(id:string,zone:string,firstSeen=1000)=>({id,zone,visible:true,removed:false,firstSeen,card:{kind:'face-up'}}) as any;
  const stand=(ref:string,zone:string,faceUp:boolean)=>({ref,zone,faceUp,position:'attack'}) as any;
  const base={lastSeen:900,owns:(t:any)=>t.id};
  const back={...track('fw-2','BANISHED'),faceDown:true,restSince:1100,setEvidence:{decision:'committed'}};
  expect(fieldPileEvidence({...base,twins:[stand('fw-1','graveyard',true)],tracks:[track('fw-1','GY')]})).toMatchObject({zone:'graveyard',faceUp:true});
  expect(fieldPileEvidence({...base,twins:[stand('fw-2','banished',false)],tracks:[back]})).toMatchObject({zone:'banished',faceUp:false});
  expect(fieldPileEvidence({...base,twins:[stand('fw-2','banished',true)],tracks:[track('fw-2','BANISHED')]})).toBeUndefined();
  // Nothing seen, a named card, an old pile arrival, or two candidates: no evidence (the hand stays).
  expect(fieldPileEvidence({...base,twins:[],tracks:[]})).toBeUndefined();
  expect(fieldPileEvidence({...base,twins:[{...stand('fw-1','graveyard',true),name:'Known'}],tracks:[track('fw-1','GY')]})).toBeUndefined();
  expect(fieldPileEvidence({...base,twins:[stand('fw-1','graveyard',true)],tracks:[track('fw-1','GY',-20000)]})).toBeUndefined();
  expect(fieldPileEvidence({...base,twins:[stand('fw-1','graveyard',true),stand('fw-2','banished',false)],tracks:[track('fw-1','GY'),back]})).toBeUndefined();
  // A slow reader has not named the pile card yet, so the board has no card for it: one resting GY box is the evidence; a Normal Spell defaults to the GY, not the hand.
  const {fieldPileTrackEvidence,fieldDefaultDestination}=await import('../src/lib/remote/field-proposals');
  const resting=(id:string,zone:string,firstSeen=1000)=>({...track(id,zone,firstSeen),state:'candidate',faceDown:false,restSince:firstSeen+300}) as any;
  expect(fieldPileTrackEvidence({...base,twins:[],tracks:[resting('t-1','GY')]})).toMatchObject({zone:'graveyard',faceUp:true});
  expect(fieldPileTrackEvidence({...base,twins:[],tracks:[resting('t-1','GY'),back]})).toBeUndefined();
  expect(fieldPileTrackEvidence({...base,twins:[],tracks:[{...resting('t-1','GY'),restSince:undefined}]})).toBeUndefined();
  expect(fieldPileTrackEvidence({...base,twins:[],tracks:[resting('t-1','GY',-20000)]})).toBeUndefined();
  const waitingTop={...resting('next','GY'),visible:false},oldTop={...resting('old','GY',100),lastSeen:950,removed:true};
  const replacement={...base,twins:[{...stand('old','graveyard',true),cardId:1}],tracks:[oldTop,waitingTop],pileContactAt:{GY:975}};
  expect(fieldPileTrackEvidence(replacement)).toMatchObject({track:waitingTop,zone:'graveyard'});
  expect(fieldPileTrackEvidence({...replacement,pileContactAt:{GY:1400}})).toBeUndefined();
  // A pile track the reader already named as another card is that card's, not the leaving one's.
  expect(fieldPileTrackEvidence({...base,cardId:'7',twins:[],tracks:[{...resting('t-1','GY'),cardId:'8'}]})).toBeUndefined();
  expect(fieldPileTrackEvidence({...base,cardId:'7',twins:[],tracks:[{...resting('t-1','GY'),cardId:'7'}]})).toMatchObject({zone:'graveyard'});
  // A Spell the default rule put in the GY that is banished instead: the later named Banished read is the same card, not a second copy.
  const {ygoModule}=await import('../../shared/src/remote/games/ygo');
  const {remoteActionSchema}=await import('../../shared/src/remote/actions');
  let game=ygoModule.initialState({seatCount:2}),serial=0;
  const act=(input:Record<string,unknown>,at:number)=>game=ygoModule.reduce(game,remoteActionSchema.parse({actorSeat:0,seat:0,at,idempotencyKey:`late-${++serial}`,...input}));
  const spell={cardId:100,name:'Terraforming',faceUp:true};
  act({type:'twin.place',zone:'spell-trap',card:{...spell,ref:'sp',slot:2}},1000);
  act({type:'twin.move',source:'auto',cardRef:'sp',zone:'graveyard',faceUp:true},2000);
  act({type:'twin.place',source:'auto',zone:'banished',card:{...spell,ref:'read'}},12_000);
  expect(game.seats[0].twin.map(c=>[c.ref,c.zone])).toEqual([['sp','banished']]);
  // A replay of the same events gives the same state at guard 9; older guards keep the old result (a second copy).
  const before=ygoModule.reduce(ygoModule.reduce(ygoModule.initialState({seatCount:2}),remoteActionSchema.parse({actorSeat:0,seat:0,at:1000,idempotencyKey:'r-1',type:'twin.place',zone:'spell-trap',card:{...spell,ref:'sp',slot:2}})),remoteActionSchema.parse({actorSeat:0,seat:0,at:2000,idempotencyKey:'r-2',type:'twin.move',source:'auto',cardRef:'sp',zone:'graveyard',faceUp:true}));
  const read=remoteActionSchema.parse({actorSeat:0,seat:0,at:12_000,idempotencyKey:'r-3',type:'twin.place',source:'auto',zone:'banished',card:{...spell,ref:'read'}});
  expect(ygoModule.reduce(before,read,{replay:true,twinPlacementGuard:9}).seats[0].twin.map(c=>[c.ref,c.zone])).toEqual([['sp','banished']]);
  expect(ygoModule.reduce(before,read,{replay:true,twinPlacementGuard:8}).seats[0].twin).toHaveLength(2);
  expect(fieldDefaultDestination({faceUp:true,zone:'spell-trap'},{type:'Spell Card',race:'Normal'})).toEqual({zone:'graveyard'});
  expect(fieldDefaultDestination({faceUp:true,zone:'spell-trap'},{type:'Spell Card',race:'Continuous'})).toEqual({zone:'hand'});
  expect(fieldDefaultDestination({faceUp:true,zone:'monster'},{type:'Effect Monster'})).toEqual({zone:'hand'});
});

/** The camera rig sees a card at M3 vanish and a back settle (at M3, or at M4 for a slid Set); the board holds the twin the way the watcher component sees it. */
async function setBackRig(slide:boolean,named:boolean){
  const r=await ownerFieldRig();
  const {ygoModule}=await import('../../shared/src/remote/games/ygo');
  const {remoteActionSchema}=await import('../../shared/src/remote/actions');
  r.state.down=slide;r.state.outlines=[r.quad(.47,.30,slide)];await r.tick(8);
  const first=r.state.events.find(e=>e.type==='placed')!;
  r.state.absent=true;r.state.outlines=[];r.state.halo=.2;
  for(let i=0;i<35&&!r.state.events.some(e=>e.type==='removed');i++)await r.tick();
  const removal=r.state.events.find(e=>e.type==='removed')!;expect(removal.removedAt).toBeTypeOf('number');
  r.state.absent=false;r.state.down=true;r.state.halo=.45;r.state.outlines=[r.quad(slide?.634:.47,.30,true)];await r.tick(15);
  const back=r.watcher.getSnapshot().tracks.find(t=>t.faceDown&&t.visible&&!t.removed)!;
  let game=ygoModule.initialState({seatCount:2}),serial=0;
  const act=(input:Record<string,unknown>,at:number)=>game=ygoModule.reduce(game,remoteActionSchema.parse({actorSeat:0,seat:0,at,idempotencyKey:`rig-${++serial}`,...input}));
  act({type:'twin.place',zone:'monster',card:{ref:first.track.id,slot:3,faceUp:!slide,position:slide?'defense':'attack',...(named?{cardId:100,name:'Terraforming'}:{})}},1000);
  return {r,first,back,removal,act,game:()=>game,owns:(t:{id:string})=>t.id,tracks:()=>r.watcher.getSnapshot().tracks};
}
it('a Set back where a known card just left is that card, never a duplicate; a pile read or a draw in between keeps the old result',async()=>{
  const {fieldSetReturn}=await import('../src/lib/remote/field-proposals');
  const g=await setBackRig(false,true);
  try{
    // Order one: the back shows before the hand move was written: the card turns over where it lies.
    const soon={now:g.r.state.at,at:20_000};
    expect(fieldSetReturn({track:g.back,twins:g.game().seats[0].twin,tracks:g.tracks(),owns:g.owns,events:[],seat:0,...soon})).toMatchObject({kind:'flip',card:{ref:g.first.track.id}});
    // Order two: the hand move went first and the late back brings the same card back as a Set, once, with an exact hand count.
    const handBefore=g.game().seats[0].handCount;
    g.act({type:'twin.move',source:'auto',cardRef:g.first.track.id,zone:'hand'},100_000);
    const {now,at}={now:g.r.state.at,at:103_000};
    const found=fieldSetReturn({track:g.back,twins:g.game().seats[0].twin,tracks:g.tracks(),owns:g.owns,events:[],seat:0,now,at});
    expect(found).toMatchObject({kind:'return',card:{ref:g.first.track.id}});
    expect(fieldSetReturn({track:g.back,twins:g.game().seats[0].twin,tracks:g.tracks(),owns:g.owns,events:[],seat:0,now:g.removal.removedAt!+10_001,at})).toBeUndefined();
    // A GY read after the card left, or a draw since, is not a turn-over.
    expect(fieldSetReturn({track:g.back,twins:g.game().seats[0].twin,tracks:g.tracks(),owns:g.owns,events:[],seat:0,now,at,pileTouched:{GY:g.removal.removedAt!}})).toBeUndefined();
    expect(fieldSetReturn({track:g.back,twins:g.game().seats[0].twin,tracks:g.tracks(),owns:g.owns,events:[{at:101_000,action:{type:'hand.draw',actorSeat:0,count:1,idempotencyKey:'draw'}}],seat:0,now,at})).toBeUndefined();
    g.act({type:'twin.move',source:'auto',cardRef:found!.card.ref,zone:'monster',slot:3,faceUp:false,position:'defense'},at);
    expect(g.game().seats[0].twin.map(c=>[c.ref,c.zone,c.slot,c.faceUp,c.cardId,!!c.publicIdentity])).toEqual([[g.first.track.id,'monster',3,false,100,false]]);
    expect(g.game().seats[0].handCount).toBe(handBefore);
  }finally{g.r.dispose();}
});

it('a Set card slid to another zone keeps its ref unless the transfer is ambiguous or another destination was seen',async()=>{
  const {fieldSetReturn,fieldSetSlide}=await import('../src/lib/remote/field-proposals');
  const {FIELD_SET_RETURN_MS}=await import('@yugidraft/vision');
  const g=await setBackRig(true,false);
  try{
    const before=g.game().seats[0];
    const {now,at}={now:g.r.state.at,at:103_000};
    const evidence={track:g.back,tracks:g.tracks(),owns:g.owns,events:[],seat:0,now,at};
    const slide={...evidence,twins:before.twin.map(c=>({...c,faceUp:false,name:'Terraforming',cardId:100})),
      zoneOf:()=> 'M3' as const,seenOffField:()=>false};
    expect(fieldSetSlide(slide)).toMatchObject({card:{ref:g.first.track.id,name:'Terraforming'}});
    expect(fieldSetSlide({...slide,twins:slide.twins.map(c=>({...c,faceUp:true}))})).toBeUndefined();
    expect(fieldSetSlide({...slide,track:{...g.back,zone:'S4'}})).toBeUndefined();
    const samePass=slide.tracks.map(t=>t.id===g.first.track.id?{...t,removedAt:g.back.firstSeen+200,removedFrameAt:g.back.firstSeen}:t);
    expect(fieldSetSlide({...slide,tracks:samePass})?.card.ref).toBe(g.first.track.id);
    const removedAt=g.removal.removedAt!;
    const firstMiss=g.removal.track.removedFrameAt??removedAt;
    const lateBlind={...g.back,firstSeen:removedAt+3400,card:{...g.back.card,blind:true}};
    const delayed={...slide,track:lateBlind,tracks:slide.tracks.map(t=>t.id===lateBlind.id?lateBlind:t),now:removedAt+3800};
    expect(fieldSetSlide(delayed)).toBeUndefined();
    expect(fieldSetSlide({...delayed,blindSleeveSince:{[lateBlind.zone]:firstMiss+2900}})?.card.ref).toBe(g.first.track.id);
    expect(fieldSetSlide({...delayed,blindSleeveSince:{[lateBlind.zone]:firstMiss+3100}})).toBeUndefined();
    expect(fieldSetSlide({...delayed,blindSleeveSince:{[lateBlind.zone]:firstMiss+3100},
      lastFieldActivityAtByZone:{[lateBlind.zone]:firstMiss+2800}})?.card.ref).toBe(g.first.track.id);
    expect(fieldSetSlide({...delayed,now:removedAt+FIELD_SET_RETURN_MS+1,blindSleeveSince:{[lateBlind.zone]:firstMiss+2900}})).toBeUndefined();
    expect(fieldSetSlide({...slide,pileTouched:{GY:g.removal.removedAt!}})).toBeUndefined();
    const earlyBack=samePass.map(t=>t.id===g.first.track.id?{...t,removedFrameAt:g.back.firstSeen+800}:t);
    expect(fieldSetSlide({...slide,tracks:earlyBack})?.card.ref).toBe(g.first.track.id);
    const slowerSlide=samePass.map(t=>t.id===g.first.track.id?{...t,removedFrameAt:g.back.firstSeen-2100}:t);
    expect(fieldSetSlide({...slide,tracks:slowerSlide})?.card.ref).toBe(g.first.track.id);
    const lateBack=samePass.map(t=>t.id===g.first.track.id?{...t,removedFrameAt:g.back.firstSeen-3001}:t);
    expect(fieldSetSlide({...slide,tracks:lateBack})).toBeUndefined();
    expect(fieldSetSlide({...slide,tracks:samePass,now:g.back.firstSeen+200+FIELD_SET_RETURN_MS+1})).toBeUndefined();
    expect(fieldSetSlide({...slide,tracks:samePass,pileTouched:{GY:g.back.firstSeen-1500}})).toBeUndefined();
    expect(fieldSetSlide({...slide,seenOffField:()=>true})).toBeUndefined();
    expect(fieldSetSlide({...slide,tracks:[...slide.tracks,{...g.back,id:'other',zone:'M5'}]})).toBeUndefined();
    expect(fieldSetSlide({...slide,tracks:[...slide.tracks,{...g.back,id:'other-row',zone:'S5'}]})?.card.ref).toBe(g.first.track.id);
    g.act({type:'twin.move',source:'auto',cardRef:g.first.track.id,zone:'hand'},100_000);
    const input={...evidence,twins:g.game().seats[0].twin};
    const found=fieldSetReturn(input);
    expect(found).toMatchObject({kind:'move',card:{ref:g.first.track.id}});
    expect(fieldSetReturn({...input,twins:input.twins.map(c=>({...c,name:'Terraforming',cardId:100}))})).toBeUndefined();
    expect(fieldSetReturn({...input,tracks:[...input.tracks,{...g.back,id:'other',zone:'M5'}]})).toBeUndefined();
    g.act({type:'twin.move',source:'auto',cardRef:found!.card.ref,zone:'monster',slot:4,faceUp:false,position:'defense'},at);
    expect(g.game().seats[0].twin.map(c=>[c.ref,c.zone,c.slot,c.faceUp,c.cardId])).toEqual([[g.first.track.id,'monster',4,false,undefined]]);
    expect(g.game().seats[0].handCount).toBe(before.handCount);
  }finally{g.r.dispose();}
});

it.each(['DECK','HAND'] as const)('a known card returns from %s to M4 after the move window without a new identity guess',async zone=>{
  const r=await ownerFieldRig();
  try{
    r.state.tier='not sure';await r.tick(8);
    const first=r.state.events.find(e=>e.type==='placed')!;expect(first.track.cardId).toBe('100');
    r.state.known=[{id:first.track.id,zone,cardId:'100',faceDown:true}];
    r.state.absent=true;r.state.outlines=[];r.state.halo=.2;await r.tick(35);
    expect(r.watcher.getSnapshot().tracks.find(t=>t.id===first.track.id)?.removed).toBe(true);
    r.state.identity='999';r.state.tier='sure';r.state.outlines=[r.quad(.634)];await r.tick(12);
    const returned=r.state.events.filter(e=>['placed','moved'].includes(e.type)&&e.track.zone==='M4');
    expect(returned).toHaveLength(1);expect(returned[0].track).toMatchObject({id:first.track.id,cardId:'100',zone:'M4'});
    expect(r.state.events.filter(e=>e.type==='prompt')).toHaveLength(0);
    // A hidden origin is moved and revealed with one atomic placement.
    const {fieldPlacementProposals}=await import('../src/lib/remote/field-proposals');
    const proposal=fieldPlacementProposals({track:returned[0].track,seat:0,cardId:100,name:'Kashtira Fenrir',fromRef:first.track.id})[0];
    const {ygoModule}=await import('../../shared/src/remote/games/ygo');const {remoteActionSchema}=await import('../../shared/src/remote/actions');
    let state=ygoModule.initialState({seatCount:2});state.seats[0].twin=[{ref:first.track.id,zone:zone==='DECK'?'deck':'hand',cardId:100,name:'Kashtira Fenrir',faceUp:false,position:'attack'}];
    state=ygoModule.reduce(state,remoteActionSchema.parse({...proposal,actorSeat:0,at:1,idempotencyKey:'known-return'}));
    expect(state.seats[0].twin).toEqual([expect.objectContaining({ref:first.track.id,zone:'monster',slot:4,cardId:100,faceUp:true})]);
    expect(state.twinConfirmation).toBeUndefined();
  }finally{r.dispose();}
});


it('gallery preference resolves only matching embeddings and never publishes a private hand reference',async()=>{
  const {createFieldIdentityGallery}=await import('@yugidraft/vision');
  const gallery=createFieldIdentityGallery([{cardId:'deck',embedding:{space:'art-box',values:[1,0]}},{cardId:'recent',embedding:{space:'art-box',values:[.8,.6]}}]);
  const embedding={space:'art-box' as const,values:[.95,.31]};
  expect(gallery.resolve(embedding)).toEqual({kind:'hold'});
  expect(gallery.resolve(embedding,['recent','deck'])).toEqual({kind:'match',cardId:'recent'});
  expect(gallery.resolve({space:'art-box',values:[0,-1]},['recent'])).toEqual({kind:'new'});
  const {fieldTrackMessage}=await import('../src/lib/remote/field-track-cache');
  const quad=[{x:0,y:0},{x:.1,y:0},{x:.1,y:.2},{x:0,y:.2}];
  const track={id:'private',cardId:'100',state:'identified',visible:true,removed:false,faceDown:false,zone:'M4',card:{kind:'face-up',quad}} as any;
  expect(fieldTrackMessage({status:'watching',tracks:[track]} as any,new Map([['100',{cardId:'100',passcode:100,name:'Fenrir'}]]),[{id:'private',zone:'HAND',cardId:'100'}]).cards).toEqual([]);
});

it('a resting hand cannot turn a known front into Set; only fresh clear samples can flip or reveal it',async()=>{
  const r=await ownerFieldRig();
  try{
    await r.tick(8);const first=r.state.events.find(e=>e.type==='placed')!;
    r.state.known=[{id:first.track.id,zone:'M3',cardId:'100'}];const reads=r.state.reads;
    r.state.occluded=true;r.state.down=true;r.state.outlines=[r.quad(.47,.30,true)];await r.tick(8);
    expect(r.watcher.getSnapshot().tracks.find(t=>t.id===first.track.id)).toMatchObject({faceDown:false,cardId:'100'});
    expect(r.state.events.filter(e=>e.type==='flipped')).toHaveLength(0);expect(r.state.reads).toBe(reads);
    r.state.occluded=false;await r.tick();expect(r.state.events.filter(e=>e.type==='flipped')).toHaveLength(0);
    await r.tick(5);expect(r.state.events.filter(e=>e.type==='flipped'&&e.track.faceDown)).toHaveLength(1);
    r.state.known=[{id:first.track.id,zone:'M3',cardId:'100',faceDown:true}];
    r.state.occluded=true;r.state.down=false;r.state.outlines=[r.quad()];await r.tick(6);
    expect(r.watcher.getSnapshot().tracks.find(t=>t.id===first.track.id)?.faceDown).toBe(true);expect(r.state.reads).toBe(reads);
    r.state.occluded=false;await r.tick(8);
    expect(r.watcher.getSnapshot().tracks.find(t=>t.id===first.track.id)).toMatchObject({faceDown:false,cardId:'100'});
    expect(r.state.events.filter(e=>e.type==='prompt')).toHaveLength(0);
  }finally{r.dispose();}
});

it('the hand mask separates warm card artwork from skin crossing the sleeve edge',async()=>{
  const {createFieldAnalyzer}=await import('../../vision/src/field-motion');
  const quad={kind:'face-up' as const,confidence:.95,partial:false,quad:[{x:.3,y:.15},{x:.7,y:.15},{x:.7,y:.85},{x:.3,y:.85}]};
  const frame=(hand:boolean)=>{
    const width=200,height=160,data=new Uint8ClampedArray(width*height*4);
    for(let y=0;y<height;y++)for(let x=0;x<width;x++){
      const artwork=x>65&&x<135&&y>30&&y<130,arm=hand&&x>105&&x<130;
      data.set([...(artwork||arm?[190,130,95]:[30,35,40]),255],(y*width+x)*4);
    }
    return {width,height,data} as ImageData;
  };
  expect(createFieldAnalyzer()(frame(false)).occluded?.(quad)).toBe(false);
  expect(createFieldAnalyzer()(frame(true)).occluded?.(quad)).toBe(true);
});

it.each([false,true])('a pile rescan cannot consume a still-present field copy (copy proof=%s)',async proof=>{
  const {ygoModule}=await import('../../shared/src/remote/games/ygo');const {remoteActionSchema}=await import('../../shared/src/remote/actions');
  let state=ygoModule.initialState({seatCount:2}),serial=0;
  const act=(input:Record<string,unknown>,context?:any)=>state=ygoModule.reduce(state,remoteActionSchema.parse({actorSeat:0,seat:0,at:++serial,idempotencyKey:`pile-live-${serial}`,...input}),context);
  const card={cardId:100,name:'The Man with the Mark',faceUp:true};
  act({type:'twin.place',zone:'graveyard',card:{...card,ref:'pile-one'}});
  act({type:'twin.place',zone:'monster',anotherCopy:true,card:{...card,ref:'still-on-field',slot:3}});
  const before=structuredClone(state);
  act({type:'twin.place',source:'auto',zone:'graveyard',card:{...card,ref:'top-rescan'},...(proof?{copyProof:{simultaneousQuads:2,at:3}}:{})});
  expect(state.seats[0].twin).toEqual(before.seats[0].twin);expect(state.undo?.actionId).toBe(before.undo?.actionId);
  // Version 1 replay retains its accepted behavior; version 2 guards new events.
  state=structuredClone(before);
  act({type:'twin.place',source:'auto',zone:'graveyard',card:{...card,ref:'v1-rescan'}},{replay:true,twinPlacementGuard:3,pileArrivalGuard:1});
  expect(state.seats[0].twin.filter(c=>c.zone==='graveyard')).toHaveLength(2);
  state=structuredClone(before);
  act({type:'twin.place',source:'auto',zone:'graveyard',card:{...card,ref:'v2-rescan'}},{replay:true,twinPlacementGuard:3,pileArrivalGuard:2});
  expect(state.seats[0].twin).toEqual(before.seats[0].twin);
  // Naming the actual physical field ref supplies its origin and permits arrival.
  act({type:'twin.place',source:'auto',zone:'graveyard',card:{...card,ref:'still-on-field'}});
  expect(state.seats[0].twin.filter(c=>c.zone==='graveyard')).toHaveLength(2);
});

it.each(['GY','BANISHED'] as const)('a clear %s lift leaves the pile once and stays private in hand',async zone=>{
  const r=await ownerFieldRig(),y=zone==='GY'?.3:.02;
  try{
    r.state.outlines=[r.quad(.9,y)];await r.tick(10);
    const first=r.state.events.find(e=>e.type==='placed')!;expect(first.track.zone).toBe(zone);
    r.state.known=[{id:first.track.id,zone,cardId:'100'}];
    r.state.motion=.2;await r.tick(2);r.state.empty.add(`0.9/${y}`);r.state.outlines=[];r.state.motion=0;r.state.halo=.2;await r.tick(10);
    const removed=r.state.events.filter(e=>e.type==='removed');expect(removed).toHaveLength(1);
    const {fieldDepartureProposal}=await import('../src/lib/remote/field-proposals');
    const {ygoModule}=await import('../../shared/src/remote/games/ygo');const {remoteActionSchema}=await import('../../shared/src/remote/actions');
    const pile=zone==='GY'?'graveyard':'banished';let state=ygoModule.initialState({seatCount:2});
    state.seats[0].twin=[{ref:'below',zone:pile,cardId:200,faceUp:true,position:'attack'},{ref:first.track.id,zone:pile,cardId:100,name:'Fenrir',faceUp:true,position:'attack'}];
    const proposal=fieldDepartureProposal(state.seats[0].twin[1],0)!;expect(proposal).toMatchObject({zone:'hand',faceUp:false});
    state=ygoModule.reduce(state,remoteActionSchema.parse({...proposal,at:1,idempotencyKey:'pile-lift'}));
    expect(state.seats[0].twin.filter(c=>c.zone===pile).map(c=>c.ref)).toEqual(['below']);
    const {projectRemoteState}=await import('../../shared/src/remote/privacy');
    expect(projectRemoteState(state,new Set([1])).seats[0].twin.find(c=>c.ref===first.track.id)?.cardId).toBeUndefined();
    await r.tick(10);expect(r.state.events.filter(e=>e.type==='removed')).toHaveLength(1);
  }finally{r.dispose();}
});

it.each([['GY',.9,.3],['BANISHED',.9,.02]] as const)('a changed %s top reveals a known lower member without inferring a departure',async(zone,x,y)=>{
  const r=await ownerFieldRig();
  try{
    r.state.outlines=[r.quad(x,y)];await r.tick(10);const first=r.state.events.find(e=>e.type==='placed')!;
    expect(first.track.zone).toBe(zone);
    r.state.known=[{id:'bottom',zone,cardId:'300'},{id:'below',zone,cardId:'200'},{id:first.track.id,zone,cardId:'100'}];
    r.state.motion=.2;await r.tick(2);r.state.motion=0;
    r.state.faces.set(`${x}/${y}`,{id:'200',look:Array.from({length:12},(_,i)=>i%2?.1:.8),embedding:[0,1]});
    await r.tick(18);
    expect(r.state.events.filter(e=>e.type==='removed')).toEqual([]);
    const revealed=r.state.events.filter(e=>['placed','moved'].includes(e.type)&&e.track.cardId==='200');
    expect(revealed).toHaveLength(1);expect(revealed[0].track.id).toBe('below');
    await r.tick(12);expect(r.state.events.filter(e=>e.type==='removed')).toHaveLength(0);
  }finally{r.dispose();}
});

it('a matching field read while the GY is lifted moves the middle entry',async()=>{
  const r=await ownerFieldRig();
  try{
    r.state.known=[{id:'bottom',zone:'GY',cardId:'300'},{id:'middle',zone:'GY',cardId:'100'},{id:'top',zone:'GY',cardId:'200'}];
    const {fieldZoneCells,fieldMatPoint,createFieldCalibration}=await import('@yugidraft/vision');
    const calibration=createFieldCalibration([{x:0,y:0},{x:1,y:0},{x:1,y:1},{x:0,y:1}]);
    const gy=fieldZoneCells(undefined,calibration.zoneSpacing,calibration.zones).find(c=>c.zone==='GY')!;
    const corner=fieldMatPoint({x:gy.x,y:gy.y},calibration);
    r.state.empty.add(`${corner.x}/${corner.y}`);r.state.halo=.2;
    r.state.outlines=[r.quad(.634)];await r.tick(20);
    expect(r.watcher.getSnapshot().pileClearSince?.GY).toBeDefined();
    const field=r.state.events.filter(e=>['placed','moved'].includes(e.type)&&e.track.zone==='M4');
    expect(field).toHaveLength(1);
    expect(field[0]).toMatchObject({type:'moved',fromRef:'middle',track:{id:'middle',cardId:'100',zone:'M4'}});
  }finally{r.dispose();}
});

for(const origin of ['GY','BANISHED'] as const)it.each([
  ['M4',.634,.3],['S2',.34,.68],['FIELD',.03,.3],['EMZ1',.34,.02],
  [origin==='GY'?'BANISHED':'GY',.9,origin==='GY'?.02:.3],
] as const)('a touched '+origin+' top moves to %s with one physical ref',async(zone,x,y)=>{
  const r=await ownerFieldRig(),pileY=origin==='GY'?.3:.02;
  try{
    r.state.outlines=[r.quad(.9,pileY)];await r.tick(10);
    const top=r.state.events.find(e=>e.type==='placed')!;
    r.state.known=[{id:'bottom',zone:origin,cardId:'300'},{id:'middle',zone:origin,cardId:'200'},{id:top.track.id,zone:origin,cardId:'100'}];
    r.state.motion=.2;await r.tick(2);r.state.motion=0;
    r.state.empty.add(`0.9/${pileY}`);r.state.halo=.2;
    r.state.faces.set(`${x}/${y}`,{id:'100',look:Array.from({length:12},(_,i)=>i%2?.1:.8),embedding:[1,0]});
    r.state.outlines=[r.quad(x,y)];await r.tick(18);
    const returned=r.state.events.filter(e=>['placed','moved'].includes(e.type)&&e.track.zone===zone&&e.track.cardId==='100');
    expect(returned).toHaveLength(1);expect(returned[0]).toMatchObject({fromRef:top.track.id,track:{id:top.track.id}});
    const {fieldPlacementProposals}=await import('../src/lib/remote/field-proposals');
    const {ygoModule}=await import('../../shared/src/remote/games/ygo');const {remoteActionSchema}=await import('../../shared/src/remote/actions');
    let state=ygoModule.initialState({seatCount:2});const pile=origin==='GY'?'graveyard':'banished';
    state.seats[0].twin=[{ref:'bottom',zone:pile,cardId:300,faceUp:true,position:'attack'},{ref:'middle',zone:pile,cardId:200,faceUp:true,position:'attack'},{ref:top.track.id,zone:pile,cardId:100,name:'Fenrir',faceUp:true,position:'attack'}];
    const proposal=fieldPlacementProposals({track:returned[0].track,seat:0,cardId:100,name:'Fenrir',fromRef:(returned[0] as any).fromRef})[0];
    state=ygoModule.reduce(state,remoteActionSchema.parse({...proposal,at:1,idempotencyKey:'pile-return'}));
    expect(state.seats[0].twin.filter(c=>c.zone===pile).map(c=>c.ref)).toEqual(['bottom','middle']);
    expect(state.seats[0].twin).toHaveLength(3);expect(state.twinConfirmation).toBeUndefined();
  }finally{r.dispose();}
});

it.each([['GY',false],['GY',true],['BANISHED',false],['BANISHED',true]] as const)('X still on %s proves a separate field copy after a pile touch (lower X=%s)',async(zone,lower)=>{
  const r=await ownerFieldRig(),y=zone==='GY'?.3:.02;
  try{
    r.state.outlines=[r.quad(.9,y)];await r.tick(10);const first=r.state.events.find(e=>e.type==='placed')!;
    r.state.known=[...(lower?[{id:'lower-copy',zone,cardId:'100'}]:[]),{id:first.track.id,zone,cardId:'100'}];r.state.motion=.2;await r.tick(2);r.state.motion=0;
    r.state.outlines.push(r.quad(.634));await r.tick(15);
    const placed=r.state.events.find(e=>e.type==='placed'&&e.track.zone==='M4')!;
    expect(placed.track.id).not.toBe(first.track.id);expect((placed as any).fromRef).toBeUndefined();
    expect(r.watcher.getSnapshot().tracks.find(t=>t.id===first.track.id)).toMatchObject({zone,removed:false,visible:true});
    expect(r.state.events.filter(e=>e.type==='removed')).toHaveLength(0);
  }finally{r.dispose();}
});

it.each(['GY','BANISHED'] as const)('a real %s arrival keeps its lower history; taking it later restores the old ref',async zone=>{
  const r=await ownerFieldRig(),y=zone==='GY'?.3:.02,look=Array.from({length:12},(_,i)=>i%2?.1:.8);
  try{
    r.state.outlines=[r.quad(.9,y)];await r.tick(10);const below=r.state.events.find(e=>e.type==='placed')!;
    r.state.known=[{id:below.track.id,zone,cardId:'100'}];
    r.state.motion=.2;await r.tick(2);r.state.motion=0;
    r.state.faces.set(`0.9/${y}`,{id:'200',look,embedding:[0,1]});await r.tick(18);
    expect(r.state.events.filter(e=>e.type==='removed')).toHaveLength(0);
    const top=r.state.events.find(e=>e.type==='placed'&&e.track.cardId==='200')!;expect(top).toBeDefined();
    r.state.known.push({id:top.track.id,zone,cardId:'200'});await r.tick(100);
    r.state.motion=.2;await r.tick(2);r.state.motion=0;r.state.faces.delete(`0.9/${y}`);await r.tick(18);
    const revealed=r.state.events.filter(e=>['placed','moved'].includes(e.type)&&e.track.cardId==='100');
    expect(revealed).toHaveLength(2);expect(revealed.at(-1)?.track.id).toBe(below.track.id);
    expect(r.state.events.filter(e=>e.type==='removed')).toEqual([]);
  }finally{r.dispose();}
});

it.each(['GY','BANISHED'] as const)('a detector miss cannot take X from an unchanged %s top',async zone=>{
  const r=await ownerFieldRig(),y=zone==='GY'?.3:.02;
  try{
    r.state.outlines=[r.quad(.9,y)];await r.tick(10);const first=r.state.events.find(e=>e.type==='placed')!;
    r.state.known=[{id:first.track.id,zone,cardId:'100'}];r.state.motion=.2;await r.tick(2);r.state.motion=0;
    // The old pile pixels still show X; only its detector outline is missing.
    r.state.outlines=[r.quad(.634)];await r.tick(15);
    const placed=r.state.events.find(e=>e.type==='placed'&&e.track.zone==='M4')!;
    expect(placed).toBeDefined();expect(placed.track.id).not.toBe(first.track.id);expect(placed.fromRef).toBeUndefined();
    expect(r.state.events.filter(e=>e.type==='removed')).toHaveLength(0);
  }finally{r.dispose();}
});

it.each(['GY','BANISHED'] as const)('a field read before the %s top read after restart cannot consume that pile',async zone=>{
  const r=await ownerFieldRig(),y=zone==='GY'?.3:.02;
  try{
    r.state.known=[{id:'known-top',zone,cardId:'100'}];r.state.outlines=[r.quad(.634),r.quad(.9,y)];
    r.state.motion=.2;await r.tick(2);r.state.motion=0;await r.tick(20);
    const placed=r.state.events.find(e=>e.type==='placed'&&e.track.zone==='M4');
    expect(placed).toBeDefined();expect(placed?.track.id).not.toBe('known-top');expect(placed?.fromRef).toBeUndefined();
    expect(r.watcher.getSnapshot().tracks.find(t=>t.id==='known-top')).toMatchObject({zone,visible:true,removed:false});
  }finally{r.dispose();}
});

// Owner 2026-11-04: a card brought back from an empty GY showed twice (M5 and GY, both "2×"). The pile cell that shows
// the empty mat is exit evidence by itself: the field card is the pile card moving, with no hand-touch timing and no prompt.
it.each(['GY','BANISHED'] as const)('a card that shows on the field while its %s cell shows the empty mat moves from that pile',async zone=>{
  const r=await ownerFieldRig();
  try{
    const {fieldZoneCells,fieldMatPoint,createFieldCalibration}=await import('@yugidraft/vision');
    const calibration=createFieldCalibration([{x:0,y:0},{x:1,y:0},{x:1,y:1},{x:0,y:1}]),cell=fieldZoneCells(undefined,calibration.zoneSpacing,calibration.zones).find(c=>c.zone===zone)!;
    const corner=fieldMatPoint({x:cell.x,y:cell.y},calibration);
    r.state.known=[{id:'pile-x',zone,cardId:'100'}];r.state.empty.add(`${corner.x}/${corner.y}`);r.state.halo=.2;
    r.state.outlines=[r.quad(.634)];await r.tick(20);
    expect(r.watcher.getSnapshot().pileClearSince?.[zone]).toBeDefined();
    const moved=r.state.events.filter(e=>['placed','moved'].includes(e.type)&&e.track.zone==='M4');
    expect(moved).toHaveLength(1);expect(moved[0]).toMatchObject({fromRef:'pile-x',track:{id:'pile-x',cardId:'100'}});
  }finally{r.dispose();}
});

for(const zone of ['GY','BANISHED'] as const)it.each([undefined,'DECK','EXTRA'] as const)('revealing a lower '+zone+' card keeps the other entries when nearby pile motion=%s',async destination=>{
  const r=await ownerFieldRig(),y=zone==='GY'?.3:.02;
  try{
    r.state.outlines=[r.quad(.9,y),...(destination?[r.quad(destination==='DECK'?.93:.03,.7,true)]:[])];await r.tick(10);
    const first=r.state.events.find(e=>e.type==='placed')!;
    r.state.known=[{id:'bottom',zone,cardId:'300'},{id:'middle',zone,cardId:'200'},{id:first.track.id,zone,cardId:'100'}];
    r.state.motion=.2;r.state.extraMotion=destination==='EXTRA'?.2:0;await r.tick(2);r.state.motion=0;r.state.extraMotion=0;
    r.state.faces.set(`0.9/${y}`,{id:'300',look:Array.from({length:12},(_,i)=>i%2?.1:.8),embedding:[0,1]});await r.tick(18);
    const removed=r.state.events.filter(e=>e.type==='removed');
    expect(removed).toEqual([]);
    expect(r.watcher.getSnapshot().tracks.find(t=>t.id==='bottom')).toMatchObject({zone,cardId:'300',removed:false});
    await r.tick(10);expect(r.state.events.filter(e=>e.type==='removed')).toHaveLength(0);
  }finally{r.dispose();}
});

it('fetches the room after remote:changed only when the announced sequence is newer than the one held', () => {
  expect(remoteChangeNeedsFetch(7, 7)).toBe(false); // the private snapshot or our own reply already gave it
  expect(remoteChangeNeedsFetch(8, 7)).toBe(false); // a late notice
  expect(remoteChangeNeedsFetch(6, 7)).toBe(true); // the private snapshot was lost: recover with a GET
  expect(remoteChangeNeedsFetch(0, 1)).toBe(true); // nothing held yet
});

it('applies an in-order patch without touching the old room, and repairs a gap with one jittered GET', async () => {
  const room = { slug: 't', lastSeq: 5, events: [{ id: 1 }], state: { lp: [8000, 8000], log: ['a'] } } as never as import('@yugidraft/shared/remote').RemoteRoom;
  const patch = { base: 5, seq: 6, ops: [{ p: ['state', 'lp', 1], v: 7000 }, { p: ['state', 'log', 1], v: 'b' }] };
  expect([classifyPatch(5, patch), classifyPatch(6, patch), classifyPatch(4, patch)]).toEqual(['apply', 'stale', 'repair']);
  const next = applyRoomPatch(room, patch);
  const board = (r: { state: unknown }) => r.state as { lp: number[]; log: string[] };
  expect([next.lastSeq, board(next).lp, board(next).log, room.lastSeq, board(room).lp]).toEqual([6, [8000, 7000], ['a', 'b'], 5, [8000, 8000]]);
  expect(next.events).toBe(room.events); // untouched parts keep their identity
  expect(() => applyRoomPatch(room, { base: 5, seq: 6, ops: [{ p: ['nope', 'x'], v: 1 }] })).toThrow();
  let held = 5; const waits: number[] = []; const timers: (() => void)[] = []; const run = vi.fn(async () => undefined);
  const repair = createRepairScheduler(run, () => held, { random: () => 0.5, timers: { set: (fn, ms) => { waits.push(ms); timers.push(fn); return timers.length; }, clear: () => undefined } });
  repair.ask(7, 300); repair.ask(8, 300); repair.ask(0, 1000); // three reasons, one timer
  expect(waits).toEqual([150]); timers[0](); expect(run).toHaveBeenCalledTimes(1);
  repair.ask(9, 300); held = 9; timers[1]?.(); expect(run).toHaveBeenCalledTimes(1); // the wanted sequence arrived first: no GET

  // An ask(0) while a GET runs (join ack, tab shown) must start one more GET afterwards.
  let finish: () => void = () => undefined; const slow = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  const timers2: (() => void)[] = [];
  const again = createRepairScheduler(slow, () => 9, { random: () => 0.5, timers: { set: fn => { timers2.push(fn); return timers2.length; }, clear: () => undefined } });
  again.ask(0, 300); timers2[0](); expect(slow).toHaveBeenCalledTimes(1);
  again.ask(0, 300); finish(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  expect(timers2).toHaveLength(2); timers2[1](); expect(slow).toHaveBeenCalledTimes(2);
});

it('the virtual field starts hidden in every mode; a stored choice wins',async()=>{
  const {resolveWebcamOnly}=await import('../src/lib/remote/zone-grid');
  expect([resolveWebcamOnly(null),resolveWebcamOnly(true),resolveWebcamOnly(false)]).toEqual([true,true,false]);
});

it('Set comparison switches default on and query overrides take precedence over env and saved settings',async()=>{
 const {readSetGuards}=await import('../src/lib/remote/set-card-settings');
 vi.stubGlobal('localStorage',{getItem:()=>JSON.stringify({positiveBack:false,prompt:false,ignore:false,startup:false,handRelease:false})});
 vi.stubGlobal('window',{location:{search:'?setPositiveBack=1&setStartup=1'}});
 expect(readSetGuards()).toEqual({positiveBack:true,prompt:false,ignore:false,startup:true,handRelease:false});
 vi.stubEnv('NEXT_PUBLIC_FIELD_SET_HAND_RELEASE','1');expect(readSetGuards().handRelease).toBe(true);
 vi.stubGlobal('window',{location:{search:'?setHandRelease=0'}});expect(readSetGuards().handRelease).toBe(false);
 vi.unstubAllEnvs();
 vi.stubGlobal('localStorage',{getItem:()=>null});vi.stubGlobal('window',{location:{search:''}});
 expect(readSetGuards()).toEqual({positiveBack:true,prompt:true,ignore:true,startup:true,handRelease:true});
});

it('only a clean sure read can reveal the settled Set on its own ref immediately', async () => {
  const {fieldSureSetReveal} = await import('../src/lib/remote/field-proposals');
  const track = {id:'set-1',zone:'S2',cardId:'17782288',visible:true,faceDown:false,restSince:100,bestMatch:true} as import('@yugidraft/vision').FieldTrack;
  const card = {ref:'set-1',zone:'spell-trap',slot:2,faceUp:false} as import('@yugidraft/shared/remote').TwinCard;
  const result = {tier:'sure',quality:{},candidates:[{cardId:'17782288',score:.843}]} as import('@yugidraft/vision').RecognitionResult;
  const event = {type:'placed',source:'auto',track,result} as const;
  expect(fieldSureSetReveal(event,track,card)).toBe(true);
  expect(fieldSureSetReveal(event,track,{...card,ref:'other'})).toBe(false);
  expect(fieldSureSetReveal(event,track,{...card,slot:3})).toBe(false);
  expect(fieldSureSetReveal(event,{...track,visible:false},card)).toBe(false);
  expect(fieldSureSetReveal(event,{...track,cardId:'other'},card)).toBe(false);
  expect(fieldSureSetReveal({...event,result:{...result,tier:'not sure'}},track,card)).toBe(false);
  expect(fieldSureSetReveal({...event,result:{...result,quality:{...result.quality,fallback:true}}},track,card)).toBe(false);
});

it('a moved Banished zone survives load and a Fit-to-mat style rebuild, and a card in it maps to BANISHED',async()=>{
 const {createFieldCalibration,fieldMatPoint,mapFieldZone,flattenFieldCalibration}=await import('@yugidraft/vision');
 const {banishedOf,defaultBanished,withBanished}=await import('../src/lib/remote/zone-grid');
 const corners=[{x:0,y:0},{x:1,y:0},{x:1,y:1},{x:0,y:1}];
 const moved={x:.3,y:.5,w:.2,h:.14};
 const grid=withBanished(createFieldCalibration(corners,{playerSide:'bottom',mirrored:false}),moved);
 // Load flattens other per-zone edits, but keeps the Banished rectangle; a grid without one has the sideways default.
 expect(banishedOf(flattenFieldCalibration(grid))).toEqual(moved);
 expect(banishedOf(flattenFieldCalibration(createFieldCalibration(corners,{playerSide:'bottom',mirrored:false})))).toBeUndefined();
 expect(defaultBanished()).toMatchObject({w:expect.any(Number),h:expect.any(Number)});
 // A face-down card at the centre of the moved zone maps to BANISHED.
 const c={x:moved.x+moved.w/2,y:moved.y+moved.h/2},quad=[[-.03,-.02],[.03,-.02],[.03,.02],[-.03,.02]].map(([dx,dy])=>fieldMatPoint({x:c.x+dx,y:c.y+dy},grid));
 expect(mapFieldZone({quad,kind:'face-down',confidence:.9,partial:false},grid).zone).toBe('BANISHED');
});
