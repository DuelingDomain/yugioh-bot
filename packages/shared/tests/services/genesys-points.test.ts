import type Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { migratedMemoryDatabase } from "../helpers/memory-database.js";
import { createCardCatalogService } from "../../src/services/card-catalog.js";
import { createGenesysPointsReader, parseGenesysPointsResponse, parseGenesysPointsSnapshot, publishGenesysPointsSnapshot } from "../../src/services/genesys-points.js";
import { checkGenesysDeck } from "../../src/duels/genesys.js";

function sourceCard(id: number, points?: number) {
  return { id, name: `Card ${id}`, type: "Effect Monster", frameType: "effect",
    card_images: [{ id, image_url: `https://images.ygoprodeck.com/images/cards/${id}.jpg`, image_url_small: `https://images.ygoprodeck.com/images/cards_small/${id}.jpg` }],
    misc_info: [points === undefined ? {} : { genesys_points: points }] };
}

const official = JSON.parse(readFileSync(new URL("../fixtures/genesys-official-2026-10-05.json", import.meta.url), "utf8")) as Record<string, number>;
const officialNames = ["Albion the Branded Dragon", ...Object.keys(official).filter(name => name !== "Albion the Branded Dragon")];
function completeSnapshot() {
  return { data: Array.from({ length: 14_615 }, (_, i) => {
    const card = sourceCard(i + 1, i < officialNames.length ? official[officialNames[i]] : undefined);
    if (i < officialNames.length) card.name = officialNames[i];
    return card;
  }) };
}

const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
function setup() {
  const db = migratedMemoryDatabase();
  databases.push(db);
  let payload: unknown = completeSnapshot();
  let ok = true;
  const urls: string[] = [];
  const catalog = createCardCatalogService(db, { identityCatalog: new Map(), fetch: async input => {
    urls.push(String(input));
    return { ok, status: ok ? 200 : 503, json: async () => payload };
  } });
  return { db, catalog, urls, payload: (value: unknown) => { payload = value; }, fail: () => { ok = false; } };
}

