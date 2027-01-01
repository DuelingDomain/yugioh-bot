import { afterEach, expect, it, vi } from "vitest";
const media = vi.hoisted(() => ({
  stop: vi.fn(), restart: vi.fn(async (_options?: unknown, _isUnmuting?: boolean) => {}),
  raw: { contentHint: "", readyState: "live" }, rooms: [] as any[], publish: vi.fn(async () => {}),
  /** Set to hold the next camera open, as a slow permission prompt does. */
  opening: undefined as Promise<void> | undefined,
}));
vi.mock("livekit-client", () => ({
  ConnectionState: { Disconnected: "disconnected", Connecting: "connecting", Connected: "connected" },
  Track: { Source: { Camera: "camera", Microphone: "microphone" }, Kind: { Video: "video", Audio: "audio" } },
  VideoPreset: class { constructor(public width: number, public height: number, public bitrate: number, public fps: number) {} }, VideoQuality: { LOW: 0, MEDIUM: 1, HIGH: 2 }, RoomEvent: new Proxy({}, {get: (_,key) => String(key)}), TrackEvent: { Restarted: 'restarted' },
  Room: class {
    static async getLocalDevices() { return []; }
    state = "disconnected"; remoteParticipants = new Map();
    handlers = new Map<string, Function[]>();
    constructor() { media.rooms.push(this); }
    emit(event: string,...args: unknown[]) { for(const fn of this.handlers.get(event)??[])fn(...args); }
    localParticipant = { publishData: media.publish, connectionQuality: "excellent", publishTrack: vi.fn(async () => {}), unpublishTrack: vi.fn(async () => {}), setMicrophoneEnabled: vi.fn(async () => {}) };
    on(event: string,fn: Function) { this.handlers.set(event,[...(this.handlers.get(event)??[]),fn]);return this; }
    off() { return this; }
    async connect() { this.state = "connected"; }
    async disconnect() { this.state = "disconnected"; }
  },
  LocalVideoTrack: class {
    sender = { getParameters: () => ({ encodings: [{ rid: "q" }, { rid: "f" }] as Record<string, unknown>[] }), setParameters: vi.fn(async (_parameters: unknown) => {}) };
    simulcastCodecs = new Map(); isMuted = false;
    constructor(public mediaStreamTrack: unknown) {}
    on() {} stop() {} async restart() {} async getDeviceId() { return "camera-a"; }
  },
  createLocalVideoTrack: async () => (await media.opening, { mediaStreamTrack: media.raw, stop: media.stop, restart: media.restart,
    async restartTrack(options: unknown) { await this.restart(options); },
    getDeviceId: async () => "camera-a", isMuted: false, on: () => undefined }),
}));
import { RemoteVideo,type RecognizeRawFeed } from "../src/lib/remote/video";
import { CameraLock, cameraFrameCounter, type CameraLight } from "../src/lib/remote/camera-lock";
afterEach(() => { media.raw.readyState = "live"; vi.unstubAllGlobals(); vi.clearAllMocks(); });
async function connected(recognize?:ConstructorParameters<typeof RemoteVideo>[0]["recognize"]) {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ seat: 0, room: "remote-t", url: "ws://local", token: "test" })));
  const video = new RemoteVideo({ slug: "t", guildId: "g", seat: 0, recognize, members: [{ seat: 0, userId: 1 }] });
  await video.connect(); return video;
}
it("can choose Default camera after a specific camera without ending the capture", async () => {
  media.restart.mockImplementation(async options => {
    if ((options as { deviceId?: { exact: string } }).deviceId?.exact === "") throw new Error("OverconstrainedError");
  });
  const video = await connected();
  await expect(video.selectCamera("")).resolves.toBeUndefined();
  expect(video.rawLocalTrack).toBe(media.raw);
  await video.stop();
});
it("ignores a camera switch that completes after Stop", async () => {
  let finish!: () => void;
  media.restart.mockImplementation(() => new Promise<void>(done => { finish = done; }));
  const video = await connected();
  const switching = video.selectCamera("camera-b");
  await vi.waitFor(() => expect(media.restart).toHaveBeenCalled());
  await video.stop(); finish();
  await expect(switching).resolves.toBeUndefined();
  expect(video.rawLocalTrack).toBeUndefined();
  expect(video.getSnapshot().feeds).toEqual([]);
});
it("allows retry after the token service returns 503", async () => {
  const video = await connected(); await video.stop();
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Video is not configured" }, { status: 503 })));
  await video.connect();
  expect(video.getSnapshot().connection).toBe("disconnected");
  expect(video.getSnapshot().error).toBe("Video is not configured");
  video.dispose();
});

