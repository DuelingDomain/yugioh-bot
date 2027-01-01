import { ConnectionState, DisconnectReason, Room, RoomEvent, Track, VideoQuality, type RemoteParticipant, type RemoteTrackPublication, type RemoteVideoTrack } from "livekit-client";
import { remoteDataMessageSchema } from "@yugidraft/shared/remote";
import { NO_ANSWER, SPECTATOR_READ_GAP_MS, SPECTATOR_READ_TOPIC, participantSeat, type RecognitionAnswer, type VideoMember } from "./video-protocol";
import { FIELD_TRACKS_TOPIC, FieldTrackCache } from "./field-track-cache";
import { CAMERA_PUBLISH, lowPlayoutDelay } from "./video-profile";
import { PEER_VISION_TOPIC, PeerVisionCache } from "./peer-vision";
import { PEER_PREVIEW_TOPIC, peerPreviews } from "./peer-preview";
import { WsVideoViewer, isWebRtcAvailable, type WsVideoViewerState } from "./ws-video-viewer";
import { SubscriptionRetry } from "./subscription-retry";
import { hasStoppedWatching, spectate, stopWatching, watchAgain } from "./spectator-slot";

export type SpectatorVideoSnapshot = { connection: ConnectionState; feeds: { seat: number; video: RemoteVideoTrack }[]; error: string; /** Seats that send over the relay only, in a form that this browser cannot decode. */ undecodable?: number[]; /** Another tab of this person holds the video: only a click takes it back, else the two tabs would remove each other for ever. */ needsClick?: boolean };
/** A spectator asks for the same top simulcast layer as a seated player (`CAMERA_PUBLISH.receiverLayer`). LiveKit alone falls back to a lower layer when the network cannot carry it. Adaptive stream stays off so a small tile does not pick a lower layer. */
const spectatorLayer = () => CAMERA_PUBLISH.receiverLayer;
/** The server's "you may not watch": signed out, private, no table, or the spectator cap. Only a slow new try follows. */
const REFUSED = new Set([401, 403, 404, 409]);
const REFUSED_RETRY_MS = 60_000;
/** On the website the relay opens after a seat had no LiveKit picture for this long, and closes after every seat had one for this long. */
const RELAY_OPEN_MS = 3000;
const RELAY_CLOSE_MS = 10_000;
/** A LiveKit track is a picture only while it decodes frames: none for this long and it is not one. */
const LIVEKIT_STALL_MS = 3000;
const FRAME_CHECK_MS = 500;
export const UNDECODABLE_VIDEO = "This browser cannot decode table video.";
/** The two transports. Each one fails and comes back alone. */
type Lane = "room" | "relay";

/** Frames that a LiveKit track has decoded so far. Undefined: not known yet. A track that cannot say counts as always decoding. */
async function decodedFrames(track: RemoteVideoTrack): Promise<number | undefined> {
  if (!track.getRTCStatsReport) return Date.now();
  const report = await track.getRTCStatsReport().catch(() => undefined);
  let count: number | undefined;
  report?.forEach((entry: { type?: string; kind?: string; framesDecoded?: number }) => {
    if (entry.type === "inbound-rtp" && entry.kind === "video") count = entry.framesDecoded ?? Date.now();
  });
  return count;
}

/** A server-minted phone identity. A spectator has no phone roster, and the server removes a revoked phone from the room. */
function phoneSeat(identity: string, metadata: string | undefined, guildId: string, slug: string, members: VideoMember[]): number | undefined {
  try {
    const p = JSON.parse(metadata ?? "");
    if (p.role === "field-phone" && p.tableId === slug && p.guildId === guildId && identity === `remote-phone-${p.pairId}` && members.some(m => m.seat === p.seat && m.userId === p.userId && m.userId !== null)) return p.seat as number;
  } catch { /* Untrusted metadata never identifies a seat. */ }
}

/**
 * Receive only: cameras and the public field outlines. It holds no local track, no card reader and no microphone subscription. Its token
 * cannot publish a track. It may send data, and sends only one thing: a read request to the owner of a feed, which the owner answers to
 * this spectator alone (`requestRead`). Where the owner cannot answer, the page reads the shown picture itself (`useSpectatorRead`).
 *
 * A desktop camera app sends to LiveKit only while it sees someone in the room who can watch, and a spectator is hidden from it. So a seat
 * without a LiveKit picture is also taken from the `/remote-video` relay, which the app always feeds. One feed per seat, LiveKit first.
 * A LiveKit picture means decoded frames (`checkFrames`), so a track that is subscribed but stalled gives way to the relay.
 *
 * Video ends with the spectator slot, which only requests keep (a suspended or throttled page can miss them). So a lost link renews the
 * slot first and then connects with a new token (`recover`). The server decides: a person who may not watch stays out.
 */
