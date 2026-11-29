import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadEngineCardFacts } from './engine-card-facts.js';
import { searchCandidates, type RemoteSearchKnowledge } from '../remote/search-candidates.js';
import type { RemoteState } from '../remote/types.js';
import type Database from "better-sqlite3";
import { inspectDeck, remoteDeckCardFacts } from "../deck-legality/index.js";
import type { DuelDeck, DuelDeckValidation } from "../duels/index.js";
import { CARD_TYPE_BITS } from "../duels/card-query.js";
import type { RemoteFormat } from "../remote/deck-checks.js";
import { createGenesysPointsReader } from "./genesys-points.js";
import { deckEngineDataDirectory, loadArtworkIdentityCatalog } from "./card-artworks.js";

import { createInsightCatalog } from "./card-insight-catalog.js";
import { deriveRemoteEffectPlans, remoteEffectMatches, REMOTE_SEARCH_SOURCE_ZONES, type RemoteEffectSource } from "../remote/effect-filters.js";
import type { TwinCard } from "../remote/actions.js";
import { remoteActivationLimit, remoteAssert } from "../remote/actions.js";
import { pinnedVisionIndexDirectory, visionDataDirectory } from '../vision-assets.js';

// Field Token ids of the vision index (a token entry with no card frame), cached until the index file changes.
const tokenIdCache=new Map<string,{mtime:number;ids:ReadonlySet<number>}>();
function visionTokenIds(path:string):ReadonlySet<number>{
  try {
    const mtime=statSync(path).mtimeMs,saved=tokenIdCache.get(path);
    if(saved?.mtime===mtime)return saved.ids;
    const meta=JSON.parse(readFileSync(path,'utf8')) as {entries?:{cardId?:string|number;name?:string;frameClass?:string}[]};
    const ids=new Set((meta.entries??[]).filter(e=>/\btoken\b/i.test(e.name??'')&&!e.frameClass).map(e=>Number(e.cardId)).filter(Number.isSafeInteger));
    tokenIdCache.set(path,{mtime,ids});
    return ids;
  } catch { return new Set(); }
}

// Cache catalog inputs, not results: current state and each seat's deck still filter every request.
const searchKnowledgeCache=new WeakMap<Database.Database,Map<string,{until:number;knowledge:RemoteSearchKnowledge}>>();

