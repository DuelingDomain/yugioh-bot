/**
 * Per person and table budget for decklist read checks. A real read costs one slot; a full board read costs up to 60.
 * The bucket holds a burst of 80 reads and refills 1.5 reads a second (90 a minute, far above hand play), so a script that
 * sweeps card ids to learn a private decklist is slowed to a crawl. Sustained use below the limit is logged at debug level.
 */
const CAPACITY = 80, REFILL_PER_SECOND = 1.5, MAX_BUCKETS = 2000;
const SUSTAINED_WINDOW_MS = 60_000, SUSTAINED_READS = 120;
type Bucket = { slots: number; at: number; windowAt: number; windowUsed: number; loggedAt: number };
const buckets = new Map<string, Bucket>();
/** Returns null when the reads are allowed, else the seconds to wait. */
export function takeReadCheckSlots(key: string, cost: number, now = Date.now()): number | null {
  const bucket = buckets.get(key) ?? { slots: CAPACITY, at: now, windowAt: now, windowUsed: 0, loggedAt: 0 };
  const slots = Math.min(CAPACITY, bucket.slots + (now - bucket.at) / 1000 * REFILL_PER_SECOND);
  if (slots < cost) { buckets.set(key, { ...bucket, slots, at: now }); return Math.ceil((cost - slots) / REFILL_PER_SECOND); }
  const fresh = now - bucket.windowAt >= SUSTAINED_WINDOW_MS;
  const windowAt = fresh ? now : bucket.windowAt, windowUsed = (fresh ? 0 : bucket.windowUsed) + cost;
  let loggedAt = bucket.loggedAt;
  // One debug line a minute per person and table, so a probe that stays under the limit still leaves a trace.
  if (windowUsed >= SUSTAINED_READS && now - loggedAt >= SUSTAINED_WINDOW_MS) {
    loggedAt = now;
    console.debug(`remote read-check sustained use key=${key} reads=${windowUsed} windowMs=${now - windowAt}`);
  }
  buckets.delete(key); buckets.set(key, { slots: slots - cost, at: now, windowAt, windowUsed, loggedAt });
  if (buckets.size > MAX_BUCKETS) buckets.delete(buckets.keys().next().value!);
  return null;
}
