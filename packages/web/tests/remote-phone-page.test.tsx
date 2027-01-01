// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";

const media = vi.hoisted(() => ({ options: undefined as unknown, state: "connected", events: {} as Record<string, () => void>, sending: () => undefined as void,
  joins: undefined as undefined | (() => Promise<void>), connects: 0, publication: undefined as object | undefined, unpublish: async () => undefined as void, leaves: undefined as undefined | (() => Promise<void>), publish: async (_copy?: unknown) => undefined as void, others: new Map<string, { identity: string }>() }));
vi.mock("livekit-client", () => ({
  Room: class {
    remoteParticipants = media.others;
    constructor(options: unknown) { media.options = options; }
    get state() { return media.state; }
    on(event: string, handler: () => void) { media.events[event] = handler; return this; }
    async connect() { media.connects++; media.sending(); await media.joins?.(); media.state = "connected"; }
    async disconnect() { await media.leaves?.(); media.state = "disconnected"; }
    localParticipant = { publishTrack: (copy: unknown) => media.publish(copy), unpublishTrack: () => media.unpublish(), getTrackPublication: () => media.publication, publishData: async () => undefined };
  },
  LocalVideoTrack: class { constructor(public mediaStreamTrack: MediaStreamTrack, _constraints?: unknown, public isUserProvided?: boolean) {} stop() { this.mediaStreamTrack.stop(); } },
  DisconnectReason: { DUPLICATE_IDENTITY: 2 }, RoomEvent: new Proxy({}, { get: (_, key) => String(key) }), ConnectionState: { Connected: "connected", Disconnected: "disconnected" }, Track: { Source: { Camera: "camera" } },
  VideoPreset: class {}, VideoQuality: { LOW: 0, MEDIUM: 1, HIGH: 2 },
}));
vi.mock("@/lib/remote/keep-alive", () => ({ holdWebLock: () => () => undefined, workerInterval: () => () => undefined }));

import { PhoneCamera } from "../src/lib/remote/phone-capture";
import { WsVideoPublisher } from "../src/lib/remote/ws-video-publisher";
import { PhoneCameraPage } from "../src/components/remote/phone/camera-page";

let track: { contentHint: string; readyState: string; muted: boolean; getSettings: () => object; stop: ReturnType<typeof vi.fn>; clone: () => object };
/** The copies of the camera that LiveKit sends. */
const copies: { stop: ReturnType<typeof vi.fn> }[] = [];
const getUserMedia = vi.fn();
const requests: { url: string; body: Record<string, unknown> }[] = [];
let answer: (url: string, body: Record<string, unknown>) => Response;
const credentials = (device: string) => Response.json({ url: "ws://local", token: "t", device, userId: 1, seat: 0, guildId: "g", id: "p" });

beforeEach(() => {
  media.state = "connected"; media.sending = () => undefined; media.joins = undefined; media.leaves = undefined; media.publish = async () => undefined; media.connects = 0; media.publication = undefined; media.unpublish = async () => undefined; media.others.clear(); requests.length = 0;
  copies.length = 0;
  track = { contentHint: "", readyState: "live", muted: false, getSettings: () => ({ width: 1920, height: 1080 }), stop: vi.fn(),
    clone: () => { const copy = { contentHint: "", readyState: "live", muted: false, stop: vi.fn() }; copies.push(copy); return copy; } };
  getUserMedia.mockReset().mockResolvedValue({ getVideoTracks: () => [track], getTracks: () => [track] });
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia, enumerateDevices: async () => [] } });
  vi.stubGlobal("WebSocket", class { constructor() { media.sending(); } close() {} send() {} });
  vi.stubGlobal("createImageBitmap", async () => ({ close() {} }));
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    requests.push({ url, body });
    return answer(url, body);
  }));
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
});
afterEach(() => { cleanup(); history.replaceState(null, "", "/"); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); sessionStorage.clear(); location.hash = ""; });