export class SpectatorVideo {
  private room = new Room({ adaptiveStream: false, dynacast: false, disconnectOnPageLeave: true });
  private resubscribe: SubscriptionRetry;
  readonly tracks = new FieldTrackCache();
  /** Each player's reader speed and video rate, for the chip on their feed. */
  readonly vision = new PeerVisionCache();
  private listeners = new Set<() => void>();
  private snapshot: SpectatorVideoSnapshot = { connection: ConnectionState.Disconnected, feeds: [], error: "" };
  private closed = false;
  private layer: VideoQuality = spectatorLayer();
  private lanes: Record<Lane, { attempts: number; timer?: ReturnType<typeof setTimeout>; error: string }> = { room: { attempts: 0, error: "" }, relay: { attempts: 0, error: "" } };
  /** One slot renewal for both transports. */
  private renewal?: Promise<unknown>;
  private joining = false;
  /** The relay was opened and not closed again. */
  private relayOn = false;
  /** The relay link was revoked and a new one is on the way. */
  private relayLost = false;
  private needsClick = false;
  /** The page is being left (the slot was just freed): no renewal until it is shown again. */
  private away = false;
  /** What each subscribed LiveKit track has decoded: `at` is when the count last grew; `flowing` is unset until the first frame. */
  private frames = new WeakMap<object, { count: number; at: number; flowing?: boolean }>();
  private frameCheck?: ReturnType<typeof setInterval>;
  private checking = false;
  private visibleSince = 0;
  /** Seats with a LiveKit picture, and seats shown from the relay. */
  private live = new Set<number>();
  private relayed = new Set<number>();
  /** What the website last decided about the relay, and the timer that acts on it. */
  private relayPlanned = false;
  private relayPlan?: ReturnType<typeof setTimeout>;
  private undecodable = false;
  private reads = new Map<string, { owner: number; resolve: (answer: RecognitionAnswer) => void; timer: ReturnType<typeof setTimeout> }>();
  private lastRead = -Infinity;
  /**
   * Verified Discord Activities set `RTCPeerConnection = null`: every camera then comes over the WebSocket relay. Decided once, in the
   * browser; false wherever WebRTC exists. The relay gives spectators video only: no field outlines, reader chips or reads by the owner.
   */
  private readonly wsMode = typeof window !== "undefined" && !isWebRtcAvailable();
  private wsViewer?: WsVideoViewer;
  constructor(private options: { slug: string; guildId: string; members: VideoMember[]; /** False: LiveKit alone (the connection check of the diagnostics page). */ relayBackup?: boolean }) {
    watchAgain(options.slug);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.shown);
      window.addEventListener("pageshow", this.shown);
      window.addEventListener("pagehide", this.leaving);
    }
    const sync = () => this.sync();
    if (!this.wsMode) this.frameCheck = setInterval(() => void this.checkFrames(), FRAME_CHECK_MS);
    this.room.on(RoomEvent.TrackSubscribed, track => lowPlayoutDelay(track));
    this.resubscribe = new SubscriptionRetry(this.room, (participant, publication) => this.mayWatch(participant, publication));
    for (const event of [RoomEvent.TrackPublished, RoomEvent.TrackSubscribed, RoomEvent.TrackUnsubscribed, RoomEvent.TrackUnpublished, RoomEvent.TrackMuted, RoomEvent.TrackUnmuted, RoomEvent.ParticipantConnected, RoomEvent.ParticipantDisconnected, RoomEvent.ParticipantMetadataChanged, RoomEvent.ConnectionStateChanged]) this.room.on(event, sync);
    this.room.on(RoomEvent.Disconnected, reason => {
      if (this.closed) return;
      if (reason === DisconnectReason.DUPLICATE_IDENTITY) { this.needsClick = true; this.closeRelay(); }
      else this.later("room");
    });
    this.room.on(RoomEvent.DataReceived, (bytes, participant, _kind, topic, _encryption, identity) => {
      if (topic === SPECTATOR_READ_TOPIC) { this.receiveRead(bytes, participant, identity); return; }
      if ((topic !== FIELD_TRACKS_TOPIC && topic !== PEER_VISION_TOPIC && topic !== PEER_PREVIEW_TOPIC) || bytes.byteLength > 8192 || !participant) return;
      const seat = this.seatOf(participant);
      if (seat === undefined) return;
      if (topic === PEER_VISION_TOPIC) { this.vision.receive(seat, bytes); return; }
      // A board preview from the owner of that seat (the seat is the sender's, not the packet's). Display only.
      if (topic === PEER_PREVIEW_TOPIC) { peerPreviews.receive(bytes, seat); return; }
      try { this.tracks.receive(seat, JSON.parse(new TextDecoder().decode(bytes))); } catch { /* Invalid data is ignored. */ }
    });
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  getSnapshot = () => this.snapshot;
  /** The layer this browser asks for: the check that a spectator asks for the same layer as a player. */
  get layerName() { return this.layer === VideoQuality.HIGH ? "high" : this.layer === VideoQuality.LOW ? "low" : "medium"; }
  private seatOf(participant: { identity: string; metadata?: string }) {
    const { guildId, slug, members } = this.options;
    return phoneSeat(participant.identity, participant.metadata, guildId, slug, members) ?? participantSeat(participant.identity, participant.metadata, guildId, slug, members);
  }
  /** The sender must be the SFU-bound identity of the seat that owns the feed asked. */
  private receiveRead(bytes: Uint8Array, participant: { identity: string; metadata?: string } | undefined, identity: string | undefined) {
    if (bytes.byteLength > 8192) return;
    try {
      const parsed = remoteDataMessageSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
      if (!parsed.success || parsed.data.type !== "recognition.result") return;
      const pending = this.reads.get(parsed.data.requestId); if (!pending) return;
      const from = participant ? this.seatOf(participant) : this.options.members.find(m => m.userId !== null && identity === `remote-user-${m.userId}`)?.seat;
      if (from !== pending.owner) return;
      clearTimeout(pending.timer); this.reads.delete(parsed.data.requestId);
      const { candidates, tier, faceDown, covered } = parsed.data;
      pending.resolve({ candidates, tier, faceDown, covered });
    } catch { /* Invalid data is ignored. */ }
  }
  /**
   * Asks the player who owns a feed to read the card at a point of the frame (0..1). Same reader and same answer as a seated player's click.
   * One request at a time per spectator, at most one a second; the owner checks the same limit.
   * Undefined: there is no one to ask (a picture from the relay, no connection, no player, or the owner is not in the LiveKit room,
   * as for a player in Discord whose camera app publishes there). `NO_ANSWER`: the owner was asked and named nothing.
   */
  async requestRead(owner: number, x: number, y: number): Promise<RecognitionAnswer | undefined> {
    const member = this.options.members.find(m => m.seat === owner && m.userId !== null);
    if (!member || this.wsMode || this.relayed.has(owner) || this.room.state !== ConnectionState.Connected || !this.room.remoteParticipants.has(`remote-user-${member.userId}`)) return undefined;
    const now = Date.now();
    if (this.reads.size || now - this.lastRead < SPECTATOR_READ_GAP_MS) throw new Error("Wait before reading another card");
    this.lastRead = now;
    const message = remoteDataMessageSchema.parse({ type: "recognition.request", feedOwnerSeat: owner, x, y, requestId: crypto.randomUUID() });
    const answer = new Promise<RecognitionAnswer>(resolve => {
      const timer = setTimeout(() => { this.reads.delete(message.requestId); resolve(NO_ANSWER); }, 12_000);
      this.reads.set(message.requestId, { owner, resolve, timer });
    });
    try {
      await this.room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ from: this.room.localParticipant.identity, request: message })), { reliable: true, topic: SPECTATOR_READ_TOPIC, destinationIdentities: [`remote-user-${member.userId}`] });
    } catch (error) { const pending = this.reads.get(message.requestId); if (pending) { clearTimeout(pending.timer); this.reads.delete(message.requestId); } throw error; }
    return answer;
  }
  /** The `<video>` on screen that plays a seat's feed, once it has a picture. */
  picture(seat: number): HTMLVideoElement | undefined {
    const feed = this.snapshot.feeds.find(item => item.seat === seat);
    return feed?.video.attachedElements.find((element): element is HTMLVideoElement => (element as HTMLVideoElement).videoWidth > 0);
  }
  setMembers(members: VideoMember[]) { this.options.members = members; this.sync(); }
  /** True where video comes over the relay only and that seat sends nothing to it (no companion and no table link). */
  unrelayed(seat: number): boolean { return this.wsMode && !!this.wsViewer?.connected && !this.wsViewer.publisher(seat); }
  /** Before the start a spectator asks for the small layer, like a player (`CAMERA_PUBLISH.lobby`). */
  setLobby(lobby: boolean) {
    const layer = lobby ? CAMERA_PUBLISH.lobby.receiverLayer : spectatorLayer();
    if (layer === this.layer) return;
    this.layer = layer; this.sync();
  }
  private patch(value: Partial<SpectatorVideoSnapshot>) {
    if (this.closed) return;
    this.snapshot = { ...this.snapshot, ...value }; for (const listener of this.listeners) listener();
  }
  private hidden() { return typeof document !== "undefined" && document.visibilityState === "hidden"; }
  /**
   * Counts decoded frames from the receiver, not from a `<video>`: a track that is not on screen is judged too, and a slow timer of a
   * hidden tab only compares counts. A hidden tab never turns a picture into none, because a browser may stop decoding there.
   */
  private async checkFrames() {
    if (this.checking || this.closed) return;
    this.checking = true;
    let changed = false;
    try {
      const tracks = [...this.room.remoteParticipants.values()].flatMap(participant => [...participant.trackPublications.values() as Iterable<RemoteTrackPublication>])
        .flatMap(publication => publication.videoTrack ? [publication.videoTrack as RemoteVideoTrack] : []);
      await Promise.all(tracks.map(async track => {
        const count = await decodedFrames(track);
        if (count === undefined) return;
        const now = Date.now(), seen = this.frames.get(track) ?? { count: 0, at: now };
        let { flowing } = seen, { at } = seen;
        if (count > seen.count) { flowing = true; at = now; }
        else if (flowing && !this.hidden() && now - Math.max(at, this.visibleSince) >= LIVEKIT_STALL_MS) flowing = false;
        changed ||= flowing !== seen.flowing;
        this.frames.set(track, { count, at, flowing });
      }));
    } finally { this.checking = false; }
    if (changed) this.sync();
  }
  /** The subscription policy: the camera of a participant whose seat is known. */
  private mayWatch(participant: RemoteParticipant, publication: RemoteTrackPublication) {
    return this.seatOf(participant) !== undefined && publication.source === Track.Source.Camera;
  }
  /** One feed per seat from both transports, and the state of the better one. */
  private sync() {
    if (this.closed) return;
    const feeds = new Map<number, { seat: number; video: RemoteVideoTrack; phone: boolean }>();
    const fromRelay = this.relayFeeds();
    for (const participant of this.wsMode ? [] : this.room.remoteParticipants.values()) {
      const seat = this.seatOf(participant), phone = participant.identity.startsWith("remote-phone-");
      for (const publication of participant.trackPublications.values() as Iterable<RemoteTrackPublication>) {
        const wanted = this.mayWatch(participant, publication);
        // A retry holds a publication off for a moment: do not ask for it before that ends.
        if (publication.isDesired !== wanted && !(wanted && this.resubscribe.holds(publication))) publication.setSubscribed(wanted);
        if (!wanted) continue;
        publication.setVideoQuality(this.layer);
        const video = publication.videoTrack as RemoteVideoTrack | undefined;
        if (!video || publication.isMuted) continue;
        // A hidden tab cannot judge a new track: it counts, unless the relay already shows the seat.
        const flowing = this.frames.get(video)?.flowing ?? (this.hidden() && !fromRelay.some(feed => feed.seat === seat));
        // As at the table: a seat's phone replaces its webcam.
        if (flowing && !feeds.get(seat!)?.phone) feeds.set(seat!, { seat: seat!, video, phone });
      }
    }
    this.live = new Set(feeds.keys());
    const relayed = fromRelay.filter(feed => !this.live.has(feed.seat));
    this.relayed = new Set(relayed.map(feed => feed.seat));
    // The relay sends, and asks website players to encode, only the seats without a LiveKit picture.
    this.wsViewer?.refreshNeed();
    const shown = new Map<number, { seat: number; video: RemoteVideoTrack }>([...feeds.values()].map(({ seat, video }) => [seat, { seat, video }]));
    for (const feed of relayed) shown.set(feed.seat, feed);
    const relay = this.wsViewer?.state ?? (this.relayLost ? "connecting" : "disconnected");
    const room = this.wsMode ? ConnectionState.Disconnected : this.room.state;
    const connection = room === ConnectionState.Connected || relay === "connected" ? ConnectionState.Connected
      : room !== ConnectionState.Disconnected ? room : relay === "connecting" ? ConnectionState.Connecting : ConnectionState.Disconnected;
    const decode = this.wsMode && this.undecodable ? UNDECODABLE_VIDEO : "";
    const error = this.needsClick ? "This table is open in another tab. Video plays there."
      : connection === ConnectionState.Connected ? decode : this.lanes.room.error || this.lanes.relay.error || decode;
    this.patch({ connection, feeds: [...shown.values()], error, needsClick: this.needsClick, undecodable: this.undecodableSeats() });
    this.tracks.retain(new Set(shown.keys()));
    this.plan();
  }
  /** Relay feeds with a picture, for seats whose camera owner still holds the seat in the HTTP roster. */
  private relayFeeds() {
    const viewer = this.wsViewer;
    return viewer?.connected ? viewer.feeds().flatMap(feed => {
      const owner = viewer.publisher(feed.seat)?.userId;
      const seated = this.options.members.some(m => m.seat === feed.seat && m.userId !== null && (owner === undefined || m.userId === owner));
      return seated && feed.video ? [{ seat: feed.seat, video: feed.video as RemoteVideoTrack }] : [];
    }) : [];
  }
  private undecodableSeats() {
    const viewer = this.wsViewer;
    return this.undecodable && viewer ? viewer.publishers().filter(p => p.mode === "video" && !this.live.has(p.seat) && !viewer.track(p.seat)).map(p => p.seat) : [];
  }
  /** The relay is the only transport in the Activity. On the website it is wanted while a seated player has no LiveKit picture. */
  private relayWanted() {
    if (this.wsMode) return true;
    return this.options.relayBackup !== false && !this.needsClick && this.options.members.some(m => m.userId !== null && !this.live.has(m.seat));
  }
  /** Website only. A change must hold for a while, so a track that comes and goes neither opens nor closes the relay. */
  private plan() {
    if (this.wsMode || this.closed) return;
    const wanted = this.relayWanted();
    if (wanted === this.relayPlanned) return;
    this.relayPlanned = wanted; clearTimeout(this.relayPlan);
    this.relayPlan = setTimeout(() => { if (wanted) void this.connectWs(); else this.closeRelay(); }, wanted ? RELAY_OPEN_MS : RELAY_CLOSE_MS);
  }
  private dropViewer() {
    const viewer = this.wsViewer; this.wsViewer = undefined; viewer?.dispose();
  }
  private closeRelay() {
    this.reset("relay"); this.relayOn = false; this.lanes.relay.error = ""; this.relayLost = false; this.undecodable = false; this.dropViewer(); this.sync();
  }
  /** The relay revoked the link, or refused a new token: most often the slot lapsed. */
  private lost() {
    this.relayLost = true; this.lanes.relay.error = ""; this.dropViewer(); this.sync();
    this.later("relay");
  }
  private relayState(state: WsVideoViewerState, error?: string) {
    if (state === "connected") { this.lanes.relay.attempts = 0; this.lanes.relay.error = ""; this.relayLost = false; this.undecodable = false; }
    else if (error) this.lanes.relay.error = error;
    this.sync();
  }
  /** Receive only over the relay. After the first connect the viewer reconnects by itself; a failed first connect retries like LiveKit's. */
  private async connectWs() {
    if (this.closed || this.wsViewer) return;
    this.relayOn = true;
    let joined = false;
    const viewer: WsVideoViewer = new WsVideoViewer({
      slug: this.options.slug,
      wants: seat => !this.live.has(seat),
      onChanged: () => { if (this.wsViewer === viewer) this.sync(); },
      onState: (state, error) => {
        if (this.wsViewer !== viewer) return;
        if (state === "connected") joined = true;
        // After a first connection the viewer reconnects by itself, and gives up ("disconnected") only when a new token cannot help.
        if (state === "disconnected" && joined) this.lost(); else this.relayState(state, error);
      },
      onError: () => { if (this.wsViewer === viewer) { this.undecodable = true; this.sync(); } },
    });
    this.wsViewer = viewer;
    try {
      await viewer.connect();
      if (this.closed || this.wsViewer !== viewer) { viewer.dispose(); return; }
      if (!viewer.connected) throw new Error("Video is unavailable");
      this.relayState("connected");
    } catch (error) {
      viewer.dispose();
      // A replaced viewer says nothing: the new one reports.
      if (this.closed || this.wsViewer !== viewer) return;
      this.wsViewer = undefined; this.relayLost = false;
      this.lanes.relay.error = error instanceof Error ? error.message : "Video is unavailable";
      this.sync(); this.later("relay");
    }
  }
  private async connectRoom() {
    if (this.closed || this.joining || this.room.state !== ConnectionState.Disconnected) return;
    this.joining = true;
    try {
      const response = await fetch(`/api/remote/${encodeURIComponent(this.options.slug)}/livekit`, { method: "POST", cache: "no-store" });
      const credentials = await response.json();
      if (!response.ok) throw new Error(credentials.error ?? "Video is unavailable");
      if (this.closed) return;
      await this.room.connect(credentials.url, credentials.token, { autoSubscribe: false });
      this.lanes.room.attempts = 0; this.lanes.room.error = ""; this.needsClick = false; this.sync();
    } catch (error) {
      this.lanes.room.error = error instanceof Error ? error.message : "Video is unavailable";
      this.sync(); this.later("room");
    } finally { this.joining = false; }
  }
  async connect() {
    if (this.wsMode) return this.connectWs();
    this.sync();
    return this.connectRoom();
  }
  private reset(lane: Lane) {
    clearTimeout(this.lanes[lane].timer); this.lanes[lane].timer = undefined; this.lanes[lane].attempts = 0;
  }
  /** A new try after 2 s, 4 s, then at most every 30 s. */
  private later(lane: Lane, delay = Math.min(30_000, 2000 * 2 ** this.lanes[lane].attempts++)) {
    clearTimeout(this.lanes[lane].timer);
    this.lanes[lane].timer = setTimeout(() => { this.lanes[lane].timer = undefined; void this.recover(lane); }, delay);
  }
  /** Renews this tab's slot, then connects one transport with a new token. */
  private async recover(lane: Lane) {
    const { slug } = this.options;
    if (this.closed || this.away || hasStoppedWatching(slug) || (lane === "relay" && !this.relayWanted())) return;
    try { await (this.renewal ??= spectate(slug).finally(() => { this.renewal = undefined; })); }
    catch (error) {
      if (this.closed) return;
      this.lanes[lane].error = error instanceof Error ? error.message : "Video is unavailable";
      if (lane === "relay") this.relayLost = false;
      this.sync();
      const { status } = error as { status?: number };
      if (status !== undefined && REFUSED.has(status)) this.later(lane, REFUSED_RETRY_MS); else this.later(lane);
      return;
    }
    // Stop watching was pressed while the request ran: free the slot that it took.
    if (hasStoppedWatching(slug)) { void stopWatching(slug); return; }
    // LiveKit may have brought every picture while the request ran: the relay must not open for nothing.
    if (lane === "relay" && !this.relayWanted()) { this.relayLost = false; this.lanes.relay.error = ""; this.sync(); return; }
    if (!this.closed && !this.away) await (lane === "room" ? this.connectRoom() : this.connectWs());
  }
  /** A page that comes back recovers what is down at once, without the wait of a backoff. */
  private shown = () => {
    if (document.visibilityState !== "visible") return;
    this.away = false; this.visibleSince = Date.now();
    if (this.closed || this.needsClick) return;
    this.sync(); // A track that a hidden tab took on trust must now show a decoded frame, or the relay covers its seat.
    if (!this.wsMode && this.room.state !== ConnectionState.Connected) { this.reset("room"); void this.recover("room"); }
    // On the website the relay is only brought back here when it was in use: `plan` alone opens it the first time.
    if ((this.wsMode || this.relayOn) && !this.wsViewer?.connected) { this.reset("relay"); this.dropViewer(); void this.recover("relay"); }
  };
  private leaving = () => { this.resubscribe.stop(); this.away = true; clearTimeout(this.lanes.room.timer); clearTimeout(this.lanes.relay.timer); };
  /** The person's Try again. A relay link that shows a picture stays. */
  retry() {
    this.needsClick = false; this.reset("room"); this.reset("relay");
    if (!this.wsMode) void this.recover("room");
    if (this.relayWanted()) { if (!this.relayed.size) this.dropViewer(); void this.recover("relay"); }
    this.sync();
  }
  dispose() {
    this.resubscribe.stop();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.shown);
      window.removeEventListener("pageshow", this.shown);
      window.removeEventListener("pagehide", this.leaving);
    }
    this.reset("room"); this.reset("relay"); clearTimeout(this.relayPlan); clearInterval(this.frameCheck); this.closed = true;
    for (const read of this.reads.values()) { clearTimeout(read.timer); read.resolve(NO_ANSWER); }
    this.reads.clear(); this.listeners.clear(); this.tracks.clear(); this.vision.clear(); this.dropViewer(); void this.room.disconnect();
  }
}