/** Reads the editor validator's sources without starting an engine duel or calling a host. */
export function createRemoteDeckRules(db: Database.Database, directory = deckEngineDataDirectory(db.name)) {
  return {
    spellTrapPlay({cardId, name, type}: {cardId?: number; name?: string; type?: number}) {
      if (type !== undefined && !(type & (CARD_TYPE_BITS.spell | CARD_TYPE_BITS.trap))) return;
      const catalog = createInsightCatalog(db, directory);
      try {
        const card = (cardId ? catalog.candidate(cardId) : name ? catalog.byName(name) : undefined)?.card;
        if (!card || (card.kind !== 'spell' && card.kind !== 'trap')) return;
        const field = card.kind === 'spell' && (type !== undefined ? !!(type & CARD_TYPE_BITS.field) :
          card.subtypes.includes('field') || !!db.prepare("select 1 from card_catalog where ygoprodeck_id=? and lower(trim(race))='field'").get(card.id));
        const activationLimit = remoteActivationLimit(card.name, card.text);
        if (field || activationLimit) return { ...(field ? {field:true as const} : {}), ...(activationLimit ? {activationLimit} : {}) };
      } finally { catalog.close(); }
    },
    search(state: RemoteState, seat: number, recentCardId: number) {
      const pool=state.deckChecks.registrations[seat]?.deck.main;
      const pileCodes=state.seats[seat]?.twin.filter(c=>['graveyard','banished'].includes(c.zone)||c.inspectionFrom).flatMap(c=>c.cardId??c.passcode??[])??[];
      const visionDirectory = pinnedVisionIndexDirectory() ?? visionDataDirectory(resolve(directory, '../vision'));
      const key=JSON.stringify([directory,visionDirectory,recentCardId,pool,pileCodes]);
      let cache=searchKnowledgeCache.get(db);
      if(!cache){cache=new Map();searchKnowledgeCache.set(db,cache);}
      const saved=cache.get(key);
      if(saved&&saved.until>Date.now())return searchCandidates(state,seat,recentCardId,saved.knowledge);
      const catalog = createInsightCatalog(db, directory);
      try {
        const source = catalog.candidate(recentCardId);
        if (!source) return [];
        const engine = loadEngineCardFacts(directory);
        const candidates = [...catalog.suggestionCandidates(pool ? [...new Set([...pool,...pileCodes])] : undefined)];
        const cards = [source.card, ...candidates.filter(c => c.card.id !== source.card.id).map(c => {
          const fact = engine.get(c.card.id);
          return fact && (fact.type & 1) && !(fact.type & (0x800000 | 0x4000000)) ? {...c.card, level: fact.level & 0xff} : c.card;
        })];
        const path = resolve(visionDirectory, 'related-cards.json');
        let related: RemoteSearchKnowledge['related'];
        if (existsSync(path)) {
          try { related = JSON.parse(readFileSync(path, 'utf8')); } catch { /* Optional prepared prior may be absent during setup. */ }
        }
        const knowledge={cards,tags:source.tags?{[source.card.id]:source.tags}:{},related};
        cache.set(key,{until:Date.now()+60_000,knowledge});
        while(cache.size>16)cache.delete(cache.keys().next().value!);
        return searchCandidates(state, seat, recentCardId, knowledge);
      } finally { catalog.close(); }
    },
    effect(source: {cardId?:number;name?:string;cardRef?:string}, main: readonly number[] | undefined, twin:readonly TwinCard[]=[], fromHand = false) {
      const catalog=createInsightCatalog(db,directory);
      try {
        const candidate=source.cardId ? catalog.candidate(source.cardId) : source.name ? catalog.byName(source.name) : undefined;
        remoteAssert(candidate,"Identify the effect source first",409);
        const resolved:RemoteEffectSource={cardId:candidate.card.id,name:candidate.card.name,...(source.cardRef ? {cardRef:source.cardRef} : {})};
        const plans=deriveRemoteEffectPlans(candidate.card,candidate.tags).map(plan=>{
          const pool=new Map<number,{cardId:number;copyKey:number;name:string;copies:number}>();
          // An absent list means unknown Deck contents. An explicitly empty list stays empty.
          const codes=plan.source==='deck' ? main ?? [] : twin.filter(c=>c.zone===REMOTE_SEARCH_SOURCE_ZONES[plan.source] || c.zone==='hand'&&c.inspectionFrom===REMOTE_SEARCH_SOURCE_ZONES[plan.source]).flatMap(c=>c.cardId??c.passcode??[]);
          const cards=plan.source==='deck' && main===undefined ? catalog.suggestionCandidates() : codes.map(code=>catalog.candidate(code));
          for(const entry of cards) {
            const card=entry?.card;
            if(!card || !remoteEffectMatches(plan,card)) continue;
            const row=pool.get(card.id);
            if(row) row.copies++; else pool.set(card.id,{cardId:card.id,copyKey:card.id,name:card.name,copies:1});
          }
          return {...plan,pool:[...pool.values()].sort((a,b)=>a.cardId-b.cardId)};
        });
        const { card } = candidate;
        const text = card.text ?? '';
        const summonsItself = card.kind === 'monster' && /\bspecial summon this card\b/i.test(text) &&
          !/\b(?:discard this card|send this card(?: from your hand)? to the GY)\b/i.test(text);
        const handDestination = !fromHand || summonsItself ? undefined :
          /\bbanish this card from your hand\b/i.test(text) ? 'banished' as const : 'graveyard' as const;
        const handLimit = fromHand ? remoteActivationLimit(card.name, text, true) : undefined;
        return {source:resolved,plans,handDestination,handLimit};
      } finally {catalog.close();}
    },
    inspect(format: RemoteFormat, deck: DuelDeck): DuelDeckValidation {
      try {
        const codes = [...deck.main, ...deck.extra, ...deck.side, ...(deck.deckMaster ? [deck.deckMaster] : [])];
        const genesysPoints = format.settings.genesys
          ? createGenesysPointsReader(db).points(codes, loadArtworkIdentityCatalog(directory)) : undefined;
        return inspectDeck(format.mode, deck, directory, format.settings, { genesysPoints, cardBlocks: [], physicalTable: true });
      } catch (error) {
        return { issues: [{ message: "Deck validation unavailable: " + (error instanceof Error ? error.message : String(error)), cards: [] }] };
      }
    },
    /** Field Token ids among `codes`. Engine facts can be missing, so the vision index's token entries count too. */
    tokenIds(codes: readonly number[]): Set<number> {
      const visionDirectory = pinnedVisionIndexDirectory() ?? visionDataDirectory(resolve(directory, '../vision'));
      const known = visionTokenIds(resolve(visionDirectory, 'yugioh-index.meta.json'));
      return new Set(codes.filter(code => known.has(code)));
    },
    facts(format: RemoteFormat, codes: readonly number[]) {
      try { return remoteDeckCardFacts(format.mode, directory, format.settings, codes); }
      catch { return {}; }
    },
  };
}