it("reads the link from the fragment and says who sees the video and that it is recorded, before Start", async () => {
  history.replaceState(null, "", "/duels/remote/mat/cam#pair=abc");
  answer = () => Response.json({ table: "mat", seat: 0, name: "Yugi", kind: "phone", trusted: false, recorded: true });
  render(<PhoneCameraPage slug="mat" />);
  await waitFor(() => expect(screen.getByTestId("phone-link-start")).toHaveTextContent("Start camera for Yugi's seat at table mat"));
  expect(requests[0].body).toEqual({ preview: "abc" });
  expect(screen.getByTestId("phone-recording-notice")).toHaveTextContent("This video can be recorded.");
  expect(screen.getByTestId("phone-notice")).toHaveTextContent("Players and spectators at this table see this video.");
  expect(getUserMedia).not.toHaveBeenCalled();
});

it("keeps the camera when the table ends, moves to the next table with no new link, and stops when refused", async () => {
  let ended = false, refused = false, lost = 1;
  answer = (url, body) => {
    if (body.preview) return Response.json({ table: "next", seat: 0, name: "Yugi", kind: "phone", trusted: false, recorded: false });
    if (body.follow) return refused ? Response.json({ error: "Removed" }, { status: 401 }) : Response.json({ state: "pair", slug: "next", token: "t2" });
    if (body.device && ended) return Response.json({ error: "Pairing expired" }, { status: 401 });
    // The first redeem of the next link is lost on the network: the phone asks again.
    if (body.pair && url.includes("/next/") && lost-- > 0) throw new TypeError("Failed to fetch");
    return credentials(url.includes("/next/") ? "device-next" : "device-old");
  };
  const camera = new PhoneCamera("old");
  await camera.connect("pair", undefined, true);
  // The server takes the phone out of the room at table end; LiveKit must not stop the camera for that.
  expect(media.options).toMatchObject({ stopLocalTrackOnUnpublish: false });

  // No picture goes to the new table while the page still says it waits, or before it has that table's notice.
  const early: unknown[] = [];
  media.sending = () => { const now = camera.getSnapshot(); if (now.waiting || now.recorded !== false) early.push(now); };
  ended = true; media.state = "disconnected"; window.dispatchEvent(new Event("online"));
  await waitFor(() => expect(camera.getSnapshot().slug).toBe("next"), { timeout: 8000 });
  await waitFor(() => expect(camera.getSnapshot().waiting).toBe(false));
  expect(requests.find(request => request.body.follow)).toEqual({ url: "/api/remote/old/phone/connect", body: { follow: "device-old" } });
  expect(camera.getSnapshot().recorded).toBe(false);
  expect(early).toEqual([]);
  expect(sessionStorage.getItem("remote-phone:next")).toBe("device-next");
  expect(sessionStorage.getItem("remote-phone:old")).toBeNull();
  expect(getUserMedia).toHaveBeenCalledTimes(1);
  expect(track.stop).not.toHaveBeenCalled();

  refused = true; media.state = "disconnected"; window.dispatchEvent(new Event("online"));
  await waitFor(() => expect(camera.getSnapshot().ended).toBe("removed"));
  expect(track.stop).toHaveBeenCalled();
  expect(sessionStorage.getItem("remote-phone:next")).toBeNull();
  camera.dispose();
}, 15_000);

it("keeps asking after a reload while waiting, also when the next link is lost on the network", async () => {
  sessionStorage.setItem("remote-phone:old", "device-old");
  let lost = 1;
  answer = (_url, body) => {
    if (body.device) return Response.json({ error: "Pairing expired" }, { status: 401 });
    if (body.follow) return Response.json({ state: "pair", slug: "next", token: "t2" });
    if (body.preview) return Response.json({ recorded: true });
    if (lost-- > 0) throw new TypeError("Failed to fetch");
    return credentials("device-next");
  };
  media.state = "disconnected";
  const camera = new PhoneCamera("old");
  await camera.connect();
  await waitFor(() => expect(camera.getSnapshot()).toMatchObject({ slug: "next", waiting: false, recorded: true }), { timeout: 8000 });
  await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
  camera.dispose();
}, 15_000);