// Each first sync writes 14,615 cards in batches with pauses.
describe("Genesys points snapshots", { timeout: 60_000 }, () => {
  it("accepts missing points only within a complete misc response and hashes list contents consistently", () => {
    const payload = completeSnapshot();
    const first = parseGenesysPointsSnapshot(payload);
    expect(first.cards.find(card => card.id === 751)?.points).toBe(0);
    expect(first.revision).toMatch(/^tcg-sha256-[a-f0-9]{64}$/);
    expect(parseGenesysPointsSnapshot({ data: [...payload.data].reverse() }).revision).toBe(first.revision);
    payload.data[0].misc_info = [{ genesys_points: 7 }];
    expect(() => parseGenesysPointsSnapshot(payload)).toThrow(/unverified/);
    expect(() => parseGenesysPointsSnapshot(payload, { effectiveDate: "2027-01-01" })).toThrow(/unverified/);
    expect(parseGenesysPointsSnapshot(payload, { effectiveDate: "2027-01-01", expectedRevision: parseGenesysPointsResponse(payload).revision }).revision).not.toBe(first.revision);
  });

  it.each([
    ["empty", () => ({ data: [] })],
    ["partial", () => ({ data: [sourceCard(1)] })],
    ["paginated", () => ({ ...completeSnapshot(), meta: { next_page: "https://example.test/page2" } })],
    ["missing misc", () => { const p = completeSnapshot(); delete (p.data[0] as any).misc_info; return p; }],
    ["invalid points", () => { const p = completeSnapshot(); p.data[0].misc_info = [{ genesys_points: -1 }]; return p; }],
    ["null points", () => { const p = completeSnapshot(); (p.data[0] as any).misc_info = [{ genesys_points: null }]; return p; }],
    ["duplicate identity", () => { const p = completeSnapshot(); p.data[1] = p.data[0]; return p; }],
    ["lost points column", () => ({ data: completeSnapshot().data.map(card => ({ ...card, misc_info: [{}] })) })],
  ])("rejects %s snapshots", (_label, payload) => {
    expect(() => parseGenesysPointsSnapshot(payload())).toThrow(/Genesys/);
  });

  it("rejects a lost nonzero field even when row and nonzero counts look healthy", () => {
    const payload = completeSnapshot();
    const expectedRevision = parseGenesysPointsSnapshot(payload).revision;
    payload.data[0].misc_info = [{}];
    expect(() => parseGenesysPointsSnapshot(payload)).toThrow(/unverified/);
    expect(() => parseGenesysPointsSnapshot(payload, { effectiveDate: "2026-10-05" })).toThrow(/unverified/);
    expect(() => parseGenesysPointsSnapshot(payload, { effectiveDate: "2027-01-01", expectedRevision })).toThrow(/unverified/);
  });

  it("retains the official revision for zero-card and artwork additions", () => {
    const payload = completeSnapshot();
    const first = parseGenesysPointsSnapshot(payload);
    payload.data.push(sourceCard(30_002));
    payload.data[0].card_images.push({ ...payload.data[0].card_images[0], id: 30_003 });
    expect(parseGenesysPointsSnapshot(payload)).toMatchObject({ revision: first.revision, effectiveDate: "2026-10-05" });
  });

  it("publishes the next bundled verified list over the older one without overrides", async () => {
    const { catalog, payload } = setup();
    const first = await catalog.syncGenesysPoints();
    const current = JSON.parse(readFileSync(new URL("../fixtures/genesys-official-2026-12-04.json", import.meta.url), "utf8")) as Record<string, number>;
    const added = Object.keys(current).filter(name => !(name in official));
    const next = completeSnapshot();
    next.data.push(...added.map((name, index) => ({ ...sourceCard(20_001 + index, current[name]), name })));
    payload(next);
    expect(await catalog.syncGenesysPoints()).toMatchObject({
      revision: "tcg-sha256-367e49001bc467eb79adeda306547a8401a4f14f51ffd26fa71b860c0a2f46fb", effectiveDate: "2026-12-04" });
    payload(completeSnapshot());
    await expect(catalog.syncGenesysPoints()).rejects.toThrow(/Genesys/);
    expect(first.effectiveDate).toBe("2026-10-05");
  });

  it("rejects a response smaller than the last published source catalog", async () => {
    const { catalog, payload } = setup();
    const grown = completeSnapshot();
    grown.data.push(sourceCard(30_004));
    payload(grown);
    const first = await catalog.syncGenesysPoints();
    payload(completeSnapshot());
    await expect(catalog.syncGenesysPoints()).rejects.toThrow(/incomplete/);
    expect(first.effectiveDate).toBe("2026-10-05");
  });

  it("publishes an exactly verified new list with one fewer card, while unverified ticks keep the strict floor", async () => {
    const { db, catalog, payload } = setup();
    const first = await catalog.syncGenesysPoints();
    const changed = completeSnapshot();
    changed.data[0].misc_info = [{ genesys_points: 7 }];
    const expectedRevision = parseGenesysPointsResponse(changed).revision;
    changed.data.pop();
    payload(changed);
    await expect(catalog.syncGenesysPoints()).rejects.toThrow(/incomplete card list/);
    expect(() => parseGenesysPointsSnapshot(changed, { minimumCards: 1 })).toThrow(/incomplete card list/);
    expect(createGenesysPointsReader(db).list()).toEqual(first);
    await expect(catalog.syncGenesysPoints({ effectiveDate: "2027-01-01", expectedRevision: first.revision })).rejects.toThrow();
    const next = await catalog.syncGenesysPoints({ effectiveDate: "2027-01-01", expectedRevision });
    expect(next).toMatchObject({ revision: expectedRevision, effectiveDate: "2027-01-01" });
    const reader = createGenesysPointsReader(db);
    expect(reader.cardCount()).toBe(14_614);
    expect(reader.points([1, 14_615])).toEqual(new Map([[1, 7], [14_615, null]]));
    await expect(catalog.syncGenesysPoints()).rejects.toThrow(/incomplete card list/);
  }, 30_000);

  it.each([73, 74])("limits verified shrinkage to 0.5 percent (%s missing cards)", missing => {
    const changed = completeSnapshot();
    const expectedRevision = parseGenesysPointsResponse(changed).revision;
    changed.data.splice(-missing);
    const parse = () => parseGenesysPointsSnapshot(changed, { expectedRevision });
    if (missing === 73) expect(parse().cards).toHaveLength(14_615 - missing);
    else expect(parse).toThrow(/incomplete card list/);
  });

  it("requires the exact revision again when publishing a smaller snapshot", async () => {
    const { db, catalog } = setup();
    const first = await catalog.syncGenesysPoints();
    const changed = completeSnapshot();
    changed.data.pop();
    const snapshot = parseGenesysPointsSnapshot(changed, { expectedRevision: first.revision });
    expect(() => publishGenesysPointsSnapshot(db, snapshot, { canonicalId: code => code }))
      .toThrow(/incomplete card list/);
    expect(createGenesysPointsReader(db).list()).toEqual(first);
  });

  it("rechecks the shrink allowance against a concurrently published larger catalog", async () => {
    const { db, catalog, payload } = setup();
    await catalog.syncGenesysPoints();
    const changed = completeSnapshot();
    changed.data[0].misc_info = [{ genesys_points: 7 }];
    const expectedRevision = parseGenesysPointsResponse(changed).revision;
    changed.data.pop();
    let release!: () => void;
    const delayedCatalog = createCardCatalogService(db, { identityCatalog: new Map(), fetch: async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return { ok: true, status: 200, json: async () => changed };
    } });
    const pending = delayedCatalog.syncGenesysPoints({ effectiveDate: "2027-01-01", expectedRevision });
    const grown = completeSnapshot();
    grown.data.push(...Array.from({ length: 100 }, (_, index) => sourceCard(30_100 + index)));
    payload(grown);
    const latest = await catalog.syncGenesysPoints();
    release();
    await expect(pending).rejects.toThrow(/incomplete card list/);
    expect(createGenesysPointsReader(db).list()).toEqual(latest);
    expect(createGenesysPointsReader(db).cardCount()).toBe(14_715);
  });

  it("remembers an explicitly verified later list and refuses another mapping at the same date", async () => {
    const { db, catalog, payload } = setup();
    await catalog.syncGenesysPoints();
    const changed = completeSnapshot();
    changed.data[0].misc_info = [{ genesys_points: 7 }];
    payload(changed);
    await expect(catalog.syncGenesysPoints()).rejects.toThrow(/unverified/);
    const next = await catalog.syncGenesysPoints({ effectiveDate: "2027-01-01", expectedRevision: parseGenesysPointsResponse(changed).revision });
    expect(await catalog.syncGenesysPoints()).toMatchObject({ revision: next.revision, effectiveDate: "2027-01-01" });
    await expect(catalog.syncGenesysPoints({ effectiveDate: "2026-10-05" })).rejects.toThrow(/unverified/);
    changed.data[0].misc_info = [{}];
    await expect(catalog.syncGenesysPoints({ effectiveDate: "2027-01-01", expectedRevision: parseGenesysPointsResponse(changed).revision })).rejects.toThrow(/unverified/);
    expect(createGenesysPointsReader(db).points([1]).get(1)).toBe(7);
    payload(completeSnapshot());
    await expect(catalog.syncGenesysPoints()).rejects.toThrow(/unverified/);
  }, 30_000);

  it("does not roll back a newer list when an older concurrent fetch finishes late", async () => {
    const { db, catalog, payload } = setup();
    await catalog.syncGenesysPoints();
    let release!: () => void;
    const staleCatalog = createCardCatalogService(db, { identityCatalog: new Map(), fetch: async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return { ok: true, status: 200, json: async () => completeSnapshot() };
    } });
    const stale = staleCatalog.syncGenesysPoints();
    const changed = completeSnapshot();
    changed.data[0].misc_info = [{ genesys_points: 7 }];
    payload(changed);
    const latest = await catalog.syncGenesysPoints({ effectiveDate: "2027-01-01", expectedRevision: parseGenesysPointsResponse(changed).revision });
    release();
    await expect(stale).rejects.toThrow(/unverified/);
    expect(createGenesysPointsReader(db).list()).toEqual(latest);
    expect(createGenesysPointsReader(db).points([1]).get(1)).toBe(7);
  }, 30_000);

  it("waits for an expected new revision when the source is still serving the previous list", async () => {
    const { db, catalog, payload } = setup();
    const original = await catalog.syncGenesysPoints();
    const changed = completeSnapshot();
    changed.data[0].misc_info = [{ genesys_points: 7 }];
    const approval = { effectiveDate: "2027-01-01", expectedRevision: parseGenesysPointsResponse(changed).revision };
    await expect(catalog.syncGenesysPoints(approval)).rejects.toThrow(/unverified/);
    expect(createGenesysPointsReader(db).list()).toEqual(original);
    payload(changed);
    expect(await catalog.syncGenesysPoints(approval)).toMatchObject({ effectiveDate: approval.effectiveDate, revision: approval.expectedRevision });
  });

  it("publishes values, artwork points, revision and provenance together, including uncached cards", async () => {
    const { db, catalog, urls, payload } = setup();
    const data = completeSnapshot();
    data.data[0].card_images.push({ ...data.data[0].card_images[0], id: 20_001 });
    payload(data);
    const before = Date.now();
    const list = await catalog.syncGenesysPoints();
    expect(urls).toEqual(["https://db.ygoprodeck.com/api/v7/cardinfo.php?format=genesys&misc=yes"]);
    expect(list.effectiveDate).toBe("2026-10-05");
    expect(Date.parse(list.syncedAt)).toBeGreaterThanOrEqual(before);
    const reader = createGenesysPointsReader(db);
    expect(reader.list()).toEqual(list);
    expect(reader.points([1, 751, 20_001, 30_001])).toEqual(new Map([[1, 5], [751, 0], [20_001, 5], [30_001, null]]));
    expect(catalog.findByIds([20_001])[0]).toMatchObject({ genesysPoints: 5, genesysRevision: list.revision });
    expect(db.prepare("select count(*) as n from card_catalog where genesys_revision = ?").get(list.revision)).toEqual({ n: 14_616 });
  });

  it("keeps the last successful snapshot on fetch, partial-data and database failures", async () => {
    const { db, catalog, payload, fail } = setup();
    const list = await catalog.syncGenesysPoints();
    payload({ data: [sourceCard(1)] });
    await expect(catalog.syncGenesysPoints()).rejects.toThrow();
    const changed = completeSnapshot();
    changed.data[0].misc_info = [{ genesys_points: 9 }];
    payload(changed);
    db.exec("create trigger reject_genesys_meta before update on genesys_points_meta begin select raise(abort, 'test rollback'); end");
    await expect(catalog.syncGenesysPoints({ effectiveDate: "2027-01-01", expectedRevision: parseGenesysPointsResponse(changed).revision })).rejects.toThrow("test rollback");
    fail();
    await expect(catalog.syncGenesysPoints()).rejects.toThrow();
    const reader = createGenesysPointsReader(db);
    expect(reader.list()).toEqual(list);
    expect(reader.points([1])).toEqual(new Map([[1, 5]]));
  });

  const withText = (payload: ReturnType<typeof completeSnapshot>, desc: string) => {
    const next = structuredClone(payload);
    for (const card of next.data) Object.assign(card, { desc });
    return next;
  };
  const state = (db: Database.Database) => db.prepare(`select (select revision from card_catalog_revision) as catalog,
    (select revision || synced_at from genesys_points_meta) as list, (select generation from genesys_sync_state) as generation`).get();
  /** A service whose response arrives when `release()` runs, like a second worker or a slow request. */
  const delayed = (db: Database.Database, payload: unknown, identityCatalog = new Map<number, { name: string; type: number; alias?: number }>()) => {
    // The request can start after release() is called, so the gate exists before it.
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const catalog = createCardCatalogService(db, { identityCatalog, fetch: async () => {
      await gate;
      return { ok: true, status: 200, json: async () => payload };
    } });
    return { catalog, release };
  };
  const until = async (done: () => boolean) => { while (!done()) await new Promise(resolve => setTimeout(resolve, 1)); };

  it("publishes a list at once, writes card data in batches, and completes an interrupted or overtaken sync", async () => {
    const { db, catalog, payload } = setup();
    await catalog.syncGenesysPoints();
    const changed = completeSnapshot();
    changed.data[0].misc_info = [{ genesys_points: 7 }];
    const approval = { effectiveDate: "2027-01-01", expectedRevision: parseGenesysPointsResponse(changed).revision };
    const text = (id: number) => catalog.findByIds([id])[0].effectText;
    const reader = createGenesysPointsReader(db);
    const stopAtLastCard = () => db.exec(`create trigger stop_sync before update on card_catalog
      when new.ygoprodeck_id = 14615 and new.effect_text is not old.effect_text begin select raise(abort, 'stopped'); end`);

    // Earlier batches stay committed (one transaction for all cards would undo them); the list is complete.
    payload(withText(changed, "New text"));
    stopAtLastCard();
    await expect(catalog.syncGenesysPoints(approval)).rejects.toThrow("stopped");
    expect([text(1), text(14_615)]).toEqual(["New text", ""]);
    expect(reader.list()).toMatchObject({ revision: approval.expectedRevision });
    expect([reader.points([1]).get(1), reader.cardCount()]).toEqual([7, 14_615]);
    // The next start completes the card data of the same list.
    db.exec("drop trigger stop_sync");
    await catalog.syncGenesysPoints({ onlyIfChanged: true });
    expect(text(14_615)).toBe("New text");
    const unchanged = state(db) as { catalog: number };
    await catalog.syncGenesysPoints();
    expect(state(db)).toMatchObject({ catalog: unchanged.catalog });

    // A new card that joins a pointed card's family with other points: nothing of the list is written.
    const conflict = withText(changed, "Rejected text");
    const extra = sourceCard(20_010);
    extra.card_images.push(changed.data[0].card_images[0]);
    conflict.data.push(extra);
    payload(conflict);
    const beforeRejected = state(db);
    await expect(catalog.syncGenesysPoints()).rejects.toThrow(/conflicting artwork points/);
    expect(state(db)).toEqual(beforeRejected);
    expect(reader.points([1]).get(1)).toBe(7);

    // An older response does not publish after another sync did.
    const slow = delayed(db, withText(changed, "Stale text"));
    const late = expect(slow.catalog.syncGenesysPoints()).rejects.toThrow(/replaced this one/);
    payload(withText(changed, "Fourth text"));
    await catalog.syncGenesysPoints();
    const beforeLate = state(db);
    slow.release();
    await late;
    expect(state(db)).toEqual(beforeLate);

    // An overtaken sync stops at a batch boundary, long before its last card.
    payload(withText(changed, "Overtaken text"));
    db.exec(`create trigger stale_write before update on card_catalog
      when new.ygoprodeck_id = 14615 and new.effect_text = 'Overtaken text'
      begin select raise(abort, 'stale write'); end`);
    const overtaken = expect(catalog.syncGenesysPoints()).rejects.toThrow(/replaced this one/);
    await until(() => text(1) === "Overtaken text");
    payload(withText(changed, "Final text"));
    await catalog.syncGenesysPoints();
    await overtaken;
    expect([text(1), text(14_615)]).toEqual(["Final text", "Final text"]);
  });

  it("keeps points right, and can retry, when ordinary lookups give a listed artwork to a pointed card during a sync", async () => {
    const { db } = setup();
    // Card 751 has no points; card 1 has points. The engine says 20_020 and 20_021 are artworks of card 751.
    const pointed = completeSnapshot().data[0].name;
    const identity = new Map([[1, { name: pointed, type: 33 }], [751, { name: "Card 751", type: 33 }],
      [20_020, { name: "Card 751", type: 33, alias: 751 }], [20_021, { name: "Card 751", type: 33, alias: 751 }]]);
    const serve = (payload: () => unknown) => createCardCatalogService(db, { identityCatalog: identity,
      fetch: async () => ({ ok: true, status: 200, json: async () => payload() }) });
    const list = completeSnapshot();
    let response: unknown = list;
    const catalog = serve(() => response);
    await catalog.syncGenesysPoints();
    const response1 = (artwork: number) => () => ({ data: [{ ...list.data[0],
      card_images: [list.data[0].card_images[0], { ...list.data[0].card_images[0], id: artwork }] }] });
    const ordinary = (artwork: number) => serve(response1(artwork)).syncByArchetype("Test");
    // A lookup with engine data from before the new artworks: it cannot know that they are not card 1.
    const outdated = (artwork: number) => createCardCatalogService(db, { identityCatalog: new Map([...identity].slice(0, 2)),
      fetch: async () => ({ ok: true, status: 200, json: async () => response1(artwork)() }) }).syncByArchetype("Test");
    const withArtworks = (ids: number[], desc: string) => {
      const next = withText(list, desc);
      next.data[750].card_images.push(...ids.map(id => ({ ...next.data[750].card_images[0], id })));
      return next;
    };
    const own = createGenesysPointsReader(db).points([1]).get(1)!;
    const check = (artworks: number[]) => {
      const codes = [1, 751, ...artworks];
      const expected = new Map([[1, own], [751, 0], ...artworks.map(id => [id, 0] as const)]);
      const reader = createGenesysPointsReader(db);
      expect(reader.points(codes, identity)).toEqual(expected);
      const attached = reader.attach(identity);
      for (const id of codes) expect(attached.get(id)?.genesysPoints).toBe(expected.get(id));
    };

    // Between the request and the publication. The first publication stops while it moves the artwork.
    const waiting = delayed(db, withArtworks([20_020], "Second text"), identity);
    const interrupted = expect(waiting.catalog.syncGenesysPoints()).rejects.toThrow("stopped");
    await outdated(20_020);
    db.exec("create trigger stop_move before update on card_artworks when old.artwork_id = 20020 begin select raise(abort, 'stopped'); end");
    const before = state(db);
    waiting.release();
    await interrupted;
    expect(state(db)).toEqual(before);
    db.exec("drop trigger stop_move");
    response = withArtworks([20_020], "Second text");
    await catalog.syncGenesysPoints();
    check([20_020]);

    // Between batches: the publication gave the new artwork to card 751, so the lookup leaves it there.
    response = withArtworks([20_020, 20_021], "Third text");
    const running = catalog.syncGenesysPoints();
    await until(() => catalog.findByIds([2])[0].effectText === "Third text");
    await ordinary(20_021);
    check([20_020, 20_021]);
    await running;
    check([20_020, 20_021]);
    await catalog.syncGenesysPoints();
    check([20_020, 20_021]);

    // Between the family plan and the publication, another process links an unchanged artwork to card 1.
    const transaction = db.transaction.bind(db);
    let pending = true;
    db.transaction = ((run: (...args: unknown[]) => unknown) => {
      const made = transaction(run);
      return Object.assign((...args: unknown[]) => made(...args), { immediate: (...args: unknown[]) => {
        if (pending) db.prepare("update card_artworks set card_id = 1, is_main = 0 where artwork_id = 20020").run();
        pending = false;
        return made.immediate(...args);
      } });
    }) as typeof db.transaction;
    await catalog.syncGenesysPoints();
    db.transaction = transaction as typeof db.transaction;
    expect(pending).toBe(false);
    check([20_020, 20_021]);
  });

  it("guards points by card family, not by the codes that a response or a stored link uses", async () => {
    const { db } = setup();
    const list = completeSnapshot();
    const [pointed, unpointed] = [list.data[0], list.data[750]];
    const own = pointed.misc_info[0].genesys_points!;
    const art = (id: number) => ({ ...pointed.card_images[0], id });
    // Cards that the engine does not know at the publication. The API main of Barrel Dragon is an alternate art.
    const barrel = { ...JSON.parse(readFileSync(new URL("../fixtures/card-artworks.json", import.meta.url), "utf8"))[0], misc_info: [{}] };
    const provisional = { ...sourceCard(101_303_084), name: "A card with a provisional passcode" };
    // White Dragon has points. The engine only treats it as Fallen of Albaz by name: they are two cards.
    const dragon = list.data.find((card) => card.name === "Fallen of the White Dragon")!;
    Object.assign(dragon, { id: 73_819_701, card_images: [art(73_819_701)] });
    const albaz = { ...sourceCard(68_468_459), name: "Fallen of Albaz" };
    list.data.push(barrel, provisional, albaz);
    // The API names the pointed card by an alternate passcode. One more card has a passcode without an image.
    list.data[0] = { ...pointed, id: 20_001, card_images: [art(20_001)] };
    list.data.push({ ...sourceCard(21_000), card_images: [art(20_000)] });
    const engine = new Map([[1, { name: pointed.name, type: 33 }], [20_001, { name: pointed.name, type: 33, alias: 1 }],
      [751, { name: unpointed.name, type: 33 }]]);
    const serve = (identityCatalog: typeof engine, data: () => unknown[]) => createCardCatalogService(db, { identityCatalog,
      fetch: async () => ({ ok: true, status: 200, json: async () => ({ data: data() }) }) });
    const lookup = (identityCatalog: typeof engine, card: object) => serve(identityCatalog, () => [card]).syncByArchetype("Test");
    const points = (codes: number[]) => [...createGenesysPointsReader(db).points(codes).values()];

    await serve(new Map(), () => list.data).syncGenesysPoints();
    expect(points([20_001, 20_000, 21_000])).toEqual([own, 0, 0]);
    // A new main of the same card keeps the points, also when the response does not name the listed passcode.
    await lookup(engine, { ...pointed, card_images: [art(1)] });
    expect(points([1, 20_001])).toEqual([own, own]);

    // A response that names the pointed card's artwork as the passcode of another card does not move it.
    await lookup(engine, { ...pointed, card_images: [art(1), art(25_000)] });
    await lookup(engine, { ...unpointed, id: 25_000, card_images: [art(25_000), art(751)] });
    expect(points([1, 20_001, 25_000, 751])).toEqual([own, own, own, 0]);
    expect(serve(engine, () => []).findByIds([1])[0].name).toBe(pointed.name);

    // A wrong link from a lookup with old engine data: the next list moves the artwork, and only the artwork.
    await lookup(engine, { ...pointed, card_images: [art(1), art(20_002)] });
    expect(points([20_002])).toEqual([own]);
    const alias = { name: unpointed.name, type: 33, alias: 751 };
    const current = new Map([...engine, [20_002, alias], [20_003, alias]]);
    list.data[750] = { ...unpointed, card_images: [...unpointed.card_images, art(20_002)] };
    await serve(current, () => list.data).syncGenesysPoints();
    expect(points([1, 20_001, 20_002, 751])).toEqual([own, own, 0, 0]);

    // The same wrong link, then a lookup that knows better: it moves the artwork, not the family that has it.
    await lookup(engine, { ...pointed, card_images: [art(1), art(20_003)] });
    await lookup(current, { ...unpointed, card_images: [art(751), art(20_003)] });
    expect(points([1, 20_001, 20_003, 751])).toEqual([own, own, 0, 0]);
    // The moved row takes the points of its new family.
    expect(db.prepare("select genesys_points as points from card_catalog where ygoprodeck_id = 20003").get()).toEqual({ points: 0 });

    // The engine now knows the cards. The whole family moves to the new main; it stays one card with its points.
    const later = new Map([...current, [81_480_460, { name: "Barrel Dragon", type: 33 }],
      [22_984_000, { name: provisional.name, type: 33 }], [68_468_459, { name: albaz.name, type: 33 }],
      [73_819_701, { name: dragon.name, type: 33, alias: 68_468_459 }]]);
    const count = () => createGenesysPointsReader(db).cardCount();
    const cards = count();
    await lookup(later, barrel);
    await lookup(later, { ...provisional, id: 22_984_000, card_images: [art(22_984_000), art(101_303_084)] });
    expect(count()).toBe(cards);
    expect(points([81_480_460, 81_480_461, 22_984_000, 101_303_084])).toEqual([0, 0, 0, 0]);
    await serve(later, () => list.data).syncGenesysPoints();

    // A refused response does not hide the stored card.
    const refused = await lookup(later, { ...unpointed, card_images: [art(1)] });
    expect(refused.main.map((card) => card.name)).toEqual([unpointed.name]);
    expect(points([1, 751])).toEqual([own, 0]);

    // A family that is already split in the database does not block the list, which repairs it.
    db.prepare("update card_artworks set card_id = 81480461, is_main = 1 where artwork_id = 81480461").run();
    const whole = count();
    await serve(later, () => list.data).syncGenesysPoints();
    expect([count(), points([81_480_460, 81_480_461])]).toEqual([whole - 1, [0, 0]]);

    // A broken response that puts Albaz under White Dragon cannot lower the minimum card count.
    const broken = list.data.filter((card) => card !== albaz).map((card) => card === dragon
      ? { ...card, card_images: [...card.card_images, art(68_468_459)] } : card);
    await expect(serve(later, () => broken).syncGenesysPoints()).rejects.toThrow(/incomplete card list/);
    expect(points([68_468_459, 73_819_701])).toEqual([0, 30]);
  });

  it("changes no stored card before it accepts the first list", async () => {
    const { db } = setup();
    const list = completeSnapshot();
    const pointed = list.data[0];
    const engine = new Map([[1, { name: pointed.name, type: 33 }], [20_001, { name: pointed.name, type: 33, alias: 1 }]]);
    const catalog = createCardCatalogService(db, { identityCatalog: engine,
      fetch: async () => ({ ok: true, status: 200, json: async () => list }) });
    list.data = [{ ...pointed, desc: "Stored text" } as typeof pointed];
    await catalog.syncByArchetype("Test");
    // The list names the stored card only by an alternate passcode.
    list.data = completeSnapshot().data;
    list.data[0] = { ...pointed, id: 20_001, card_images: [{ ...pointed.card_images[0], id: 20_001 }], desc: "Rejected text" } as typeof pointed;
    db.exec("create trigger reject_list before insert on genesys_points_meta begin select raise(abort, 'rejected'); end");
    await expect(catalog.syncGenesysPoints()).rejects.toThrow("rejected");
    expect(catalog.findByIds([1])[0].effectText).toBe("Stored text");
  });

  it("refuses a second worker that holds the previous response while an approved update writes its card data", async () => {
    const { db, catalog, payload } = setup();
    const previous = completeSnapshot();
    await catalog.syncGenesysPoints();
    const update = withText(previous, "Approved text");
    update.data[0].misc_info = [{ genesys_points: 7 }];
    const approval = { effectiveDate: "2027-01-01", expectedRevision: parseGenesysPointsResponse(update).revision };
    const text = (id: number) => catalog.findByIds([id])[0].effectText;
    // One request from before the approved publication, and one that starts while its batches run.
    const early = delayed(db, withText(previous, "Old text"));
    const refusedEarly = expect(early.catalog.syncGenesysPoints()).rejects.toThrow(/newer list/);
    payload(update);
    const approved = catalog.syncGenesysPoints(approval);
    await until(() => text(1) === "Approved text");
    const second = delayed(db, withText(previous, "Old text"));
    const refusedLater = expect(second.catalog.syncGenesysPoints({ onlyIfChanged: true })).rejects.toThrow(/unverified/);
    early.release();
    second.release();
    await Promise.all([refusedEarly, refusedLater]);
    expect(await approved).toMatchObject({ revision: approval.expectedRevision });
    expect([text(1), text(14_615)]).toEqual(["Approved text", "Approved text"]);
    expect(createGenesysPointsReader(db).points([1]).get(1)).toBe(7);
  });

  it("invalidates absent cards and stale revisions without guessing zero, and refreshes long-lived readers", async () => {
    const { db, catalog, payload } = setup();
    const reader = createGenesysPointsReader(db);
    expect(reader.points([1]).get(1)).toBeNull();
    await catalog.syncGenesysPoints();
    expect(reader.points([1]).get(1)).toBe(5);
    const changed = completeSnapshot();
    changed.data[0] = sourceCard(20_002, 7);
    payload(changed);
    await catalog.syncGenesysPoints({ effectiveDate: "2027-01-01", expectedRevision: parseGenesysPointsResponse(changed).revision });
    expect(reader.points([1, 20_002])).toEqual(new Map([[1, null], [20_002, 7]]));
    db.prepare("update card_catalog set genesys_revision = 'old-list' where ygoprodeck_id = 2").run();
    expect(reader.points([2]).get(2)).toBeNull();
    expect(catalog.findByIds([2])[0].genesysPoints).toBeNull();
  });

  it("preserves points on ordinary card refreshes and resolves engine-only artworks by canonical identity", async () => {
    const { db, catalog, payload } = setup();
    const list = await catalog.syncGenesysPoints();
    payload({ data: [sourceCard(1)] });
    await catalog.syncByArchetype("Test");
    expect(catalog.findByIds([1])[0]).toMatchObject({ genesysPoints: 5, genesysRevision: list.revision });
    const identity = new Map([[1, { name: "Card 1", type: 33 }], [30_001, { name: "Card 1", type: 33, alias: 1 }]]);
    expect(createGenesysPointsReader(db).points([30_001], identity).get(30_001)).toBe(5);
  });

  it("supplies current points to an engine identity catalog for authoritative deck admission", async () => {
    const { db, catalog } = setup();
    const engineCards = new Map([
      [1, { name: "Card 1", type: 33 }],
      [30_001, { name: "Card 1", type: 33, alias: 1 }],
      [751, { name: "Card 751", type: 33 }],
    ]);
    const reader = createGenesysPointsReader(db);
    const deck = { main: [1, 30_001, 751], extra: [], side: [] };
    expect(checkGenesysDeck(deck, reader.attach(engineCards), { pointCap: 10 }).valid).toBe(false);
    await catalog.syncGenesysPoints();
    expect(checkGenesysDeck(deck, reader.attach(engineCards), { pointCap: 10 })).toMatchObject({ valid: true, totalPoints: 10 });
    expect(checkGenesysDeck(deck, reader.attach(engineCards), { pointCap: 9 })).toMatchObject({ valid: false, totalPoints: 10 });
    db.prepare("update card_catalog set genesys_revision = 'stale' where ygoprodeck_id = 1").run();
    expect(checkGenesysDeck(deck, reader.attach(engineCards), { pointCap: 10 })).toMatchObject({ valid: false, totalPoints: null });
  });
});