it.each([undefined, true])("resumes reads after SDK restart acquisition failures (isUnmuting=%s)", async isUnmuting => {
  const recognize = vi.fn(async () => ({ candidates: [{ cardId: 46986414, name: "Dark Magician", score: .99 }], tier: "sure" as const, faceDown: false, covered: false }));
  const video = await connected(recognize);
  const camera = video.getSnapshot().feeds[0].video as unknown as { restart(constraints?: unknown, isUnmuting?: boolean): Promise<unknown> };
  media.restart.mockImplementation(async () => { media.raw.readyState = "live"; });
  for (let attempt = 0; attempt < 2; attempt++) media.restart.mockImplementationOnce(async () => {
    media.raw.readyState = "ended";
    throw new Error("Transient SDK camera acquisition failure");
  });
  try {
    await expect(camera.restart(undefined, isUnmuting)).resolves.toBeDefined();
    expect(media.restart).toHaveBeenCalledTimes(3);
    expect(media.restart.mock.calls.every(call => call[1] === isUnmuting)).toBe(true);
    expect(video.rawLocalTrack).toBe(media.raw);
    await video.requestRecognition(0, .4, .4, true);
    expect(recognize).toHaveBeenCalledOnce();
  } finally { await video.stop(); video.dispose(); }
});

it("broadcasts safe owner tracks and resolves observer clicks only for the authenticated feed",async()=>{
  const {FIELD_TRACKS_TOPIC}=await import('../src/lib/remote/field-track-cache');
  const video=await connected(),room=media.rooms.at(-1),quad=[{x:.2,y:.2},{x:.4,y:.2},{x:.4,y:.5},{x:.2,y:.5}];
  const message={type:'field.tracks' as const,cards:[{ref:'own',cardId:46986414,name:'Dark Magician',quad}]};
  await video.publishFieldTracks(message);
  expect(video.trackedAt(0,.3,.3)?.ref).toBe('own');
  expect(media.publish).toHaveBeenCalledWith(expect.any(Uint8Array),{reliable:true,topic:FIELD_TRACKS_TOPIC});
  const peer={identity:'remote-user-2',trackPublications:new Map(),metadata:JSON.stringify({guildId:'g',tableId:'t',seat:1,userId:2}),getTrackPublication:()=>({track:{kind:'video'},videoTrack:{kind:'video'},isMuted:false})};
  video.setMembers([{seat:0,userId:1},{seat:1,userId:2}]);room.remoteParticipants.set(peer.identity,peer);room.emit('ParticipantConnected');
  const encoded=(data:unknown)=>new TextEncoder().encode(JSON.stringify(data));
  room.emit('DataReceived',encoded({...message,cards:[{...message.cards[0],ref:'peer'}]}),peer,undefined,FIELD_TRACKS_TOPIC);
  expect(video.trackedAt(1,.3,.3)?.ref).toBe('peer');expect(video.trackedAt(0,.3,.3)?.ref).toBe('own');
  room.emit('DataReceived',encoded({type:'field.tracks',cards:[]}),{...peer,identity:'forged'},undefined,FIELD_TRACKS_TOPIC);
  expect(video.trackedAt(1,.3,.3)?.ref).toBe('peer');
  // The SFU authenticates the sixth argument even when its OSS roster omits a data sender.
  room.emit('DataReceived',encoded({...message,cards:[{...message.cards[0],ref:'sfu-peer'}]}),undefined,undefined,FIELD_TRACKS_TOPIC,undefined,peer.identity);
  expect(video.trackedAt(1,.3,.3)?.ref).toBe('sfu-peer');
  room.emit('DataReceived',encoded({type:'field.tracks',cards:[]}),undefined,undefined,FIELD_TRACKS_TOPIC,undefined,'remote-user-999');
  expect(video.trackedAt(1,.3,.3)?.ref).toBe('sfu-peer');
  room.remoteParticipants.delete(peer.identity);room.emit('ParticipantDisconnected',peer);expect(video.trackedAt(1,.3,.3)).toBeUndefined();
  await video.stop();expect(video.trackedAt(0,.3,.3)).toBeUndefined();
});

