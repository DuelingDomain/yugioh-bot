// @vitest-environment jsdom
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {createRoot, type Root} from 'react-dom/client';
import {act} from 'react';
import {remoteActionSchema} from '@yugidraft/shared/remote';
import type {ReaderDiagnostics} from '@yugidraft/vision';

let host:HTMLDivElement,root:Root;
beforeEach(()=>{vi.resetModules();localStorage.clear();history.replaceState(null,'','/');host=document.createElement('div');document.body.append(host);root=createRoot(host);});
afterEach(async()=>{await act(async()=>root.unmount());host.remove();vi.useRealTimers();vi.unstubAllGlobals();});
vi.mock('../src/lib/remote/zone-grid',()=>({useCardDetection:()=>null}));
vi.mock('../src/components/remote/ui/video-hub',()=>({useVideoHub:()=>({})}));
vi.mock('../src/components/ui/themed-select',()=>({ThemedSelect:({label,value,choices,onChange,testId}:{label:string;value:string;choices:{value:string;label:string}[];onChange:(value:string)=>void;testId:string})=><label>{label}<select data-testid={testId} value={value} onChange={e=>onChange(e.target.value)}>{choices.map(c=><option key={c.value} value={c.value}>{c.label}</option>)}</select></label>}));

it('defaults to hybrid (a saved current from before is ignored), keeps a later explicit choice and restarts once without changing processor mode',async()=>{
  localStorage.setItem('dd-remote-card-reader','current');
  const s=await import('../src/components/remote/ui/recognition-backend');
  s.setHybridReaderEnabled(true);
  expect(s.cardReader()).toBe('hybrid');expect(s.engineBackend()).toBe('auto');
  const reset=vi.fn(),stop=s.onRecognitionReset(reset);
  s.setCardReader('current');s.setCardReader('current');
  expect(reset).toHaveBeenCalledOnce();expect(localStorage.getItem('dd-remote-card-reader')).toBe('current');
  expect(s.recognitionBackendNow()).toMatchObject({reader:'current',mode:'auto',generation:2,read:null});
  stop();vi.resetModules();
  const reloaded=await import('../src/components/remote/ui/recognition-backend');
  reloaded.setHybridReaderEnabled(true);
  expect(reloaded.cardReader()).toBe('current');
});
it.each(['hybrid','current'] as const)('query parameter forces %s independently of the stored choice',async reader=>{
  localStorage.setItem('dd-remote-card-reader',reader==='hybrid'?'current':'hybrid');history.replaceState(null,'',`/duels/remote/test?visionReader=${reader}`);
  const s=await import('../src/components/remote/ui/recognition-backend');
  s.setHybridReaderEnabled(true);
  expect(s.cardReader()).toBe(reader);
});
it('ignores a saved or forced Hybrid choice until allowed and removes the option when access is lost',async()=>{
  localStorage.setItem('dd-remote-card-reader','hybrid');
  history.replaceState(null,'','/duels/remote/test?visionReader=hybrid');
  const s=await import('../src/components/remote/ui/recognition-backend');
  const {RecognitionSetting}=await import('../src/components/remote/ui/recognition-setting');
  const options=()=>Array.from(host.querySelectorAll('[data-testid="card-reader"] option'),option=>option.textContent);
  await act(async()=>root.render(<><RecognitionSetting/><RecognitionSetting variant="menu"/></>));
  s.setCardReader('hybrid');
  expect(s.cardReader()).toBe('current');
  expect(options()).toEqual(['Current','Current']);
  await act(async()=>s.setHybridReaderEnabled(true));
  expect(s.cardReader()).toBe('hybrid');
  expect(options()).toEqual(['Current','Hybrid','Current','Hybrid']);
  await act(async()=>s.setHybridReaderEnabled(false));
  expect(s.cardReader()).toBe('current');
  expect(options()).toEqual(['Current','Current']);
  expect(localStorage.getItem('dd-remote-card-reader')).toBe('hybrid');
});
it('reader and five Set controls work together in both setting variants and a load failure is visible',async()=>{
  const {RecognitionSetting,RecognitionBadge,SetCardSettings}=await import('../src/components/remote/ui/recognition-setting');
  const s=await import('../src/components/remote/ui/recognition-backend');
  s.setHybridReaderEnabled(true);
  const {readSetGuards}=await import('../src/lib/remote/set-card-settings');
  const labels=['Require back evidence','Ask about uncertain Sets','Remember Not a card','Ignore setup objects','Wait for hand release'];
  for(const variant of ['sheet','menu'] as const){
    await act(async()=>root.render(<><RecognitionSetting variant={variant}/><SetCardSettings/><RecognitionBadge/></>));
    const select=host.querySelector<HTMLSelectElement>('[data-testid="card-reader"]')!;expect(select).toBeTruthy();
    await act(async()=>{select.value=variant==='sheet'?'hybrid':'current';select.dispatchEvent(new Event('change',{bubbles:true}));});
    expect(s.cardReader()).toBe(variant==='sheet'?'hybrid':'current');
    const switches=Array.from(host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
    expect(switches.map(input=>input.parentElement?.textContent)).toEqual(labels);
    expect(switches.map(input=>input.checked)).toEqual(Array(5).fill(variant==='sheet'));
    for(const input of switches)await act(async()=>input.click());
    expect(readSetGuards()).toEqual({positiveBack:variant==='menu',prompt:variant==='menu',ignore:variant==='menu',startup:variant==='menu',handRelease:variant==='menu'});
    expect(JSON.parse(localStorage.getItem('dd-field-set-guards:v1')!)).toEqual(readSetGuards());
    expect(s.cardReader()).toBe(variant==='sheet'?'hybrid':'current');expect(s.engineBackend()).toBe('auto');
  }
  await act(async()=>s.reportReaderNote('Hybrid reader could not load. Using the current reader.'));
  expect(host.querySelector('[data-testid="reader-note"]')?.textContent).toContain('Using the current reader');
});
it.each([false,true])('starts Current when Hybrid is denied or its catalog is unavailable (allowed: %s)',async allowed=>{
  const actual=await vi.importActual<typeof import('@yugidraft/vision')>('@yugidraft/vision');
  const prepare=vi.fn(async()=>({backend:'wasm' as const}));
  const create=vi.fn((config:import('@yugidraft/vision').RecognizerConfig)=>{
    config.onBackendChange?.({backend:'wasm',models:[{model:'embedder',backend:'wasm'}]});
    return {prepare,dispose:vi.fn()};
  });
  const loadHybridCatalog=vi.fn(async()=>{throw new Error('catalog unavailable');});
  vi.doMock('@yugidraft/vision',()=>({...actual,loadHybridCatalog,createRecognizer:create}));
  vi.stubGlobal('fetch',vi.fn(async()=>new Response(JSON.stringify({entries:[]}))));
  history.replaceState(null,'','/duels/remote/test?visionReader=hybrid');
  const state=await import('../src/components/remote/ui/recognition-backend');
  state.setHybridReaderEnabled(allowed);
  const {prepareOwnReader,disposeRecognizer}=await import('../src/components/remote/ui/recognizer');
  try {
    await prepareOwnReader();
    expect(create).toHaveBeenCalledOnce();expect(create.mock.calls[0][0].reader).toBe('current');
    expect(prepare).toHaveBeenCalledOnce();
    expect(loadHybridCatalog).toHaveBeenCalledTimes(allowed?1:0);
    expect(state.recognitionBackendNow().readerNote).toBe(allowed?'Hybrid reader could not load. Using the current reader. Switch readers to retry.':'');
  }finally{disposeRecognizer();vi.doUnmock('@yugidraft/vision');}
});
it('read diagnostics survive the camera stamp, action validation and idempotent retry bytes',async()=>{
  const {fieldCameraStamp,stampedProposal}=await import('../src/lib/remote/field-timing');
  const reader:ReaderDiagnostics={selected:'hybrid',stage:'second',model:'dinov2-small-duel-v3b-light',first:{score:.67,runnerUp:.64,margin:.03,ms:4},second:{score:.9,runnerUp:.7,margin:.2,ms:111},ms:115};
  const stamp=fieldCameraStamp({id:'read',originAt:1000,stagesMs:{firstOutline:0,searchDone:120},durationsMs:{},reader},'camera',undefined,1250);
  const observedAt=Math.round(performance.timeOrigin+1250);
  expect(stamp).toMatchObject({seenAt:1000,namedAt:1120,observedAt});
  const snapshotStamp=fieldCameraStamp(undefined,'camera',undefined,1250);
  expect(snapshotStamp.observedAt).toBe(observedAt);
  expect(snapshotStamp).not.toHaveProperty('seenAt');
  const set={detector:.95,pixel:'down' as const,pixelConfidence:1,sd:0,backDistance:null,positive:true,basis:'pixels' as const,decision:'committed' as const};
  const proposal={type:'twin.place' as const,actorSeat:0,seat:0,zone:'monster',card:{ref:'read-1',cardId:1,faceUp:true,position:'attack' as const},source:'auto' as const,cam:{...stamp,set}};
  const action=stampedProposal(proposal,'hybrid-stamp-test');
  expect(remoteActionSchema.parse({...action,idempotencyKey:'hybrid-stamp-test'}).cam).toMatchObject({reader,seenAt:1000,observedAt});
  expect(remoteActionSchema.parse({...action,idempotencyKey:'hybrid-stamp-test'}).cam?.set).toEqual(set);
  expect(JSON.stringify(stampedProposal({...proposal,cam:{...proposal.cam,sentAt:stamp.sentAt+100}},'hybrid-stamp-test'))).toBe(JSON.stringify(action));
});

it('keeps a card read through worker failure, CPU fallback and GPU recovery', async () => {
  vi.useFakeTimers();
  const workers: FakeWorker[] = [];
  const destroy = vi.fn();
  const requestDevice = vi.fn(async () => ({destroy}));
  const requestAdapter = vi.fn<() => Promise<{requestDevice: typeof requestDevice} | null>>(async () => ({requestDevice})).mockResolvedValueOnce(null);
  vi.stubGlobal('navigator', {hardwareConcurrency: 2, gpu: {requestAdapter}});
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    entries: [{cardId: '100', passcode: 100, name: 'Test Card'}],
  }))));
  const createBitmap = vi.fn(async () => ({width: 10, height: 10, close: vi.fn()}));
  vi.stubGlobal('createImageBitmap', createBitmap);

  type Message = {id: number; type: string; backend?: 'auto' | 'wasm'};
  class FakeWorker {
    onmessage?: (event: {data: object}) => void;
    onerror?: (event: {message: string}) => void;
    backend = 'webgpu';
    reads: Message[] = [];
    terminate = vi.fn();
    constructor() { workers.push(this); }
    postMessage(message: Message) {
      if (message.type === 'init') this.backend = message.backend === 'wasm' ? 'wasm' : 'webgpu';
      if (message.type === 'recognize') this.reads.push(message);
      else queueMicrotask(() => this.reply(message, {backend: this.backend}));
    }
    reply(message: Message, result: object) {
      this.onmessage?.({data: {
        id: message.id, result, backendStatus: {models: [{model: 'detector', backend: this.backend}]},
      }});
    }
  }
  vi.stubGlobal('Worker', FakeWorker);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const {disposeRecognizer, prewarmRecognizer, readCard} = await import('../src/components/remote/ui/recognizer');
  const {gpuLossReason, recognitionBackendNow} = await import('../src/components/remote/ui/recognition-backend');
  try {
    await prewarmRecognizer();
    expect(recognitionBackendNow().backend).toBe('webgpu');

    const canvas = document.createElement('canvas');
    const read = readCard(null, {x: .5, y: .5}, {decklist: [], seen: []}, new AbortController().signal, undefined, [canvas]);
    await vi.advanceTimersByTimeAsync(0);
    expect(workers[0].reads).toHaveLength(1);
    workers[0].onerror?.({message: 'Recognition worker crashed'});
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    // The interactive layout keeps a scene worker (workers[1]) beside the read worker; the replayed read runs on the new CPU read worker.
    expect(workers.map(worker => worker.backend)).toEqual(['webgpu', 'webgpu', 'wasm']);
    expect(workers[2].reads).toHaveLength(1);
    expect(createBitmap.mock.calls).toEqual([[canvas], [canvas]]);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(requestAdapter).not.toHaveBeenCalled();
    expect(workers[2].terminate).not.toHaveBeenCalled();
    workers[2].reply(workers[2].reads[0], {
      backend: 'wasm', quality: {}, tier: 'sure', candidates: [{cardId: '100', score: .99}],
    });
    await expect(read).resolves.toMatchObject({reader: 'vision', guesses: [{cardId: 100}], backend: 'wasm'});
    await prewarmRecognizer();

    await vi.advanceTimersByTimeAsync(1000);
    expect(requestAdapter).toHaveBeenCalledOnce();
    // The CPU recognizer warms its own scene worker (workers[3]); nothing else starts while the GPU is probed.
    expect(workers.map(worker => worker.backend)).toEqual(['webgpu', 'webgpu', 'wasm', 'wasm']);
    expect(workers[2].terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    await prewarmRecognizer();
    expect(requestAdapter).toHaveBeenLastCalledWith({powerPreference: 'high-performance'});
    expect(requestDevice).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
    // Each recognizer is a read worker plus a scene worker; the recovered GPU recognizer replaces both CPU ones.
    expect(workers.map(worker => worker.backend)).toEqual(['webgpu', 'webgpu', 'wasm', 'wasm', 'webgpu', 'webgpu']);
    for (const old of workers.slice(0, 4)) expect(old.terminate).toHaveBeenCalledOnce();
    expect(recognitionBackendNow()).toMatchObject({backend: 'webgpu', note: ''});
    expect(gpuLossReason()).toBeUndefined();

    workers[4].onmessage?.({data: {type: 'gpu-device-lost', reason: 'GPU device lost'}});
    await prewarmRecognizer();
    expect(workers.map(worker => worker.backend)).toEqual(['webgpu', 'webgpu', 'wasm', 'wasm', 'webgpu', 'webgpu', 'webgpu', 'webgpu']);
    expect(workers[4].terminate).toHaveBeenCalledOnce();
    expect(requestAdapter).toHaveBeenCalledTimes(2);
    expect(gpuLossReason()).toBeUndefined();
  } finally {
    disposeRecognizer();
    warn.mockRestore();
  }
});

