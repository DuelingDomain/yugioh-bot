import { readSmallJsonObject } from '@/lib/read-small-body';
import { formatReadStats, parseReadStats } from '@/lib/remote/read-stats';
import { remoteAssert } from '@yugidraft/shared/remote';
import { remoteError, requireRemoteActor, type RemoteRouteContext } from '@/lib/remote-duels';
export const runtime = 'nodejs';
const MIN_GAP_MS = 5_000, MAX_KEYS = 2000;
const last = new Map<string, number>();
/**
 * A seated player's card reader sends how its reads went: the reader, the backend of each part and counts by outcome.
 * It writes one server log line and stores nothing. This is not the training or diagnostics path, which stay off on prod.
 * Off unless REMOTE_READ_STATS=1: the route answers 404 and the browser stops sending after that.
 */
export async function POST(request: Request, context: RemoteRouteContext) {
  if (process.env.REMOTE_READ_STATS !== '1') return new Response(null, { status: 404 });
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  try {
    const { slug } = await context.params;
    const body = await readSmallJsonObject(request, 4096);
    const stats = parseReadStats(body);
    remoteAssert(stats, 'Invalid read stats');
    const { seat } = actor.remote.connectionAccess(slug, actor.guildId, actor.userId);
    remoteAssert(seat !== null, 'Only seated players report reads');
    const key = `${actor.userId}:${slug}`, now = Date.now();
    if (now - (last.get(key) ?? 0) < MIN_GAP_MS) return new Response(null, { status: 204 });
    last.delete(key); last.set(key, now);
    if (last.size > MAX_KEYS) last.delete(last.keys().next().value!);
    console.info(formatReadStats(slug, seat, stats));
    return new Response(null, { status: 204 });
  } catch (error) { return remoteError(error); }
}