it("ends the wait after 10 minutes even when a follow request hangs", async () => {
  answer = (_url, body) => body.device ? Response.json({ error: "Pairing expired" }, { status: 401 }) : credentials("device");
  const camera = new PhoneCamera("mat");
  await camera.connect("pair");
  vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => String(init.body).includes("follow") ? new Promise(() => undefined) : Promise.resolve(Response.json({}, { status: 401 }))));
  vi.useFakeTimers();
  media.state = "disconnected"; window.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(0);
  expect(camera.getSnapshot().waiting).toBe(true);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(camera.getSnapshot()).toMatchObject({ waiting: false, ended: "timeout" });
  expect(track.stop).toHaveBeenCalled();
  camera.dispose();
});

it("never retries a new link with an older pass, and never comes back in the hidden scan mode", async () => {
  sessionStorage.setItem("remote-phone:mat", "older-seat"); sessionStorage.setItem("remote-phone:mat:mode", "scan");
  answer = () => { throw new TypeError("Failed to fetch"); };
  const camera = new PhoneCamera("mat");
  expect(camera.getSnapshot().mode).toBe("video");
  await camera.connect("new-link");
  expect(sessionStorage.getItem("remote-phone:mat")).toBeNull();
  camera.dispose();
});

it("starts the camera again when a lock left it muted, also when play() never ends", async () => {
  answer = () => credentials("device");
  const camera = new PhoneCamera("mat");
  await camera.connect("pair");
  track.muted = true;
  vi.mocked(HTMLMediaElement.prototype.play).mockReturnValue(new Promise(() => undefined));
  document.dispatchEvent(new Event("visibilitychange"));
  await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2), { timeout: 4000 });
  camera.dispose();
});

it("moves to the next table over the relay alone when LiveKit does not answer", async () => {
  vi.stubGlobal("WebSocket", class {
    readyState = 1; onopen?: () => void; onmessage?: (event: { data: string }) => void;
    constructor() { setTimeout(() => this.onopen?.()); }
    send(data: unknown) { if (typeof data === "string") setTimeout(() => this.onmessage?.({ data: JSON.stringify({ type: "auth", ok: true }) })); }
    close() {}
  });
  media.state = "disconnected"; media.joins = () => new Promise(() => undefined);
  sessionStorage.setItem("remote-phone:old", "device-old");
  answer = (_url, body) => body.device ? Response.json({}, { status: 401 }) : body.follow ? Response.json({ state: "pair", slug: "next", token: "t2" })
    : body.preview ? Response.json({ recorded: true }) : credentials("device-next");
  const camera = new PhoneCamera("old");
  await camera.connect();
  await waitFor(() => expect(camera.getSnapshot()).toMatchObject({ slug: "next", waiting: false, connection: "connected" }));
  await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1));
  expect(camera.getSnapshot().stream).not.toBeNull();
  camera.dispose();
});

it("stops the camera before it says nothing is sent, when a publish hangs and the room does not confirm", async () => {
  let ended = false;
  answer = (_url, body) => body.follow ? Response.json({ state: "idle" }) : body.device && ended ? Response.json({}, { status: 401 }) : credentials("device");
  const camera = new PhoneCamera("mat");
  await camera.connect("pair");
  const publish = vi.fn(() => new Promise<void>(() => undefined));
  media.publish = publish;
  void camera.setCamera("");
  await waitFor(() => expect(publish).toHaveBeenCalled());
  media.leaves = () => new Promise<void>(() => undefined);
  const copy = copies.at(-1)!, stops = track.stop.mock.calls.length;
  const claims: boolean[] = [];
  camera.subscribe(() => { if (camera.getSnapshot().waiting) claims.push(copy.stop.mock.calls.length > 0 && track.stop.mock.calls.length > stops); });
  ended = true; media.state = "disconnected";
  vi.useFakeTimers(); window.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(0);
  // The outgoing copy stops at once; the room has about 2 seconds to confirm.
  expect(copy.stop).toHaveBeenCalled();
  expect(camera.getSnapshot().waiting).toBeFalsy();
  await vi.advanceTimersByTimeAsync(3000);
  expect(requests.some(request => request.body.follow)).toBe(true);
  expect(claims.length).toBeGreaterThan(0);
  expect(claims.every(Boolean)).toBe(true);
  camera.dispose();
});