it('swaps back to the GPU after 30 busy polls when only outline passes run, and restores the swap cap after a stable GPU run',async()=>{
  vi.useFakeTimers();
  const requestDevice=vi.fn(async()=>({destroy:vi.fn()}));
  vi.stubGlobal('navigator',{gpu:{requestAdapter:vi.fn(async()=>({requestDevice}))}});
  const s=await import('../src/components/remote/ui/recognition-backend');
  const wasm={backend:'wasm' as const,fallbackReason:'GPU stopped',models:[{model:'embedder',backend:'wasm' as const}]};
  const gpu={backend:'webgpu' as const,models:[{model:'embedder',backend:'webgpu' as const}]};
  let outlines=true;const reset=vi.fn();
  s.onRecognitionReset(reset,patient=>patient?false:outlines);
  s.reportBackend(wasm,true);
  await vi.advanceTimersByTimeAsync(30_000+29_000);
  expect(reset).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(3_000);
  expect(reset).toHaveBeenCalledOnce();
  for(let swap=0;swap<5;swap++){
    outlines=false;
    s.reportBackend(wasm,true);
    await vi.advanceTimersByTimeAsync(700_000);
  }
  s.reportBackend(gpu,true);
  await vi.advanceTimersByTimeAsync(300_000);
  s.reportBackend(wasm,true);
  const before=reset.mock.calls.length;
  await vi.advanceTimersByTimeAsync(40_000);
  expect(reset.mock.calls.length).toBe(before+1);
});
it('says "no GPU support" only when the browser has no WebGPU',async()=>{
  const s=await import('../src/components/remote/ui/recognition-backend');
  vi.stubGlobal('navigator',{});
  expect(s.recognitionCpuReason(s.recognitionBackendNow())).toBe('This browser has no GPU support');
  vi.stubGlobal('navigator',{gpu:{}});
  expect(s.recognitionCpuReason(s.recognitionBackendNow())).toBe('GPU not available on this device');
});
it('shows the backend of each part, and says why when the person chose GPU and it did not start',async()=>{
  vi.stubGlobal('navigator',{gpu:{}});
  const s=await import('../src/components/remote/ui/recognition-backend');
  const {RecognitionBadge}=await import('../src/components/remote/ui/recognition-setting');
  const badge=()=>host.querySelector('[data-testid="recognition-backend"]') as HTMLElement;
  const hybrid={backend:'wasm' as const,models:[{model:'detector',backend:'webgpu' as const},{model:'hybrid-first',backend:'wasm' as const},{model:'hybrid-light',backend:'wasm' as const}]};
  s.reportBackend(hybrid,false);
  await act(async()=>root.render(<RecognitionBadge bare/>));
  expect(badge().textContent).toBe('GPU (matching on CPU)');
  expect(badge().title).toContain('Detector: GPU. Matcher: CPU');
  // The person chose GPU and the detector fell back: the badge says so and gives the reason.
  s.setRecognitionMode('gpu');
  s.reportBackend({backend:'wasm',fallbackReason:'detector: no adapter',models:[{model:'detector',backend:'wasm',fallbackReason:'no adapter'},{model:'embedder',backend:'wasm',fallbackReason:'no adapter'}]},false);
  await act(async()=>{});
  expect(badge().textContent).toBe('CPU · GPU failed');
  expect(badge().title).toContain('You chose GPU, but it did not start: no adapter');
  expect(s.recognitionCpuReason(s.recognitionBackendNow())).toBe('GPU did not start: no adapter');
  // Auto mode keeps the quiet fallback.
  s.setRecognitionMode('auto');
  s.reportBackend({backend:'wasm',fallbackReason:'no adapter',models:[{model:'detector',backend:'wasm',fallbackReason:'no adapter'}]},false);
  await act(async()=>{});
  expect(badge().textContent).toBe('CPU');
});
it('counts read outcomes per seat with the reader and backend, and the server accepts only that shape',async()=>{
  vi.stubGlobal('navigator',{gpu:{}});
  const s=await import('../src/components/remote/ui/recognition-backend');
  const {noteRead,takeReadStats}=await import('../src/components/remote/ui/read-stats');
  const {parseReadStats,formatReadStats}=await import('../src/lib/remote/read-stats');
  expect(takeReadStats()).toBeNull();
  s.setHybridReaderEnabled(true);s.setRecognitionMode('gpu');
  s.reportBackend({backend:'wasm',fallbackReason:'detector: no adapter',models:[{model:'detector',backend:'wasm',fallbackReason:'no adapter'},{model:'embedder',backend:'wasm'}]},false);
  for(const outcome of ['ok','ok','failed','timeout','noMatch','lowMatch'] as const)noteRead(1,outcome);
  noteRead(0,'wrongCard');
  const stats=takeReadStats()!;
  expect(stats).toMatchObject({reader:'hybrid',mode:'gpu',detector:'cpu',matcher:'cpu',fallback:'no adapter'});
  expect(stats.viewed['1']).toEqual({ok:2,failed:1,timeout:1,noMatch:1,lowMatch:1,wrongCard:0});
  expect(stats.viewed['0'].wrongCard).toBe(1);
  expect(takeReadStats()).toBeNull();
  expect(parseReadStats(JSON.parse(JSON.stringify(stats)))).toEqual(stats);
  expect(formatReadStats('abc',0,stats)).toBe('remote read-stats room=abc seat=0 reader=hybrid mode=gpu detector=cpu matcher=cpu fallback="no adapter" viewed[0:wrongCard=1 1:ok=2,failed=1,timeout=1,noMatch=1,lowMatch=1]');
  expect(parseReadStats({...stats,image:'data:image/jpeg;base64,AAAA'})).toBeNull();
  expect(parseReadStats({...stats,viewed:{'1':{ok:-1}}})).toBeNull();
  expect(parseReadStats({...stats,viewed:{'1':{ok:1,cardName:2}}})).toBeNull();
  expect(parseReadStats({...stats,fallback:'x\n"y'})!.fallback).toBe('x??y');
  // Switched off on the server (404): the browser sends once, then stops and drops its counts.
  const {startReadStats}=await import('../src/components/remote/ui/read-stats');
  vi.useFakeTimers();
  const send=vi.fn(async()=>new Response(null,{status:404}));vi.stubGlobal('fetch',send);
  const stop=startReadStats('abc');
  noteRead(1,'ok');await vi.advanceTimersByTimeAsync(30_000);
  noteRead(1,'ok');await vi.advanceTimersByTimeAsync(30_000);
  expect(send).toHaveBeenCalledTimes(1);
  stop();vi.useRealTimers();
  // The route answers 404 unless REMOTE_READ_STATS=1.
  const {POST}=await import('../app/api/remote/[slug]/read-stats/route');
  delete process.env.REMOTE_READ_STATS;
  expect((await POST(new Request('http://x',{method:'POST',body:'{}'}),{params:Promise.resolve({slug:'abc'})} as any)).status).toBe(404);
});
