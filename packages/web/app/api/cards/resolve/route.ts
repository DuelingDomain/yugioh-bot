import {loadFormatEffectSearch} from "@/lib/format-effect-search";
import { withCardFetchErrors } from "@/lib/card-fetch-errors";
import { NextResponse } from "next/server";
import { requireWebAccess } from "@/lib/web-access";
import { remoteDuelsEnabledFor } from "@/lib/remote-duels";
import { getDb } from "@/lib/db";
import { CardFetchLimitError, createCardLookupBudget, loadEngineCardFacts, applyEngineCardFacts, createDraftService, createDeckTypeLookup, createCardCatalogService, createCardInsightService, loadArtworkIdentityCatalog, isExtraDeckFrame, normalizeImportedCardName, rankCardsByTypo, parseDeckSuggestionQuery, type CardEffectSearchResult } from "@yugidraft/shared/services";
import { toCardCounts } from "@/lib/custom-card-pool";
import type { CardSummary } from "@/lib/card-types";
import { CardListError } from "@/lib/card-list-parser";
import { prepareCubeListImport } from "@/lib/cube-list-import";
import { CARD_INSIGHT_BODY_MAX_BYTES, parseCardInsightRequest } from "@/lib/card-insights-api";
import { readJsonBody } from "@/lib/bug-reports/read-body";
import { effectSearchEnabled, deckSuggestionsEnabled } from "@/lib/effect-search";
import { loadDeckSuggestions } from "@/lib/deck-suggestions";
import { env } from "@/lib/env";
import { ensureCatalogCards } from "@/lib/cube-pool";
import { lowConfidenceReading, searchIntentTarget, readFormatQuery } from "@yugidraft/shared/cards/effects";
import { fallbackEffectReading } from "@yugidraft/shared/cards/effects/reading-fallback";

export const runtime = "nodejs";

/** Spell/Trap rows already fetched again this process because neither the engine nor the catalog knew their subtype. */
const subtypeRefetched = new Set<number>();

/** Remote card lookups one description search may start for hits missing from the display cache. */
const EFFECT_SEARCH_LOOKUP_LIMIT = 8;

function toCardSummary(c: {
  ygoprodeckId: number;
  prerelease?: boolean;
  name: string;
  type: string;
  frameType: string;
  attribute?: string;
  level?: number;
  effectText: string;
  atk?: number;
  def?: number;
  imageUrl: string;
  imageUrlSmall: string;
}): CardSummary {
  return {
    id: c.ygoprodeckId,
    prerelease: c.prerelease,
    name: c.name,
    type: c.type,
    frameType: c.frameType,
    attribute: c.attribute,
    level: c.level,
    effectText: c.effectText,
    atk: c.atk,
    def: c.def,
    imageUrl: c.imageUrl,
    imageUrlSmall: c.imageUrlSmall,
  };
}

/** Remote Duels table rules need the Spell/Trap subtype and the engine's type bits. Other callers keep toCardSummary. */
function toRemoteCardSummary(c: Parameters<typeof toCardSummary>[0] & { race?: string }): CardSummary {
  const card = applyEngineCardFacts(c, loadEngineCardFacts().get(c.ygoprodeckId));
  return { ...toCardSummary(card), race: card.race };
}

function isUnreachable(error: unknown): boolean {
  return error instanceof CardFetchLimitError || (error instanceof Error && error.message.startsWith("Could not reach the card database"));
}

