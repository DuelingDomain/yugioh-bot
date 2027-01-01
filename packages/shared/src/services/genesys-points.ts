import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { canonicalCardCode, type CardIdentityCatalog } from "../duels/pool.js";
import type { GenesysPointsList } from "../duels/genesys.js";
import { CardDataError } from "./card-fetch.js";

export const GENESYS_POINTS_SOURCE_URL = "https://db.ygoprodeck.com/api/v7/cardinfo.php?format=genesys&misc=yes";
// Each entry is one official Konami table, checked by a person against the copied
// name-to-points fixture: SHA-256 of the sorted [name, nonzero points] pairs.
// Add a new entry (newest last) when Konami publishes points; never edit an old one.
const VERIFIED_LISTS: ReadonlyArray<{ effectiveDate: string; hash: string }> = [
  // 750 cards: Genesys 1st Anniversary update (tests/fixtures/genesys-official-2026-10-05.json).
  { effectiveDate: "2026-10-05", hash: "e2f9c29e9589771fd6f613c4b9d617ce86529f1d5aed548e97c7ed19d490977b" },
  // 785 cards: + Magnificent Maestros (23, legal 2026-11-13) and Glorious Victors (12, legal 2026-12-04)
  // initial points; no existing card changed (tests/fixtures/genesys-official-2026-12-04.json).
  { effectiveDate: "2026-12-04", hash: "367e49001bc467eb79adeda306547a8401a4f14f51ffd26fa71b860c0a2f46fb" },
];
/** Effective date of the newest verified official list. */
export const GENESYS_LIST_EFFECTIVE_DATE = VERIFIED_LISTS[VERIFIED_LISTS.length - 1].effectiveDate;
const BASELINE_CARD_COUNT = 14_615;
const VERIFIED_CARD_COUNT_RATIO = 0.995;
/** Read-only official-table checks must decode a bounded smaller dump before its revision is known. */
export const GENESYS_VERIFIED_MINIMUM_CARDS = Math.ceil(BASELINE_CARD_COUNT * VERIFIED_CARD_COUNT_RATIO);
const OFFICIAL_NAMES: Record<string, string> = {
  "Stellarnova Bonds": "Stellarnova Binding",
  "Exstellarknight Constellar Ptolemy Ω7": "Exstellarknight Constellar Ptolemy O7",
};

export interface GenesysPointsCard {
  id: number;
  name: string;
  points: number;
  artworkIds: number[];
}

export interface GenesysPointsResponse {
  cards: GenesysPointsCard[];
  revision: string;
}

export interface GenesysPointsSnapshot extends GenesysPointsResponse {
  effectiveDate: string;
}

export interface GenesysSnapshotOptions {
  effectiveDate?: string;
  expectedRevision?: string;
  minimumCards?: number;
  previousList?: Pick<GenesysPointsList, "revision" | "effectiveDate"> | null;
}

export function genesysOfficialCardName(name: string): string { return Object.hasOwn(OFFICIAL_NAMES, name) ? OFFICIAL_NAMES[name] : name; }

function invalid(reason: string): never {
  const error = new CardDataError();
  error.message = `Invalid Genesys points snapshot: ${reason}. Previous points were preserved.`;
  throw error;
}

