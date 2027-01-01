import { DesktopPhoneLink } from "./phone-desktop";
import type { PhoneReading, PhoneScan } from "./phone-protocol";
import {
  ConnectionState, Room, RoomEvent, Track, TrackEvent, createLocalVideoTrack, LocalVideoTrack,
  type ConnectionQuality, type RemoteVideoTrack, type RemoteAudioTrack, type RemoteParticipant, type RemoteTrackPublication,
} from "livekit-client";
import {
  participantSeat, RecognitionChannel, RescanChannel, SpectatorReadResponder, SPECTATOR_READ_TOPIC, RECOGNITION_TOPIC, PENDING_TOPIC, RESCAN_TOPIC, NO_ANSWER, type RescanResult, type RescanReply,
  type VideoMember, type RecognitionAnswer, type RecognitionRequest, type RecognitionResult,
} from "./video-protocol";
import {FieldTrackCache,FIELD_BACKS_TOPIC,FIELD_TRACKS_TOPIC,emptyBacks} from './field-track-cache';
import type {RemoteFieldTracks} from '@yugidraft/shared/remote';
import { FIELD_CAMERA, FIELD_CAMERA_CONSTRAINTS } from "@/components/remote/ui/camera-choice";
import { RemoteVoice } from "./voice";
import { CAMERA_UNPLUGGED_MESSAGE, NO_CAMERA_MESSAGE, TABLE_VIDEO_DOWN_MESSAGE, cameraBlocked, cameraErrorMessage } from "./camera-hotplug";
import { REMOTE_TABLE_TALK } from "./table-talk";
import { keepCameraAuto, optimizeRecognitionCapture, releaseCameraLock } from './camera-lock';
import { CAMERA_PUBLISH, applyCameraRate, capSendResolution, cpuLimited, lowPlayoutDelay, publishCamera, republishAsFallback, watchCpuLimit, watchEncoder } from './video-profile';
import { readVideoRate, saveVideoRate, type VideoRate } from './video-rate';
import { cameraTraffic, type CameraTraffic } from './video-stats';
import { PEER_VISION_INTERVAL_MS, PEER_VISION_REFRESH_MS, PEER_VISION_TOPIC, PeerVisionCache, encodePeerVision, peerVisionChanged, roundMs, type PeerVision } from './peer-vision';
import { watchSendHealth } from './send-health';
import { PEER_PREVIEW_TOPIC, peerPreviews, releasePeerPreviewTransport, setPeerPreviewTransport } from './peer-preview';
import { recognitionGeneration } from '@/components/remote/ui/recognition-backend';
import { PHONE_TOPIC } from "./phone-protocol";
import { REMOTE_VIDEO_ROOM_SEAT } from "@yugidraft/shared/ws/remote-video-protocol";
import { TableLink } from "./table-link";
import { SubscriptionRetry } from "./subscription-retry";
import { WsVideoViewer, isWebRtcAvailable, unwrapDataBytes, wrapDataBytes, type WsVideoData, type WsVideoViewerState } from "./ws-video-viewer";

/**
 * The part of a LiveKit `Room` that `DesktopPhoneLink` uses, for a table whose video comes over the WebSocket relay. Phones are
 * data-only there (never in `remoteParticipants`): the link finds them in its pairing roster, by the relay-authenticated pair id.
 * Its messages go to the player's own camera only (the relay's default destination for a viewer's own seat).
 */
class WsPhoneRoom {
  readonly remoteParticipants = new Map<string, never>();
  private handlers = new Map<string, Set<(...args: never[]) => unknown>>();
  constructor(private viewer: () => WsVideoViewer | undefined) {}
  get state() { return this.viewer()?.connected ? ConnectionState.Connected : ConnectionState.Disconnected; }
  on(event: string, handler: (...args: never[]) => unknown) {
    let set = this.handlers.get(event); if (!set) this.handlers.set(event, set = new Set()); set.add(handler); return this;
  }
  off(event: string, handler: (...args: never[]) => unknown) { this.handlers.get(event)?.delete(handler); return this; }
  emit(event: string, ...args: unknown[]) { for (const handler of [...this.handlers.get(event) ?? []]) (handler as (...args: unknown[]) => unknown)(...args); }
  readonly localParticipant = {
    publishData: async (bytes: Uint8Array, options: { topic?: string }) => {
      const viewer = this.viewer();
      if (!viewer?.connected) throw new Error("Table video is not connected");
      await viewer.sendData(options.topic ?? PHONE_TOPIC, JSON.parse(new TextDecoder().decode(bytes)));
    },
  };
}

export type VideoFeed = { seat: number; video?: LocalVideoTrack | RemoteVideoTrack; audio?: RemoteAudioTrack; quality: ConnectionQuality; muted: boolean; phone?: boolean; mode?: string };
export type VideoSnapshot = {
  connection: ConnectionState; feeds: VideoFeed[]; devices: MediaDeviceInfo[];
  cameraId: string; microphone: boolean; error: string; /** The signal link dropped and the SDK is trying to resume it. */ watching?: boolean; signalLost?: boolean; /** The browser encoder stayed CPU limited for 20 s while the page was visible. Only tells; nothing changes by itself. */ cpuConstrained?: boolean; /** Frames per second sent for my webcam. */ videoRate: VideoRate; /** The camera could not be published again after the encoder failed: opponents see nothing, the local capture still runs. */ sendFailed?: boolean; /** My webcam stopped (unplugged, or its restart failed) while table video stayed up. */ captureLost?: boolean; result?: { fromSeat: number; message: RecognitionResult };
};
/** @yugidraft/vision integration point: crop/recognize on this unprocessed local capture track.
 * Honor signal; return at most five candidates, with the reader's tier, within 10 seconds. No frames enter the data channel.
 */
export type RecognizeRawFeed = (input: { track: MediaStreamTrack; request: RecognitionRequest; signal: AbortSignal; spectator?: boolean }) => Promise<RecognitionAnswer>;

