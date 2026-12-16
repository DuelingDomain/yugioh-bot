import { normalizeBanlistId } from "../../duels/index.js";
import { TCG_2026_09_LIMITS, TCG_2026_10_19_LIMITS, OCG_2026_07_LIMITS, OCG_2026_10_LIMITS, type BanlistLimit } from "./compiled.js";
import { hasHistoricalBanlist, historicalBanlistLimitsFor } from "./historical.js";

export type { BanlistLimit };

export const BANLIST_NONE_ID = "none";
export const BANLIST_TCG_2026_09_ID = "tcg-2026-09";
export const BANLIST_TCG_2026_10_19_ID = "tcg-2026-10-19";
export const BANLIST_OCG_2026_07_ID = "ocg-2026-07";

export const BANLIST_OCG_2026_10_ID = "ocg-2026-10";

const LISTS: Record<string, Record<number, BanlistLimit> | null> = {
  [BANLIST_NONE_ID]: null,
  [BANLIST_TCG_2026_09_ID]: TCG_2026_09_LIMITS,
  [BANLIST_TCG_2026_10_19_ID]: TCG_2026_10_19_LIMITS,
  [BANLIST_OCG_2026_07_ID]: OCG_2026_07_LIMITS,
  [BANLIST_OCG_2026_10_ID]: OCG_2026_10_LIMITS,
};

export function banlistLimitsFor(id: string): Record<number, BanlistLimit> | null {
  id = normalizeBanlistId(id);
  if (Object.hasOwn(LISTS, id)) {
    return LISTS[id] ?? null;
  }
  if (hasHistoricalBanlist(id)) {
    return historicalBanlistLimitsFor(id);
  }
  throw new Error(`Unknown banlist ${id}`);
}
