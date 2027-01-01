import { REMOTE_VIDEO_CONTROL_TOPIC, REMOTE_VIDEO_ROOM_SEAT } from "@yugidraft/shared/ws/remote-video-protocol";
import { TerminalTokenError, WsVideoPublisher, type WsVideoEnvelope, type WsVideoPublisherOptions } from "./ws-video-publisher";

/** `/video-publish` answers that a new request cannot change: signed out, no access, not seated, no table or an ended table. */
const TERMINAL_HTTP = new Set([401, 403, 404, 409]);
/** The waits before the next tries of a camera announcement that was not sent. */
const ANNOUNCE_RETRY_MS = [500, 2_000, 5_000];

export type TableLinkOptions = {
  slug: string;
  /** Table data from a seated player whose browser has no WebRTC. Same envelope as the relay viewer gets. */
  onData: (envelope: WsVideoEnvelope) => void;
  /** The seats of the players without WebRTC changed. */
  onPeers: () => void;
  /** The least quality tier of the relay copy (see `TIERS` in the publisher): the lobby and the lighter video rate. */
  floorTier: () => number;
  /** Tests inject a fake socket. */
  WebSocketImpl?: WsVideoPublisherOptions["WebSocketImpl"];
};

/**
 * A website player's way to the people without WebRTC (verified Discord Activities). LiveKit stays the path to everyone else.
 *
 * - While a relay viewer needs this seat's video, it sends the webcam that already publishes to LiveKit (a clone of its track: no second
 *   `getUserMedia`) with the companion's encoder and limits. With no such viewer it encodes nothing; the idle link is one quiet WebSocket.
 * - It carries table data (reads, field outlines, previews, reader chips, Scan field requests) to and from those players, who are not in
 *   the LiveKit room.
 *
 * A companion or phone camera of the seat always wins at the relay; this link then stands by.
 */
export class TableLink {
  private publisher: WsVideoPublisher;
  private track?: MediaStreamTrack;
  private feeding?: MediaStreamTrack;
  private element?: HTMLVideoElement;
  private live = false;
  private needed = false;
  private sentOn = false;
  private announceTries = 0;
  private announceTimer?: ReturnType<typeof setTimeout>;
  private seats = new Set<number>();
  private disposed = false;

  constructor(private options: TableLinkOptions) {
    this.publisher = new WsVideoPublisher({
      WebSocketImpl: options.WebSocketImpl,
      onState: state => {
        this.live = state === "live";
        if (this.live) { this.sentOn = false; this.announceTries = 0; }
        // A dropped link knows no viewer: the relay says again after the next connect.
        else this.demand(false, []);
        this.apply();
      },
      table: {
        token: () => this.token(),
        onControl: payload => {
          const message = payload as { type?: unknown; video?: unknown; peers?: unknown } | undefined;
          if (message?.type !== "demand" || !Array.isArray(message.peers)) return;
          this.demand(message.video === true, message.peers.filter((seat): seat is number => Number.isInteger(seat)));
          this.apply();
        },
        onData: options.onData,
        floorTier: () => options.floorTier(),
      },
    });
    this.publisher.connect();
  }

  /** Seats of the players at this table who watch over the relay. */
  get peers(): ReadonlySet<number> { return this.seats; }

  /** The webcam that is on now; undefined while it is off, muted or lost. */
  setCamera(track: MediaStreamTrack | undefined) {
    this.track = track;
    this.apply();
  }

  /** Table data to one relay player, or to all of them without `toSeat`. */
  send(topic: string, payload: unknown, toSeat = REMOTE_VIDEO_ROOM_SEAT) {
    return this.publisher.sendData(topic, payload, toSeat);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    clearTimeout(this.announceTimer);
    this.live = false; this.track = undefined;
    this.feed(undefined);
    this.publisher.dispose();
  }

  private async token() {
    const response = await fetch(`/api/remote/${encodeURIComponent(this.options.slug)}/video-publish`, { cache: "no-store" });
    const body = await response.json().catch(() => ({})) as { token?: unknown };
    if (!response.ok || typeof body.token !== "string") throw TERMINAL_HTTP.has(response.status) ? new TerminalTokenError() : new Error("Video is unavailable");
    return body.token;
  }

  private demand(video: boolean, peers: number[]) {
    this.needed = video;
    if (peers.length === this.seats.size && peers.every(seat => this.seats.has(seat))) return;
    this.seats = new Set(peers);
    if (!this.disposed) this.options.onPeers();
  }

  private apply() {
    if (this.disposed) return;
    const track = this.track?.readyState === "live" ? this.track : undefined;
    if (this.live && this.sentOn !== !!track) this.announce(!!track);
    // Nothing left to announce (for example the camera is off again): the next announcement starts with a full budget.
    else this.settleAnnounce();
    this.feed(this.live && this.needed ? track : undefined);
  }

  /** Tells the relay that the webcam is on or off. Marked as sent only when it was sent; a failed send is tried a few times. */
  private announce(on: boolean) {
    if (this.publisher.sendData(REMOTE_VIDEO_CONTROL_TOPIC, { type: "camera", on })) {
      this.sentOn = on;
      this.settleAnnounce();
    } else if (!this.announceTimer && this.announceTries < ANNOUNCE_RETRY_MS.length) {
      this.announceTimer = setTimeout(() => { this.announceTimer = undefined; this.apply(); }, ANNOUNCE_RETRY_MS[this.announceTries++]);
    }
  }

  private settleAnnounce() {
    clearTimeout(this.announceTimer); this.announceTimer = undefined; this.announceTries = 0;
  }

  /** The encoder reads the track through an element of its own (it takes a clone where the browser can). */
  private feed(track: MediaStreamTrack | undefined) {
    if (track === this.feeding) return;
    this.feeding = track;
    if (!track) {
      this.publisher.pause();
      if (this.element) { this.element.pause(); this.element.srcObject = null; this.element = undefined; }
      return;
    }
    const element = this.element ??= document.createElement("video");
    element.muted = true; element.playsInline = true;
    element.srcObject = new MediaStream([track]);
    void element.play()?.catch(() => undefined);
    // A new element object for the publisher on a track change, so it starts its frame source again.
    this.publisher.pause();
    this.publisher.setStream(element, "video");
  }
}