async function handlePOST(request: Request) {
  const actor = await requireWebAccess();
  if (!actor.ok) return actor.response;

  // A description request is small, so it is read with the insight size cap. A name or list import can be larger,
  // so a body over the cap is read the old way, and refused only when it turns out to be a description request.
  const capped = await readJsonBody(request.clone(), CARD_INSIGHT_BODY_MAX_BYTES);
  const tooBig = !capped.ok && capped.response.status === 413;
  const parsed = capped.ok ? capped.value : tooBig ? await request.json().catch(() => ({})) : {};
  if (tooBig && parsed && typeof parsed === "object" && (parsed as { op?: unknown }).op !== undefined) {
    return NextResponse.json({ error: "Insight request is too large" }, { status: 413 });
  }
  const body = parsed as {
    op?: unknown;
    setNames?: string[];
    customCardIds?: number[];
    lookupIds?: unknown;
    cardName?: string;
    fuzzyName?: string;
    includeExtra?: boolean;
    archetype?: string;
    listText?: unknown;
  };
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "Invalid resolve request" }, { status: 400 });
  // Description is opt-in. Existing name resolution never creates or queries an insight service.
  if (body.op !== undefined) {
    if (!env.discordGuildId) return NextResponse.json({ error: "community_not_configured" }, { status: 503 });
    if (!effectSearchEnabled()) return NextResponse.json({ effectSearchEnabled: false, error: "effect_search_disabled" }, { status: 404 });
    const input = parseCardInsightRequest(body);
    if (input?.op === "hookSearch") {
      // The cards for one "How it plays" row of the Describe pane. Same display details as a description search.
      const db = getDb();
      const hits = createCardInsightService(db, { guildId: env.discordGuildId }).hookSearch(input.archetype, input.hook, input.pool, input);
      const details = new Map(createCardCatalogService(db, { memberId: actor.userId }).findByIds(hits.map(card => card.passcode)).map(card => [card.ygoprodeckId, card]));
      const cards = hits.flatMap(hit => {
        const card = details.get(hit.passcode);
        return card ? [{ ...toCardSummary(card), score: hit.score, reason: hit.reason, release: hit.release }] : [];
      });
      return NextResponse.json({ cards, total: cards.length, effectSearchEnabled: true }, { headers: { "Cache-Control": "private, no-store" } });
    }
    if (input?.op !== "effectSearch") return NextResponse.json({ error: "Invalid effect search request" }, { status: 400 });
    const db = getDb();
    const outside = !input.exact && searchIntentTarget(input.text)?.kind === "outside";
    if (outside && !deckSuggestionsEnabled()) return NextResponse.json({ deckSuggestionsEnabled: false, error: "deck_suggestions_disabled" }, { status: 404 });
    let result: CardEffectSearchResult;
    if (outside && !readFormatQuery(input.text).filter) {
      const query = parseDeckSuggestionQuery(input);
      if (!query || query.op !== "effectSearch") return NextResponse.json({ error: "Invalid outside search context" }, { status: 400 });
      const loaded = await loadDeckSuggestions({ guildId: env.discordGuildId, userId: actor.userId, query });
      if (!loaded.ok) return loaded.response;
      result = loaded.result;
    } else if (!input.exact && readFormatQuery(input.text).filter) {
      const loaded=await loadFormatEffectSearch(input); if(!loaded.ok)return loaded.response;
      result=loaded.result;
    } else {
      const service = createCardInsightService(db, { guildId: env.discordGuildId });
      result = service.effectSearch(input.text, input.pool, input);
      if (!input.exact && input.pool?.length !== 0 && !input.omittedChips?.length && !result.reading?.query.supports?.archetypes.length && (!result.total || lowConfidenceReading(input.text, result.reading))) {
        if (await fallbackEffectReading(db, input.text, actor.userId)) result = service.effectSearch(input.text, input.pool, input);
      }
    }
    const catalog = createCardCatalogService(db, { memberId: actor.userId });
    // Only explicit pools may need remote display metadata; cap lookups on this debounced path.
    const lookupBudget = createCardLookupBudget();
    lookupBudget.remaining = EFFECT_SEARCH_LOOKUP_LIMIT;
    const hits = [...result.cards, ...(result.groups?.flatMap(group => group.cards) ?? [])];
    const unknownIds = input.pool !== undefined
      ? await ensureCatalogCards(catalog, hits.map(card => card.passcode), lookupBudget)
      : [];
    const details = new Map(catalog.findByIds(hits.map(card => card.passcode)).map(card => [card.ygoprodeckId, card]));
    const decorate = (rows: typeof result.cards) => rows.flatMap(hit => {
      const card = details.get(hit.passcode);
      return card ? [{ ...toCardSummary(card), score: hit.score, reason: hit.reason, release: hit.release, ...(hit.synergyCategory ? { synergyCategory: hit.synergyCategory } : {}) }] : [];
    });
    const cards = decorate(result.cards);
    const groups = result.groups?.map(group => ({ ...group, cards: decorate(group.cards) }));
    return NextResponse.json({ ...result, cards, ...(groups ? { groups } : {}), unknownIds, effectSearchEnabled: true, deckSuggestionsEnabled: deckSuggestionsEnabled() }, { headers: { "Cache-Control": "private, no-store" } });
  }
  const setNames = Array.isArray(body.setNames) ? body.setNames.filter((s): s is string => typeof s === "string") : [];
  const customCardIds = Array.isArray(body.customCardIds)
    ? body.customCardIds.filter((n): n is number => typeof n === "number" && Number.isInteger(n))
    : [];
  const cardName = typeof body.cardName === "string" ? body.cardName.trim() : "";
  const fuzzyName = typeof body.fuzzyName === "string" ? body.fuzzyName.trim() : "";
  const archetype = typeof body.archetype === "string" ? body.archetype.trim() : "";

  const db = getDb();
  const catalog = createCardCatalogService(db, { memberId: actor.userId });

  if (body.lookupIds !== undefined) {
    if (!remoteDuelsEnabledFor(actor.userId)) return NextResponse.json({ error: "Not found" }, { status: 404 });
    // Plain facts for known passcodes. Unlike customCardIds this is not a draft pool: Extra Deck monsters
    // (Xyz, Synchro, Fusion, Link) and alternate artwork passcodes resolve too, and each missing id is fetched.
    const ids = body.lookupIds;
    if (!Array.isArray(ids) || ids.length > 200 || ids.some((id) => typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0)) {
      return NextResponse.json({ error: "lookupIds must be up to 200 positive card ids." }, { status: 400 });
    }
    const wanted = [...new Set(ids as number[])];
    const budget = createCardLookupBudget();
    await ensureCatalogCards(catalog, wanted, budget);
    // Online fallback (card database API) for a Spell/Trap that the engine does not have and our row has no subtype for.
    const engine = loadEngineCardFacts();
    for (const card of catalog.findByIds(wanted)) {
      if (engine.has(card.ygoprodeckId) || card.race || card.prerelease || !/spell|trap/i.test(card.type) || subtypeRefetched.has(card.ygoprodeckId)) continue;
      subtypeRefetched.add(card.ygoprodeckId);
      try { await catalog.syncCardById(card.ygoprodeckId, { lookupBudget: budget }); } catch { /* Keep the cached row. */ }
    }
    const cards = catalog.findByIds(wanted).map(toRemoteCardSummary);
    const found = new Set(cards.map((card) => card.id));
    return NextResponse.json({ cards, unknownIds: wanted.filter((id) => !found.has(id)) }, { headers: { "Cache-Control": "private, no-store" } });
  }

  if (body.listText !== undefined) {
    if ([body.setNames, body.customCardIds, body.cardName, body.fuzzyName, body.archetype, body.includeExtra]
      .some((option) => option !== undefined)) {
      return NextResponse.json({ error: "listText cannot be combined with other resolve options." }, { status: 400 });
    }
    try {
      // This preparation only resolves/warm-caches cards; it never opens a cube write transaction.
      const engine = loadArtworkIdentityCatalog();
      const resolved = await prepareCubeListImport(catalog, body.listText, engine);
      const cards = catalog.findByIds(resolved.entries.map((entry) => entry.id));
      const byId = new Map(cards.map((card) => [card.ygoprodeckId, card]));
      const findType = createDeckTypeLookup(db, engine).snapshot();
      let movedToMain = 0;
      const entries = resolved.entries.map((entry) => {
        const extra = isExtraDeckFrame(findType(entry.id) ?? byId.get(entry.id));
        if (entry.pool === "extra" && !extra) movedToMain += 1;
        return { id: entry.id, copies: entry.copies, pool: extra ? "extra" : "main" };
      });
      return NextResponse.json({ cards: cards.map(toCardSummary), entries, unknown: resolved.unknown, corrected: resolved.corrected,
        ...(resolved.lookupLimited ? { lookupLimited: true } : {}), ...(resolved.moves ? { moves: resolved.moves, messages: resolved.messages } : {}), ...(movedToMain ? { movedToMain } : {}) });
    } catch (error) {
      if (!(error instanceof CardListError)) throw error;
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
  }

  if (archetype) {
    const { main, extra } = await catalog.syncByArchetype(archetype);
    const cards = [...main, ...extra].map(toCardSummary);
    return NextResponse.json({ cards, unknownIds: [] });
  }

  if (cardName) {
    const card = await catalog.syncCardByName(cardName);
    if (!card) {
      return NextResponse.json({ error: `No card found for "${cardName}".` }, { status: 404 });
    }

    return NextResponse.json({ cards: [toCardSummary(card)], unknownIds: [] });
  }

  if (fuzzyName) {
    // Best match first. Extra Deck monsters only when the caller can hold them (a cube has an Extra pool).
    const includeExtra = body.includeExtra === true;
    let cards = await catalog.syncCardsByFuzzyName(fuzzyName, { includeExtra });
    if (cards.length < 6) {
      // Lazy / typo-tolerant fallback: match words (>=3 chars) and 3-4 char prefixes (e.g. "gamaciel" -> "gam", "lava golm" -> "lav"/"gol"),
      // then rank all candidates by edit/typo similarity so similar-name recommendations always appear.
      const normalized = normalizeImportedCardName(fuzzyName);
      const rawWords = normalized.split(" ").filter((word) => word.length >= 3);
      const probes = [...new Set([
        ...rawWords,
        ...rawWords.map((word) => word.slice(0, word.length >= 5 ? 4 : 3)),
      ])].slice(0, 5);
      const found = new Map<number, Awaited<ReturnType<typeof catalog.syncCardsByFuzzyName>>[number]>();
      for (const card of cards) found.set(card.ygoprodeckId, card);
      for (const probe of probes) {
        for (const card of await catalog.syncCardsByFuzzyName(probe, { includeExtra, limit: 80 })) {
          found.set(card.ygoprodeckId, card);
        }
      }
      const ranked = rankCardsByTypo([...found.values()], fuzzyName);
      const exactIds = new Set(cards.map((c) => c.ygoprodeckId));
      cards = [...cards, ...ranked.filter((c) => !exactIds.has(c.ygoprodeckId))].slice(0, 24);
    }
    return NextResponse.json({ cards: cards.map(remoteDuelsEnabledFor(actor.userId) ? toRemoteCardSummary : toCardSummary), unknownIds: [] });
  }

  // Sets not in card_catalog yet are fetched first, the way POST /api/drafts does.
  if (setNames.length > 0) {
    await catalog.syncDraftPool({ setNames, customCardIds: [], includeNames: [], excludeNames: [] });
  }

  const missingCustomCardIds = [...new Set(customCardIds.filter((id) => !catalog.hasCatalogRow(id)))];

  if (missingCustomCardIds.length > 0) {
    const sync = (ids: number[]) =>
      catalog.syncDraftPool({ setNames: [], customCardIds: ids, includeNames: [], excludeNames: [] });
    try {
      await sync(missingCustomCardIds);
    } catch (error) {
      // The card database answers HTTP 400 for a passcode it lacks, which fails the whole batch.
      // Retry one by one so the real cards still resolve and the bad ones come back in unknownIds.
      // A lost connection is a real failure.
      if (isUnreachable(error)) throw error;
      for (const id of missingCustomCardIds) {
        try {
          await sync([id]);
        } catch (single) {
          if (isUnreachable(single)) throw single;
        }
      }
    }
  }

  const resolvedIds = createDraftService(db).resolvePoolCardIds({
    setNames,
    customCardIds,
  });
  // resolvedIds is the materialized-cube multiset (baseline + additive custom).
  // Collapse to one entry per distinct card but keep the copy count as qty so
  // the preview shows the true number of copies the draft will use.
  const counts = toCardCounts(resolvedIds);

  const cards: CardSummary[] = catalog.findByIds([...counts.keys()]).map((c) => ({
    id: c.ygoprodeckId,
    prerelease: c.prerelease,
    name: c.name,
    type: c.type,
    frameType: c.frameType,
    attribute: c.attribute,
    level: c.level,
    effectText: c.effectText,
    atk: c.atk,
    def: c.def,
    imageUrl: c.imageUrl,
    imageUrlSmall: c.imageUrlSmall,
    qty: counts.get(c.ygoprodeckId) ?? 1,
  }));

  const present = new Set(cards.map((c) => c.id));
  const unknownIds = customCardIds.filter((id) => !present.has(id));

  return NextResponse.json({ cards, unknownIds });
}

export const POST = withCardFetchErrors(handlePOST);