/** Only an unpaginated TCG dump with misc data can establish known zeroes. */
export function parseGenesysPointsResponse(payload: unknown, minimumCards = BASELINE_CARD_COUNT): GenesysPointsResponse {
  const value = payload as { data?: unknown; meta?: { next_page?: unknown; total_rows?: number; pages_remaining?: number } } | null;
  if (!Array.isArray(value?.data) || value.data.length < minimumCards) invalid("incomplete card list");
  if (value.meta?.next_page || (value.meta?.pages_remaining ?? 0) > 0
    || (value.meta?.total_rows ?? 0) > value.data.length) invalid("paginated response");
  const ids = new Set<number>();
  const cards: GenesysPointsCard[] = value.data.map((raw: any) => {
    if (!raw || !Number.isSafeInteger(raw.id) || raw.id <= 0 || ids.has(raw.id)
      || typeof raw.name !== "string" || !raw.name.trim()
      || !Array.isArray(raw.misc_info) || raw.misc_info.length !== 1
      || !raw.misc_info[0] || typeof raw.misc_info[0] !== "object" || Array.isArray(raw.misc_info[0])
      || !Array.isArray(raw.card_images) || raw.card_images.length === 0) invalid("invalid card or missing misc data");
    ids.add(raw.id);
    const misc = raw.misc_info[0];
    const points = Object.hasOwn(misc, "genesys_points") ? misc.genesys_points : 0;
    if (!Number.isSafeInteger(points) || points < 0) invalid(`invalid points for ${raw.name}`);
    const artworkIds = raw.card_images.map((image: any) => {
      const id = image?.id ?? raw.id;
      if (!Number.isSafeInteger(id) || id <= 0) invalid(`invalid artwork for ${raw.name}`);
      return id as number;
    });
    return { id: raw.id, name: raw.name, points, artworkIds };
  });
  if (cards.filter(card => card.points > 0).length < 500) invalid("incomplete points column");
  const contents = cards.filter(card => card.points > 0).map(card => [genesysOfficialCardName(card.name), card.points] as const)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  if (new Set(contents.map(([name]) => name)).size !== contents.length) invalid("duplicate pointed card name");
  const hash = createHash("sha256").update(JSON.stringify(contents)).digest("hex");
  return { cards, revision: `tcg-sha256-${hash}` };
}

/** Authorize the mapping separately from decoding, so read-only checks can report differences. */
export function parseGenesysPointsSnapshot(payload: unknown, options: GenesysSnapshotOptions = {}): GenesysPointsSnapshot {
  const minimumCards = Math.max(BASELINE_CARD_COUNT, options.minimumCards ?? 0);
  // An exact operator approval can account for small catalog merges/deletions.
  // Decode within the allowance first, then require that the computed mapping matches.
  const snapshot = parseGenesysPointsResponse(payload, options.expectedRevision
    ? Math.ceil(minimumCards * VERIFIED_CARD_COUNT_RATIO) : minimumCards);
  if (options.expectedRevision && options.expectedRevision !== snapshot.revision) {
    invalid("unverified points mapping does not match GENESYS_LIST_REVISION");
  }
  const previouslyVerified = snapshot.revision === options.previousList?.revision;
  const bundled = VERIFIED_LISTS.find(list => snapshot.revision === `tcg-sha256-${list.hash}`);
  const effectiveDate = options.effectiveDate
    ?? (previouslyVerified ? options.previousList!.effectiveDate : bundled?.effectiveDate ?? GENESYS_LIST_EFFECTIVE_DATE);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveDate) || !Number.isFinite(Date.parse(effectiveDate))
    || new Date(effectiveDate).toISOString().slice(0, 10) !== effectiveDate) invalid("invalid list effective date");
  // A lost points field and a real list change are indistinguishable in this API.
  // Only publish an unfamiliar mapping after an operator checks the new official
  // table and supplies its exact revision and newer effective date. Ordinary cron ticks
  // keep the verified list on any such change instead of guessing zeroes.
  const verifiedBaseline = bundled !== undefined;
  if ((!verifiedBaseline && !previouslyVerified
    && (effectiveDate <= GENESYS_LIST_EFFECTIVE_DATE || options.expectedRevision !== snapshot.revision))
    || (options.previousList && (effectiveDate < options.previousList.effectiveDate
      || (!previouslyVerified && effectiveDate <= options.previousList.effectiveDate)))) {
    invalid("unverified points mapping; compare the new Konami table and set GENESYS_LIST_EFFECTIVE_DATE and GENESYS_LIST_REVISION");
  }
  return { ...snapshot, effectiveDate };
}

/**
 * The cards of the active list, counted as the new list groups them: a card that is stored as two families counts
 * once. Else one split family rejects every later list of the same size.
 */
function activeCardCount(db: Database.Database, listedCard: (code: number) => number | undefined): number {
  const rows = db.prepare(`select c.ygoprodeck_id as code, coalesce(a.card_id, c.ygoprodeck_id) as family
    from card_catalog c join genesys_points_meta m on m.id = 1 and c.genesys_revision = m.revision
    left join card_artworks a on a.artwork_id = c.ygoprodeck_id`).all() as { code: number; family: number }[];
  const cards = new Map<number, number>();
  for (const { code, family } of rows) {
    const card = listedCard(family) ?? listedCard(code);
    // A family that the list does not name counts alone.
    if (card !== undefined) cards.set(family, card); else if (!cards.has(family)) cards.set(family, -family);
  }
  return new Set(cards.values()).size;
}