export class RemoteVideo {
  private voice = new RemoteVoice({ slug: () => this.options.slug, guildId: () => this.options.guildId, members: () => this.options.members, changed: () => this.sync(), failed: error => this.fail(error) });
  private room = new Room({ adaptiveStream: false, dynacast: true, stopLocalTrackOnUnpublish: false, disconnectOnPageLeave: false });
  readonly phone: DesktopPhoneLink;
  private camera?: LocalVideoTrack;
  /** SDK restarts in flight per capture: the old track is ended then, and that is not a lost camera. */
  private restarting = new WeakMap<LocalVideoTrack, number>();
  private readyTrack?: MediaStreamTrack;
  private preparing?: { track: MediaStreamTrack; promise: Promise<void> };
  private channel?: RecognitionChannel;
  /** Answers the read requests of spectators on this player's feed. */
  private spectatorReads?: SpectatorReadResponder;
  private scans = new AbortController();
  private listeners = new Set<() => void>();
  /** The table has not started: see `CAMERA_PUBLISH.lobby`. */
  private lobby = false;
  /** The lobby preview's track that the published camera is a copy of (`shareCamera`). */
  private shareGeneration = 0;
  private sharedFrom?: MediaStreamTrack;
  private sharing: Promise<unknown> = Promise.resolve();
  private epoch = 0;
  private starting = false;
  private closed = false;
  private pagehide = () => { ++this.epoch; this.resubscribe.stop(); this.closeWs(); this.closeLink(); void this.voice.stop(); void this.room.disconnect().catch(error => this.fail(error)); };
  private fieldTracks=new FieldTrackCache();
  /** Rescan requests between seats. Data channel only: no game action, so baseSeq never moves. */
  private rescan: RescanChannel;
  private backsSent=false;
  /** What the other players see on this player's feed: reader speed and video rate. Fed by `setVision`, sent over the data channel. */
  readonly vision = new PeerVisionCache();
  private visionReport?: Pick<PeerVision, "backend" | "ms" | "detect">;
  private visionSent?: PeerVision;
  private visionAt = 0;
  /** The last time `sendVision` read the encoder stats: that read is the costly part, so it runs once per interval at most. */
  private visionTried = 0;
  private visionBusy = false;
  private visionTimer?: ReturnType<typeof setInterval>;
  private snapshot: VideoSnapshot = { connection: ConnectionState.Disconnected, feeds: [], devices: [], cameraId: "", microphone: false, error: "", videoRate: readVideoRate() };
  /**
   * Verified Discord Activities set `RTCPeerConnection = null`: table video then comes over the WebSocket relay, receive only.
   * Decided once, in the browser. False everywhere WebRTC exists, and then nothing below about the relay runs.
   */
  private readonly wsMode = typeof window !== "undefined" && !isWebRtcAvailable();
  private wsViewer?: WsVideoViewer;
  /** The website's way to the players and spectators without WebRTC, open while the LiveKit room is. */
  private link?: TableLink;
  private resubscribe: SubscriptionRetry;
  /** A page that comes back asks again for a camera that a retry left off while the page was hidden. */
  private shown = () => { if (document.visibilityState === 'visible') this.sync(); };
  private wsPhoneRoom?: WsPhoneRoom;
  /** Seats with a relay camera, and the phone identity each was announced with to the phone link. */
  private wsSeats = new Map<number, string | undefined>();
  constructor(private options: { slug: string; guildId: string; seat: number; members: VideoMember[]; recognize?: RecognizeRawFeed; ownerBusy?: () => boolean;
    /** Moves when a phone takes this seat. A webcam start that saw an older value opens nothing. */
    cameraPick?: () => number;
    readPhone?: (canvas: HTMLCanvasElement, point: {x:number;y:number}, signal: AbortSignal) => Promise<PhoneReading>;
    onPhoneScan?: (scan: PhoneScan | null) => void; onPhonePresence?: () => void;
    /** Another seat asked this client to Scan field. Answer `off` when Auto-detect is not watching. */ onRescan?: (from: number) => RescanReply }) {
    this.rescan = new RescanChannel(this.options.seat, async (message, destination) => {
      const member = this.options.members.find(p => p.seat === destination && p.userId !== null);
      if (!member || !this.live()) throw new Error("That player is not connected");
      if (this.wsViewer) { await this.wsSend(RESCAN_TOPIC, new TextEncoder().encode(JSON.stringify(message)), destination); return; }
      if (this.link?.peers.has(destination)) { this.linkSend(RESCAN_TOPIC, new TextEncoder().encode(JSON.stringify(message)), destination); return; }
      await this.room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(message)), { reliable: true, topic: RESCAN_TOPIC, destinationIdentities: [`remote-user-${member.userId}`] });
    }, from => this.options.onRescan?.(from) ?? "off");
    // Send leave immediately. The Disconnected handler owns camera stop after resetting its controls.
    const disconnect = this.room.disconnect.bind(this.room);
    this.room.disconnect = stopTracks => {
      const track = this.camera?.mediaStreamTrack;
      if (track) void releaseCameraLock(track);
      return disconnect(track ? false : stopTracks);
    };
    // beforeunload can be cancelled. Leave only when pagehide confirms the departure.
    if (typeof window !== 'undefined') window.addEventListener('pagehide', this.pagehide);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.shown);
    if (this.wsMode) this.wsPhoneRoom = new WsPhoneRoom(() => this.wsViewer);
    this.phone = new DesktopPhoneLink(this.wsPhoneRoom ? this.wsPhoneRoom as unknown as Room : this.room, { ...options, read: options.readPhone, onScan: options.onPhoneScan, changed: () => { if (this.phone.busy) this.abortSpectatorRead(); this.sync(); } });
    this.room.on(RoomEvent.ParticipantConnected, () => { this.options.onPhonePresence?.(); this.visionSent = undefined; });
    const sync = () => this.sync();
    this.room.on(RoomEvent.TrackSubscribed, track => lowPlayoutDelay(track));
    this.resubscribe = new SubscriptionRetry(this.room, (participant, publication) => this.mayWatch(participant, publication));
    for (const event of [RoomEvent.TrackPublished, RoomEvent.TrackSubscribed, RoomEvent.TrackUnsubscribed, RoomEvent.TrackUnpublished, RoomEvent.ParticipantConnected,
      RoomEvent.ParticipantDisconnected, RoomEvent.TrackMuted, RoomEvent.TrackUnmuted,
      RoomEvent.ConnectionQualityChanged, RoomEvent.LocalTrackPublished, RoomEvent.LocalTrackUnpublished,
      RoomEvent.ParticipantMetadataChanged]) this.room.on(event, sync);
    this.room.on(RoomEvent.SignalReconnecting, () => this.patch({ signalLost: true }));
    this.room.on(RoomEvent.SignalConnected, () => this.patch({ signalLost: false }));
    this.room.on(RoomEvent.ConnectionStateChanged, connection => {
      if (connection === ConnectionState.Connected) this.openLink();
      else if (connection === ConnectionState.Disconnected) this.closeLink();
      this.patch({ connection, ...(connection === ConnectionState.Connected ? { signalLost: false } : {}) }); this.sync();
      if (connection === ConnectionState.Connected) setPeerPreviewTransport(this.sendPreview);
      else releasePeerPreviewTransport(this.sendPreview);
      if (connection !== ConnectionState.Connected) { this.fieldTracks.clear(); this.vision.clear(); this.stopVisionTimer(); }
      else if (!this.visionTimer) { this.visionTimer = setInterval(() => void this.sendVision(), PEER_VISION_INTERVAL_MS); void this.sendVision(); }
      if (connection === ConnectionState.Disconnected) {
        this.channel?.close(); this.spectatorReads?.close(); this.spectatorReads = undefined; this.scans.abort();
        void this.voice.stop();
        if (this.snapshot.captureLost) this.patch({ captureLost: false, feeds: [] });
        const camera = this.camera; this.camera = undefined; this.readyTrack = undefined; this.preparing = undefined;
        if (camera) { ++this.epoch; void this.stopCamera(camera).catch(error => this.fail(error)); this.sync(); }
      }
    });
    this.room.on(RoomEvent.DataReceived, (bytes, participant, _kind, topic, _encryption, identity) => {
      if (bytes.byteLength > 8192) return;
      // A spectator has no seat: its only message is a read request, and the answer goes back to that spectator alone.
      if (topic === SPECTATOR_READ_TOPIC) {
        try { void this.spectatorReads?.receive(identity || participant?.identity, JSON.parse(new TextDecoder().decode(bytes))).catch(() => undefined); } catch { /* Invalid data is ignored. */ }
        return;
      }
      // OSS may omit data-only newcomers from remoteParticipants. The sixth argument is
      // SFU-authenticated; bind it to the current HTTP roster, never to message JSON.
      const from = participant ? this.seatOf(participant) : this.options.members.find(member =>
        member.userId !== null && identity === `remote-user-${member.userId}`)?.seat;
      if (from === undefined) return;
      this.receiveData(from, topic, bytes);
    });
    this.room.on(RoomEvent.MediaDevicesChanged, () => void this.refreshDevices().catch(error => this.fail(error)));
  }
  /** One data message from another seated player. `from` is the seat bound to the transport-authenticated sender, never to the message. */
  private receiveData(from: number, topic: string | undefined, bytes: Uint8Array) {
    if (topic === PEER_VISION_TOPIC) { if (from !== this.options.seat) this.vision.receive(from, bytes); return; }
    // A board preview of the sender's own seat. The seat is the sender's, never a field of the packet. Display only.
    if (topic === PEER_PREVIEW_TOPIC) { if (from !== this.options.seat) peerPreviews.receive(bytes, from); return; }
    try {
      const value = JSON.parse(new TextDecoder().decode(bytes));
      if(topic===FIELD_TRACKS_TOPIC){this.fieldTracks.receive(from,value,{keepBacks:true});return;}
      if(topic===FIELD_BACKS_TOPIC){this.fieldTracks.receiveBacks(from,value);return;}
      if(topic===RESCAN_TOPIC){void this.rescan.receive(from,value);return;}
      if(!this.channel)return;
      if (topic === PENDING_TOPIC) this.channel.announce(from, value.requestId, value.feedOwnerSeat);
      else if (topic === RECOGNITION_TOPIC) void this.channel.receive(from, value).catch(error => this.fail(error));
    } catch { /* Invalid data is ignored, never executed or persisted. */ }
  }
  private openLink() {
    if (this.link || this.closed) return;
    this.link = new TableLink({
      slug: this.options.slug,
      // The relay stamps the sender's seat, so the same checks hold as for a viewer's message.
      onData: message => this.receiveWs({ topic: message.topic, fromSeat: message.fromSeat ?? null, fromUserId: message.fromUserId, fromRole: message.fromRole, payload: message.payload }),
      // A player without WebRTC came or went: the reader chip goes again.
      onPeers: () => { this.visionSent = undefined; },
      // The lobby shows small tiles, like its LiveKit layer. The lighter video rate starts one step down.
      floorTier: () => this.lobby ? 2 : this.snapshot.videoRate === 15 ? 1 : 0,
    });
  }
  private closeLink() { this.link?.dispose(); this.link = undefined; }
  /** A copy of a data message for the players without WebRTC: one of them, or all when there is no destination. */
  private linkSend(topic: string, bytes: Uint8Array, destination?: number) {
    const peers = this.link?.peers;
    if (!peers?.size || (destination !== undefined && !peers.has(destination))) return;
    this.link!.send(topic, wrapDataBytes(bytes), destination);
  }
  /** True while table video is up: the LiveKit room, or the WebSocket relay in a verified Discord Activity. */
  private live() { return this.wsMode ? !!this.wsViewer?.connected : this.room.state === ConnectionState.Connected; }
  /**
   * Sends one data message over the relay. `destination` undefined (room wide) or several players go to every other seated player
   * (seat 255); the relay never gives player data to spectators. The own seat is never a destination: there it means the own camera.
   */
  private async wsSend(topic: string, bytes: Uint8Array, destination?: number) {
    const viewer = this.wsViewer;
    if (!viewer?.connected) throw new Error("Table video is not connected");
    if (destination === this.options.seat) return;
    await viewer.sendData(topic, wrapDataBytes(bytes), destination ?? REMOTE_VIDEO_ROOM_SEAT);
  }
  /** A DATA message from the relay. Camera messages go to the phone link; player messages to the same handler as LiveKit's. */
  private receiveWs(message: WsVideoData) {
    if (message.fromRole === "publisher") {
      // The phone link checks the pair id against its pairing roster and acts only on the own seat's camera, as for LiveKit.
      if (message.topic !== PHONE_TOPIC || !message.fromPairId) return;
      const bytes = new TextEncoder().encode(JSON.stringify(message.payload ?? null));
      this.wsPhoneRoom?.emit(RoomEvent.DataReceived, bytes, undefined, undefined, PHONE_TOPIC, undefined, `remote-phone-${message.fromPairId}`);
      return;
    }
    const from = message.fromSeat;
    if (message.fromRole !== "viewer" || from === null || from === this.options.seat) return;
    // Same binding as LiveKit's: the relay-authenticated sender must hold that seat in the current HTTP roster.
    if (!this.options.members.some(member => member.seat === from && member.userId !== null && member.userId === message.fromUserId)) return;
    const bytes = unwrapDataBytes(message.payload);
    if (!bytes || bytes.byteLength > 8192) return;
    this.receiveData(from, message.topic, bytes);
  }
  /** Board previews of my own changes go out to everyone at the table (players and spectators), reliable, one tiny packet each. */
  private sendPreview = (bytes: Uint8Array<ArrayBuffer>) => { if (this.wsViewer) { void this.wsSend(PEER_PREVIEW_TOPIC, bytes).catch(() => undefined); return; } this.linkSend(PEER_PREVIEW_TOPIC, bytes); void this.room.localParticipant.publishData(bytes, { reliable: true, topic: PEER_PREVIEW_TOPIC }).catch(() => undefined); };
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getSnapshot = () => this.snapshot;
  /** Raw camera capture, before any SFU encoding, available at its actual native resolution. */
  get rawLocalTrack() { return this.readyTrack === this.camera?.mediaStreamTrack && this.readyTrack?.readyState === 'live' ? this.readyTrack : undefined; }
  private patch(value: Partial<VideoSnapshot>) {
    if (this.closed) return;
    this.snapshot = { ...this.snapshot, ...value }; for (const listener of this.listeners) listener();
  }
  private seatOf(participant: { identity: string; metadata?: string }) {
    return participantSeat(participant.identity, participant.metadata, this.options.guildId, this.options.slug, this.options.members);
  }
  setMembers(members: VideoMember[]) { this.options.members = members; this.voice.sync(); }
  private sync() {
    if (this.wsMode) { this.syncWs(); return; }
    // LiveKit mutes a camera whose restart failed and keeps the dead track published.
    const dead = this.camera;
    if (dead?.isMuted && dead.mediaStreamTrack.readyState === 'ended' && !this.restarting.get(dead)) { this.loseCamera(dead); return; }
    this.link?.setCamera(this.camera && !this.camera.isMuted ? this.camera.mediaStreamTrack : undefined);
    const feeds: VideoFeed[] = [];
    const local = this.room.localParticipant;
    if (this.camera && this.room.state !== ConnectionState.Disconnected) feeds.push({ seat: this.options.seat, video: this.camera, quality: local.connectionQuality, muted: this.camera.isMuted });
    // My seat stays in the list without a picture: "Camera off", not "Disconnected".
    else if (this.snapshot.captureLost && this.room.state !== ConnectionState.Disconnected) feeds.push({ seat: this.options.seat, quality: local.connectionQuality, muted: false });
    for (const participant of this.room.remoteParticipants.values()) {
      const phoneSeat = this.phone.seat(participant);
      const seat = phoneSeat ?? this.seatOf(participant);
      const camera = participant.getTrackPublication(Track.Source.Camera);
      // Never subscribe to a revoked device, unknown identity, extra camera or unsupported source.
      for (const publication of participant.trackPublications.values()) {
        const allowed = this.mayWatch(participant, publication as RemoteTrackPublication);
        if (this.resubscribe.allows(publication as RemoteTrackPublication, allowed) && publication.isDesired !== allowed) publication.setSubscribed(allowed);
        // Every player asks for the top layer, as a spectator does: freeze, peek and Read all need the full frame. Adaptive stream is off, so a small tile never picks a lower one.
        if (allowed && !this.pinned.has(publication)) { publication.setVideoQuality(this.lobby ? CAMERA_PUBLISH.lobby.receiverLayer : CAMERA_PUBLISH.receiverLayer); if (publication.isSubscribed) this.pinned.add(publication); }
      }
      if (seat === undefined) continue;
      feeds.push({ seat, phone: phoneSeat !== undefined, mode: phoneSeat !== undefined ? this.phone.mode(participant) : undefined, video: camera?.track?.kind === Track.Kind.Video && this.phone.mode(participant) !== "scan" ? camera.videoTrack : undefined,
        audio: phoneSeat === undefined ? this.voice.audio(seat) : undefined,
        quality: participant.connectionQuality, muted: camera?.isMuted ?? false });
    }
    for(const phone of this.phone.dataOnlyFeeds())feeds.push({...phone,phone:true,quality:local.connectionQuality,muted:false});
    this.patch({ feeds: feeds.filter(f => f.phone || !feeds.some(p => p.phone && p.seat === f.seat)) });
    this.fieldTracks.retain(new Set(this.snapshot.feeds.filter(f=>f.video&&!f.muted).map(f=>f.seat)));
  }
  /** The subscription policy: never a revoked device, unknown identity, extra camera, camera in scan mode or unsupported source. */
  private mayWatch(participant: RemoteParticipant, publication: RemoteTrackPublication) {
    const phoneSeat = this.phone.seat(participant);
    if ((phoneSeat ?? this.seatOf(participant)) === undefined) return false;
    return phoneSeat !== undefined
      ? publication === participant.getTrackPublication(Track.Source.Camera) && this.phone.mode(participant) !== "scan"
      : publication.source === Track.Source.Camera;
  }
  /** Relay feeds: one per seat camera whose owner still holds the seat in the HTTP roster. */
  private syncWs() {
    const viewer = this.wsViewer;
    const feeds = viewer?.connected ? viewer.feeds().filter(feed => {
      const owner = viewer.publisher(feed.seat)?.userId;
      return this.options.members.some(member => member.seat === feed.seat && member.userId !== null && (owner === undefined || member.userId === owner));
    }) : [];
    this.patch({ feeds });
    this.fieldTracks.retain(new Set(feeds.filter(f => f.video && !f.muted).map(f => f.seat)));
  }
  /** Relay roster or first picture changed: tell the phone link about cameras that came or went, then show the feeds. */
  private wsRosterChanged() {
    const viewer = this.wsViewer;
    if (!viewer) return;
    const identityOf = (seat: number, pairId: string | undefined) => {
      const id = pairId ?? this.phone.phones.find(p => p.seat === seat && p.paired)?.id;
      return id ? `remote-phone-${id}` : undefined;
    };
    const now = new Map(viewer.publishers().map(p => [p.seat, identityOf(p.seat, p.pairId)] as const));
    // A seat that left, or a new camera on the same seat: the old identity disconnects first.
    for (const [seat, identity] of [...this.wsSeats]) {
      if (now.has(seat) && now.get(seat) === identity) continue;
      this.wsSeats.delete(seat);
      if (identity) this.wsPhoneRoom?.emit(RoomEvent.ParticipantDisconnected, { identity });
    }
    for (const [seat, identity] of now) {
      if (this.wsSeats.has(seat) && this.wsSeats.get(seat) === identity) continue;
      this.wsSeats.set(seat, identity);
      // As LiveKit's ParticipantConnected: the phone roster may need a refresh, the vision chip goes again, and the own camera hears "ready".
      this.options.onPhonePresence?.(); this.visionSent = undefined;
      this.wsPhoneRoom?.emit(RoomEvent.ParticipantConnected, { identity });
    }
    this.sync();
  }
  private wsState(state: WsVideoViewerState, error?: string) {
    if (state === "connected") {
      this.patch({ connection: ConnectionState.Connected, signalLost: false });
      setPeerPreviewTransport(this.sendPreview);
      if (!this.visionTimer) { this.visionTimer = setInterval(() => void this.sendVision(), PEER_VISION_INTERVAL_MS); void this.sendVision(); }
      this.wsPhoneRoom?.emit(RoomEvent.Connected);
      this.sync();
      return;
    }
    // The relay dropped. "connecting": it reconnects by itself with a fresh token, as LiveKit resumes its signal link.
    releasePeerPreviewTransport(this.sendPreview);
    this.fieldTracks.clear(); this.vision.clear(); this.stopVisionTimer();
    if (state === "connecting") { this.patch({ connection: ConnectionState.Reconnecting, signalLost: true }); this.sync(); return; }
    this.closeWs();
    this.patch({ connection: ConnectionState.Disconnected, feeds: [], signalLost: false });
    if (error) this.fail(new Error(error));
  }
  /** Closes the relay viewer and everything that lives with it. Nothing happens on the LiveKit path, where there is no viewer. */
  private closeWs() {
    const viewer = this.wsViewer;
    if (!viewer) return;
    this.wsViewer = undefined;
    viewer.dispose();
    for (const identity of this.wsSeats.values()) if (identity) this.wsPhoneRoom?.emit(RoomEvent.ParticipantDisconnected, { identity });
    this.wsSeats.clear();
    releasePeerPreviewTransport(this.sendPreview);
    this.fieldTracks.clear(); this.vision.clear(); this.stopVisionTimer();
    this.channel?.close(); this.channel = undefined; this.spectatorReads?.close(); this.spectatorReads = undefined; this.scans.abort();
  }
  /** A join that pagehide interrupted ends as Disconnected, so a page restored by Back can join again. */
  private joinEnded(epoch: number) {
    this.starting = false;
    if (!this.closed && epoch !== this.epoch && this.snapshot.connection === ConnectionState.Connecting) this.patch({ connection: ConnectionState.Disconnected, feeds: [] });
  }
  /** Receive-only table video over the relay: the same flow as `connect`, with no LiveKit room and no own camera publish. */
  private async connectWs() {
    if (this.closed || this.starting) return;
    this.starting = true; const epoch = ++this.epoch;
    this.patch({ error: "", connection: ConnectionState.Connecting });
    try {
      this.closeWs();
      let opened = false;
      const viewer: WsVideoViewer = new WsVideoViewer({
        slug: this.options.slug,
        onChanged: () => { if (this.wsViewer === viewer && opened) this.wsRosterChanged(); },
        onData: message => { if (this.wsViewer === viewer) this.receiveWs(message); },
        onState: (state, error) => { if (this.wsViewer === viewer && opened) this.wsState(state, error); },
        onError: error => this.fail(error),
      });
      this.wsViewer = viewer;
      await viewer.connect();
      if (this.closed || epoch !== this.epoch || this.wsViewer !== viewer) { if (this.wsViewer === viewer) this.closeWs(); else viewer.dispose(); return; }
      if (!viewer.connected) throw new Error("Table video is unavailable");
      if (viewer.seat !== this.options.seat) throw new Error("Video membership changed; reload the table");
      opened = true;
      this.openChannels();
      this.patch({ microphone: false });
      this.wsState("connected");
      this.wsRosterChanged();
    } catch (error) {
      this.closeWs();
      if (epoch === this.epoch) { this.patch({ connection: ConnectionState.Disconnected, feeds: [], microphone: false }); this.fail(error); }
    } finally { this.joinEnded(epoch); }
  }
  private async refreshDevices() {
    const devices = await Room.getLocalDevices("videoinput", false);
    this.patch({ devices, cameraId: await this.camera?.getDeviceId() ?? this.snapshot.cameraId });
  }
  /** A webcam was plugged in or removed: list the cameras, and drop a "no webcam" message that no longer holds. */
  camerasChanged(devices: MediaDeviceInfo[]) { this.patch({ devices, ...(devices.length && this.snapshot.error === NO_CAMERA_MESSAGE ? { error: "" } : {}) }); }
  private async stopCamera(camera: LocalVideoTrack | undefined) {
    if (!camera) return;
    // A stale camera (replaced while it was starting) must not wipe the state of the current one.
    if (!this.camera || this.camera === camera) this.cameraGone();
    await releaseCameraLock(camera.mediaStreamTrack);
    camera.stop();
  }
  private prepareCamera(camera: LocalVideoTrack) {
    const track = camera.mediaStreamTrack, epoch = this.epoch;
    if (this.preparing?.track === track) return this.preparing.promise;
    this.readyTrack = undefined; this.sync();
    const promise = (async () => {
      track.contentHint = CAMERA_PUBLISH.contentHint;
      await optimizeRecognitionCapture(track);
      if (this.closed || epoch !== this.epoch || this.camera !== camera || camera.mediaStreamTrack !== track) return;
      if (track.readyState === 'ended') throw new Error('The camera stopped. Try again.');
      this.readyTrack = track; this.sync();
    })().catch(error => {
      if (this.preparing?.promise === promise) this.preparing = undefined;
      throw error;
    });
    this.preparing = { track, promise };
    return promise;
  }
  private receiveJoin?: Promise<void>;
  private pick() { return this.options.cameraPick?.() ?? 0; }
  async connect(deviceId = this.snapshot.cameraId, capture = true) {
    // Start may arrive before the lobby's receive-only join has finished.
    if (capture && this.receiveJoin) {
      const epoch = this.epoch, taken = this.pick();
      await this.receiveJoin;
      if (this.closed || this.epoch !== epoch || this.pick() !== taken || this.camera) return;
    }
    if (this.starting) return;
    const join = this.joinRoom(deviceId, capture);
    if (!capture) this.receiveJoin = join;
    try { await join; }
    finally { if (this.receiveJoin === join) this.receiveJoin = undefined; }
  }
  private async joinRoom(deviceId: string, capture: boolean) {
    // No WebRTC (verified Discord Activity): receive the table over the relay. An own webcam is published by the camera companion there.
    if (this.wsMode) return this.connectWs();
    if (this.closed || this.starting) return;
    this.starting = true; const epoch = ++this.epoch, taken = this.pick();
    this.patch({ error: "", connection: ConnectionState.Connecting, captureLost: false });
    try {
      const previous = this.camera; this.camera = undefined; this.sharedFrom = undefined; this.readyTrack = undefined; this.preparing = undefined; this.cameraGone();
      await this.stopCamera(previous); await this.room.disconnect();
      const response = await fetch(`/api/remote/${encodeURIComponent(this.options.slug)}/livekit${capture ? "" : "?receive=1"}`, { method: "POST", cache: "no-store" });
      // A proxy 503 has no JSON body.
      const credentials = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(credentials.error ?? TABLE_VIDEO_DOWN_MESSAGE);
      if (credentials.seat !== this.options.seat || credentials.room !== `remote-${this.options.slug}`) throw new Error("Video membership changed; reload the table");
      if (this.closed || epoch !== this.epoch) return;
      this.patch({ connection: ConnectionState.Connecting });
      this.resubscribe.resume();
      await this.room.connect(credentials.url, credentials.token, { autoSubscribe: false }).catch(error => { throw new Error(TABLE_VIDEO_DOWN_MESSAGE, { cause: error }); });
      if (this.closed || epoch !== this.epoch) { await this.room.disconnect(); return; }
      if (capture && !await this.startCapture(deviceId, epoch, taken)) {
        if (this.closed || epoch !== this.epoch) { await this.room.disconnect(); return; }
        capture = false; // Only my camera gave way to a phone: go on and receive the table.
      }
      this.openChannels();
      this.patch({ connection: this.room.state, microphone: false, watching: !capture }); this.sync(); if (REMOTE_TABLE_TALK) void this.voice.start(); await this.refreshDevices();
    } catch (error) {
      await this.stopCamera(this.camera); this.camera = undefined; this.readyTrack = undefined; await this.voice.stop(); await this.room.disconnect();
      if (epoch === this.epoch) { this.patch({ connection: ConnectionState.Disconnected, feeds: [], microphone: false }); this.fail(error); }
    } finally { this.joinEnded(epoch); }
  }
  /** Open my webcam and publish it on the connected room. False: a newer step (stop, connect) replaced this one. */
  private async startCapture(deviceId: string, epoch: number, taken = this.pick()) {
    const stale = () => this.closed || epoch !== this.epoch || taken !== this.pick();
    const open = (id: string) => createLocalVideoTrack({ deviceId: id ? { exact: id } : undefined, facingMode: "environment", resolution: FIELD_CAMERA });
    // The picked camera can be unplugged since: then the default camera opens.
    // A phone took the seat while the room connected: no webcam opens, not even for a moment.
    if (taken !== this.pick()) return false;
    let camera: LocalVideoTrack | undefined;
    try {
      camera = await open(deviceId).catch(error => { if (!deviceId || cameraBlocked(error) || taken !== this.pick()) throw error; return open(""); })
        .catch(error => { throw new Error(cameraErrorMessage(error), { cause: error }); });
      if (stale()) { await this.stopCamera(camera); return false; }
      return await this.useCamera(camera, epoch, taken);
    } catch (error) {
      // A webcam that gave way to a phone cannot fail the table: its error does not count.
      if (taken === this.pick()) throw error;
      await this.stopCamera(camera);
      return false;
    }
  }
  /** Takes a new capture as this player's camera and publishes it. False: it was replaced or closed while it started, and is stopped. */
  private async useCamera(camera: LocalVideoTrack, epoch: number, taken = this.pick()): Promise<boolean> {
    const stale = () => this.closed || epoch !== this.epoch || taken !== this.pick();
    this.camera = camera;
    // SDK restarts (unmute, device change, foreground recovery) must release the old UVC controls first.
    // LiveKit's public restartTrack, unmute and foreground recovery all use this
    // protected SDK boundary. Preserve isUnmuting so replacement capture is enabled.
    const sdkCamera = camera as unknown as { restart(constraints?: MediaTrackConstraints, isUnmuting?: boolean): Promise<unknown> };
    const restart = sdkCamera.restart.bind(camera), mute = camera.mute?.bind(camera);
    sdkCamera.restart = async (constraints, isUnmuting) => {
      const epoch = this.epoch;
      const current = () => !this.closed && epoch === this.epoch && this.camera === camera;
      this.restarting.set(camera, (this.restarting.get(camera) ?? 0) + 1);
      try {
        this.readyTrack = undefined; this.preparing = undefined; this.sync();
        await releaseCameraLock(camera.mediaStreamTrack);
        if (!current()) return;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            await restart(constraints, isUnmuting);
            if (!current()) { await this.stopCamera(camera); return; }
            await this.prepareCamera(camera);
            return camera;
          } catch {
            if (!current()) { await this.stopCamera(camera); return; }
          }
        }
        // LiveKit can stop the old track before acquisition fails. Reopen the default
        // camera in that case; skip format optimization and keep this capture on auto.
        await releaseCameraLock(camera.mediaStreamTrack);
        if (!current()) return;
        if (camera.mediaStreamTrack.readyState === 'ended') await restart(FIELD_CAMERA, isUnmuting);
        if (!current()) { await this.stopCamera(camera); return; }
        const track = camera.mediaStreamTrack;
        if (track.readyState === 'ended') throw new Error('The camera is unavailable. Reconnect it and try again.');
        await keepCameraAuto(track);
        if (!current()) { await this.stopCamera(camera); return; }
        this.preparing = undefined; this.readyTrack = track;
        this.patch({ cameraId: await camera.getDeviceId() ?? '' });
        this.fail(new Error('Camera restart failed. Card reading is on with the camera on auto.')); this.sync();
        return camera;
      } catch (error) {
        // No camera could be opened and the old track is gone: the capture is lost, the room is not.
        if (current() && camera.mediaStreamTrack.readyState === 'ended') this.loseCamera(camera);
        throw error;
      } finally { this.restarting.set(camera, this.restarting.get(camera)! - 1); }
    };
    if (mute) camera.mute = async () => {
      if (this.camera === camera) { this.readyTrack = undefined; this.preparing = undefined; this.sync(); }
      await releaseCameraLock(camera.mediaStreamTrack);
      return mute();
    };
    camera.on(TrackEvent.Restarted, () => {
      if (this.camera === camera && !this.restarting.get(camera)) void this.prepareCamera(camera).catch(() => camera.restartTrack().catch(error => this.fail(error)));
    });
    await this.prepareCamera(camera);
    if (stale()) { await this.stopCamera(camera); return false; }
    if (camera.mediaStreamTrack.readyState === 'ended') throw new Error('The camera stopped before it could be shared. Try again.');
    await this.publishCamera(camera);
    if (stale()) { await this.stopCamera(camera); return false; }
    return true;
  }
  /** My webcam is gone while table video stays up: drop the dead track, so the table offers Turn camera on. */
  private loseCamera(camera: LocalVideoTrack) {
    if (this.closed || this.camera !== camera) return;
    this.camera = undefined; this.readyTrack = undefined; this.preparing = undefined; this.cameraGone();
    this.patch({ captureLost: true, error: CAMERA_UNPLUGGED_MESSAGE });
    this.sync();
    void this.serial(async () => {
      await releaseCameraLock(camera.mediaStreamTrack);
      await this.room.localParticipant.unpublishTrack(camera);
      camera.stop();
    }).catch(() => undefined);
  }
  /** Turn my webcam on again after it was lost, inside the connected room: the other feeds stay. A failure keeps the room, so the player can try again. */
  async restartCamera(deviceId = this.snapshot.cameraId) {
    if (this.closed || this.starting) return;
    if (this.room.state !== ConnectionState.Connected) return this.connect(deviceId);
    this.starting = true; const epoch = ++this.epoch;
    this.patch({ error: "" });
    try {
      // A capture that was lost again while it started leaves no camera and keeps the lost state.
      if (!await this.startCapture(deviceId, epoch) || !this.camera) return;
      this.patch({ captureLost: false }); this.sync(); await this.refreshDevices();
    } catch (error) {
      const camera = this.camera; this.camera = undefined; this.readyTrack = undefined; this.preparing = undefined;
      if (camera) { await this.stopCamera(camera); await this.room.localParticipant.unpublishTrack(camera).catch(() => undefined); }
      if (epoch === this.epoch) { this.fail(error); this.sync(); }
    } finally { this.starting = false; }
  }
  /**
   * Publishes a copy of the lobby preview's track, so the table sees this camera before the start and keeps it after: the copy
   * outlives the preview and the browser opens no second camera. Only while connected. null: stop showing it.
   */
  shareCamera(source: MediaStreamTrack | null): Promise<void> {
    if (this.wsMode) return Promise.resolve();
    if (!source) {
      // Revoke the clone before any pending SDK publish or unpublish can delay Stop.
      ++this.shareGeneration;
      if (this.sharedFrom) { this.camera?.mediaStreamTrack.stop(); this.link?.setCamera(undefined); }
    }
    const generation = this.shareGeneration;
    const run = this.sharing.then(() => source ? this.publishShared(source, generation) : this.unshare());
    return (this.sharing = run.catch(error => this.fail(error))) as Promise<void>;
  }
  private async publishShared(source: MediaStreamTrack, generation: number) {
    if (generation !== this.shareGeneration) return;
    if (this.closed || this.room.state !== ConnectionState.Connected || source.readyState !== "live") return;
    if (this.camera && this.sharedFrom === source) return;
    if (this.camera) await this.suspendCamera();
    if (generation !== this.shareGeneration || this.closed) return;
    const deviceId = source.getSettings().deviceId;
    // Not "user provided": the SDK may then restart or replace it like a capture of its own.
    const camera = new LocalVideoTrack(source.clone(), { ...FIELD_CAMERA_CONSTRAINTS, deviceId: deviceId ? { exact: deviceId } : undefined }, false);
    this.sharedFrom = source;
    try {
      if (!await this.useCamera(camera, this.epoch)) return;
      this.patch({ watching: false, cameraId: deviceId ?? "" }); this.sync();
    } catch (error) {
      if (this.camera === camera) { this.camera = undefined; this.readyTrack = undefined; this.preparing = undefined; }
      await this.stopCamera(camera);
      this.sync();
      throw error;
    }
  }
  private async unshare() {
    if (!this.sharedFrom) return;
    this.sharedFrom = undefined;
    await this.suspendCamera();
    this.patch({ watching: true });
  }
  /** Before the start the table sends and asks for a small picture; at the start the same publication goes to full size. */
  setLobby(lobby: boolean) {
    if (lobby === this.lobby) return;
    this.lobby = lobby;
    this.pinned = new WeakSet();
    this.sync();
    const camera = this.camera;
    if (camera) void this.serial(async () => { if (!this.closed && this.camera === camera && this.codec) await this.applyRate(camera); });
  }
  private sendRate(): VideoRate { return this.lobby ? CAMERA_PUBLISH.lobby.rate : this.snapshot.videoRate; }
  /** The read channels of a connected table: recognition between seats and spectator reads. The LiveKit room and the relay both use it. */
  private openChannels() {
    this.scans = new AbortController();
    /** What this client's reader says about a click on its own feed: for a seated player's request and for a spectator's. */
    const answer = async (request: RecognitionRequest): Promise<RecognitionAnswer> => {
      this.abortSpectatorRead(); // The owner's read never waits behind a spectator's.
      const cached=!request.force?this.trackedAt(this.options.seat,request.x,request.y):undefined;
      if(cached)return {candidates:[{cardId:cached.cardId,name:cached.name??`Card ${cached.cardId}`,score:0}],tier:'sure',faceDown:false,covered:false};
      if (this.phone.forSeat(this.options.seat)) {
        const result = await this.phone.read(request.x, request.y, this.scans.signal);
        if (result.reader !== "vision") return NO_ANSWER;
        return { candidates: result.guesses.map(g => ({ ...g, score: Math.max(0, Math.min(1, g.score ?? 0)) })), tier: result.tier ?? "low match", faceDown: !!result.faceDown, covered: !!result.covered };
      }
      if (!this.rawLocalTrack || !this.options.recognize) return NO_ANSWER; // Attach @yugidraft/vision here via options.recognize.
      return this.options.recognize({ track: this.rawLocalTrack, request, signal: this.scans.signal });
    };
    /**
     * A spectator's read: only the published top camera, the same pixels spectators already receive. It never starts the
     * phone (a phone read or scan can see a hand or deck card the video never showed), and it never runs while the owner has any read.
     */
    const spectatorAnswer = async (request: RecognitionRequest): Promise<RecognitionAnswer> => {
      if (this.phone.forSeat(this.options.seat) || this.phone.busy) return NO_ANSWER;
      const cached = this.trackedAt(this.options.seat, request.x, request.y);
      if (cached) return { candidates: [{ cardId: cached.cardId, name: cached.name ?? `Card ${cached.cardId}`, score: 0 }], tier: 'sure', faceDown: false, covered: false };
      const track = this.rawLocalTrack;
      if (!track || !this.options.recognize) return NO_ANSWER;
      const limit = new AbortController(), timer = setTimeout(() => limit.abort(), 6_000);
      this.spectatorLimit = limit;
      try { return await this.options.recognize({ track, request, spectator: true, signal: AbortSignal.any([this.scans.signal, limit.signal]) }); }
      catch (error) { if (limit.signal.aborted) return NO_ANSWER; throw error; }
      finally { clearTimeout(timer); if (this.spectatorLimit === limit) this.spectatorLimit = undefined; }
    };
    this.channel = new RecognitionChannel(this.options.seat, async (message, destination, announcement) => {
      const member = this.options.members.find(p => p.seat === destination && p.userId !== null);
      const identity = member ? `remote-user-${member.userId}` : undefined;
      if (destination !== undefined && !identity) throw new Error("The feed owner is disconnected");
      const data = announcement ? { requestId: message.requestId, feedOwnerSeat: "feedOwnerSeat" in message ? message.feedOwnerSeat : undefined } : message;
      const bytes = new TextEncoder().encode(JSON.stringify(data));
      if (bytes.byteLength > 8192) throw new Error("Recognition message is too large");
      // Never to the whole room: hidden spectators are in it, and a read answer is for the players only.
      const seated = this.options.members.flatMap(p => p.userId !== null && p.seat !== this.options.seat ? [`remote-user-${p.userId}`] : []);
      if (!identity && !seated.length) return;
      // The relay never gives player data to spectators: seat 255 is every other seated player.
      if (this.wsViewer) { await this.wsSend(announcement ? PENDING_TOPIC : RECOGNITION_TOPIC, bytes, identity ? destination : undefined); return; }
      this.linkSend(announcement ? PENDING_TOPIC : RECOGNITION_TOPIC, bytes, identity ? destination : undefined);
      if (identity && this.link?.peers.has(destination!)) return;
      await this.room.localParticipant.publishData(bytes, { reliable: true, topic: announcement ? PENDING_TOPIC : RECOGNITION_TOPIC,
        destinationIdentities: identity ? [identity] : seated });
    }, answer, (message, fromSeat) => this.patch({ result: { fromSeat, message } }), Date.now,
      owner => this.phone.forSeat(owner) ? 60_000 : 10_000);
    this.spectatorReads = new SpectatorReadResponder(this.options.seat, async (result, identity) => {
      // Spectators cannot send over the relay, so no spectator read reaches a relay table.
      if (this.wsViewer || this.room.state !== ConnectionState.Connected) return;
      const bytes = new TextEncoder().encode(JSON.stringify(result));
      if (bytes.byteLength > 8192) return;
      // To the one spectator who asked. Never the room.
      await this.room.localParticipant.publishData(bytes, { reliable: true, topic: SPECTATOR_READ_TOPIC, destinationIdentities: [identity] });
    }, spectatorAnswer, () => this.phone.busy || !!this.options.ownerBusy?.());
  }
  private spectatorLimit?: AbortController;
  /** Stops a spectator's read in progress: the owner's reads, queue jobs and phone actions come first. */
  private abortSpectatorRead() { this.spectatorLimit?.abort(); this.spectatorLimit = undefined; }
  /** Publish steps (first publish, rate change, republish) run one after the other, so none uses a sender another one is replacing. */
  private publishing: Promise<unknown> = Promise.resolve();
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.publishing.then(work, work);
    this.publishing = run.catch(() => undefined);
    return run;
  }
  /** Publish with the profile (VP8 fallback in `publishCamera`), then watch that the encoder makes frames and whether the CPU limits it. */
  private publishCamera(camera: LocalVideoTrack) {
    const here = () => this.closed || this.camera !== camera;
    return this.serial(async () => {
      if (here()) return;
      this.cameraGone();
      const used = this.sendRate();
      const codec = await publishCamera(this.room.localParticipant, camera, () => this.closed, undefined, used);
      if (here()) return;
      this.codec = codec; this.sentRate = used;
      // Send at most 720p although the capture is 1080p (the card reader reads the capture, not the sent stream).
      await capSendResolution(camera).catch(() => undefined);
      // One event is one monitor sample; the offer needs the limit to hold (see watchCpuLimit).
      camera.on(TrackEvent.CpuConstrained, () => {
        if (here() || this.stopCpuWatch) return;
        this.stopCpuWatch = watchCpuLimit(camera, () => { if (!here()) this.patch({ cpuConstrained: true }); }, () => { this.stopCpuWatch = undefined; });
      });
      // The player may have changed the rate while the publish ran: read it again now.
      if (this.sendRate() !== used) await this.applyRate(camera);
      else this.watchEncoder(camera);
    });
  }
  private codec = "";
  /** The rate the published camera is set to. */
  private sentRate: VideoRate | undefined;
  /** The rate the last republish read: it is what that publish used. */
  private rateRead: VideoRate | undefined;
  private watchEncoder(camera: LocalVideoTrack) {
    const participant = this.room.localParticipant, here = () => this.closed || this.camera !== camera;
    // Smooth video under load: slows card vision while the encoder is CPU limited and resets the encoder in place if the limit stays. Never republishes.
    this.stopHealthWatch?.();
    // Not in the lobby: dynacast stops layers there, which is not an encoder under load.
    this.stopHealthWatch = this.lobby ? undefined : watchSendHealth(camera, { gone: here, rate: () => this.sendRate(), run: work => this.serial(work), readerGeneration: recognitionGeneration });
    this.stopEncoderWatch = watchEncoder(participant, camera, this.codec, {
      closed: here, connected: () => this.room.state === ConnectionState.Connected,
      rate: () => (this.rateRead = this.sendRate()),
      run: work => this.serial(work),
      republished: () => {
        this.codec = CAMERA_PUBLISH.fallbackCodec; this.sentRate = this.rateRead;
        if (this.snapshot.sendFailed || this.snapshot.error) this.patch({ sendFailed: false, error: "" });
        this.sync();
      },
      // Both tries failed: the state is shown (health, message, Retry video). The capture is kept alive for card reading.
      failed: () => this.sendFailed(),
    });
  }
  private sendFailed() {
    this.patch({ sendFailed: true });
    this.fail(new Error('Opponents cannot see your camera. Use Retry video, or turn the camera off and on.'));
  }
  /** Retry the publish after it failed. Same steps as the encoder check; the capture is not touched unless the browser ended it. */
  retryVideo() {
    const camera = this.camera;
    if (!camera || this.closed) return Promise.resolve();
    return this.serial(async () => {
      // A second click waits in the queue; by then the first retry may have worked, and good video must stay.
      if (this.closed || this.camera !== camera || !this.snapshot.sendFailed) return;
      this.patch({ error: "" });
      const rate = this.sendRate();
      try {
        await republishAsFallback(this.room.localParticipant, camera, () => this.closed || this.camera !== camera, rate);
        if (this.closed || this.camera !== camera) return;
        this.codec = CAMERA_PUBLISH.fallbackCodec; this.sentRate = rate; this.patch({ sendFailed: false, error: "" });
        this.sync();
      } catch { if (!this.closed && this.camera === camera) this.sendFailed(); }
    });
  }
  /** The player's choice of frames per second. Saved; applied to the running camera without a reconnect or a stop of the capture. */
  async setVideoRate(rate: VideoRate) {
    saveVideoRate(rate);
    if (rate === this.snapshot.videoRate) return;
    this.patch({ videoRate: rate });
    const camera = this.camera;
    if (!camera) return;
    await this.serial(async () => {
      // After a publish in flight: `codec` is set by then, and the rate is read again.
      if (this.closed || this.camera !== camera || !this.codec || this.sentRate === this.sendRate()) return;
      await this.applyRate(camera);
    });
  }
  /** Inside `serial`. */
  private async applyRate(camera: LocalVideoTrack) {
    // The watches belong to the old rate: the CPU flag starts again and the encoder check waits for the change.
    this.endWatches();
    const rate = this.sendRate();
    try {
      const how = await applyCameraRate(this.room.localParticipant, camera, this.codec, rate, () => this.closed || this.camera !== camera);
      this.sentRate = rate;
      if (how === "republished" && this.snapshot.sendFailed) this.patch({ sendFailed: false, error: "" });
    } catch { if (!this.closed && this.camera === camera) this.sendFailed(); }
    if (!this.closed && this.camera === camera) { this.watchEncoder(camera); this.sync(); }
  }
  /** Look at the encoder now. Clears the CPU flag when the limit is gone, so an old spike never raises the offer. */
  async cpuStillLimited(): Promise<boolean> {
    const camera = this.camera;
    if (!camera || this.closed) return false;
    let limited = false;
    try { limited = await cpuLimited(camera); } catch { limited = false; }
    if (!limited && this.snapshot.cpuConstrained) this.patch({ cpuConstrained: false });
    return limited;
  }
  private stopEncoderWatch?: () => void;
  private stopCpuWatch?: () => void;
  private stopHealthWatch?: () => void;
  private pinned = new WeakSet<object>();
  /** The watches belong to one camera: end them, and clear the CPU flag, when a camera starts or stops. */
  private endWatches() {
    this.stopEncoderWatch?.(); this.stopEncoderWatch = undefined;
    this.stopCpuWatch?.(); this.stopCpuWatch = undefined;
    this.stopHealthWatch?.(); this.stopHealthWatch = undefined;
    if (this.snapshot.cpuConstrained) this.patch({ cpuConstrained: false });
  }
  /** A camera starts or stops: the watches end, and nothing of the old publish stays (codec, failed state). */
  private cameraGone() {
    this.endWatches(); this.codec = ""; this.sentRate = undefined;
    if (this.snapshot.sendFailed) this.patch({ sendFailed: false });
  }
  /** This player's reader state, from the card reader and the Auto-detect setting. Null when there is no camera to speak for. */
  setVision(report: Pick<PeerVision, "backend" | "ms" | "detect"> | null) {
    const before = this.visionReport;
    this.visionReport = report ?? undefined;
    // Only stores the report: the interval sends it. A new reader backend or Auto-detect mode goes out at once, a read time does not.
    if (report && (!before || before.backend !== report.backend || before.detect !== report.detect)) void this.sendVision();
  }
  private stopVisionTimer() { clearInterval(this.visionTimer); this.visionTimer = undefined; }
  /** Frames per second and size of the top layer this computer sends. Nothing when the camera is a phone or the encoder has no stats yet. */
  private async sentVideo(): Promise<Pick<PeerVision, "fps" | "width" | "height">> {
    const camera = this.camera;
    if (!camera || this.phone.forSeat(this.options.seat)) return {};
    const senders = [camera.sender, ...[...camera.simulcastCodecs.values()].map(codec => codec.sender)];
    const top = (await cameraTraffic("sent", this.options.seat, senders)).sort((a, b) => b.width - a.width)[0];
    return top && top.fps > 0 && top.width > 0 ? { fps: Math.round(top.fps), width: top.width, height: top.height } : {};
  }
  /** At most one stats read and one message per 3 s, and only when a value moved meaningfully (or every 5 s, for a player who joined later). */
  private async sendVision() {
    const report = this.visionReport;
    if (!report || this.closed || this.visionBusy || !this.live() || Date.now() - this.visionTried < PEER_VISION_INTERVAL_MS - 200) return;
    this.visionBusy = true; this.visionTried = Date.now();
    try {
      const next: PeerVision = { backend: report.backend, detect: report.detect, ...(report.ms === undefined ? {} : { ms: roundMs(report.ms) }), ...await this.sentVideo().catch(() => ({})) };
      const now = Date.now();
      if (!peerVisionChanged(this.visionSent, next) && now - this.visionAt < PEER_VISION_REFRESH_MS) return;
      if (this.closed || !this.live()) return;
      // Room wide: spectators see it too. It is the same public summary the player sees on their own feed. (The relay gives it to players only.)
      if (this.wsViewer) await this.wsSend(PEER_VISION_TOPIC, encodePeerVision(next));
      else {
        this.linkSend(PEER_VISION_TOPIC, encodePeerVision(next));
        await this.room.localParticipant.publishData(encodePeerVision(next), { reliable: true, topic: PEER_VISION_TOPIC });
      }
      this.visionSent = next; this.visionAt = now;
    } catch { /* A chip is not worth an error: the next tick tries again. */ }
    finally { this.visionBusy = false; }
  }
  /** Raw WebRTC counters of every camera this device sends or receives, for the owner Debug panel. Never throws. */
  async trafficStats(): Promise<CameraTraffic[]> {
    if (this.room.state !== ConnectionState.Connected) return [];
    const senders = this.camera ? [this.camera.sender, ...[...this.camera.simulcastCodecs.values()].map(codec => codec.sender)] : [];
    const out = await cameraTraffic("sent", this.options.seat, senders);
    for (const feed of this.snapshot.feeds) {
      const track = feed.video as { receiver?: RTCRtpReceiver } | undefined;
      if (feed.seat === this.options.seat || !track?.receiver) continue;
      out.push(...await cameraTraffic("received", feed.seat, [track.receiver]));
    }
    return out;
  }
  async suspendCamera() {
    const camera = this.camera; this.camera = undefined; this.readyTrack = undefined; this.cameraGone();
    // Off for the players without WebRTC at once: the relay copy reads a clone, so it does not wait for the unpublish.
    this.link?.setCamera(undefined);
    if (this.snapshot.captureLost) this.patch({ captureLost: false });
    try {
      if (camera) {
        await releaseCameraLock(camera.mediaStreamTrack);
        await this.room.localParticipant.unpublishTrack(camera);
      }
    } finally {
      camera?.stop();
      // Still at the table, without a camera: the table offers Turn camera on again (for example after a camera page left).
      if (camera && !this.closed) this.patch({ watching: true });
      this.sync();
    }
  }
  async selectCamera(deviceId: string) {
    const camera = this.camera; const epoch = this.epoch;
    if (!camera) { this.patch({ cameraId: deviceId }); if (this.snapshot.captureLost) await this.restartCamera(deviceId); return; }
    await camera.restartTrack({ deviceId: deviceId ? { exact: deviceId } : undefined, resolution: FIELD_CAMERA });
    if (this.closed || epoch !== this.epoch || camera !== this.camera) { await this.stopCamera(camera); return; }
    this.patch({ cameraId: await camera.getDeviceId() ?? deviceId }); this.sync();
  }
  async setMicrophone(enabled: boolean) {
    // Table talk is LiveKit audio: there is none without WebRTC.
    if (!REMOTE_TABLE_TALK || this.wsMode) return;
    await this.voice.setMicrophone(enabled);
    if (this.closed) { await this.voice.stop(); return; }
    this.patch({ microphone: enabled });
  }
  trackedAt(seat:number,x:number,y:number) {return this.live()?this.fieldTracks.hit(seat,x,y):undefined;}
  trackedCalibration(seat:number){return this.live()?this.fieldTracks.calibration(seat):undefined;}
  trackedTap(seat:number){return this.live()&&this.fieldTracks.tap(seat);}
  trackedCards(seat:number){return this.live()?this.fieldTracks.snapshot(seat):[];}
  subscribeFieldTracks=(listener:()=>void)=>this.fieldTracks.subscribe(listener);
  trackedBacks(seat:number){return this.live()?this.fieldTracks.backs(seat):emptyBacks;}
  async publishFieldTracks(message:RemoteFieldTracks) {
    if(!this.live())return;
    this.fieldTracks.receive(this.options.seat,message);
    // Room wide means spectators too, so Set card outlines never go in this message.
    const {backs,...open}=message;
    let bytes=new TextEncoder().encode(JSON.stringify(open));
    // Long names are already in the public twin state; retain every quad within
    // the same small packet budget used by recognition messages.
    if(bytes.byteLength>8192)bytes=new TextEncoder().encode(JSON.stringify({...open,cards:open.cards.map(({name:_,...card})=>card)}));
    if(bytes.byteLength>8192)throw new Error('Field snapshot is too large');
    // Over the relay both messages go to the other seated players only (seat 255): it never gives player data to spectators.
    if(this.wsViewer)await this.wsSend(FIELD_TRACKS_TOPIC,bytes);
    else{this.linkSend(FIELD_TRACKS_TOPIC,bytes);await this.room.localParticipant.publishData(bytes,{reliable:true,topic:FIELD_TRACKS_TOPIC});}
    // The field watcher sends again each second, so a player who joins or reloads has the outlines within a second. An empty list clears them.
    const seated=this.options.members.flatMap(p=>p.userId!==null&&p.seat!==this.options.seat?[`remote-user-${p.userId}`]:[]);
    if(!seated.length||(!backs?.length&&!this.backsSent))return;
    this.backsSent=!!backs?.length;
    const backsBytes=new TextEncoder().encode(JSON.stringify({type:'field.tracks',cards:[],backs:backs??[]}));
    if(this.wsViewer){await this.wsSend(FIELD_BACKS_TOPIC,backsBytes);return;}
    this.linkSend(FIELD_BACKS_TOPIC,backsBytes);
    await this.room.localParticipant.publishData(backsBytes,{reliable:true,topic:FIELD_BACKS_TOPIC,destinationIdentities:seated});
  }
  /** Asks another seat's client to run its own Scan field. Resolves with its answer, or `limited` / `unavailable`. */
  requestRescan(seat: number): Promise<RescanResult> { return this.live() ? this.rescan.request(seat) : Promise.resolve("unavailable"); }
  requestRecognition(seat: number, x = 0.5, y = 0.5, force=false) {
    if (!this.channel || !this.live()) return Promise.reject(new Error("Connect table video first"));
    return this.channel.request(seat, x, y,undefined,force);
  }
  startAudio() { return this.voice.startAudio(); }
  fail(error: unknown) { this.patch({ error: error instanceof Error ? error.message : "Video failed" }); }
  async stop() {
    this.resubscribe.stop();
    this.phone.reset();
    this.fieldTracks.clear();
    ++this.epoch; this.channel?.close(); this.channel = undefined; this.scans.abort();
    this.closeWs(); this.closeLink();
    await this.stopCamera(this.camera); this.camera = undefined; this.readyTrack = undefined; await this.voice.stop(); await this.room.disconnect();
    this.patch({ connection: ConnectionState.Disconnected, feeds: [], microphone: false, result: undefined, captureLost: false });
  }
  dispose() { this.resubscribe.stop(); if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.shown); releasePeerPreviewTransport(this.sendPreview); this.rescan.close(); if (typeof window !== 'undefined') window.removeEventListener('pagehide', this.pagehide); this.stopVisionTimer(); this.vision.clear(); this.phone.dispose(); this.closed = true; this.listeners.clear(); void this.stop(); }
}