it('uses the owner cache for ordinary requests and bypasses it only for an explicit reread',async()=>{
  const recognize=vi.fn(async(_input:Parameters<RecognizeRawFeed>[0])=>({candidates:[{cardId:2,name:'Fresh result',score:.95}],tier:'sure' as const,faceDown:false,covered:false}));
  const video=await connected(recognize),quad=[{x:.2,y:.2},{x:.4,y:.2},{x:.4,y:.5},{x:.2,y:.5}];
  await video.publishFieldTracks({type:'field.tracks',cards:[{ref:'cached',cardId:1,name:'Cached result',quad}]});
  await video.requestRecognition(0,.3,.3);expect(recognize).not.toHaveBeenCalled();
  await new Promise(done=>setTimeout(done,110));await video.requestRecognition(0,.3,.3,true);
  expect(recognize).toHaveBeenCalledOnce();expect(recognize.mock.calls[0][0].request.force).toBe(true);await video.stop();
});

it('keeps the auto picture when a webcam reports stale exposure or delays its manual frames', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined });
  const scenarios = [
    { name: 'stale minimum', stale: 1, live: 200, locks: true },
    { name: 'Windows quantization', stale: 1.220703125, live: 156.25, quantum: true, locks: true },
    { name: 'overbright default', stale: 800, live: 100, locks: true },
    { name: 'queued auto frames', stale: 1, live: 200, frameDelay: 700, locks: true },
    { name: 'advancing buffered auto frames', stale: 1, live: 200, frameDelay: 700, queuedAdvancing: true, locks: true },
    { name: 'no new frames', stale: 1, live: 200, frameDelay: Infinity, locks: false },
    { name: 'ineffective exposure', stale: 1, live: 200, ineffective: true, locks: false },
    { name: 'negative driver range', stale: -10, live: 200, negative: true, locks: false },
    { name: 'rejected manual write', stale: 1, live: 200, reject: true, locks: false },
    { name: 'late manual write', stale: 1, live: 200, writeDelay: 700, locks: false },
    { name: 'unverified glare rollback', stale: 100, live: 100, glare: true, locks: true },
  ];
  try {
    for (const scenario of scenarios) {
      let mode = 'continuous', exposure = scenario.stale, manualAt = Infinity, glare = false, darkRollback = false;
      let presentFrame = () => {}, lastFrameAt = -Infinity;
      const video = {
        // Chrome's playback clock keeps advancing even when camera pixels stop arriving.
        get currentTime() { return Date.now() / 1000; },
        requestVideoFrameCallback(callback: VideoFrameRequestCallback) { presentFrame = () => callback(Date.now(), {} as VideoFrameCallbackMetadata); return 1; },
        cancelVideoFrameCallback() { presentFrame = () => {}; },
      } as unknown as HTMLVideoElement;
      const frames = cameraFrameCounter(video);
      const writes: { at: number; exposure: number }[] = [];
      const range = scenario.negative ? { min: -13, max: -1, step: 1 }
        : scenario.quantum ? { min: 1.220703125, max: 1250, step: 2 } : { min: 1, max: 10000, step: 1 };
      const track = {
        readyState: 'live', label: scenario.name, addEventListener() {}, removeEventListener() {},
        getConstraints: () => ({ width: { exact: 1920 }, height: { exact: 1080 }, frameRate: { exact: 30 } }),
        getCapabilities: () => ({ exposureMode: ['continuous', 'manual'], exposureTime: range }),
        getSettings: () => ({ exposureMode: mode, exposureTime: mode === 'continuous' ? scenario.stale : exposure }),
        async applyConstraints(constraints: MediaTrackConstraints) {
          expect(constraints.width).toEqual({ exact: 1920 });
          for (const value of constraints.advanced ?? []) {
            const control = value as { exposureMode?: string; exposureTime?: number };
            if (control.exposureMode === 'continuous') { mode = 'continuous'; darkRollback = false; }
            if (control.exposureMode === 'manual') {
              if (scenario.reject) throw new Error('Driver rejected manual exposure');
              if (scenario.writeDelay) await new Promise(done => setTimeout(done, scenario.writeDelay));
              if (mode !== 'manual') manualAt = Date.now();
              mode = 'manual';
              if (control.exposureTime !== undefined) {
                writes.push({ at: Date.now(), exposure: control.exposureTime });
                exposure = scenario.quantum ? 10000 * 2 ** Math.trunc(Math.log2(control.exposureTime / 10000)) : control.exposureTime;
                if (glare && exposure < scenario.live) darkRollback = true;
              }
            }
          }
        },
      } as unknown as MediaStreamTrack;
      const measure = (): CameraLight & { frameTime: number } => {
        const queued = mode === 'manual' && Date.now() - manualAt < (scenario.frameDelay ?? 0);
        if (Date.now() !== lastFrameAt && (!queued || scenario.queuedAdvancing)) { lastFrameAt = Date.now(); presentFrame(); }
        const mean = mode === 'continuous' || queued ? 100 : darkRollback || scenario.ineffective ? 8 : Math.min(255, 100 * exposure / scenario.live);
        return { mean, clipped: glare ? .15 : 0, sharpness: 100 * (mean / 100) ** 2, colour: [1/3, 1/3, 1/3],
          frameTime: frames.read() };
      };
      const lock = new CameraLock(track, scenario.name, () => undefined, measure);
      try {
        lock.start();
        // Stop at the first completed lock/fallback, before the glare monitoring window ends.
        for (let elapsed = 0; elapsed < 8000 && lock.getSnapshot().busy; elapsed += 50) await vi.advanceTimersByTimeAsync(50);
        expect(lock.getSnapshot().busy, scenario.name).toBe(false);
        expect(lock.getSnapshot().locked, scenario.name).toBe(scenario.locks);
        if (scenario.locks) {
          expect(measure().mean / 100, scenario.name).toBeGreaterThanOrEqual(.75);
          expect(measure().mean / 100, scenario.name).toBeLessThanOrEqual(1.33);
          expect(mode, scenario.name).toBe('manual');
        } else {
          expect(mode, scenario.name).toBe('continuous');
          expect(measure().mean, scenario.name).toBe(100);
          expect(lock.getSnapshot().note, scenario.name).toBe('Camera lock not supported — auto kept');
          if (writes.length && !scenario.writeDelay) expect(Date.now() - writes[0].at, scenario.name).toBeLessThanOrEqual(1600);
        }
        if (scenario.negative) expect(writes, scenario.name).toHaveLength(0);
        if (scenario.writeDelay) {
          await vi.advanceTimersByTimeAsync(1000);
          expect(mode, scenario.name).toBe('continuous');
          expect(lock.getSnapshot().note, scenario.name).toBe('Camera lock not supported — auto kept');
        }
        if (scenario.glare) {
          glare = true;
          await vi.advanceTimersByTimeAsync(3500);
          expect(mode).toBe('continuous');
          expect(measure().mean).toBe(100);
          expect(lock.getSnapshot().locked).toBe(false);
          expect(writes.length).toBeLessThanOrEqual(5);
        }
        if (scenario.frameDelay === 700) expect(Date.now() - writes[0].at).toBeGreaterThanOrEqual(700);
      } finally {
        await lock.release(); await vi.runOnlyPendingTimersAsync();
        frames.stop();
        expect(mode, `${scenario.name}: release/late write`).toBe('continuous');
      }
    }
  } finally { vi.useRealTimers(); }
});

