import { ConnectionState, RoomEvent, type RemoteParticipant, type RemoteTrackPublication, type Room } from "livekit-client";

/** The waits before each try after a failed subscription. The count starts again after a success or a new publication. */
export const SUBSCRIBE_RETRY_MS = [500, 2_000, 5_000, 10_000];
/** The time between "off" and "on" of one try. Sent together, the server can see no change and send no new track. */
export const RESUBSCRIBE_GAP_MS = 800;

/**
 * LiveKit keeps a publication "desired" after its subscription failed, so the table does not ask again and the camera never
 * shows. This asks again, with one try at a time for each publication. The owner of the room is the owner of this object: its
 * `sync` asks `allows` before it changes a subscription, `mayWatch` is its subscription policy, `stop` comes first on leave and
 * `resume` before the room is joined again.
 */
export class SubscriptionRetry {
  private tries = new WeakMap<RemoteTrackPublication, number>();
  private pending = new Map<RemoteTrackPublication, ReturnType<typeof setTimeout>>();
  private off = new Set<RemoteTrackPublication>();
  private stopped = false;

  constructor(private room: Room, private mayWatch: (participant: RemoteParticipant, publication: RemoteTrackPublication) => boolean) {
    room.on(RoomEvent.TrackSubscriptionFailed, (trackSid: string, participant: RemoteParticipant) => this.failed(trackSid, participant));
    room.on(RoomEvent.TrackSubscribed, (_track: unknown, publication: RemoteTrackPublication) => { this.forget(publication); this.tries.delete(publication); });
  }

  /**
   * False when `sync` must not ask for this camera now: a try holds it off, or the room is being left.
   * A camera that is not wanted loses its pending try, so an old timer cannot interrupt a later request.
   */
  allows(publication: RemoteTrackPublication, wanted: boolean) {
    if (!wanted) { this.forget(publication); return true; }
    return !this.stopped && !this.off.has(publication);
  }

  resume() { this.stopped = false; }

  /** Cancels every try at once. Nothing more is asked for until `resume`. */
  stop() {
    this.stopped = true;
    for (const publication of [...this.pending.keys()]) this.forget(publication);
  }

  private forget(publication: RemoteTrackPublication) {
    clearTimeout(this.pending.get(publication));
    this.pending.delete(publication);
    this.off.delete(publication);
  }

  private failed(trackSid: string, participant: RemoteParticipant) {
    const publication = participant.trackPublications.get(trackSid) as RemoteTrackPublication | undefined;
    if (this.stopped || !publication || this.pending.has(publication)) return;
    const attempt = this.tries.get(publication) ?? 0;
    if (attempt >= SUBSCRIBE_RETRY_MS.length) return;
    this.tries.set(publication, attempt + 1);
    const current = () => !this.stopped && this.room.state === ConnectionState.Connected && this.room.remoteParticipants.get(participant.identity) === participant
      && participant.trackPublications.get(trackSid) === publication && !publication.isSubscribed;
    this.pending.set(publication, setTimeout(() => {
      if (!current() || !publication.isDesired) { this.forget(publication); return; }
      this.off.add(publication);
      publication.setSubscribed(false);
      this.pending.set(publication, setTimeout(() => {
        this.forget(publication);
        // The policy can have changed in the gap: a revoked device, a removed seat, scan mode, a muted camera or a hidden page.
        // A camera that stays off here comes back with the next `sync` that wants it: a room event, or the page in front again.
        if (current() && !publication.isMuted && !(typeof document !== "undefined" && document.hidden) && this.mayWatch(participant, publication)) publication.setSubscribed(true);
      }, RESUBSCRIBE_GAP_MS));
    }, SUBSCRIBE_RETRY_MS[attempt]));
  }
}
