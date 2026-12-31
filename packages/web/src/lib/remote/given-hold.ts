/** Grace window after a given proxy leaves the remote field so picking up the paper card does not briefly re-summon a duplicate. */
export const GIVEN_RETURN_GRACE_MS = 2500;

/**
 * Where my given card lies on my own mat: the camera keeps seeing the paper card there after an opponent took the proxy.
 * - `faceDown`: physical face of the paper card on my mat when given (independent of remote proxy flips).
 * - `at`: when it was given (`performance.now`).
 * - `returnedAt`: when the remote proxy left the remote field, starting a bounded pickup tombstone.
 */
export type GivenSpot = { zone: string; cardId?: string; faceDown?: boolean; at: number; returnedAt?: number };

/**
 * Hold a camera track by physical evidence: it lies on the mat spot of a given card and matches its physical paper card.
 * - While the given proxy exists on a remote seat, OR within `GIVEN_RETURN_GRACE_MS` after it leaves (return tombstone),
 *   the owner's paper card on that spot stays held.
 * - Physical face (`spot.faceDown`, recorded at give time) is independent of remote proxy flips (`copy.faceUp`), so an
 *   opponent flipping a proxy face-down never drops the hold on the owner's face-up paper card, while a new face-down Set
 *   on that spot is still allowed through. (Legacy spots without `spot.faceDown` fall back to `!copy.faceUp`.)
 * - A known given card holds an unread track or a track of the same card id. An unknown one holds unread tracks only.
 * - The spot is released as soon as the cell has a learned-empty proof newer than `spot.at`: the paper card left, so
 *   intentional re-play works immediately even during the return grace window.
 */
export function givenSpotHolds(
  spots: ReadonlyMap<string, GivenSpot>,
  track: { zone: string; cardId?: string; faceDown: boolean },
  given: (ref: string) => { faceUp: boolean } | undefined,
  emptyProofAt: (zone: string) => number | undefined,
  now = performance.now(),
): boolean {
  for (const [ref, spot] of spots) {
    if (spot.zone !== track.zone) continue;
    const copy = given(ref);
    const inReturnGrace = !copy && spot.returnedAt !== undefined && now - spot.returnedAt <= GIVEN_RETURN_GRACE_MS;
    if (!copy && !inReturnGrace) continue;
    const expectedFaceDown = spot.faceDown !== undefined ? spot.faceDown : copy ? !copy.faceUp : undefined;
    if (expectedFaceDown !== undefined && track.faceDown !== expectedFaceDown) continue;
    if ((emptyProofAt(spot.zone) ?? -Infinity) > spot.at) continue;
    if (!track.cardId || (spot.cardId && track.cardId === spot.cardId)) return true;
  }
  return false;
}