it("moves the desktop relay at once and stops, while a LiveKit publish hangs", async () => {
  const auths: string[] = [];
  vi.stubGlobal("WebSocket", class {
    readyState = 1; onopen?: () => void; onmessage?: (event: { data: string }) => void;
    constructor() { setTimeout(() => this.onopen?.()); }
    send(data: unknown) { if (typeof data !== "string") return; auths.push((JSON.parse(data) as { token: string }).token); setTimeout(() => this.onmessage?.({ data: JSON.stringify({ type: "auth", ok: true }) })); }
    close() {}
  });
  answer = url => credentials(url.includes("/u/") ? "device-u" : "device-t");
  const camera = new PhoneCamera("t", { desktop: true });
  await camera.connect("pair");
  // A viewer joins: the publish for them never ends.
  const publish = vi.fn(() => new Promise<void>(() => undefined));
  media.publish = publish;
  media.others.set("remote-user-2", { identity: "remote-user-2" });
  media.events.ParticipantConnected();
  await waitFor(() => expect(publish).toHaveBeenCalled());
  const moved = camera.switchTable("u", "fresh");
  await waitFor(() => expect(auths).toContain("device-u"), { timeout: 1000 });
  // The copy that may still reach the old table is stopped; the webcam stays on.
  expect(copies[0].stop).toHaveBeenCalled();
  expect(track.stop).not.toHaveBeenCalled();
  await expect(moved).resolves.toBe(true);
  await camera.stop();
  expect(track.stop).toHaveBeenCalled();
  camera.dispose();
}, 10_000);

it("keeps no camera and publishes nothing when the start does not complete", async () => {
  answer = () => credentials("device");
  vi.mocked(HTMLMediaElement.prototype.play).mockReturnValue(new Promise(() => undefined));
  const publish = vi.fn(async () => undefined);
  media.publish = publish;
  vi.useFakeTimers();
  const camera = new PhoneCamera("t", { desktop: true });
  const connected = camera.connect("pair");
  await vi.advanceTimersByTimeAsync(11_000);
  await connected;
  expect(track.stop).toHaveBeenCalled();
  expect(camera.getSnapshot()).toMatchObject({ stream: null, error: "The camera did not start. Try again." });
  // A viewer joins: there is no camera that the page shows, so nothing goes out.
  media.others.set("remote-user-2", { identity: "remote-user-2" });
  media.events.ParticipantConnected();
  await vi.advanceTimersByTimeAsync(0);
  expect(publish).not.toHaveBeenCalled();
  camera.dispose();
});

it("after a reload whose join gets no answer, never says connected and retries until Stop", async () => {
  sessionStorage.setItem("remote-phone:mat", "device");
  answer = () => credentials("device");
  media.state = "disconnected"; media.joins = () => new Promise(() => undefined);
  vi.useFakeTimers();
  const camera = new PhoneCamera("mat");
  const claims: string[] = [];
  camera.subscribe(() => { const now = camera.getSnapshot(); if (now.connection === "connected" && !now.stream) claims.push(now.error); });
  void camera.connect();
  await vi.advanceTimersByTimeAsync(1000);
  // A retry by hand replaces the attempt that hangs.
  void camera.connect();
  await vi.advanceTimersByTimeAsync(0);
  expect(requests).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(16_000);
  expect(camera.getSnapshot()).toMatchObject({ connection: "Reconnecting…", stream: null, busy: false });
  // The server answers again: the next attempt starts by itself.
  media.joins = undefined;
  await vi.advanceTimersByTimeAsync(3000);
  expect(camera.getSnapshot()).toMatchObject({ connection: "connected", error: "" });
  expect(camera.getSnapshot().stream).not.toBeNull();
  expect(claims).toEqual([]);

  await camera.disconnect();
  const asked = requests.length;
  await vi.advanceTimersByTimeAsync(120_000);
  expect(requests.length).toBe(asked);
  camera.dispose();
});