it('steps down supported exposure compensation for persistent mat glare and restores it on stop', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
  vi.stubGlobal('localStorage', { getItem: () => null });
  let exposureCompensation = 0, nearClipped = 0, requested = 0;
  const applied: number[] = [];
  const track = {
    readyState: 'live',
    getCapabilities: () => ({ exposureMode: ['continuous'], exposureCompensation: { min: -2, max: 2, step: .25 } }),
    getSettings: () => ({ exposureCompensation, exposureMode: 'continuous' }),
    getConstraints: () => ({ width: { exact: 1920 } }),
    async applyConstraints(constraints: MediaTrackConstraints) {
      expect(constraints.width).toEqual({ exact: 1920 });
      for (const value of constraints.advanced ?? []) {
        const ev = (value as { exposureCompensation?: number }).exposureCompensation;
        if (ev !== undefined) {
          requested = ev;
          await new Promise(resolve => setTimeout(resolve, 310));
          exposureCompensation = ev; applied.push(ev);
        }
      }
    },
  } as unknown as MediaStreamTrack;
  const lock = new CameraLock(track, 'compensation', () => undefined, () => ({ clipped: 0, nearClipped, mean: 100, sharpness: 100, colour: [1/3, 1/3, 1/3], frameTime: Date.now() }));
  try {
    lock.start();
    await vi.advanceTimersByTimeAsync(1500);
    expect(applied).toEqual([]);
    nearClipped = .021;
    await vi.advanceTimersByTimeAsync(6000);
    expect(applied).toEqual([-.25, -.5, -.75]);
    expect(lock.getSnapshot().debug).toContain('-0.75 EV');
    nearClipped = .013;
    await vi.advanceTimersByTimeAsync(6500);
    expect(exposureCompensation).toBe(-.75);
    nearClipped = 0;
    for (let i = 0; i < 150 && requested === -.75; i++) await vi.advanceTimersByTimeAsync(50);
    expect(requested).toBe(-.5);
    expect(exposureCompensation).toBe(-.75);
    let finished = false;
    const stopping = lock.release().then(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(500);
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(650);
    await stopping;
    expect(exposureCompensation).toBe(0);
  } finally { const stopping = lock.release(); await vi.advanceTimersByTimeAsync(1200); await stopping; vi.useRealTimers(); }
});

