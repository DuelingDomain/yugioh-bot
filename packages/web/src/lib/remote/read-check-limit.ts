/**
 * Per person and table budget for decklist read checks. A real read costs one slot; a full board read costs up to 60.
 * The budget refills steadily, so a script that sweeps card ids to learn a private decklist is slowed to a crawl.
 */
const CAPACITY = 80, REFILL_PER_SECOND = 8, MAX_BUCKETS = 2000;
const buckets = new Map<string, { slots: number; at: number }>();
/** Returns null when the reads are allowed, else the seconds to wait. */
export function takeReadCheckSlots(key: string, cost: number, now = Date.now()): number | null {
  const bucket = buckets.get(key) ?? { slots: CAPACITY, at: now };
  const slots = Math.min(CAPACITY, bucket.slots + (now - bucket.at) / 1000 * REFILL_PER_SECOND);
  if (slots < cost) { buckets.set(key, { slots, at: now }); return Math.ceil((cost - slots) / REFILL_PER_SECOND); }
  buckets.delete(key); buckets.set(key, { slots: slots - cost, at: now });
  if (buckets.size > MAX_BUCKETS) buckets.delete(buckets.keys().next().value!);
  return null;
}
