import type { DuelDeck, DuelMode, GenesysSettings } from "@yugidraft/shared/duels";

/**
 * What the deck editor keeps in the browser around a test duel: the last Shuffle / Go first choice, the deck as it was
 * when the player left (unsaved edits included), and where the duel sends the player back to.
 */

export interface TestDuelPrefs {
  shuffle: boolean;
  goFirst: boolean;
}

export const DEFAULT_TEST_DUEL_PREFS: TestDuelPrefs = { shuffle: true, goFirst: true };

const PREFS_KEY = "deck-test-duel:prefs:v1";
const DRAFT_PREFIX = "deck-test-duel:draft:v1:";
const RETURN_PREFIX = "deck-test-duel:return:v1:";
const CONFIG_PREFIX = "deck-test-duel:config:v1:";
/** A draft older than this is dropped: the duel is long over and the saved deck is the better truth. */
const DRAFT_TTL_MS = 6 * 60 * 60 * 1000;
const EDITOR_PATH = /^\/decks\/(?:new|\d+)$/;
/** The duel sends the player back to the editor with this query. Only then is a kept copy restored. */
export const TEST_DUEL_RETURN_QUERY = "from=test-duel";

export interface TestDuelLaunchConfig {
  mode: DuelMode;
  deck: DuelDeck;
  genesys?: GenesysSettings;
  shuffle: boolean;
  goFirst: boolean;
}

export interface TestDuelDraft {
  name: string;
  mode: DuelMode;
  genesys: GenesysSettings | null;
  deck: DuelDeck;
  masterOrigin: { section: "main" | "extra" | "side"; index: number } | null;
  /** The snapshot the saved deck had; null for a deck that was never saved. */
  baseline: string | null;
  savedId: number | null;
  registration: unknown;
}

export function loadTestDuelPrefs(): TestDuelPrefs {
  try {
    const raw = JSON.parse(window.localStorage.getItem(PREFS_KEY) ?? "null") as Partial<TestDuelPrefs> | null;
    return {
      shuffle: typeof raw?.shuffle === "boolean" ? raw.shuffle : DEFAULT_TEST_DUEL_PREFS.shuffle,
      goFirst: typeof raw?.goFirst === "boolean" ? raw.goFirst : DEFAULT_TEST_DUEL_PREFS.goFirst,
    };
  } catch {
    return DEFAULT_TEST_DUEL_PREFS;
  }
}

export function saveTestDuelPrefs(prefs: TestDuelPrefs): void {
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    /* A blocked store only loses the memory of the choice. */
  }
}

/** The editor path a test duel returns to, or null when the value is not an editor page. */
export function editorReturnPath(value: string | null | undefined): string | null {
  return value != null && EDITOR_PATH.test(value) ? value : null;
}

const LEFT_KEY = "deck-test-duel:left:v1";
/** Browser Back from the duel cannot carry a query, so Quit also leaves this short-lived note for the next editor visit. */
const LEFT_TTL_MS = 60 * 1000;

/** The player confirmed Quit in a test duel: the next editor visit, within a minute, is the way back. */
export function markTestDuelLeft(): void {
  try {
    window.localStorage.setItem(LEFT_KEY, String(Date.now()));
  } catch {
    /* Without it Back shows the saved deck, not the unsaved edits. */
  }
}

/** True when this editor visit is the way back from a test duel: the return query, or a fresh Quit note. The note is used once. */
export function cameBackFromTestDuel(search: string): boolean {
  let left = false;
  try {
    const at = Number(window.localStorage.getItem(LEFT_KEY));
    window.localStorage.removeItem(LEFT_KEY);
    left = Number.isFinite(at) && at > 0 && Date.now() - at <= LEFT_TTL_MS;
  } catch {
    /* No note. */
  }
  return left || new URLSearchParams(search).get("from") === "test-duel";
}

/** The copy belongs to one signed-in user: a shared browser never shows it to another account. */
const draftKey = (viewerId: number | string, path: string) => `${DRAFT_PREFIX}${viewerId}:${path}`;

/** Keeps the editor state for `path`. Returns false when the browser refuses to store it. */
export function saveTestDuelDraft(viewerId: number | string, path: string, draft: TestDuelDraft): boolean {
  try {
    window.localStorage.setItem(draftKey(viewerId, path), JSON.stringify({ savedAt: Date.now(), draft }));
    return true;
  } catch {
    return false;
  }
}

