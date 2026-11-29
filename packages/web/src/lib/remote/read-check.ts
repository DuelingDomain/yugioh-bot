import type { BoardRead, Peek, ReadResult } from "@/components/remote/ui/recognizer";

/** A card id and the reader's score for it. */
export type ReadCandidate = { cardId: number; score: number };
/** The server's answer for one read: at most one id, never a list. `open` means the seat has no decklist. */
export type ReadCheck = { open: boolean; results: { cardId?: number }[] };
export const NOT_IN_DECKLIST_NOTE = "Card may not be in the decklist";
const VETO_MARGIN = 0.05;
/** The check's own limit. A tap's check and owner fallback share one budget (see OWNER_BUDGET_MS in the hub). */
export const READ_CHECK_TIMEOUT_MS = 800;

/**
 * Asks the server which candidate of each read belongs to another seat's private decklist.
 * Returns null when the check cannot be made; the caller then caps its read at "not sure".
 */
export async function checkDecklistReads(slug: string, seat: number, reads: ReadCandidate[][], signal?: AbortSignal, timeoutMs = READ_CHECK_TIMEOUT_MS): Promise<ReadCheck | null> {
  // A slow server must not hold the tap: past the budget the read is capped at "not sure".
  const limit = AbortSignal.timeout(Math.max(1, timeoutMs));
  try {
    const response = await fetch(`/api/remote/${encodeURIComponent(slug)}/read-check`, {
      method: "POST", headers: { "content-type": "application/json" }, signal: signal ? AbortSignal.any([signal, limit]) : limit,
      body: JSON.stringify({ seat, reads: reads.map(read => read.slice(0, 10).map(c => [c.cardId, c.score])) }),
    });
    if (!response.ok) return null;
    const body = await response.json() as ReadCheck;
    return Array.isArray(body.results) && body.results.length === reads.length ? body : null;
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

const capTier = (tier: ReadResult["tier"]): ReadResult["tier"] => tier === "sure" ? "not sure" : tier;

/** Narrows a full-catalog read of a private-deck seat to the one card the server allowed. Without an answer nothing is named as sure. */
export function scopeReadResult(result: ReadResult, check: ReadCheck | null): ReadResult {
  if (result.reader !== "vision" || !result.guesses.length) return result;
  if (!check) return { ...result, tier: capTier(result.tier) };
  if (check.open) return result;
  const pick = check.results[0]?.cardId;
  const found = pick === undefined ? undefined : result.guesses.find(g => g.cardId === pick);
  if (!found) // The definite chip needs a confident top that the server rejected. A weak read may just be a bad read.
  return { ...result, guesses: [], tier: "low match", note: NOT_IN_DECKLIST_NOTE, ...(result.tier === "sure" ? { notInDecklist: true } : {}) };
  if (found === result.guesses[0]) return { ...result, guesses: [found] };
  const gap = (result.guesses[0].score ?? 0) - (found.score ?? 0);
  return { ...result, guesses: [found], tier: capTier(result.tier), ...(gap >= VETO_MARGIN ? { note: NOT_IN_DECKLIST_NOTE } : {}) };
}

/** Peek and board reads name one card each: keep it only when the server allows it. */
export function scopePeek<T extends Peek>(peek: T, check: ReadCheck | null, index = 0): T {
  if (!peek.cardId) return peek;
  if (!check) return { ...peek, tier: capTier(peek.tier) as Peek["tier"] };
  if (check.open || check.results[index]?.cardId === peek.cardId) return peek;
  return { ...peek, cardId: undefined, name: null, tier: "low match" };
}

export const peekCandidates = (peek: Peek): ReadCandidate[] => peek.cardId ? [{ cardId: peek.cardId, score: 1 }] : [];
export type { BoardRead };