it("starts an ended camera again for the preview, the relay and LiveKit at once, and nothing after Stop", async () => {
  answer = () => credentials("device");
  /** A camera that the system can take, with its own copies. */
  const device = () => {
    const ends: (() => void)[] = [];
    const camera = { contentHint: "", readyState: "live", muted: false, getSettings: () => ({}), stop: vi.fn(), clone: () => ({ ...camera, of: camera, stop: vi.fn() }),
      addEventListener: (_: string, listener: () => void) => { ends.push(listener); }, end: () => { camera.readyState = "ended"; ends.forEach(listener => listener()); } };
    return camera;
  };
  const first = device(), second = device();
  const stream = (camera: object) => ({ getVideoTracks: () => [camera], getTracks: () => [camera] });
  getUserMedia.mockReset().mockResolvedValueOnce(stream(first)).mockResolvedValueOnce(stream(second));
  const relay = vi.spyOn(WsVideoPublisher.prototype, "setStream");
  const publish = vi.fn(async (_copy?: unknown) => undefined);
  media.publish = publish;
  const camera = new PhoneCamera("mat");
  await camera.connect("pair");
  expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ isUserProvided: true }));

  first.end();
  await waitFor(() => expect(publish).toHaveBeenCalledTimes(2));
  const preview = camera.getSnapshot().stream!;
  expect(preview.getVideoTracks()[0]).toBe(second);
  expect((relay.mock.calls.at(-1)![0] as HTMLVideoElement).srcObject).toBe(preview);
  expect(publish.mock.calls[1][0]).toMatchObject({ mediaStreamTrack: { of: second, readyState: "live" } });

  await camera.disconnect();
  second.end();
  document.dispatchEvent(new Event("visibilitychange"));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(getUserMedia).toHaveBeenCalledTimes(2);
  expect(camera.getSnapshot().stream).toBeNull();
  camera.dispose();
});

/**
 * One session, many orders. Each row brings the camera into a hard order of events; some end the session themselves, the rest
 * end with Stop. After the end nothing may open a camera, publish or ask the server, whatever arrives late.
 */
