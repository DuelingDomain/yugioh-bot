import { loadEngineCatalog, type EngineCatalogCard } from "./engine-card-catalog.js";
import { log } from "../observability/index.js";
import { isExtraDeckCard as classifyExtraDeckCard } from "../duels/extra-deck.js";
import type Database from "better-sqlite3";
import type { Card } from "../types/index.js";
import { foldCardText } from "../duels/card-query.js";
import { canonicalCardCode, type CardIdentityCatalog } from "../duels/pool.js";
import { deckEngineDataDirectory, loadArtworkIdentityCatalog, mainArtworkId, type CardArtwork } from "./card-artworks.js";
import { CardDataError, CardFetchError, CardFetchLimitError, fetchCardResource, isCardFetchError } from "./card-fetch.js";
import { createCardLookupBudget, takeCardLookup, type CardLookupBudget } from "./card-lookup-budget.js";
import { createImportedCardNameMatcher, normalizeImportedCardName, straightenCardQuotes } from "./card-name-match.js";
import { assertGenesysSync, completeGenesysSync, createGenesysPointsReader, genesysSyncGeneration, genesysSyncIncomplete, parseGenesysPointsSnapshot, publishGenesysPointsSnapshot, type GenesysSnapshotOptions } from "./genesys-points.js";

type CardSet = {
  set_name: string;
};

type ArtworkRow = {
  card_id: number;
  artwork_id: number;
  image_url: string;
  image_url_small: string;
  image_url_cropped: string | null;
  is_main: number;
  source: "api" | "engine";
};

function mergeCardSets(...groups: CardSet[][]): CardSet[] {
  return [...new Map(groups.flat().map((set) => [set.set_name, set])).values()];
}

type YgoprodeckSetInfo = {
  set_name: string;
  set_code: string;
  num_of_cards: number;
  tcg_date?: string;
};

type YgoprodeckCard = {
  id: number;
  name: string;
  type: string;
  frameType: string;
  desc?: string;
  atk?: number;
  def?: number;
  attribute?: string;
  level?: number;
  archetype?: string;
  race?: string;
  card_images: Array<{
    id?: number;
    image_url: string;
    image_url_small: string;
    image_url_cropped?: string;
  }>;
  card_sets?: CardSet[];
};

type FetchLike = (
  input: string | URL | globalThis.Request,
  init?: globalThis.RequestInit,
) => Promise<Pick<Response, "ok" | "json"> & Partial<Pick<Response, "status">>>;

export type CardCatalogCard = Card;

export interface CardNameResolution {
  name: string;
  card?: CardCatalogCard;
  corrected?: { from: string; to: string };
  /** At least one search for this unresolved name was skipped because its allowance was exhausted. */
  lookupLimited?: true;
}

export type SyncDraftPoolInput = {
  setNames: string[];
  customCardIds?: number[];
  includeNames: string[];
  excludeNames: string[];
};

const YGOPRODECK_API_URL = "https://db.ygoprodeck.com/api/v7/cardinfo.php";
const YGOPRODECK_CARDSETS_URL = "https://db.ygoprodeck.com/api/v7/cardsets.php";
const YGOPRODECK_ARCHETYPES_URL = "https://db.ygoprodeck.com/api/v7/archetypes.php";
const warnedArtworkConflicts = new Set<string>();
/** Longest time one catalog write batch keeps the SQLite write lock before it commits. */
const CATALOG_BATCH_MS = 50;
/** Pause between batches. Longer than the 100 ms a waiting SQLite writer sleeps, so it gets a turn in each pause. */
const CATALOG_PAUSE_MS = 110;
const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** The stored main of a code. `oneCard`: the codes of a response are surely one card, as in a full list. */
type ParentOf = ((id: number) => number | undefined) & { oneCard?: boolean };

/** Every code that a response names for one card: its passcode and its artworks. */
const codesOf = (card: YgoprodeckCard) => [...new Set([card.id, ...card.card_images.map((image) => image.id ?? card.id)])];

const engineFamilies = new WeakMap<CardIdentityCatalog, Map<number, number[]>>();
/** The other codes that the engine has for the card whose main is `main`. */
function engineAliases(main: number, identity: CardIdentityCatalog): number[] {
  let families = engineFamilies.get(identity);
  if (!families) {
    families = new Map();
    for (const id of identity.keys()) {
      const family = canonicalCardCode(id, identity);
      if (family === id) continue;
      const codes = families.get(family);
      if (codes) codes.push(id); else families.set(family, [id]);
    }
    engineFamilies.set(identity, families);
  }
  return families.get(main) ?? [];
}

function normalizeName(name: string) {
  return name.trim().toLowerCase();
}

const engineNames = new WeakMap<CardIdentityCatalog, Map<string, number | null>>();
/** The engine's original card with this name, when there is exactly one. */
function engineOriginal(name: string, identity: CardIdentityCatalog): number | undefined {
  let originals = engineNames.get(identity);
  if (!originals) {
    originals = new Map();
    for (const [id, card] of identity) {
      // A card that is only treated as another name is an original of its own name.
      if (canonicalCardCode(id, identity) !== id) continue;
      const key = normalizeName(card.name);
      originals.set(key, originals.has(key) ? null : id);
    }
    engineNames.set(identity, originals);
  }
  return originals.get(normalizeName(name)) ?? undefined;
}

function isTransientFetchFailure(error: unknown): error is CardFetchError {
  return isCardFetchError(error) && !(error instanceof CardFetchLimitError) && (error.status == null || error.status === 429 || (error.status >= 500 && error.status < 600));
}

/**
 * Orders cards for a typed name: the exact name first, then names that start with it, then names that
 * contain it, then names that have every word in any order. Case, accents and punctuation do not matter,
 * so "blue eyes" matches "Blue-Eyes White Dragon". Shorter names come before longer ones in a tier.
 */
