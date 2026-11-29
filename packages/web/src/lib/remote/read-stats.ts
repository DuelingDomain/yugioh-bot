/**
 * Card read stats for test sessions: which reader and backend a seat used and how its tap reads ended.
 * Only enums and small counts. It never carries an image, a card name or a person's data.
 */
export const READ_OUTCOMES = ['ok', 'failed', 'timeout', 'noMatch', 'lowMatch', 'wrongCard'] as const;
export type ReadOutcome = (typeof READ_OUTCOMES)[number];
export type ReadCounts = Record<ReadOutcome, number>;
export type ReadStats = {
  reader: 'current' | 'hybrid';
  mode: 'auto' | 'gpu' | 'cpu';
  detector: 'gpu' | 'cpu' | 'none';
  matcher: 'gpu' | 'cpu' | 'none';
  /** Why a part left the GPU. Short text with no free-form characters. */
  fallback: string;
  /** Counts by the seat whose card was read. */
  viewed: Record<string, ReadCounts>;
};
const KEYS = ['reader', 'mode', 'detector', 'matcher', 'fallback', 'viewed'];
const MAX_COUNT = 10_000, MAX_SEATS = 16, MAX_FALLBACK = 80;
export const emptyReadCounts = (): ReadCounts => ({ ok: 0, failed: 0, timeout: 0, noMatch: 0, lowMatch: 0, wrongCard: 0 });
export const cleanFallback = (text: unknown): string => typeof text === 'string' ? text.replace(/[^A-Za-z0-9 .,:()/_-]/g, '?').slice(0, MAX_FALLBACK) : '';
/** Returns the stats when the body has exactly this shape, else null. */
export function parseReadStats(body: unknown): ReadStats | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const input = body as Record<string, unknown>;
  if (!Object.keys(input).every(key => KEYS.includes(key))) return null;
  const pick = <T extends string>(value: unknown, allowed: readonly T[]): T | null => allowed.includes(value as T) ? value as T : null;
  const reader = pick(input.reader, ['current', 'hybrid'] as const), mode = pick(input.mode, ['auto', 'gpu', 'cpu'] as const);
  const detector = pick(input.detector, ['gpu', 'cpu', 'none'] as const), matcher = pick(input.matcher, ['gpu', 'cpu', 'none'] as const);
  if (!reader || !mode || !detector || !matcher) return null;
  const viewedIn = input.viewed;
  if (!viewedIn || typeof viewedIn !== 'object' || Array.isArray(viewedIn)) return null;
  const entries = Object.entries(viewedIn as Record<string, unknown>);
  if (!entries.length || entries.length > MAX_SEATS) return null;
  const viewed: Record<string, ReadCounts> = {};
  for (const [seat, counts] of entries) {
    if (!/^\d{1,2}$/.test(seat) || !counts || typeof counts !== 'object' || Array.isArray(counts)) return null;
    const row = counts as Record<string, unknown>, clean = emptyReadCounts();
    if (!Object.keys(row).every(key => (READ_OUTCOMES as readonly string[]).includes(key))) return null;
    for (const outcome of READ_OUTCOMES) {
      const value = row[outcome] ?? 0;
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_COUNT) return null;
      clean[outcome] = value;
    }
    viewed[seat] = clean;
  }
  return { reader, mode, detector, matcher, fallback: cleanFallback(input.fallback), viewed };
}
/** One server log line: no user id, no names, only the table, the reporter's seat and the counts. */
export function formatReadStats(slug: string, seat: number, stats: ReadStats): string {
  const viewed = Object.entries(stats.viewed).map(([at, counts]) => `${at}:${READ_OUTCOMES.filter(o => counts[o]).map(o => `${o}=${counts[o]}`).join(',') || 'none'}`).join(' ');
  return `remote read-stats room=${slug} seat=${seat} reader=${stats.reader} mode=${stats.mode} detector=${stats.detector} matcher=${stats.matcher} fallback="${stats.fallback}" viewed[${viewed}]`;
}
