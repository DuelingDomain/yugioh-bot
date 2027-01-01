import { ConnectionState, RoomEvent, type RemoteParticipant, type Room } from "livekit-client";

/** The waits between the tries after a failed subscription. Then it stops: a camera that is published again is a new track. */
export const SUBSCRIBE_RETRY_MS = [500, 2_000, 5_000, 10_000];
/** The time between "off" and "on" of one try. Sent together, the server can see no change and send no new track. */
export const RESUBSCRIBE_GAP_MS = 800;

/**
 * LiveKit keeps a publication "desired" after its subscription failed, so the table does not ask again and the camera never
 * shows. This asks again. It does nothing after the room is left, or when the track is gone, shown or no longer wanted.
 */
export function retryFailedSubscriptions(room: Room) {
  const tries = new Map<string, number>();
  room.on(RoomEvent.TrackSubscriptionFailed, (trackSid: string, participant: RemoteParticipant) => {
    const publication = participant.trackPublications.get(trackSid);
    const attempt = tries.get(trackSid) ?? 0;
    if (!publication || attempt >= SUBSCRIBE_RETRY_MS.length) return;
    tries.set(trackSid, attempt + 1);
    const current = () => room.state === ConnectionState.Connected && room.remoteParticipants.get(participant.identity) === participant
      && participant.trackPublications.get(trackSid) === publication && !publication.isSubscribed;
    setTimeout(() => {
      if (!current() || !publication.isDesired) return;
      publication.setSubscribed(false);
      setTimeout(() => { if (current()) publication.setSubscribed(true); }, RESUBSCRIBE_GAP_MS);
    }, SUBSCRIBE_RETRY_MS[attempt]);
  });
}