/** The list must not be older than the active one, or come from a smaller card catalog. */
function assertPublishableList(db: Database.Database, snapshot: GenesysPointsSnapshot,
  listedCard: (code: number) => number | undefined, expectedRevision?: string): void {
  const active = createGenesysPointsReader(db);
  const previous = active.list();
  if (previous && (snapshot.effectiveDate < previous.effectiveDate
    || (snapshot.revision !== previous.revision && snapshot.effectiveDate <= previous.effectiveDate))) {
    invalid("unverified points mapping would replace a newer list");
  }
  const minimumCards = Math.ceil(activeCardCount(db, listedCard)
    * (expectedRevision === snapshot.revision ? VERIFIED_CARD_COUNT_RATIO : 1));
  if (snapshot.cards.length < minimumCards) invalid("incomplete card list");
}

/** Points for each card family. A family with two values rejects the list. */
function pointsByCard(snapshot: GenesysPointsSnapshot, canonicalId: (code: number) => number): Map<number, number> {
  const points = new Map<number, number>();
  for (const card of snapshot.cards) {
    for (const code of [card.id, ...card.artworkIds]) {
      const canonical = canonicalId(code);
      if (points.has(canonical) && points.get(canonical) !== card.points) invalid("conflicting artwork points");
      points.set(canonical, card.points);
    }
  }
  return points;
}

const REPLACED = "Another Genesys points sync replaced this one";

/**
 * Counts the full syncs that published. Read it before the request: a sync may publish only while no other sync
 * published since then, and may write its batches only while no other sync published after it.
 */
export function genesysSyncGeneration(db: Database.Database): number {
  const state = db.prepare("select generation from genesys_sync_state where id = 1").get() as { generation: number } | undefined;
  return state?.generation ?? 0;
}

export function assertGenesysSync(db: Database.Database, generation: number): void {
  if (genesysSyncGeneration(db) !== generation) throw new Error(REPLACED);
}

/** True when a full sync published and did not write all its card data: it stopped, or it runs now. */
export function genesysSyncIncomplete(db: Database.Database): boolean {
  return !!db.prepare("select 1 from genesys_sync_state where id = 1 and complete = 0").get();
}

/** The sync of this generation wrote all its card data. */
export function completeGenesysSync(db: Database.Database, generation: number): void {
  db.prepare("update genesys_sync_state set complete = 1 where id = 1 and generation = ?").run(generation);
}

/**
 * Publish one list atomically. `applyFamilies` adds new codes and moves artworks in the same transaction, so a
 * rejected list changes no family and no points. Keep other card data out: this transaction holds the write lock.
 */