it("drops a reader guess with card id 0 instead of failing the video", async () => {
  const recognize = vi.fn(async () => ({ candidates: [{ cardId: 46986414, name: "Dark Magician", score: .9 }, { cardId: 0, name: "Unknown", score: .1 }], tier: "not sure" as const, faceDown: false, covered: false }));
  const video = await connected(recognize);
  try {
    await video.requestRecognition(0, .4, .4, true);
    expect(recognize).toHaveBeenCalledOnce();
    expect(video.getSnapshot().error).toBeFalsy();
  } finally { await video.stop(); video.dispose(); }
});

it("shows the lobby preview to the table as a copy, small until the start, with no second publish", async () => {
  const video = await connected(); await video.stop();
  video.setLobby(true);
  await video.connect("", false);
  const room = media.rooms.at(-1), publication = { source: "camera", isDesired: false, isSubscribed: true, setSubscribed: vi.fn(), setVideoQuality: vi.fn() };
  const peer = { identity: "remote-user-2", metadata: JSON.stringify({ guildId: "g", tableId: "t", seat: 1, userId: 2 }), trackPublications: new Map([["cam", publication]]), getTrackPublication: () => publication };
  video.setMembers([{ seat: 0, userId: 1 }, { seat: 1, userId: 2 }]); room.remoteParticipants.set(peer.identity, peer); room.emit("ParticipantConnected");
  expect(publication.setVideoQuality).toHaveBeenLastCalledWith(0);
  expect(video.getSnapshot().watching).toBe(true);
  const copy = { stop: vi.fn(), readyState: "live", contentHint: "", getSettings: () => ({}) };
  const preview = { readyState: "live", getSettings: () => ({ deviceId: "camera-a" }), clone: () => copy } as unknown as MediaStreamTrack;
  room.localParticipant.publishTrack.mockClear();
  const queued = video.shareCamera(preview);
  await Promise.all([queued, video.shareCamera(null)]);
  expect(room.localParticipant.publishTrack).not.toHaveBeenCalled();
  await video.shareCamera(preview); await video.shareCamera(preview);
  expect(room.localParticipant.publishTrack).toHaveBeenCalledOnce();
  expect(room.localParticipant.publishTrack.mock.calls[0]).toMatchObject([{ mediaStreamTrack: copy }, { videoEncoding: { maxFramerate: 15 } }]);
  expect(video.getSnapshot().watching).toBe(false);
  const camera = video.getSnapshot().feeds.find(feed => feed.seat === 0)!.video as unknown as { sender: { setParameters: ReturnType<typeof vi.fn> } };
  video.setLobby(false);
  await vi.waitFor(() => expect(camera.sender.setParameters).toHaveBeenCalled());
  expect(camera.sender.setParameters.mock.calls[0]![0]).toMatchObject({ encodings: [{ maxFramerate: 30 }, { maxFramerate: 30 }] });
  expect(publication.setVideoQuality).toHaveBeenLastCalledWith(2);
  expect(room.localParticipant.publishTrack).toHaveBeenCalledOnce();
  const stopping = video.shareCamera(null);
  expect(copy.stop).toHaveBeenCalledOnce();
  await stopping;
  expect(room.localParticipant.unpublishTrack).toHaveBeenCalled();
  await video.stop(); video.dispose();
});