/** Reads the kept editor state for `path` once and removes it. */
export function takeTestDuelDraft(viewerId: number | string, path: string): TestDuelDraft | null {
  try {
    const key = draftKey(viewerId, path);
    const raw = window.localStorage.getItem(key);
    if (raw == null) return null;
    window.localStorage.removeItem(key);
    const parsed = JSON.parse(raw) as { savedAt?: unknown; draft?: Partial<TestDuelDraft> };
    const draft = parsed.draft;
    if (typeof parsed.savedAt !== "number" || Date.now() - parsed.savedAt > DRAFT_TTL_MS) return null;
    if (!draft || typeof draft.name !== "string" || typeof draft.mode !== "string") return null;
    const deck = draft.deck;
    if (!deck || !Array.isArray(deck.main) || !Array.isArray(deck.extra) || !Array.isArray(deck.side)) return null;
    return {
      name: draft.name,
      mode: draft.mode,
      genesys: draft.genesys ?? null,
      deck,
      masterOrigin: draft.masterOrigin ?? null,
      baseline: typeof draft.baseline === "string" ? draft.baseline : null,
      savedId: typeof draft.savedId === "number" ? draft.savedId : null,
      registration: draft.registration,
    };
  } catch {
    return null;
  }
}

export function rememberTestDuelReturn(slug: string, path: string): void {
  try {
    window.localStorage.setItem(RETURN_PREFIX + slug, JSON.stringify({ savedAt: Date.now(), path }));
  } catch {
    /* Without it the duel sends the player to the deck list. */
  }
}

/** The raw editor path a test duel started from, without the return query, or null if unknown/expired. */
export function testDuelRawReturnPath(slug: string): string | null {
  try {
    const raw = window.localStorage.getItem(RETURN_PREFIX + slug);
    const parsed = raw ? (JSON.parse(raw) as { savedAt?: unknown; path?: unknown }) : null;
    if (parsed && typeof parsed.savedAt === "number" && Date.now() - parsed.savedAt <= DRAFT_TTL_MS) {
      return editorReturnPath(typeof parsed.path === "string" ? parsed.path : null);
    }
  } catch {
    /* Unknown. */
  }
  return null;
}

/** Where the test duel `slug` sends the player when it ends: the editor page it started from (marked as a return), or the deck list. */
export function testDuelReturnPath(slug: string): string {
  const path = testDuelRawReturnPath(slug);
  return path ? `${path}?${TEST_DUEL_RETURN_QUERY}` : "/decks";
}

export function rememberTestDuelConfig(slug: string, config: TestDuelLaunchConfig): void {
  try {
    window.localStorage.setItem(CONFIG_PREFIX + slug, JSON.stringify({ savedAt: Date.now(), config }));
  } catch {
    /* Without it Rematch is simply unavailable for this session. */
  }
}

export function loadTestDuelConfig(slug: string): TestDuelLaunchConfig | null {
  try {
    const raw = window.localStorage.getItem(CONFIG_PREFIX + slug);
    if (raw == null) return null;
    const parsed = JSON.parse(raw) as { savedAt?: unknown; config?: Partial<TestDuelLaunchConfig> };
    const config = parsed.config;
    if (typeof parsed.savedAt !== "number" || Date.now() - parsed.savedAt > DRAFT_TTL_MS) return null;
    if (!config || (config.mode !== "normal" && config.mode !== "domain")) return null;
    const deck = config.deck;
    if (!deck || !Array.isArray(deck.main) || !Array.isArray(deck.extra) || !Array.isArray(deck.side)) return null;
    return {
      mode: config.mode,
      deck,
      ...(config.genesys && typeof config.genesys.pointCap === "number" ? { genesys: { pointCap: config.genesys.pointCap } } : {}),
      shuffle: typeof config.shuffle === "boolean" ? config.shuffle : true,
      goFirst: typeof config.goFirst === "boolean" ? config.goFirst : true,
    };
  } catch {
    return null;
  }
}

export function forgetTestDuelConfig(slug: string): void {
  try {
    window.localStorage.removeItem(CONFIG_PREFIX + slug);
  } catch {
    /* Nothing to remove. */
  }
}

/** Drops kept copies, return notes, and rematch configs that are past their time, whoever they belong to. */
export function pruneTestDuelStorage(): void {
  try {
    const store = window.localStorage;
    for (let index = store.length - 1; index >= 0; index--) {
      const key = store.key(index);
      if (key == null || !(key.startsWith(DRAFT_PREFIX) || key.startsWith(RETURN_PREFIX) || key.startsWith(CONFIG_PREFIX))) continue;
      let savedAt: unknown = null;
      try { savedAt = (JSON.parse(store.getItem(key) ?? "null") as { savedAt?: unknown } | null)?.savedAt; } catch { /* Unreadable: drop it. */ }
      if (typeof savedAt !== "number" || Date.now() - savedAt > DRAFT_TTL_MS) store.removeItem(key);
    }
  } catch {
    /* A blocked store has nothing to clean. */
  }
}

export function forgetTestDuelReturn(slug: string): void {
  try {
    window.localStorage.removeItem(RETURN_PREFIX + slug);
  } catch {
    /* Nothing to remove. */
  }
}
