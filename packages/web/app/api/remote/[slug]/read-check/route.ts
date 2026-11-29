import { remoteAssert } from '@yugidraft/shared/remote';
import { readSmallJsonObject } from '@/lib/read-small-body';
import { takeReadCheckSlots } from '@/lib/remote/read-check-limit';
import { remoteError, remoteJson, requireRemoteActor, type RemoteRouteContext } from '@/lib/remote-duels';
export const runtime = 'nodejs';
const MAX_READS = 64, MAX_CANDIDATES = 10;
/**
 * A reader that cannot see another player's private decklist sends its best candidates (id and score) for each card.
 * Each read gets back at most one id: the best one that is in that seat's decklist, public at the table or a token.
 * It never returns a list, a count or a name. Seated players only, rate limited, and limited calls are logged.
 */
export async function POST(request: Request, context: RemoteRouteContext) {
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  try {
    const { slug } = await context.params;
    const body = await readSmallJsonObject(request, 32768);
    remoteAssert(body && Object.keys(body).every(key => key === 'seat' || key === 'reads'), 'Invalid JSON object or unexpected fields');
    const { seat, reads } = body;
    remoteAssert(typeof seat === 'number' && Number.isInteger(seat) && seat >= 0 && seat < 16, 'Invalid seat');
    remoteAssert(Array.isArray(reads) && reads.length > 0 && reads.length <= MAX_READS, 'Invalid reads');
    const parsed = reads.map(read => {
      remoteAssert(Array.isArray(read) && read.length <= MAX_CANDIDATES, 'Invalid reads');
      return read.map(pair => {
        remoteAssert(Array.isArray(pair) && pair.length === 2 && Number.isSafeInteger(pair[0]) && pair[0] > 0 && pair[0] <= 0xffffffff && typeof pair[1] === 'number' && Number.isFinite(pair[1]), 'Invalid reads');
        return { cardId: pair[0] as number, score: pair[1] as number };
      });
    });
    const retryAfter = takeReadCheckSlots(`${actor.userId}:${slug}`, parsed.length);
    if (retryAfter !== null) {
      console.warn(`remote read-check limited user=${actor.userId} room=${slug} reads=${parsed.length}`);
      return remoteJson({ error: 'Too many card reads. Try again soon.', code: 'READ_CHECK_LIMITED' }, 429);
    }
    return remoteJson(actor.remote.checkDecklistReads(slug, actor.guildId, actor.userId, seat, parsed));
  } catch (error) { return remoteError(error); }
}