export function publishGenesysPointsSnapshot(db: Database.Database, snapshot: GenesysPointsSnapshot, options: {
  canonicalId: (code: number) => number;
  expectedRevision?: string;
  applyFamilies?: () => void;
  /** The card of the list that has this code, also by engine identity. Default: the codes that the list names. */
  listedCard?: (code: number) => number | undefined;
  /** `genesysSyncGeneration` from before the request. Publishing takes the next generation for the batches. */
  seenGeneration?: number;
}): GenesysPointsList {
  // Built before the transaction, which holds the write lock.
  const named = options.listedCard ? undefined : new Map(snapshot.cards.flatMap((card) =>
    [card.id, ...card.artworkIds].map((code) => [code, card.id] as const)));
  const listedCard = options.listedCard ?? ((code: number) => named!.get(code));
  return db.transaction(() => {
    // Another process may have published while this request was in flight.
    assertPublishableList(db, snapshot, listedCard, options.expectedRevision);
    if (options.seenGeneration !== undefined) assertGenesysSync(db, options.seenGeneration);
    options.applyFamilies?.();
    // One query for all families: a lookup per code would keep the write lock longer.
    const families = new Map((db.prepare("select artwork_id, card_id from card_artworks").all() as
      { artwork_id: number; card_id: number }[]).map(row => [row.artwork_id, row.card_id]));
    const canonicalId = (code: number) => families.get(code) ?? options.canonicalId(code);
    const points = pointsByCard(snapshot, canonicalId);
    const update = db.prepare("update card_catalog set genesys_points = ?, genesys_revision = ? where ygoprodeck_id = ?");
    const rows = db.prepare("select ygoprodeck_id, genesys_points, genesys_revision from card_catalog")
      .all() as { ygoprodeck_id: number; genesys_points: number | null; genesys_revision: string | null }[];
    for (const row of rows) {
      const value = points.get(canonicalId(row.ygoprodeck_id));
      const revision = value === undefined ? null : snapshot.revision;
      // Missing identities become unknown, including rows left over from older lists.
      if (row.genesys_points !== (value ?? null) || row.genesys_revision !== revision) {
        update.run(value ?? null, revision, row.ygoprodeck_id);
      }
    }
    const list: GenesysPointsList = { revision: snapshot.revision, effectiveDate: snapshot.effectiveDate,
      sourceUrl: GENESYS_POINTS_SOURCE_URL, syncedAt: new Date().toISOString() };
    db.prepare(`insert into genesys_points_meta (id, revision, effective_date, source_url, synced_at)
      values (1, ?, ?, ?, ?) on conflict(id) do update set revision = excluded.revision,
      effective_date = excluded.effective_date, source_url = excluded.source_url, synced_at = excluded.synced_at`)
      .run(list.revision, list.effectiveDate, list.sourceUrl, list.syncedAt);
    if (options.seenGeneration !== undefined) {
      db.prepare(`insert into genesys_sync_state (id, generation, complete) values (1, ?, 0)
        on conflict(id) do update set generation = excluded.generation, complete = 0`).run(options.seenGeneration + 1);
    }
    return list;
  }).immediate();
}

/** Uses the application DB, never cards.cdb. No process cache survives a list change. */
export function createGenesysPointsReader(db: Database.Database) {
  const metadata = db.prepare(`select revision, effective_date as effectiveDate,
    source_url as sourceUrl, synced_at as syncedAt from genesys_points_meta where id = 1`);
  const lookup = db.prepare(`select c.genesys_points as points from card_catalog c
    join genesys_points_meta m on m.id = 1 and c.genesys_revision = m.revision
    where c.ygoprodeck_id = coalesce((select card_id from card_artworks where artwork_id = ?), ?)`);
  const sourceCount = db.prepare(`select count(distinct coalesce(a.card_id, c.ygoprodeck_id)) as count
    from card_catalog c join genesys_points_meta m on m.id = 1 and c.genesys_revision = m.revision
    left join card_artworks a on a.artwork_id = c.ygoprodeck_id`);
  const current = db.prepare(`select c.ygoprodeck_id as code, c.genesys_points as points
    from card_catalog c join genesys_points_meta m on m.id = 1 and c.genesys_revision = m.revision`);
  return {
    list(): GenesysPointsList | null {
      return (metadata.get() as GenesysPointsList | undefined) ?? null;
    },
    cardCount(): number { return (sourceCount.get() as { count: number }).count; },
    points(codes: readonly number[], identity?: CardIdentityCatalog): Map<number, number | null> {
      return db.transaction(() => new Map(codes.map(code => {
        const canonical = identity ? canonicalCardCode(code, identity) : code;
        const row = lookup.get(canonical, canonical) as { points: number | null } | undefined;
        return [code, row?.points ?? null] as const;
      })))();
    },
    /** Engine identity/type data stays authoritative; only current points are attached. */
    attach<T extends { name: string; type: number; alias?: number }>(cards: ReadonlyMap<number, T>): Map<number, T & { genesysPoints: number | null }> {
      const rows = current.all() as { code: number; points: number | null }[];
      const points = new Map(rows.map(row => [row.code, row.points]));
      return new Map([...cards].map(([code, card]) => [code, { ...card,
        genesysPoints: points.get(canonicalCardCode(code, cards)) ?? null }]));
    },
  };
}

export type GenesysPointsReader = ReturnType<typeof createGenesysPointsReader>;