type Fake = ReturnType<typeof fakeCamera>;
function fakeCamera() {
  const ends: (() => void)[] = [];
  const camera = { contentHint: "", readyState: "live", muted: false, getSettings: () => ({}), stop: vi.fn(() => { camera.readyState = "ended"; }),
    clone: () => ({ ...camera, stop: vi.fn() }), addEventListener: (_: string, listener: () => void) => { ends.push(listener); },
    end: () => { camera.readyState = "ended"; ends.forEach(listener => listener()); } };
  return camera;
}
const busy = () => Object.assign(new Error("Could not start video source"), { name: "NotReadableError" });
const pass = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);
const relays: { onclose?: (event: { code: number }) => void }[] = [];
let relayUp = true;
class Relay {
  readyState = 1; onopen?: () => void; onmessage?: (event: { data: string }) => void; onclose?: (event: { code: number }) => void;
  constructor() { relays.push(this); setTimeout(() => { if (relayUp) this.onopen?.(); }); }
  send(data: unknown) { if (typeof data === "string") setTimeout(() => this.onmessage?.({ data: JSON.stringify({ type: "auth", ok: true }) })); }
  close() {}
}
type Order = { opened: Fake[]; publish: Mock<(_copy?: unknown) => Promise<void>>; grant: () => Promise<MediaStream>; release: (() => void)[] };
type Row = { name: string; desktop?: boolean; ends?: boolean; run: (camera: PhoneCamera, order: Order) => Promise<void> };
/** The losing phone keeps no pass: a reload of its page asks the server for nothing. */
async function losesItsPass(camera: PhoneCamera) {
  await pass(1);
  expect(camera.getSnapshot()).toMatchObject({ replaced: true, stream: null, active: false });
  expect(sessionStorage.getItem("remote-phone:mat")).toBeNull();
  const asked = requests.length, reloaded = new PhoneCamera("mat");
  await reloaded.connect(); await pass(30);
  expect(requests).toHaveLength(asked);
  reloaded.dispose();
}
const rows: Row[] = [
  { name: "the relay replaces the phone", ends: true, async run(camera) {
    await camera.connect("pair"); await pass(1);
    relays.at(-1)!.onclose!({ code: 4409 });
    await losesItsPass(camera);
  } },
  { name: "another phone page takes the room", ends: true, async run(camera) {
    await camera.connect("pair"); await pass(1);
    media.state = "disconnected"; (media.events.Disconnected as (reason: number) => void)(2);
    await losesItsPass(camera);
  } },
  { name: "the phone refuses play() until a tap", async run(camera) {
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(new DOMException("refused", "NotAllowedError"));
    const relay = vi.spyOn(WsVideoPublisher.prototype, "setStream");
    const connecting = camera.connect("pair"); await pass(5);
    expect(camera.getSnapshot()).toMatchObject({ tap: true, problem: "", error: "", stream: null });
    expect(relay.mock.calls.filter(([video]) => video)).toEqual([]);
    camera.playVideo(); await connecting; await pass(1);
    expect(camera.getSnapshot()).toMatchObject({ tap: false, connection: "connected" });
    expect(camera.getSnapshot().stream).not.toBeNull();
  } },
  { name: "a camera that works again is left alone by the waiting retry", async run(camera, order) {
    await camera.connect("pair"); await pass(1);
    getUserMedia.mockImplementationOnce(async () => { throw busy(); }).mockImplementationOnce(async () => { throw busy(); });
    order.opened[0].end(); await pass(.5);
    await pass(2);
    document.dispatchEvent(new Event("visibilitychange")); await pass(.5);
    const working = camera.getSnapshot().stream;
    expect(working).not.toBeNull();
    await pass(60);
    expect(camera.getSnapshot()).toMatchObject({ stream: working, problem: "", error: "" });
    expect(order.opened).toHaveLength(2);
  } },
  { name: "a duplicate identity and a short relay loss while the camera question is open", desktop: true, async run(camera, order) {
    let allow!: () => void;
    getUserMedia.mockImplementationOnce(() => new Promise(resolve => { allow = () => resolve(order.grant()); }));
    relayUp = false;
    const connecting = camera.connect("pair"); await pass(1);
    media.state = "disconnected"; (media.events.Disconnected as (reason: number) => void)(2);
    relays.at(-1)!.onclose!({ code: 1006 }); relayUp = true;
    await pass(10); allow(); await connecting; await pass(10);
    expect(camera.getSnapshot()).toMatchObject({ connection: "connected", problem: "" });
    expect(camera.getSnapshot().stream).not.toBeNull();
  } },
  { name: "Stop while a read restarts an ended camera over a slow unpublish", async run(camera, order) {
    await camera.connect("pair"); await pass(1);
    media.publication = {};
    media.unpublish = () => new Promise<void>(resolve => { order.release.push(resolve); });
    order.opened[0].readyState = "ended";
    media.events.DataReceived(...[new TextEncoder().encode(JSON.stringify({ type: "capture", id: crypto.randomUUID(), x: .5, y: .5 })), undefined, undefined, "remote.phone.v1", undefined, "remote-user-1"] as unknown as []);
    await pass(0);
  } },
  { name: "a duplicate identity while the camera question is open", desktop: true, async run(camera, order) {
    let allow!: () => void;
    getUserMedia.mockImplementationOnce(() => new Promise(resolve => { allow = () => resolve(order.grant()); }));
    const connecting = camera.connect("pair"); await pass(1);
    media.state = "disconnected"; (media.events.Disconnected as (reason: number) => void)(2);
    await pass(3.5); allow(); await connecting; await pass(5);
    expect(media.connects).toBe(2);
    // The relay goes away later: the duplicate is history, so LiveKit still comes back.
    relayUp = false; relays.at(-1)!.onclose!({ code: 1011 });
    media.state = "disconnected"; media.events.Disconnected(); await pass(5);
    expect(media.connects).toBe(3);
  } },
  { name: "the desktop browser refuses play()", desktop: true, async run(camera) {
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValue(new DOMException("refused", "NotAllowedError"));
    const relay = vi.spyOn(WsVideoPublisher.prototype, "setStream");
    await camera.connect("pair"); await pass(5);
    expect(camera.getSnapshot().connection).not.toBe("connected");
    expect(camera.getSnapshot().stream).toBeNull();
    expect(relay.mock.calls.filter(([video]) => video)).toEqual([]);
  } },
  { name: "a camera ends and then stays busy: three automatic tries, then only the person", async run(camera, order) {
    await camera.connect("pair"); await pass(1);
    getUserMedia.mockImplementation(async () => { throw busy(); });
    order.opened[0].end(); await pass(61);
    expect(getUserMedia).toHaveBeenCalledTimes(4);
    media.state = "disconnected"; window.dispatchEvent(new Event("online")); document.dispatchEvent(new Event("visibilitychange")); await pass(61);
    expect(getUserMedia).toHaveBeenCalledTimes(4);
    await camera.connect(); await pass(1);
    expect(getUserMedia.mock.calls.length).toBeGreaterThan(4);
  } },
  { name: "the camera ends while it starts", async run(camera, order) {
    vi.mocked(HTMLMediaElement.prototype.play).mockReturnValueOnce(new Promise(() => undefined));
    const connecting = camera.connect("pair"); await pass(.5);
    order.opened[0].end(); await pass(3); await connecting; await pass(1);
    expect(order.opened).toHaveLength(2);
    expect(camera.getSnapshot().stream!.getVideoTracks()[0]).toBe(order.opened[1]);
  } },
  { name: "a new link with no network waits longer each time", async run(camera) {
    answer = () => { throw new TypeError("Failed to fetch"); };
    void camera.connect("pair"); await pass(30);
    expect(requests.length).toBeLessThanOrEqual(5);
    expect(camera.getSnapshot().active).toBe(true);
  } },
];
it.each(rows)("keeps one lifetime: $name", async row => {
  vi.useFakeTimers(); vi.stubGlobal("WebSocket", Relay); relays.length = 0; relayUp = true;
  answer = () => credentials("device");
  const order: Order = { opened: [], publish: vi.fn(async () => undefined), release: [], grant: async () => {
    const camera = fakeCamera(); order.opened.push(camera);
    return { getVideoTracks: () => [camera], getTracks: () => [camera] } as unknown as MediaStream;
  } };
  getUserMedia.mockReset().mockImplementation(order.grant);
  media.publish = order.publish;
  const camera = new PhoneCamera("mat", { desktop: row.desktop });
  await row.run(camera, order);
  if (!row.ends) await camera.disconnect();
  const done = () => [getUserMedia.mock.calls.length, order.publish.mock.calls.length, requests.length];
  const before = done();
  order.release.forEach(release => release());
  media.state = "disconnected"; window.dispatchEvent(new Event("online")); document.dispatchEvent(new Event("visibilitychange"));
  await pass(120);
  expect(done()).toEqual(before);
  expect(order.opened.every(opened => opened.readyState === "ended")).toBe(true);
  expect(camera.getSnapshot()).toMatchObject({ stream: null, problem: "" });
  camera.dispose();
});