it("keeps a table camera request made during the lobby receive-only join", async () => {
  const video = await connected();
  await video.stop();
  const receive = video.connect("", false);
  const capture = video.connect("camera-a");
  await Promise.all([receive, capture]);
  expect(video.getSnapshot().watching).toBe(false);
  expect(video.getSnapshot().feeds.find(feed => feed.seat === 0)?.video).toBeTruthy();
  await video.stop();
  video.dispose();
});

it("a phone choice cancels a webcam that is still opening, and table video stays", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ seat: 0, room: "remote-t", url: "ws://local", token: "test" })));
  let open!: () => void;
  media.opening = new Promise<void>(done => { open = done; });
  let pick = 0;
  const video = new RemoteVideo({ slug: "t", guildId: "g", seat: 0, members: [{ seat: 0, userId: 1 }], cameraPick: () => pick });
  const room = media.rooms.at(-1), starting = video.connect();
  await vi.waitFor(() => expect(room.state).toBe("connected"));
  pick++; // A phone takes the seat.
  open(); await starting;
  media.opening = undefined;
  expect(room.localParticipant.publishTrack).not.toHaveBeenCalled();
  expect(media.stop).toHaveBeenCalled();
  expect(video.rawLocalTrack).toBeUndefined();
  expect(video.getSnapshot()).toMatchObject({ connection: "connected", watching: true, error: "" });
  video.dispose();
});

/** A connected table with one peer whose camera subscription can fail. The publication is the SDK's own class: it stays "desired" after a failure. */
async function failingCamera() {
  // The page's visibility, for a camera that is left off while the tab is hidden.
  const shown: (() => void)[] = [], page = { hidden: false, get visibilityState() { return this.hidden ? "hidden" : "visible"; },
    addEventListener: (_: string, listener: () => void) => { shown.push(listener); }, removeEventListener() {} };
  vi.stubGlobal("document", page);
  const show = (visible: boolean) => { page.hidden = !visible; for (const listener of shown) listener(); };
  const sdk = await vi.importActual<typeof import("livekit-client")>("livekit-client");
  const video = await connected(), room = media.rooms.at(-1);
  const publication = new sdk.RemoteTrackPublication(sdk.Track.Kind.Video, { sid: "TR_1", name: "camera", source: 1, type: 1, muted: false, width: 1280, height: 720, layers: [], codecs: [] } as never, false);
  const asked = vi.spyOn(publication, "setSubscribed");
  const peer = { identity: "remote-user-2", metadata: JSON.stringify({ guildId: "g", tableId: "t", seat: 1, userId: 2 }), connectionQuality: "excellent", trackPublications: new Map([["TR_1", publication]]), getTrackPublication: () => publication };
  video.setMembers([{ seat: 0, userId: 1 }, { seat: 1, userId: 2 }]);
  vi.useFakeTimers();
  room.remoteParticipants.set(peer.identity, peer); room.emit("ParticipantConnected");
  const sync = () => room.emit("ParticipantConnected");
  const fail = () => { publication.setSubscriptionError(1 as never); room.emit("TrackSubscriptionFailed", "TR_1", peer); sync(); };
  return { video, publication, asked, fail, sync, show };
}