export function rankCardsByName<T extends { name: string }>(cards: readonly T[], query: string): T[] {
  const phrase = foldCardText(query);
  const words = phrase.split(" ").filter(Boolean);
  const tier = (name: string) => {
    if (name === phrase) return 0;
    if (name.startsWith(phrase)) return 1;
    if (name.includes(phrase)) return 2;
    if (words.every((word) => name.includes(word))) return 3;
    return 4;
  };
  return cards
    .map((card) => ({ card, name: foldCardText(card.name) }))
    .map((entry) => ({ ...entry, tier: tier(entry.name) }))
    .sort((a, b) => a.tier - b.tier || a.name.length - b.name.length || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((entry) => entry.card);
}

/** Compatibility name for the shared deck-building rule. */
export const isExtraDeckFrame = classifyExtraDeckCard;

function isExtraDeckCard(card: YgoprodeckCard) {
  return isExtraDeckFrame(card);
}

function mapCard(row: any, activeGenesysRevision?: string): CardCatalogCard {
  return {
    ygoprodeckId: row.ygoprodeck_id,
    prerelease: row.is_prerelease === 1,
    catalogSource: row.catalog_source ?? "api",
    race: row.race ?? undefined,
    setcodes: JSON.parse(row.setcodes_json ?? "[]"),
    isExtraDeck: isExtraDeckFrame({ type: row.type, frameType: row.frame_type }),
    canonicalCardId: row.card_id ?? row.ygoprodeck_id,
    genesysPoints: activeGenesysRevision && row.genesys_revision === activeGenesysRevision ? row.genesys_points ?? null : null,
    genesysRevision: activeGenesysRevision && row.genesys_revision === activeGenesysRevision ? row.genesys_revision : null,
    name: row.name,
    type: row.type,
    frameType: row.frame_type,
    effectText: row.effect_text ?? "",
    atk: row.atk ?? undefined,
    def: row.def ?? undefined,
    attribute: row.attribute ?? undefined,
    level: row.level ?? undefined,
    imageUrl: row.image_url,
    imageUrlSmall: row.image_url_small,
    imageUrlCropped: row.image_url_cropped ?? undefined,
    cardSets: JSON.parse(row.card_sets_json),
    cachedAt: row.cached_at,
    archetype: row.archetype ?? undefined,
  };
}

export function createCardCatalogService(
  db: Database.Database,
  options: { fetch?: FetchLike; identityCatalog?: CardIdentityCatalog; memberId?: number } = {},
) {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const genesys = createGenesysPointsReader(db);
  let identity = options.identityCatalog;
  const engineIdentity = () => identity ??= loadArtworkIdentityCatalog(deckEngineDataDirectory(db.name));
  const engineCards = () => loadEngineCatalog(deckEngineDataDirectory(db.name));
  const mainId = (card: YgoprodeckCard, parentOf: ParentOf): number | undefined => {
    const proven = mainArtworkId(card, engineIdentity());
    if (proven !== undefined) return proven;
    const previous = new Set<number>();
    for (const id of [card.id, ...card.card_images.map((art) => art.id ?? card.id)]) {
      const parent = parentOf(id);
      if (parent !== undefined) previous.add(parent);
    }
    if (previous.size === 1) return [...previous][0];
    // Only engine evidence, or a full list that names each of these mains, may merge distinct artwork families.
    // Preserve ambiguous rows and let the rest of a healthy sync save.
    if (previous.size > 1 && !(parentOf.oneCard && [...previous].every((id) => codesOf(card).includes(id)))) {
      const mains = [...previous].sort((a, b) => a - b).join(", ");
      if (!warnedArtworkConflicts.has(mains)) {
        warnedArtworkConflicts.add(mains);
        log("warn", "[card-catalog] Skipping card: conflicting artwork mains need engine identity.");
      }
      return undefined;
    }
    if (card.card_images.some((art) => (art.id ?? card.id) === card.id)) return card.id;
    return Math.min(card.id, ...card.card_images.map((art) => art.id ?? card.id));
  };

  const fetchCardsWith = (params: Record<string, string>, lookupBudget?: CardLookupBudget, genesysOptions?: GenesysSnapshotOptions): Promise<YgoprodeckCard[]> => {
    if (lookupBudget && !takeCardLookup(lookupBudget)) return Promise.resolve([]);
    const url = new URL(YGOPRODECK_API_URL);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return fetchCardResource(url, fetchImpl, async (response) => {
      if (response.status === 400) {
        let payload: { error?: unknown } | null;
        try { payload = await response.json() as typeof payload; }
        catch { throw new CardFetchError(1, 400); }
        // A missing set is an invalid draft pool, even if the API uses its
        // generic no-result message. Only card lookups may return no match.
        if (!params.cardset && typeof payload?.error === "string" && payload.error.startsWith("No card matching your query")) return [];
        throw new CardFetchError(1, 400);
      }
      const payload = await response.json() as { data?: YgoprodeckCard[] };
      if (params.format === "genesys") parseGenesysPointsSnapshot(payload, genesysOptions);
      if (!Array.isArray(payload.data) || payload.data.some((card) =>
        !Number.isSafeInteger(card.id) || card.id <= 0 || typeof card.name !== "string" || typeof card.type !== "string"
        || typeof card.frameType !== "string" || !Array.isArray(card.card_images)
        || [card.atk, card.def, card.level].some((value) => value != null && !Number.isFinite(value))
        || [card.desc, card.attribute, card.archetype, card.race].some((value) => value != null && typeof value !== "string")
        || (card.card_sets != null && (!Array.isArray(card.card_sets) || card.card_sets.some((set) => typeof set.set_name !== "string")))
        || card.card_images.some((image) => typeof image.image_url !== "string" || typeof image.image_url_small !== "string"
          || (image.id != null && (!Number.isSafeInteger(image.id) || image.id <= 0))))) {
        throw new CardDataError();
      }
      return payload.data;
    }, [400], options.memberId);
  };

  const fetchCards = (searchParam: "cardset" | "id" | "name" | "fname", value: string, lookupBudget?: CardLookupBudget) =>
    fetchCardsWith({ [searchParam]: value }, lookupBudget);

  // Passcode responses can contain only the requested image. Exact-name
  // responses include the released alternatives; retain both sets of images.
  const enrichArtworkFamilies = async (cards: YgoprodeckCard[]): Promise<YgoprodeckCard[]> => {
    // One exact-name request per 20 cards (pipe-separated names), so a long list does not send one per card.
    // Extra artwork discovery is optional. Keep the usable ID response if
    // the API is offline or rate limited; a later bulk sync can fill it.
    // It must not spend the budget needed to resolve other cards.
    const names: YgoprodeckCard[] = [];
    for (let offset = 0; offset < cards.length; offset += 20) {
      const chunk = cards.slice(offset, offset + 20);
      try { names.push(...await fetchCardsWith({ name: [...new Set(chunk.map((card) => card.name))].join("|") })); }
      catch { /* keep the ID responses of this chunk */ }
    }
    const enriched: YgoprodeckCard[] = [];
    for (const card of cards) {
      const named = names.find((candidate) => normalizeName(candidate.name) === normalizeName(card.name) && candidate.type === card.type);
      const images = new Map((named?.card_images ?? []).map((image) => [image.id ?? named!.id, image]));
      for (const image of card.card_images) {
        const artworkId = image.id ?? card.id;
        const previous = images.get(artworkId);
        images.set(artworkId, { ...previous, ...image, image_url_cropped: image.image_url_cropped ?? previous?.image_url_cropped });
      }
      enriched.push({ ...(named ?? card), card_images: [...images.values()],
        card_sets: mergeCardSets(card.card_sets ?? [], named?.card_sets ?? []) });
    }
    return enriched;
  };
  const fetchArtworkFamily = async (id: number, lookupBudget?: CardLookupBudget, enrichArtwork = true) => {
    const cards = await fetchCardsWith({ id: String(id) }, lookupBudget);
    if (cards.length > 0) return enrichArtwork ? enrichArtworkFamilies(cards) : cards;
    // Engine-only IDs can have images but no API ID result. Use their validated
    // original's printed name only after the ID endpoint reports no match.
    const engine = engineIdentity();
    if (canonicalCardCode(id, engine) !== id) return fetchCardsWith({ name: engine.get(id)!.name }, lookupBudget);
    return [];
  };

  const upsertCard = db.prepare(
    `
      insert into card_catalog (
        ygoprodeck_id,
        name,
        type,
        frame_type,
        effect_text,
        atk,
        def,
        attribute,
        level,
        image_url,
        image_url_small,
        card_sets_json,
        cached_at,
        archetype,
        race,
        setcodes_json,
        is_extra_deck,
        is_prerelease,
        catalog_source
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(ygoprodeck_id) do update set
        name = excluded.name,
        type = excluded.type,
        frame_type = excluded.frame_type,
        effect_text = excluded.effect_text,
        atk = excluded.atk,
        def = excluded.def,
        attribute = excluded.attribute,
        level = excluded.level,
        image_url = excluded.image_url,
        image_url_small = excluded.image_url_small,
        card_sets_json = excluded.card_sets_json,
        cached_at = excluded.cached_at,
        archetype = excluded.archetype,
        race = excluded.race,
        setcodes_json = excluded.setcodes_json,
        is_extra_deck = excluded.is_extra_deck,
        is_prerelease = excluded.is_prerelease,
        catalog_source = excluded.catalog_source
    `,
  );

  const upsertArtwork = db.prepare(`insert into card_artworks
    (card_id, artwork_id, image_url, image_url_small, image_url_cropped, is_main) values (?, ?, ?, ?, ?, ?)
    on conflict(artwork_id) do update set card_id = excluded.card_id, image_url = excluded.image_url,
      image_url_small = excluded.image_url_small, image_url_cropped = excluded.image_url_cropped,
      is_main = excluded.is_main, source = 'api'`);
  const artworkById = db.prepare("select * from card_artworks where artwork_id = ?");
  const artworksByCard = db.prepare("select * from card_artworks where card_id = ? order by is_main desc, artwork_id");

  /** The main card an API card belongs to, and the families that move to it. */
  const planFamily = (card: YgoprodeckCard, parentOf: ParentOf) => {
    if (card.card_images.length === 0) return undefined;
    const cardId = mainId(card, parentOf);
    if (cardId === undefined) return undefined;
    // A narrower response must not remove previously discovered artworks.
    const previousParents = new Set<number>([cardId]);
    // A stored family of the same card moves too, also when the response does not name its codes.
    for (const id of [...codesOf(card), ...engineAliases(cardId, engineIdentity())]) {
      const parent = parentOf(id);
      if (parent !== undefined) previousParents.add(parent);
    }
    return { cardId, previousParents };
  };

  /** Stored card families, read from the database or from a copy in memory. */
  interface Families {
    parentOf: ParentOf;
    isMain: (id: number) => boolean;
    members: (parent: number) => number[];
    hasRow: (id: number) => boolean;
  }
  const storedFamilies: Families = {
    parentOf: (id) => (artworkById.get(id) as ArtworkRow | undefined)?.card_id,
    isMain: (id) => (artworkById.get(id) as ArtworkRow | undefined)?.is_main === 1,
    members: (parent) => (artworksByCard.all(parent) as ArtworkRow[]).map((row) => row.artwork_id),
    hasRow: (id) => !!catalogRowById.get(id),
  };

  /** The codes that caching the card would add or give to another card, and undefined when there are none. */
  const familyChange = (card: YgoprodeckCard, stored: Families, parentOf: ParentOf = stored.parentOf) => {
    const family = planFamily(card, parentOf);
    if (!family) return undefined;
    const { cardId, previousParents } = family;
    const ids = new Set([cardId, ...codesOf(card), ...[...previousParents].flatMap(stored.members)]);
    const differs = [...ids].some((id) => !stored.hasRow(id) || stored.parentOf(id) !== cardId || stored.isMain(id) !== (id === cardId));
    return differs ? { cardId, ids } : undefined;
  };

  const noParent: ParentOf = () => undefined;

  /**
   * The family of a code: the engine main when the engine knows the code, else the engine main of its stored parent.
   * Every rule that asks whether two codes are one card uses this, not the codes themselves.
   */
  const familyOf = (id: number, parentOf: ParentOf = storedFamilies.parentOf): number => {
    const engine = engineIdentity();
    return canonicalCardCode(engine.has(id) ? id : parentOf(id) ?? id, engine);
  };

  /**
   * A full list names every code of each card. A stored mapping must not join two cards that the list has as two,
   * or one wrong mapping rejects every later list. Stored families that it has as one card join.
   */
  const listParents = (card: YgoprodeckCard, listed: ReadonlyMap<number, number>, parentOf: ParentOf): ParentOf => {
    const own = listed.get(familyOf(card.id, noParent));
    return Object.assign((id: number) => {
      const parent = parentOf(id);
      if (parent === undefined) return undefined;
      const other = listed.get(familyOf(parent, noParent));
      return other === undefined || other === own ? parent : undefined;
    }, { oneCard: true });
  };

  /**
   * The engine's card of a stored family: the original of its main code, or, when the engine does not know that
   * code, the one engine original with the stored name. An alias to a card with another name is not the same card.
   */
  const engineCardOf = (main: number, name: string): number => {
    const engine = engineIdentity();
    return engine.has(main) ? familyOf(main, noParent) : engineOriginal(name, engine) ?? main;
  };

  /** A family is listed when the published list gave points to one of its codes. */
  const listedFamily = db.prepare(`select 1 from card_catalog where genesys_revision = ?
    and ygoprodeck_id in (select artwork_id from card_artworks where card_id = ? union select ?) limit 1`);

  /**
   * An ordinary response names only some cards. It must not join two cards that the published list has as two;
   * only a publication does that. A family moves as a whole to a new main of the same card, with its points.
   * This returns the part of the response that may be written.
   */
  const guardOrdinary = (card: YgoprodeckCard): { card: YgoprodeckCard; parentOf: ParentOf } => {
    const revision = genesys.list()?.revision;
    const family = revision ? planFamily(card, storedFamilies.parentOf) : undefined;
    if (!revision || !family) return { card, parentOf: storedFamilies.parentOf };
    const target = family.cardId;
    const engine = engineIdentity();
    const engineMain = (id: number) => familyOf(id, noParent);
    const storedMain = (id: number) => storedFamilies.parentOf(id) ?? id;
    const listed = (main: number) => !!listedFamily.get(revision, main, main);
    const own = storedMain(target);
    // The mains of listed families that the response names as parts of this card.
    const claimed = codesOf(card).filter((code) => storedMain(code) === code && listed(code));
    const sameCard = (main: number) => {
      if (engineMain(main) === engineMain(target)) return true;
      if (engine.has(main) && engine.has(target)) return false;
      // The engine does not know. The catalog, or the response, says that they are one card.
      return main === own || (claimed.length === 1 && claimed[0] === main && !listed(own));
    };
    const foreign = (id: number) => {
      if (engine.has(id) && engineMain(id) === engineMain(target)) return false;
      const main = storedFamilies.parentOf(id) ?? storedMain(engineMain(id));
      return listed(main) && !sameCard(main);
    };
    return {
      card: { ...card, id: foreign(card.id) ? target : card.id,
        card_images: card.card_images.map((image) => ({ ...image, id: image.id ?? card.id })).filter((image) => !foreign(image.id)) },
      parentOf: (id) => {
        const parent = storedFamilies.parentOf(id);
        return parent === undefined || foreign(parent) ? undefined : parent;
      },
    };
  };

  /**
   * Give the rows of a family the published points that it has: those of its main, else of another row. A new main
   * of the same card, or a row that moved to the family, keeps them.
   */
  const sharePoints = db.prepare(`with held as (
      select c.genesys_points as points, c.genesys_revision as revision from card_artworks a
      join card_catalog c on c.ygoprodeck_id = a.artwork_id
      join genesys_points_meta m on m.id = 1 and m.revision = c.genesys_revision
      where a.card_id = @cardId order by a.is_main desc limit 1)
    update card_catalog set genesys_points = held.points, genesys_revision = held.revision from held
    where ygoprodeck_id in (select artwork_id from card_artworks where card_id = @cardId)
      and (card_catalog.genesys_revision is not held.revision or card_catalog.genesys_points is not held.points)`);

  /** Rises with every card and artwork write, from any process. */
  const catalogRevision = () =>
    (db.prepare("select revision from card_catalog_revision where id = 1").get() as { revision: number }).revision;

  /** The cards of a list that add codes or move artworks, in list order. Reads only, and works in memory. */
  const planFamilies = (cards: YgoprodeckCard[], listed: ReadonlyMap<number, number>) => {
    const revision = catalogRevision();
    const mapping = new Map<number, { parent: number; main: boolean }>();
    const members = new Map<number, Set<number>>();
    const move = (id: number, parent: number, main: boolean) => {
      members.get(mapping.get(id)?.parent!)?.delete(id);
      mapping.set(id, { parent, main });
      if (!members.has(parent)) members.set(parent, new Set());
      members.get(parent)!.add(id);
    };
    for (const row of db.prepare("select artwork_id, card_id, is_main from card_artworks").all() as
      Array<{ artwork_id: number; card_id: number; is_main: number }>) move(row.artwork_id, row.card_id, row.is_main === 1);
    const rows = new Set((db.prepare("select ygoprodeck_id from card_catalog").all() as Array<{ ygoprodeck_id: number }>)
      .map((row) => row.ygoprodeck_id));
    const planned: Families = {
      parentOf: (id) => mapping.get(id)?.parent,
      isMain: (id) => mapping.get(id)?.main === true,
      members: (parent) => [...members.get(parent) ?? []],
      hasRow: (id) => rows.has(id),
    };
    const changed: YgoprodeckCard[] = [];
    for (const card of cards) {
      const change = familyChange(card, planned, listParents(card, listed, planned.parentOf));
      if (!change) continue;
      changed.push(card);
      for (const id of change.ids) {
        move(id, change.cardId, id === change.cardId);
        rows.add(id);
      }
    }
    return { revision, changed };
  };

  /**
   * Add new codes and move artworks. Call it inside the publication transaction, so that families and points
   * change together. The plan is from before the lock; it is made again when a card row changed since.
   */
  const applyFamilies = (cards: YgoprodeckCard[], listed: ReadonlyMap<number, number>,
    plan: ReturnType<typeof planFamilies>) => {
    const { changed } = plan.revision === catalogRevision() ? plan : planFamilies(cards, listed);
    const engine = engineCards();
    for (const card of changed) syncCard(card, engine, true, listParents(card, listed, storedFamilies.parentOf));
  };

  const clearMain = db.prepare("update card_artworks set is_main = 0 where artwork_id = ?");
  const moveArtwork = db.prepare("update card_artworks set card_id = ?, is_main = ? where artwork_id = ?");
  const markEngineArtwork = db.prepare("update card_artworks set source = 'engine' where artwork_id = ?");

  /**
   * Bring one API card and its artwork family up to date, writing only rows that differ (`cached_at` alone is
   * not a difference). With `write` false this only reads, and says whether a write is necessary.
   */
  const syncCard = (card: YgoprodeckCard, engine: ReturnType<typeof engineCards>, write: boolean,
    parentOf: ParentOf = storedFamilies.parentOf): { cardId?: number; changed: boolean } => {
    const family = planFamily(card, parentOf);
    if (!family) return { changed: false };
    const { cardId, previousParents } = family;
    let changed = false;
    const apply = (run: () => unknown) => { changed = true; if (write) run(); };
    const images = new Map(card.card_images.map((image) => [image.id ?? card.id, image]));
    const known = [...previousParents].flatMap((id) => artworksByCard.all(id)) as ArtworkRow[];
    for (const image of known) {
      if (image.source === "engine") continue;
      if (!images.has(image.artwork_id)) images.set(image.artwork_id, { id: image.artwork_id,
        image_url: image.image_url, image_url_small: image.image_url_small, image_url_cropped: image.image_url_cropped ?? undefined });
      else if (!images.get(image.artwork_id)?.image_url_cropped && image.image_url_cropped) {
        images.get(image.artwork_id)!.image_url_cropped = image.image_url_cropped;
      }
    }
    // The passcode joins the family, so that a list gives it points. Without an image of its own it takes a stored
    // one or the first of the card, and is not offered as artwork.
    const unlisted = card.id !== cardId && !images.has(card.id);
    if (unlisted) {
      const own = known.find((art) => art.artwork_id === card.id);
      images.set(card.id, own ? { id: card.id, image_url: own.image_url, image_url_small: own.image_url_small,
        image_url_cropped: own.image_url_cropped ?? undefined } : { ...card.card_images[0], id: card.id });
    }
    const synthesizedMain = !images.has(cardId);
    if (synthesizedMain) images.set(cardId, { id: cardId,
      image_url: `https://images.ygoprodeck.com/images/cards/${cardId}.jpg`,
      image_url_small: `https://images.ygoprodeck.com/images/cards_small/${cardId}.jpg`,
      image_url_cropped: `https://images.ygoprodeck.com/images/cards_cropped/${cardId}.jpg` });

    const rows = new Map([...new Set([...images.keys(), ...known.map((image) => image.artwork_id)])]
      .map((id) => [id, catalogRowById.get(id) as Record<string, unknown> | undefined] as const));
    const cardSets = JSON.stringify(mergeCardSets([...images.keys()].flatMap((id) => {
      const row = rows.get(id);
      return row ? JSON.parse(row.card_sets_json as string) as CardSet[] : [];
    }), card.card_sets ?? []));
    const cachedAt = new Date().toISOString();

    for (const [artworkId, image] of images) {
      const values = {
        name: card.name,
        type: card.type,
        frame_type: card.frameType,
        effect_text: card.desc ?? "",
        atk: card.atk ?? null,
        def: card.def ?? null,
        attribute: card.attribute ?? null,
        level: card.level ?? null,
        image_url: image.image_url,
        image_url_small: image.image_url_small,
        card_sets_json: cardSets,
        cached_at: cachedAt,
        archetype: card.archetype ?? null,
        race: card.race ?? null,
        setcodes_json: engine.get(cardId)?.metadata.setcodes_json ?? "[]",
        is_extra_deck: Number(isExtraDeckCard(card)),
        is_prerelease: Number(engine.get(artworkId)?.prerelease ?? false),
        catalog_source: "api",
      };
      const row = rows.get(artworkId);
      if (!row || Object.entries(values).some(([column, value]) => column !== "cached_at" && row[column] !== value)) {
        apply(() => upsertCard.run(artworkId, ...Object.values(values)));
      }
    }

    // All foreign-key targets exist before artwork mappings are written. A family has one main at a time,
    // so clear a main that moves before another row takes its place.
    for (const art of known) {
      if (art.is_main === 1 && (art.artwork_id !== cardId || art.card_id !== cardId)) apply(() => clearMain.run(art.artwork_id));
    }
    // Retained engine-only arts are deliberately absent from API images, but
    // must follow a reconciled family main without gaining API provenance.
    for (const art of known) {
      if (art.source === "engine" && !images.has(art.artwork_id)
        && (art.card_id !== cardId || art.is_main !== Number(art.artwork_id === cardId))) {
        apply(() => moveArtwork.run(cardId, Number(art.artwork_id === cardId), art.artwork_id));
      }
    }
    for (const [artworkId, image] of images) {
      const values = [cardId, artworkId, image.image_url, image.image_url_small, image.image_url_cropped ?? null,
        Number(artworkId === cardId)] as const;
      const source = (synthesizedMain && artworkId === cardId) || (unlisted && artworkId === card.id) ? "engine" : "api";
      const art = artworkById.get(artworkId) as ArtworkRow | undefined;
      if (art && art.card_id === cardId && art.image_url === values[2] && art.image_url_small === values[3]
        && art.image_url_cropped === values[4] && art.is_main === values[5] && art.source === source) continue;
      apply(() => {
        upsertArtwork.run(...values);
        if (source === "engine") markEngineArtwork.run(artworkId);
      });
    }
    return { cardId, changed };
  };

  /**
   * Cache API cards. The write lock is held for one short batch at a time, with a pause between batches for
   * other writers, and not at all for cards that are already current. Each card family is written in one
   * transaction, so an interrupted call leaves whole families and the next call continues.
   */
  const upsertCards = async (cards: YgoprodeckCard[], limits: {
    /** Runs in each write batch, and stops the call when it throws. */
    assertCurrent?: () => void;
    /** Leave this card unchanged. Asked again inside the write batch. */
    skips?: (card: YgoprodeckCard) => boolean;
    parents?: (card: YgoprodeckCard) => ParentOf;
  } = {}): Promise<number[]> => {
    const savedIds = new Set<number>();
    const engine = engineCards();
    let next = 0;
    const save = (write: boolean) => {
      if (limits.skips?.(cards[next])) { next++; return false; }
      // A list sync gives its own rule in `parents`; every other caller has only part of the cards.
      const view: ReturnType<typeof guardOrdinary> = limits.parents
        ? { card: cards[next], parentOf: limits.parents(cards[next]) } : guardOrdinary(cards[next]);
      const result = syncCard(view.card, engine, write, view.parentOf);
      // A list sync does not change a family here, so its publication already gave these rows their points.
      if (write && result.changed && !limits.parents) sharePoints.run({ cardId: result.cardId });
      if (write || !result.changed) {
        if (result.cardId !== undefined) savedIds.add(result.cardId);
        // A refused response must not hide the card that the catalog already has under this name.
        else if (view.card !== cards[next]) {
          for (const id of codesOf(cards[next]).map(canonicalId)) {
            const row = catalogRowById.get(id) as { name: string } | undefined;
            if (row && normalizeName(row.name) === normalizeName(cards[next].name)) savedIds.add(id);
          }
        }
        next++;
      }
      return result.changed;
    };
    const writeBatch = db.transaction(() => {
      limits.assertCurrent?.();
      const start = performance.now();
      do save(true); while (next < cards.length && performance.now() - start < CATALOG_BATCH_MS);
      return performance.now() - start;
    });
    let readingSince = performance.now();
    while (next < cards.length) {
      if (save(false)) {
        const held = writeBatch.immediate();
        if (next < cards.length) await pause(Math.max(CATALOG_PAUSE_MS, held));
        readingSince = performance.now();
      } else if (performance.now() - readingSince >= CATALOG_BATCH_MS) {
        await pause(0);
        readingSince = performance.now();
      }
    }
    // A later response can move an earlier fallback family to a proven main.
    return [...new Set([...savedIds].map(canonicalId))];
  };

  const findByIds = (ids: number[]): CardCatalogCard[] => {
    if (ids.length === 0) {
      return [];
    }

    const lookupIds = [...new Set(ids.flatMap((id) => [id, canonicalId(id)]))];
    const rows = db
      .prepare(
        `
          select * from card_catalog
          where ygoprodeck_id in (${lookupIds.map(() => "?").join(", ")})
        `,
      )
      .all(...lookupIds);
    const activeGenesysRevision = genesys.list()?.revision;
    const cardsById = new Map(rows.map((row: any) => [row.ygoprodeck_id, mapCard(row, activeGenesysRevision)]));

    return ids.map((id): CardCatalogCard | undefined => {
      const resolved = canonicalId(id);
      const original = cardsById.get(resolved) ?? cardsById.get(id);
      if (!original) return undefined;
      const artwork = artworkById.get(id) as ArtworkRow | undefined;
      const specific = cardsById.get(id);
      return { ...original, ygoprodeckId: id, canonicalCardId: resolved,
        prerelease: specific?.prerelease ?? original.prerelease, catalogSource: specific?.catalogSource ?? original.catalogSource,
        imageUrl: artwork?.image_url ?? specific?.imageUrl ?? `https://images.ygoprodeck.com/images/cards/${id}.jpg`,
        imageUrlSmall: artwork?.image_url_small ?? specific?.imageUrlSmall ?? `https://images.ygoprodeck.com/images/cards_small/${id}.jpg`,
        imageUrlCropped: artwork?.image_url_cropped ?? undefined };
    }).filter((card): card is CardCatalogCard => card !== undefined);
  };

  const canonicalId = (id: number): number => {
    const artwork = artworkById.get(id) as { card_id: number } | undefined;
    return artwork?.card_id ?? canonicalCardCode(id, engineIdentity());
  };

  const catalogRowById = db.prepare("select * from card_catalog where ygoprodeck_id = ?");
  const hasCatalogRow = (id: number): boolean => !!catalogRowById.get(id);
  const hasArtworks = (id: number): boolean => hasCatalogRow(id) && !!artworkById.get(canonicalId(id));

  // Persist explicitly requested engine artwork IDs before cubes/drafts write
  // foreign keys. Keep these out of the available-art list until API metadata
  // supplies their image record. The image route can still try their own URL.
  const ensureEngineArtwork = (id: number) => {
    if (artworkById.get(id)) return;
    const engineMain = canonicalCardCode(id, engineIdentity());
    if (engineMain === id) return;
    // The catalog may have been synced without engine data. Preserve its established
    // family main until a full sync reconciles it, just as canonicalId does.
    const originalId = canonicalId(engineMain);
    const row = catalogRowById.get(originalId) as any;
    if (!row) return;
    if (!artworkById.get(originalId)) {
      db.prepare(`insert into card_artworks (card_id,artwork_id,image_url,image_url_small,is_main,source)
        values (?, ?, ?, ?, 1, 'engine')`).run(originalId, originalId, row.image_url, row.image_url_small);
    }
    upsertCard.run(id, row.name, row.type, row.frame_type, row.effect_text, row.atk, row.def,
      row.attribute, row.level, `https://images.ygoprodeck.com/images/cards/${id}.jpg`,
      `https://images.ygoprodeck.com/images/cards_small/${id}.jpg`, row.card_sets_json, row.cached_at, row.archetype,
      row.race, row.setcodes_json, row.is_extra_deck, Number(engineCards().get(id)?.prerelease ?? (row.is_prerelease === 1)), row.catalog_source);
    db.prepare(`insert into card_artworks (card_id,artwork_id,image_url,image_url_small,image_url_cropped,is_main,source)
      values (?, ?, ?, ?, null, 0, 'engine')`).run(originalId, id,
        `https://images.ygoprodeck.com/images/cards/${id}.jpg`, `https://images.ygoprodeck.com/images/cards_small/${id}.jpg`);
  };
  const ensureEngineCard = (id: number): void => {
    if (!Number.isSafeInteger(id) || id <= 0 || hasCatalogRow(id)) return;
    const original = canonicalCardCode(id, engineIdentity());
    if (original !== id) {
      ensureEngineCard(original);
      ensureEngineArtwork(id);
      return;
    }
    const card = engineCards().get(id);
    if (!card) return;
    const values = { ygoprodeck_id: id, ...card.metadata,
      image_url: `/api/cards/${id}/image`, image_url_small: `/api/cards/${id}/image?size=small`,
      card_sets_json: "[]", cached_at: new Date().toISOString(), catalog_source: "engine", is_prerelease: Number(card.prerelease) };
    const fields = Object.keys(values);
    db.transaction(() => {
      db.prepare(`insert or ignore into card_catalog (${fields.join(",")}) values (${fields.map(() => "?").join(",")})`).run(...Object.values(values));
      db.prepare(`insert or ignore into card_artworks (card_id,artwork_id,image_url,image_url_small,image_url_cropped,is_main,source)
        values (?,?,?,?,?,1,'engine')`).run(id, id, values.image_url, values.image_url_small, `/api/cards/${id}/image?variant=cropped`);
    })();
  };
  const engineMatches = (matches: (card: EngineCatalogCard) => boolean, preserveArtwork = false): CardCatalogCard[] => {
    const ids = [...engineCards().values()].filter(matches).map(card => card.id);
    for (const id of ids) ensureEngineCard(id);
    const cards = findByIds(ids);
    if (preserveArtwork) return cards;
    const distinct = new Map<number, CardCatalogCard>();
    for (const card of cards) {
      const id = card.canonicalCardId ?? card.ygoprodeckId;
      if (!distinct.has(id) || card.ygoprodeckId === id) distinct.set(id, card);
    }
    return findByIds([...distinct.keys()]);
  };
  const ensureLegacyEngineArtwork = (id: number) => {
    const original = canonicalCardCode(id, engineIdentity());
    if (!artworkById.get(original)) ensureEngineArtwork(id);
  };

  const listArtworks = (id: number): CardArtwork[] => {
    const rows = artworksByCard.all(canonicalId(id)) as ArtworkRow[];
    return rows.filter((row) => row.source === "api").map((row) => ({ cardId: row.card_id, artworkId: row.artwork_id, imageUrl: row.image_url,
      imageUrlSmall: row.image_url_small, imageUrlCropped: row.image_url_cropped ?? undefined, isMain: row.is_main === 1 }));
  };

  const cachedCards = (matches: (card: CardCatalogCard) => boolean) => {
    const rows = db.prepare("select ygoprodeck_id from card_catalog").all() as Array<{ ygoprodeck_id: number }>;
    const cards = findByIds(rows.map((row) => row.ygoprodeck_id)).filter(matches);
    const originals = new Map<number, CardCatalogCard>();
    for (const card of cards) {
      const id = card.canonicalCardId ?? card.ygoprodeckId;
      if (!originals.has(id) || card.ygoprodeckId === id) originals.set(id, card);
    }
    return [...originals.values()];
  };
  const useCache = async <T>(fetch: () => Promise<T>, cached: () => T, usable: (value: T) => boolean): Promise<T> => {
    try { return await fetch(); }
    catch (error) {
      if (!isTransientFetchFailure(error)) throw error;
      const value = cached();
      if (!usable(value)) throw error;
      return value;
    }
  };

  return {
    /**
     * The entire unpaginated TCG points list. New codes, card families and points are published in one
     * transaction; the other card data follows in batches, and does not change a family.
     */
    async syncGenesysPoints(options: { effectiveDate?: string; expectedRevision?: string; /** Write nothing when the active list is already this one and no sync stopped part way. */ onlyIfChanged?: boolean } = {}) {
      const seenGeneration = genesysSyncGeneration(db);
      // The publication compares the size with the active list; it counts a proven split family once.
      const validation = { ...options, previousList: genesys.list() };
      const cards = await fetchCardsWith({ format: "genesys", misc: "yes" }, undefined, validation);
      const snapshot = parseGenesysPointsSnapshot({ data: cards }, validation);
      const active = genesys.list();
      if (options.onlyIfChanged && active?.revision === snapshot.revision && !genesysSyncIncomplete(db)) return active;
      // The list card of each family, as the list itself groups its codes.
      const listed = new Map(snapshot.cards.flatMap((card) =>
        [card.id, ...card.artworkIds].map((id) => [familyOf(id, noParent), card.id] as const)));
      // Before the first list, no points are live: add the families that the catalog does not have, in batches.
      if (!active) {
        await upsertCards(cards, { skips: (card) => codesOf(card)
          .flatMap((code) => [code, familyOf(code)])
          .some((id) => hasCatalogRow(id) || !!artworkById.get(id)) });
      }
      // Find the family changes, and read the engine files, before the publication takes the write lock.
      engineCards();
      const plan = planFamilies(cards, listed);
      const list = publishGenesysPointsSnapshot(db, snapshot, { canonicalId, expectedRevision: options.expectedRevision,
        seenGeneration, applyFamilies: () => applyFamilies(cards, listed, plan), cardOf: engineCardOf });
      const generation = seenGeneration + 1;
      const parents = (card: YgoprodeckCard) => listParents(card, listed, storedFamilies.parentOf);
      await upsertCards(cards, {
        assertCurrent: () => assertGenesysSync(db, generation),
        // A family that changed after the publication waits for the next publication.
        skips: (card) => !!familyChange(card, storedFamilies, parents(card)),
        parents,
      });
      completeGenesysSync(db, generation);
      return list;
    },

    /** One full API dump, one transaction per changed family; callback runs only after commit. */
    async backfillExistingArtworks(options: { afterId?: number; dryRun?: boolean; onProgress?: (id: number) => void } = {}) {
      const rows = db.prepare("select ygoprodeck_id, name, type from card_catalog").all() as Array<{ ygoprodeck_id: number; name: string; type: string }>;
      const key = (card: { name: string; type: string }) => JSON.stringify([normalizeName(card.name), card.type]);
      const wanted = new Set(rows.map(key));
      const cards = (await fetchCardsWith({})).filter(card => wanted.has(key(card))).sort((a, b) => a.id - b.id);
      const matched = new Set(cards.map(key));
      const unmatched = rows.filter(row => !matched.has(key(row))).map(row => row.ygoprodeck_id).sort((a, b) => a - b);
      if (options.dryRun) return { synced: 0, wouldSync: cards.filter(card => card.id > (options.afterId ?? 0)).length, unmatched };
      let synced = 0;
      let runningSince = performance.now();
      for (const card of cards) {
        if (card.id <= (options.afterId ?? 0)) continue;
        synced += (await upsertCards([card])).length;
        options.onProgress?.(card.id);
        if (performance.now() - runningSince >= CATALOG_BATCH_MS) {
          await pause(CATALOG_PAUSE_MS);
          runningSince = performance.now();
        }
      }
      return { synced, unmatched };
    },

    async syncDraftPool(input: SyncDraftPoolInput, options: { lookupBudget?: CardLookupBudget } = {}) {
      const distinctCustomIds = [...new Set(input.customCardIds ?? [])];
      const engine = engineCards();
      for (const id of distinctCustomIds) {
        if (engine.get(id)?.prerelease) ensureEngineCard(id);
        ensureLegacyEngineArtwork(id);
      }
      const cachedIds: number[] = [];
      const load = async (fetch: () => Promise<YgoprodeckCard[]>, cached: () => CardCatalogCard[],
        usable = (cards: CardCatalogCard[]) => cards.length > 0) => {
        try { return await fetch(); }
        catch (error) {
          if (!isTransientFetchFailure(error) && !(error instanceof CardFetchLimitError)) throw error;
          const cards = cached();
          if (!usable(cards)) throw error;
          cachedIds.push(...cards.map((card) => card.ygoprodeckId));
          return [];
        }
      };
      // Existing rows need no artwork fetch. Bulk set sync fills legacy artwork rows later.
      const jobs = [
        ...input.setNames.map((name) => () => load(() => fetchCards("cardset", name, options.lookupBudget),
          () => cachedCards((card) => card.cardSets.some((set) => set.set_name === name)),
          (cards) => {
            const set = db.prepare("select card_count from card_sets where set_name = ?").get(name) as { card_count: number | null } | undefined;
            return set?.card_count != null && set.card_count > 0 && cards.length >= set.card_count;
          })),
        ...distinctCustomIds.filter((id) => !hasCatalogRow(id)
          || (catalogRowById.get(id) as { catalog_source: string }).catalog_source === "engine").map((id) => () => load(() => fetchArtworkFamily(id, options.lookupBudget), () => {
          ensureEngineCard(id);
          ensureEngineArtwork(id);
          return findByIds([id]);
        })),
        ...input.includeNames.map((name) => () => load(() => fetchCards("name", name, options.lookupBudget),
          () => [...cachedCards((card) => normalizeName(card.name) === normalizeName(name)),
            ...engineMatches(card => normalizeName(card.name) === normalizeName(name))])),
      ];
      // One import must not fill the process-wide queue. Keep at most four
      // lookups active, and retain successes even if another lookup fails.
      const results: PromiseSettledResult<YgoprodeckCard[]>[] = [];
      for (let offset = 0; offset < jobs.length; offset += 4) {
        results.push(...await Promise.allSettled(jobs.slice(offset, offset + 4).map((job) => job())));
      }
      const excludedNames = new Set(input.excludeNames.map(normalizeName));
      const includedNames = new Set(input.includeNames.map(normalizeName));
      const cardsToCache: YgoprodeckCard[] = [];

      for (const card of results.flatMap((result) => result.status === "fulfilled" ? result.value : [])) {
        if (excludedNames.has(normalizeName(card.name))) {
          continue;
        }

        // Cache Extra Deck artwork metadata too, but leave it out of the
        // automatic main pool returned to the draft.
        cardsToCache.push(card);
      }

      const savedIds = await upsertCards(cardsToCache);
      for (const id of distinctCustomIds) { ensureEngineCard(id); ensureEngineArtwork(id); }
      const apiNames = new Set(cardsToCache.map(card => normalizeName(card.name)));
      const engineIncluded = engineMatches(card => card.prerelease && includedNames.has(normalizeName(card.name))
        && !excludedNames.has(normalizeName(card.name)) && !apiNames.has(normalizeName(card.name)));

      const failed = results.find((result) => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
      const cached = findByIds(cachedIds.map(canonicalId)).filter((card) => !isExtraDeckFrame(card)
        && !excludedNames.has(normalizeName(card.name)) && !apiNames.has(normalizeName(card.name)));
      return [...new Map([...findByIds(savedIds), ...cached, ...findByIds(distinctCustomIds.map(canonicalId)), ...engineIncluded].filter(card => !isExtraDeckFrame(card) && !excludedNames.has(normalizeName(card.name))).map(card => [card.ygoprodeckId, card])).values()];
    },

    async syncByArchetype(
      archetype: string,
      opts: { banlist?: string } = {},
    ): Promise<{ main: CardCatalogCard[]; extra: CardCatalogCard[] }> {
      const params: Record<string, string> = { archetype };
      if (opts.banlist) {
        params.banlist = opts.banlist;
      }

      const local = engineMatches(card => card.prerelease
        && normalizeName(String(card.metadata.archetype ?? "")) === normalizeName(archetype));
      const fetched = await useCache(async () => {
        const cards = await fetchCardsWith(params);
        return findByIds(await upsertCards(cards));
      }, () => [...cachedCards((card) => normalizeName(card.archetype ?? "") === normalizeName(archetype)), ...local], (cards) => cards.length > 0);
      const fetchedNames = new Set(fetched.map(card => normalizeName(card.name)));
      const cached = [...new Map([...local.filter(card => !fetchedNames.has(normalizeName(card.name))), ...fetched].map(card => [card.ygoprodeckId, card])).values()];
      const extraIds = new Set(cached.filter(isExtraDeckFrame).map((card) => card.ygoprodeckId));

      return {
        main: cached.filter((card) => !extraIds.has(card.ygoprodeckId)),
        extra: cached.filter((card) => extraIds.has(card.ygoprodeckId)),
      };
    },

    async syncCardById(id: number, options: { lookupBudget?: CardLookupBudget; enrichArtwork?: boolean } = {}): Promise<CardCatalogCard | undefined> {
      ensureLegacyEngineArtwork(id);
      if (!hasCatalogRow(id) && engineCards().get(id)?.prerelease) {
        ensureEngineCard(id);
      }
      if (hasCatalogRow(id) && (catalogRowById.get(id) as { catalog_source: string }).catalog_source !== "engine") {
        ensureEngineArtwork(id);
        return findByIds([id])[0];
      }
      let cards: YgoprodeckCard[];
      try { cards = await fetchArtworkFamily(id, options.lookupBudget, options.enrichArtwork); }
      catch (error) {
        // A card with invalid data is unknown, not a lost connection: the caller reports it and goes on.
        if (error instanceof CardDataError) { ensureEngineCard(id); return findByIds([id])[0]; }
        if (!isTransientFetchFailure(error) && !(error instanceof CardFetchLimitError && hasCatalogRow(id))) throw error;
        ensureEngineCard(id);
        const cached = findByIds([id])[0];
        if (!cached) throw error;
        ensureEngineArtwork(id);
        return cached;
      }
      const [card] = cards;
      if (!card) {
        ensureEngineCard(id);
        ensureEngineArtwork(id);
        return hasCatalogRow(id) ? findByIds([id])[0] : undefined;
      }
      // Keep Extra Deck cards — themes need them for the extra pool.
      const savedIds = await upsertCards([card]);
      ensureEngineArtwork(id);
      return findByIds([id])[0] ?? findByIds(savedIds)[0];
    },

    /**
     * Warm the catalog for passcodes in batches of 20, one budgeted request per batch (the API takes id=a,b,c),
     * so a long list does not spend one lookup per card and run out before its last passcodes. A few passcodes
     * are left to `syncCardById`. Best effort: a batch that fails, or an ID a batch does not return, is settled
     * one by one by the caller.
     */
    async prefetchCardsByIds(ids: readonly number[], options: { lookupBudget?: CardLookupBudget } = {}): Promise<void> {
      const missing = [...new Set(ids)].filter((id) => Number.isSafeInteger(id) && id > 0 && !hasCatalogRow(id));
      if (missing.length <= 3) return;
      for (let offset = 0; offset < missing.length; offset += 20) {
        let cards: YgoprodeckCard[];
        try { cards = await fetchCardsWith({ id: missing.slice(offset, offset + 20).join(",") }, options.lookupBudget); }
        catch (error) {
          if (error instanceof CardFetchLimitError) throw error;
          // Stop on a rate limit, a server error or no network. A bad card in one batch must not stop the rest.
          if (isTransientFetchFailure(error) && !(error instanceof CardDataError)) return;
          continue;
        }
        if (cards.length > 0) await upsertCards(await enrichArtworkFamilies(cards));
      }
    },

    /** Exact normalized names first; only unique, high-similarity names may be corrected. Includes Extra Deck cards. */
    async resolveCardNames(names: readonly string[], options: { cacheOnly?: boolean; lookupBudget?: CardLookupBudget } = {}): Promise<CardNameResolution[]> {
      if (names.length === 0) return [];
      // Read lightweight names once; load full metadata only for the chosen cards.
      const rows = db.prepare(`select c.ygoprodeck_id as id, c.name, coalesce(a.card_id, c.ygoprodeck_id) as main_id
        from card_catalog c left join card_artworks a on a.artwork_id = c.ygoprodeck_id
        order by coalesce(a.is_main, 1) desc, c.ygoprodeck_id`).all() as Array<{ id: number; name: string; main_id: number }>;
      const cached = new Map<string, { id: number; name: string }>();
      for (const row of rows) {
        const key = normalizeImportedCardName(row.name);
        if (!cached.has(key)) cached.set(key, { id: row.main_id, name: row.name });
      }
      for (const card of engineCards().values()) {
        const key = normalizeImportedCardName(card.name);
        if (card.prerelease && !cached.has(key) && canonicalCardCode(card.id, engineIdentity()) === card.id) cached.set(key, { id: card.id, name: card.name });
      }
      if (options.cacheOnly) {
        return names.map((name) => {
          const match = cached.get(normalizeImportedCardName(name));
          if (match) ensureEngineCard(match.id);
          return { name, card: match && findByIds([match.id])[0] };
        });
      }
      const lookupBudget = options.lookupBudget ?? createCardLookupBudget();
      const missing = [...new Map(names.filter((name) => !cached.has(normalizeImportedCardName(name)))
        .map((name) => [normalizeImportedCardName(name), name])).values()];
      const fetched = new Map<string, YgoprodeckCard>();
      const remember = (cards: YgoprodeckCard[]) => {
        for (const card of cards) fetched.set(normalizeImportedCardName(card.name), card);
      };
      const fetchable = missing.filter((name) => name.length <= 200 && normalizeImportedCardName(name));
      const limitedNames = new Set<string>();
      // YGOPRODeck supports pipe-separated exact names. Small batches keep URLs bounded.
      for (let offset = 0; offset < fetchable.length; offset += 20) {
        const batch = fetchable.slice(offset, offset + 20);
        if (lookupBudget.remaining <= 0) for (const name of batch) limitedNames.add(normalizeImportedCardName(name));
        remember(await fetchCards("name", batch.map(straightenCardQuotes).join("|"), lookupBudget));
      }
      const probes = new Map<string, YgoprodeckCard[]>();
      const limitedProbes = new Set<string>();
      for (const name of fetchable) {
        const key = normalizeImportedCardName(name);
        if (fetched.has(key)) continue;
        // Search using unchanged words so a typo elsewhere in the name does not prevent discovery.
        // Two probes also expose competing names; do not accept a suggestion just because it ranks first.
        const words = [...new Set(key.split(" "))].filter((word) => word.length >= 3)
          .sort((a, b) => b.length - a.length).slice(0, 2);
        for (const word of words) {
          if (!probes.has(word)) {
            if (lookupBudget.remaining <= 0) limitedProbes.add(word);
            probes.set(word, await fetchCards("fname", word, lookupBudget));
          }
          if (limitedProbes.has(word)) limitedNames.add(key);
          remember(probes.get(word)!);
        }
      }
      // Reuse the normalized keys already prepared above; preserve cached artwork precedence.
      const candidates = new Map(cached);
      for (const [key, card] of fetched) if (!candidates.has(key)) candidates.set(key, card);
      const matchName = createImportedCardNameMatcher(candidates);
      const matches = names.map(matchName);
      // Finish all requests before warming the catalog. Use the normal artwork-aware cache writer.
      const selected = new Set(matches.map((card) => card && normalizeImportedCardName(card.name)));
      await upsertCards([...fetched].filter(([key]) => selected.has(key)).map(([, card]) => card));
      return names.map((name, i) => {
        const match = matches[i];
        if (match) ensureEngineCard(match.id);
        const card = match && findByIds([canonicalId(match.id)])[0];
        return { name, card, ...(!card && limitedNames.has(normalizeImportedCardName(name)) ? { lookupLimited: true as const } : {}),
          ...(card && normalizeImportedCardName(name) !== normalizeImportedCardName(card.name)
          ? { corrected: { from: name, to: card.name } } : {}) };
      });
    },

    async syncCardByName(name: string) {
      let cards: YgoprodeckCard[];
      try { cards = await fetchCards("name", name); }
      catch (error) {
        if (!isTransientFetchFailure(error)) throw error;
        const cached = [...cachedCards((card) => normalizeName(card.name) === normalizeName(name)), ...engineMatches(card => normalizeName(card.name) === normalizeName(name))].filter(card => !isExtraDeckFrame(card))[0];
        if (!cached) throw error;
        return cached;
      }
      const [card] = cards;
      if (!card) return engineMatches(card => normalizeName(card.name) === normalizeName(name)).filter(card => !isExtraDeckFrame(card))[0];
      if (isExtraDeckCard(card)) {
        return undefined;
      }

      return findByIds(await upsertCards([card]))[0];
    },

    /**
     * Cards whose name matches typed text, best match first (see rankCardsByName). The card database only
     * matches the exact text and answers HTTP 400 for no match, so "blue eyes" would miss "Blue-Eyes":
     * when the text finds nothing, try up to two distinct words of at least three characters, longest unchanged words first,
     * and keep names that have every folded word. Never repeat the folded full text as a probe.
     * A full passcode finds that card. Extra Deck monsters are left out unless `includeExtra` is set.
     */
    async syncCardsByFuzzyName(name: string, options: { includeExtra?: boolean; limit?: number } = {}) {
      const text = name.trim();
      const phrase = foldCardText(text);
      const words = phrase.split(" ").filter(Boolean);
      if (words.length === 0) {
        return [];
      }

      const engineIds = new Set((db.prepare("select ygoprodeck_id from card_catalog where catalog_source='engine'").all() as Array<{ ygoprodeck_id: number }>).map(row => row.ygoprodeck_id));
      const local = engineMatches(card => (card.prerelease || engineIds.has(card.id))
        && (/^\d{6,10}$/.test(text) ? card.id === Number(text) : words.every(word => foldCardText(card.name).includes(word))), /^\d{6,10}$/.test(text));
      // Only the API's no-result 400 body means no match; other failures reach the caller.
      let cards: YgoprodeckCard[] = [];
      try {
        const lookup = (params: Record<string, string>) => fetchCardsWith(params);

        const numericId = /^\d{6,10}$/.test(text) ? Number(text) : undefined;
        const engine = numericId !== undefined ? engineIdentity() : undefined;
        const engineAlt = numericId !== undefined && engine !== undefined && canonicalCardCode(numericId, engine) !== numericId;
        cards = numericId !== undefined ? await lookup({ id: String(numericId) }) : [];
        if (cards.length > 0) cards = await enrichArtworkFamilies(cards);
        else if (engineAlt) cards = await lookup({ name: engine!.get(numericId!)!.name });
        if (cards.length === 0) {
          cards = await lookup({ fname: text });
        }
        if (cards.length === 0) {
          const unchangedWords = new Set(text.toLowerCase().split(/\s+/).filter((word) => foldCardText(word) === word));
          const probes = [...new Set(words)]
            .filter((word) => word.length >= 3 && word !== phrase)
            .sort((a, b) => Number(unchangedWords.has(b)) - Number(unchangedWords.has(a)) || b.length - a.length)
            .slice(0, 2);
          for (const probe of probes) {
            const probed = await lookup({ fname: probe });
            cards = probed.filter((card) => {
              const folded = foldCardText(card.name);
              return words.every((word) => folded.includes(word));
            });
            if (cards.length > 0) {
              break;
            }
          }
        }

      } catch (error) {
        if (!isTransientFetchFailure(error) && !(error instanceof CardFetchLimitError && local.length > 0)) throw error;
        const cached = /^\d{6,10}$/.test(text) ? findByIds([Number(text)])
          : cachedCards((card) => words.every((word) => foldCardText(card.name).includes(word)));
        const combined = [...new Map([...local, ...cached].map(card => [card.ygoprodeckId, card])).values()];
        const usable = options.includeExtra ? combined : combined.filter((card) => !isExtraDeckFrame(card));
        if (usable.length === 0) throw error;
        return rankCardsByName(usable, text).slice(0, options.limit ?? 24);
      }
      const usable = options.includeExtra ? cards : cards.filter((card) => !isExtraDeckCard(card));
      const saved = findByIds(await upsertCards(usable));
      const apiNames = new Set(cards.map(card => normalizeName(card.name)));
      const combined = [...new Map([...local.filter(card => !apiNames.has(normalizeName(card.name))), ...saved].map(card => [card.canonicalCardId ?? card.ygoprodeckId, card])).values()];
      const ranked = rankCardsByName(options.includeExtra ? combined : combined.filter(card => !isExtraDeckFrame(card)), text);
      return ranked.slice(0, options.limit ?? 24);
    },

    listSets(query?: string): Array<{ setName: string; setCode: string; cardCount: number }> {
      const hasQuery = query && query.trim().length > 0;

      const sql = hasQuery
        ? `select set_name, set_code, card_count from card_sets where lower(set_name) like lower(?) order by set_name limit 25`
        : `select set_name, set_code, card_count from card_sets order by set_name limit 25`;

      const rows = hasQuery ? db.prepare(sql).all(`%${query.trim()}%`) : db.prepare(sql).all();

      return (rows as Array<{ set_name: string; set_code: string; card_count: number }>).map((row) => ({
        setName: row.set_name,
        setCode: row.set_code ?? "",
        cardCount: row.card_count ?? 0,
      }));
    },

    async syncSets(): Promise<string[]> {
      let payload: YgoprodeckSetInfo[];
      try {
        payload = await fetchCardResource(YGOPRODECK_CARDSETS_URL, fetchImpl, async (response) => {
          const data = await response.json() as YgoprodeckSetInfo[];
          if (!Array.isArray(data) || data.some((set) => typeof set.set_name !== "string" || typeof set.set_code !== "string" || !Number.isFinite(set.num_of_cards))) throw new Error("Invalid sets");
          return data;
        }, [], options.memberId);
      } catch (error) {
        if (!isTransientFetchFailure(error)) throw error;
        const rows = db.prepare("select set_name from card_sets order by set_name").all() as Array<{ set_name: string }>;
        if (!rows.length) throw error;
        return rows.map((row) => row.set_name);
      }
      const syncedAt = new Date().toISOString();

      const insert = db.prepare(
        `insert into card_sets (set_name, set_code, card_count, synced_at, release_date) values (?, ?, ?, ?, ?)
         on conflict(set_name) do update set set_code = excluded.set_code, card_count = excluded.card_count,
           synced_at = excluded.synced_at, release_date = coalesce(excluded.release_date, card_sets.release_date)`
      );

      db.transaction(() => {
        for (const set of payload) {
          const releaseDate = typeof set.tcg_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(set.tcg_date)
            && Number.isFinite(Date.parse(set.tcg_date))
            && new Date(set.tcg_date).toISOString().slice(0, 10) === set.tcg_date ? set.tcg_date : null;
          insert.run(set.set_name, set.set_code, set.num_of_cards, syncedAt, releaseDate);
        }
      })();

      return payload.map((s) => s.set_name);
    },

    async listArchetypes(query?: string): Promise<string[]> {
      const cachedCount = (
        db.prepare("select count(*) as n from archetypes").get() as { n: number }
      ).n;

      if (cachedCount === 0) {
        const payload = await fetchCardResource(YGOPRODECK_ARCHETYPES_URL, fetchImpl, async (response) => {
          const data = await response.json() as Array<{ archetype_name: string }>;
          if (!Array.isArray(data) || data.some((item) => typeof item.archetype_name !== "string")) throw new Error("Invalid archetypes");
          return data;
        }, [], options.memberId);
        const syncedAt = new Date().toISOString();
        const insert = db.prepare(
          "insert or replace into archetypes (name, synced_at) values (?, ?)",
        );
        db.transaction(() => {
          for (const { archetype_name } of payload) {
            insert.run(archetype_name, syncedAt);
          }
        })();
      }

      const hasQuery = query && query.trim().length > 0;
      const rows = hasQuery
        ? db
            .prepare("select name from archetypes where lower(name) like lower(?) order by name")
            .all(`%${query.trim()}%`)
        : db.prepare("select name from archetypes order by name").all();

      return (rows as Array<{ name: string }>).map((row) => row.name);
    },

    findByIds,
    canonicalId,
    hasArtworks,
    hasCatalogRow,
    listArtworks,

    async getSetPreview(setName: string): Promise<{ name: string; cardCount: number; cached: boolean; sampleCards: CardCatalogCard[] }> {
      const setRow = db.prepare("select card_count from card_sets where set_name = ?").get(setName) as { card_count: number } | undefined;

      const sampleRows = db.prepare(`
        select * from card_catalog
        where ygoprodeck_id in (
          select cc.ygoprodeck_id
          from card_catalog cc, json_each(cc.card_sets_json) as je
          where je.value->>'set_name' = ?
            and (not exists (select 1 from card_artworks a where a.artwork_id = cc.ygoprodeck_id)
              or exists (select 1 from card_artworks a where a.artwork_id = cc.ygoprodeck_id and a.is_main = 1))
          limit 6
        )
      `).all(setName) as any[];

      if (sampleRows.length > 0 && setRow?.card_count) {
        return {
          name: setName,
          cardCount: setRow.card_count,
          cached: true,
          sampleCards: findByIds(sampleRows.map((row) => row.ygoprodeck_id)),
        };
      }

      let fetched: YgoprodeckCard[];
      try { fetched = await fetchCards("cardset", setName); }
      catch (error) {
        if (!isTransientFetchFailure(error) || sampleRows.length === 0) throw error;
        return { name: setName, cardCount: setRow?.card_count ?? sampleRows.length, cached: true,
          sampleCards: findByIds(sampleRows.map((row) => row.ygoprodeck_id)) };
      }
      if (fetched.length === 0) {
        return { name: setName, cardCount: 0, cached: false, sampleCards: [] };
      }

      const nonExtraDeck = fetched.filter((c) => !isExtraDeckCard(c));
      const toCache = nonExtraDeck.length > 0 ? nonExtraDeck : fetched;
      const sample = findByIds((await upsertCards(toCache)).slice(0, 6));

      return {
        name: setName,
        cardCount: fetched.length,
        cached: false,
        sampleCards: sample,
      };
    },
  };
}

export type CardCatalogService = ReturnType<typeof createCardCatalogService>;