it("shows Stop while a busy camera is tried again, and Stop ends the tries", async () => {
  vi.useFakeTimers(); vi.stubGlobal("WebSocket", Relay); relayUp = true;
  history.replaceState(null, "", "/duels/remote/mat/cam#pair=abc");
  answer = (_url, body) => body.preview ? Response.json({ table: "mat", seat: 0, name: "Yugi", kind: "phone", trusted: false }) : credentials("device");
  const first = fakeCamera();
  getUserMedia.mockReset().mockResolvedValueOnce({ getVideoTracks: () => [first], getTracks: () => [first] }).mockRejectedValue(busy());
  vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(new DOMException("refused", "NotAllowedError"));
  render(<PhoneCameraPage slug="mat" />);
  await act(() => pass(1));
  fireEvent.click(screen.getByTestId("phone-link-start"));
  await act(() => pass(3));
  expect(screen.queryByTestId("phone-problem")).toBeNull();
  fireEvent.click(screen.getByTestId("phone-tap-start"));
  await act(() => pass(1));
  expect(screen.queryByTestId("phone-tap")).toBeNull();
  await act(async () => { first.end(); await pass(3); });
  expect(screen.getByTestId("phone-problem")).toBeInTheDocument();
  fireEvent.click(screen.getByTestId("phone-stop"));
  const asked = getUserMedia.mock.calls.length;
  await act(() => pass(120));
  expect(getUserMedia).toHaveBeenCalledTimes(asked);
  expect(screen.queryByTestId("phone-stop")).toBeNull();
  expect(screen.queryByTestId("phone-problem")).toBeNull();
});