it("asks again after a failed camera subscription, keeps the gap against sync, and stops when the table is left", async () => {
  const { video, publication, asked, fail, sync, show } = await failingCamera();
  try {
    fail(); fail();
    expect(publication.isDesired).toBe(true);
    expect(asked.mock.calls).toEqual([[true]]);
    await vi.advanceTimersByTimeAsync(500);
    expect(asked.mock.calls).toEqual([[true], [false]]);
    // A room event in the gap does not ask early.
    await vi.advanceTimersByTimeAsync(20); sync();
    expect(asked.mock.calls).toEqual([[true], [false]]);
    await vi.advanceTimersByTimeAsync(780);
    expect(asked.mock.calls).toEqual([[true], [false], [true]]);
    // The tab is hidden when the next try ends: the camera stays off until the page is in front again.
    fail(); show(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(publication.isDesired).toBe(false);
    show(true);
    expect(asked.mock.calls.slice(3)).toEqual([[false], [true]]);
    // Leave during the gap: no room event during the cleanup asks again.
    fail();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(publication.isDesired).toBe(false);
    const stopping = video.stop(); sync();
    await vi.advanceTimersByTimeAsync(60_000);
    await stopping; sync();
    expect(asked.mock.calls.slice(5)).toEqual([[false]]);
  } finally { vi.useRealTimers(); video.dispose(); }
});

it("does not ask again for a camera whose seat was removed, in the gap or before it", async () => {
  const { video, asked, fail, sync } = await failingCamera();
  try {
    // Removed and back before the first try: the old timer does not interrupt the new request.
    fail();
    video.setMembers([{ seat: 0, userId: 1 }]); sync();
    video.setMembers([{ seat: 0, userId: 1 }, { seat: 1, userId: 2 }]); sync();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked.mock.calls).toEqual([[true], [false], [true]]);
    asked.mockClear();
    fail();
    await vi.advanceTimersByTimeAsync(500);
    // No room event: the roster changes alone.
    video.setMembers([{ seat: 0, userId: 1 }]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked.mock.calls).toEqual([[false]]);
  } finally { vi.useRealTimers(); await video.stop(); video.dispose(); }
});

it("ignores player and spectator credentials that arrive after pagehide", async () => {
  const { SpectatorVideo } = await import("../src/lib/remote/spectator-video");
  const page = Object.assign(new EventTarget(), { RTCPeerConnection: class {} });
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", new EventTarget());
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const credentials = vi.fn(async () => {
    await wait;
    return Response.json({ seat: 0, room: "remote-t", url: "ws://local", token: "test" });
  });
  vi.stubGlobal("fetch", credentials);
  const options = { slug: "t", guildId: "g", members: [{ seat: 0, userId: 1 }] };
  const player = new RemoteVideo({ ...options, seat: 0 });
  const spectator = new SpectatorVideo({ ...options, relayBackup: false });
  const joins = media.rooms.slice(-2).map(room => vi.spyOn(room, "connect"));
  try {
    const connecting = Promise.all([player.connect("", false), spectator.connect()]);
    await vi.waitFor(() => expect(credentials).toHaveBeenCalledTimes(2));
    page.dispatchEvent(new Event("pagehide"));
    release();
    await connecting;
    expect(joins.map(join => join.mock.calls.length)).toEqual([0, 0]);
    // Back restores the page: the interrupted join is over, and the hub's retry connects.
    expect(player.getSnapshot().connection).toBe("disconnected");
    await player.connect("", false);
    expect(player.getSnapshot().connection).toBe("connected");
  } finally { player.dispose(); spectator.dispose(); }
});
