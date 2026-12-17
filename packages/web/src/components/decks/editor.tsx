"use client";

import { useBugReportDeck } from "../bug-report/room-store";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { flushSync } from "react-dom";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  canonicalCardCode,
  capDeckSections,
  cardLimit,
  deckLeftOutMessages,
  deckSectionFullMessage,
  emptyCardQuery,
  type CardArchetype,
  type CardFacets,
  type CardQuery,
  type CardArtworksResponse,
  type DeckCardInfo,
  type DuelDeck,
  type DuelDeckCardRef,
  type DuelMode,
  type GenesysSettings,
  type SelectableCardArtwork,
} from "@yugidraft/shared/duels";
import {
  AlertTriangle,
  ArrowDownUp,
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  Copy,
  Download,
  Hand,
  MoreHorizontal,
  Redo2,
  Save,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import { canBeDeckMaster, isSpellOrTrapType, SPELL_TRAP_MASTER_MESSAGE } from "@/components/duel/deck-card-types";
import type { DeckMasterSelection } from "@/components/duel/ydk";
import { SheetRoot, StatusLine, SvButton, Zone } from "@/components/sheet";
import { useBridgesEnabled, useDeckSuggestionsEnabled } from "@/components/effect-search/capability-context";
import { useTabDirection } from "@/lib/tab-motion";
import { cn } from "@/lib/utils";
import { useDuelRoomActivity, useRoomHasWaitingDeadline } from "@/lib/hooks/use-duel-room-activity";
import { useNavigationLeaveGuard } from "@/lib/hooks/use-duel-leave-guard";
import { DeckRequestError, createSavedDeck, deleteSavedDeck, getDeckCardFacets, getDeckCards, getSavedDeck, readRegistration, saveDraftDeck, swapDeckArtwork, prepareDeckTextImport, updateSavedDeck, type DeckRegistrationMark, type SavedDeckView } from "./api";
import { ArtworkPicker, artCountLabel } from "@/components/artwork/artwork-picker";
import { ArtChip } from "./art-chip";
import { ControlsLegend } from "./controls-legend";
import { useCardPress } from "./card-press";
import { DeckArtMenu, type ArtMenuTarget } from "./art-menu";
import { CardActions, CardCopyCount } from "./card-actions";
import { CardArt } from "./card-art";
import { CardBrowser, hookPartner, type BrowserCard, type BrowserColumns, type BrowserPartner } from "./card-browser";
import { EditorTabList } from "./editor-tab-list";
import { EDITOR_TAB_ORDER, readLastTab, rememberTab, shownTab, type ColumnTab, type EditorTab } from "./editor-tabs";
import type { BrowserSuggest } from "./suggestions-panel";
import { CardBottomSheet } from "./card-bottom-sheet";
import { DOMAIN_ONE_COPY, copiesText, planCardAdds, planCopyAdds, type CardAdder, type CopyRequest } from "./card-adder";
import { CardPreview } from "./card-preview";
import { DeckSegmented, DeckSelect } from "./controls";
import { useCopyYdke } from "./copy-ydke";
import { DeckSummary, type DeckCheckProps } from "./deck-check";
import {
  DEFAULT_GENESYS_POINT_CAP,
  GENESYS_FORBIDDEN_MESSAGE,
  genesysMark,
  genesysVerdict,
  summarizeGenesys,
} from "./genesys";
import { GenesysBadge, GenesysCardLine, GenesysMeter } from "./genesys-ui";
import { FORMAT_CHOICES, GENESYS_NO_BANLIST_NOTE, defaultBanlist, formatOf, formatParts, type DeckFormat } from "./format-model";
import { useDeckFit } from "./deck-fit";
import { hasCardDrag, readCardDrag, writeCardDrag } from "./drag";
import { useEditorViewport } from "./editor-viewport";
import {
  BANLIST_CHOICES,
  banlistLabel,
  cardArchetypes,
  loadEditorPrefs,
  saveEditorPrefs,
  type BrowserView,
} from "./filter-model";
import { deckNameFromFile, MAX_IMPORT_FILE_BYTES } from "./import";
import { DeckImportPopover, Popover } from "./import-popover";
import { HowItPlays, type HookFind } from "@/components/effect-search/how-it-plays";
import { fetchGuide } from "./insights-api";
import type { ArchetypeGuide } from "@yugidraft/shared/cards/effects";
import { TestDuelPopover } from "./test-duel-popover";
import { cameBackFromTestDuel, DEFAULT_TEST_DUEL_PREFS, loadTestDuelPrefs, pruneTestDuelStorage, rememberTestDuelConfig, rememberTestDuelReturn, saveTestDuelDraft, saveTestDuelPrefs, takeTestDuelDraft, type TestDuelDraft, type TestDuelPrefs } from "./test-duel";
import { startTestDuel, warmTestDuel } from "@/components/duel/api";
import { OwnsPageBar, ShellMenuButton } from "@/components/layout/shell-bar";
import { PageFrame } from "./page-frame";
import { RegistrationMark, lockedNote } from "./registration";
import {
  DEFAULT_NAME,
  EMPTY_DECK,
  MAX_NAME_LENGTH,
  allCodes,
  altArtCount,
  chooseMaster,
  removeMaster,
  clearSection,
  cardKind,
  cloneDeck,
  copyCounts,
  copyKey,
  copyLimit,
  copyProblems,
  defaultAddSection,
  downloadYdkFile,
  fixMisplaced,
  guidanceNotes,
  importForLibrary,
  isNewDeckDirty,
  misplacedCards,
  overLimitSection,
  placeCardAt,
  placementBlock,
  removeCard,
  sectionFullReason,
  shuffled,
  snapshotOf,
  sortDeck,
  type DeckSortBy,
  type CopyProblem,
  type CardSource,
  type DeckSection,
  type SelectedStack,
} from "./model";
import {
  DRAFT_EXTRA_MAX,
  DRAFT_MAIN_MAX,
  canAddFromPool,
  deckAllowance,
  forcedCounts,
  deckUsage,
  draftDeckNotes,
  draftMainMinimum,
  draftRuleShort,
  draftRuleText,
  poolCounts,
  remainingCopies,
  type DraftDeckPool,
} from "./pool-model";
import { DeckSectionGrid, type HoveredCopy, type SectionWarning } from "./section-grid";
import styles from "./editor.module.css";

const HISTORY_LIMIT = 100;
/** Passcodes per card-details request; the route takes at most 1000. */
const POOL_CHUNK = 500;
const HAND_SIZE = 5;
/** The pointer must rest this long on a card before the preview changes, so crossing cards does not flash them. */
const HOVER_IN_MS = 60;
/** Moving between cards keeps the preview; leaving the cards goes back to the selected card after this wait. */
const HOVER_OUT_MS = 160;

/** One undo step. The format is part of it, because a format change can move the Deck Master. */
type Snapshot = { selection: DeckMasterSelection; mode: DuelMode };
type History = { past: Snapshot[]; future: Snapshot[] };
type TestHand = { drawn: number[]; pile: number[] };
/**
 * The card under the pointer. A deck copy is kept by position, so the preview follows the deck when it changes.
 * A hand card or the Deck Master is kept with its place, so the preview ends when that card goes away.
 */
type SwapTarget = { section: DeckSection | "deckMaster"; index: number };
type HoverTarget =
  | HoveredCopy
  | { code: number; from: "list" | "master" }
  | { code: number; from: "hand"; index: number };

/** The code of the hovered card, or null when that card is gone: a removed element never sends pointerleave. */
function hoveredCode(hover: HoverTarget | null, deck: DuelDeck, hand: TestHand | null, mode: DuelMode): number | null {
  if (hover == null) return null;
  if ("section" in hover) return deck[hover.section][hover.index] ?? null;
  if (hover.from === "hand") return hand?.drawn[hover.index] === hover.code ? hover.code : null;
  if (hover.from === "master") return mode === "domain" && deck.deckMaster === hover.code ? hover.code : null;
  return hover.code;
}

function parseRouteId(raw: string | undefined): number | "new" | "invalid" {
  if (raw == null || raw === "") return "new";
  if (!/^\d+$/.test(raw)) return "invalid";
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1) return "invalid";
  return id;
}

function typingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName);
}

/** The name a new draft deck starts with. */
function draftDeckName(draftName: string): string {
  return `${draftName.trim() || "Draft"} deck`.slice(0, MAX_NAME_LENGTH);
}


/**
 * The deck editor. With `pool` it edits the player's draft deck: the card list holds only the pool,
 * each card has as many copies as the player drafted, and there is no banlist.
 */
/** The loading and error states. A draft deck page keeps its bar and menu button here too. */
function EditorState({ pool, backHref, children }: { pool: boolean; backHref: string; children: ReactNode }) {
  if (pool) {
    return <PageFrame title="Draft deck" back={{ href: backHref, label: "Back to the draft" }}>{children}</PageFrame>;
  }
  return <SheetRoot className={cn(styles.host, styles.center)}>{children}</SheetRoot>;
}

export function SavedDeckEditor({ deckId, pool, roomSlug, viewerId }: { deckId?: string; pool?: DraftDeckPool; roomSlug?: string; viewerId?: number | string }) {
  const activitySlug = !pool && roomSlug ? roomSlug : null;
  useDuelRoomActivity(activitySlug, useRoomHasWaitingDeadline(activitySlug));
  const router = useRouter();
  const pathname = usePathname();
  const routeId = parseRouteId(deckId ?? (/^\/decks\/(\d+)$/.exec(pathname)?.[1]));

  const [savedId, setSavedId] = useState<number | null>(null);
  // The tournament this deck is registered for, if any. A draft deck's mark comes with its pool.
  const [registration, setRegistration] = useState<DeckRegistrationMark | null>(pool?.registration ?? null);
  const startName = pool ? draftDeckName(pool.draftName) : DEFAULT_NAME;
  const [name, setName] = useState(startName);
  const [mode, setMode] = useState<DuelMode>("normal");
  // The Genesys tag of the deck: null is off. It is not an undo step; it changes the rules the deck is checked by.
  const [genesys, setGenesys] = useState<GenesysSettings | null>(null);
  const lastCap = useRef(DEFAULT_GENESYS_POINT_CAP);
  const [selection, setSelection] = useState<DeckMasterSelection>({ deck: EMPTY_DECK, masterOrigin: null });
  const [history, setHistory] = useState<History>({ past: [], future: [] });
  const [baseline, setBaseline] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(routeId === "invalid" ? "That deck id is not valid." : null);
  const [loading, setLoading] = useState(typeof routeId === "number");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveBusy, setSaveBusy] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const { copyYdke, toast: copyToast } = useCopyYdke();
  const [fileName, setFileName] = useState<string | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<Map<number, DeckCardInfo>>(() => new Map());
  const [unknown, setUnknown] = useState<Set<number>>(() => new Set());
  const [blocked, setBlocked] = useState<Set<number>>(() => new Set());
  const [metaError, setMetaError] = useState<string | null>(null);
  const [metaRetry, setMetaRetry] = useState(0);
  const [selected, setSelected] = useState<SelectedStack | null>(null);
  const [inspectCode, setInspectCode] = useState<number | null>(null);
  // A new deck is Standard, which starts on the latest TCG banlist. The format sets the banlist again whenever it changes.
  const [query, setQuery] = useState<CardQuery>(() => ({ ...emptyCardQuery(), banlist: defaultBanlist("normal") }));
  const [view, setView] = useState<BrowserView>("grid");
  const [prefsReady, setPrefsReady] = useState(false);
  const [facets, setFacets] = useState<CardFacets | null>(null);
  const [insightsOn, setInsightsOn] = useState(false);
  const [facetsError, setFacetsError] = useState(false);
  const [facetsRetry, setFacetsRetry] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  /** What the server moved while importing. Stays until it is dismissed, undone, the next import or a save. */
  const [importMessages, setImportMessages] = useState<string[]>([]);
  /** The server moved bad Extra cards to Main when it read this deck. Stays until dismissed or saved. */
  const [repair, setRepair] = useState<SavedDeckView["extraDeckRepair"] | null>(null);
  const [hand, setHand] = useState<TestHand | null>(null);
  const [testDuelOpen, setTestDuelOpen] = useState(false);
  const [testDuelBusy, setTestDuelBusy] = useState(false);
  const [testDuelError, setTestDuelError] = useState<string | null>(null);
  const [testDuelPrefs, setTestDuelPrefs] = useState<TestDuelPrefs>(DEFAULT_TEST_DUEL_PREFS);
  const [customTestHand, setCustomTestHand] = useState<number[]>([]);
  const [sortOpen, setSortOpen] = useState(false);
  const [duplicateBusy, setDuplicateBusy] = useState(false);
  // True while the page leaves for the test duel: the unsaved-changes warning must not stop that trip.
  const [leavingForDuel, setLeavingForDuel] = useState(false);
  // Set when the deck came back from a test duel, so the saved copy is not fetched over the edits.
  const restoredDraft = useRef(false);
  useBugReportDeck(savedId ?? (typeof routeId === "number" ? routeId : null), formatOf(mode, genesys != null), selection.deck, hand);
  const [masterDropping, setMasterDropping] = useState(false);
  const [hover, setHover] = useState<HoverTarget | null>(null);
  const [poolCards, setPoolCards] = useState<DeckCardInfo[] | null>(null);
  const [poolError, setPoolError] = useState<string | null>(null);
  const [poolRetry, setPoolRetry] = useState(0);
  const { editorRef, isPhone, isCompact } = useEditorViewport(!!pool);
  // The tab of the editor. A phone has four; a desktop has the column's three, and "deck" there is the Cards tab.
  const [tab, setTabState] = useState<EditorTab>("deck");
  const suggestionsFlag = useDeckSuggestionsEnabled();
  const bridgesFlag = useBridgesEnabled();
  const [suggestDenied, setSuggestDenied] = useState(false);
  const [bridgesDenied, setBridgesDenied] = useState(false);
  // A deep search finished while the Bridges tab was hidden.
  const [bridgesDot, setBridgesDot] = useState(false);
  // Bridges need Suggestions, and a draft pool (no free choice of cards) has none.
  const suggestOn = suggestionsFlag && !suggestDenied;
  // Bridges are for Standard and Genesys. The Domain formats have none: no tab, no request.
  const bridgesOn = bridgesFlag && suggestOn && !pool && !bridgesDenied && mode !== "domain";
  const columnTabs = useMemo<ColumnTab[]>(() => ["cards", ...(suggestOn ? ["suggest" as const] : []), ...(bridgesOn ? ["bridges" as const] : [])], [suggestOn, bridgesOn]);
  const activeTab = shownTab(tab, columnTabs, isPhone);
  // The tab as a phone shows it. The phone layout is CSS (a container query), so it is right from the first paint,
  // before the editor has measured itself; only a phone reads it.
  const phoneTab = shownTab(tab, columnTabs, true);
  // Only a tab the player chose slides in: not the one a reload brings back, and not a change of layout.
  const [chosen, setChosen] = useState(false);
  const setTab = useCallback((next: EditorTab) => { setChosen(true); setTabState(next); rememberTab(next); }, []);
  // The tab this viewer used last. Read after the first render, so the server and the first paint agree.
  useEffect(() => { const last = readLastTab(); if (last) setTabState(last); }, []);
  // Opening the Bridges tab clears its dot.
  useEffect(() => { if (activeTab === "bridges") setBridgesDot(false); }, [activeTab]);
  const phoneDir = useTabDirection(phoneTab, EDITOR_TAB_ORDER, chosen);
  const columns: BrowserColumns = {
    tabs: columnTabs,
    tab: activeTab === "deck" ? "cards" : activeTab,
    onTab: setTab,
    bar: !isPhone,
    // The panes are named by the tab list on screen: the column bar on a desktop, the editor tabs on a phone.
    tabIdPrefix: isPhone ? "deck-editor" : "deck-editor-column",
    panels: isPhone || columnTabs.length > 1,
    bridgesDot,
    // A finished deep search only marks the tab when the tab is hidden.
    onDeepFinished: () => { if (activeTab !== "bridges") setBridgesDot(true); },
    onSuggestDisabled: () => setSuggestDenied(true),
    onBridgesDisabled: () => setBridgesDenied(true),
  };
  // "Works with: <card>": the card list shows the cards that work with this card.
  const [partner, setPartner] = useState<BrowserPartner | null>(null);
  const [cardSheetOpen, setCardSheetOpen] = useState(false);
  // The Deck Master slot was the last place a card was opened from, so a new art replaces the master.
  const [masterPick, setMasterPick] = useState(false);
  const [artBusy, setArtBusy] = useState(false);
  const [artError, setArtError] = useState<string | null>(null);
  // The deck copy whose art menu is open, from a right-click, a long press or the menu key.
  const [artMenu, setArtMenu] = useState<ArtMenuTarget | null>(null);
  const press = useCardPress();
  const importGeneration = useRef(0);
  /** The deck as it was just before the last import. Undoing back to it removes the import and its notes. */
  const importBase = useRef<DeckMasterSelection | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const inspectScrollRef = useRef<HTMLDivElement>(null);
  const hoverTimer = useRef<number | undefined>(undefined);

  useEffect(() => { if (!isPhone) setCardSheetOpen(false); }, [isPhone]);

  useEffect(() => () => {
    importGeneration.current += 1;
    window.clearTimeout(hoverTimer.current);
  }, []);

  const { deck, masterOrigin } = selection;
  // On a desktop screen the tiles are sized so the whole deck shows at once; the phone layout scrolls.
  const deckFitRef = useDeckFit({ main: deck.main.length, extra: deck.extra.length, side: deck.side.length, master: mode === "domain", sideUsed: mode !== "domain" }, !isPhone);
  const busy = saveBusy || deleteBusy;
  const genesysOn = pool == null && genesys != null;
  const dirty = baseline == null ? isNewDeckDirty(name.trim() === startName ? DEFAULT_NAME : name, mode, deck, genesys) : snapshotOf(name.trim(), mode, deck, genesys) !== baseline;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useNavigationLeaveGuard(dirty && !leavingForDuel, "You have unsaved deck changes. Leave without saving?");

  // Preferences are read after mount, so the server render and the first client render agree.
  useEffect(() => {
    const prefs = loadEditorPrefs();
    setQuery((current) => ({
      ...current,
      sort: prefs.sort ?? current.sort,
      order: prefs.order ?? current.order,
      banlist: pool ? "none" : current.banlist,
      scope: prefs.scope ?? current.scope,
    }));
    if (prefs.view) setView(prefs.view);
    setTestDuelPrefs(loadTestDuelPrefs());
    setPrefsReady(true);
  }, []);

  useEffect(() => {
    // A draft deck has no banlist; its choices must not replace the ones for normal decks.
    if (!prefsReady || pool) return;
    saveEditorPrefs({ sort: query.sort, order: query.order, view, scope: query.scope });
  }, [prefsReady, query.sort, query.order, query.scope, view]);

  const catalogMode = useRef(mode);
  useEffect(() => {
    if (catalogMode.current === mode) return;
    catalogMode.current = mode;
    setCatalog(new Map()); setUnknown(new Set()); setBlocked(new Set());
    setPoolCards(null);
  }, [mode]);

  // The card list of a draft deck is the pool: its card details load once.
  useEffect(() => {
    if (!pool) return;
    let cancelled = false;
    setPoolError(null);
    const codes = pool.cards.map((card) => card.code);
    const chunks: number[][] = [];
    for (let at = 0; at < codes.length; at += POOL_CHUNK) chunks.push(codes.slice(at, at + POOL_CHUNK));
    void Promise.all(chunks.map((chunk) => getDeckCards(chunk, { mode }))).then(
      (parts) => {
        if (cancelled) return;
        const cards = parts.flatMap((part) => part.cards);
        const missing = parts.flatMap((part) => part.missing);
        rememberCatalog(cards);
        if (missing.length > 0) {
          setUnknown((prev) => new Set([...prev, ...missing]));
        }
        setPoolCards(cards);
      },
      (reason: unknown) => {
        if (!cancelled) setPoolError(reason instanceof Error ? reason.message : "Could not load your draft pool.");
      },
    );
    return () => { cancelled = true; };
  }, [pool, poolRetry, mode]);

  useEffect(() => {
    let cancelled = false;
    setFacetsError(false);
    void getDeckCardFacets().then(
      (result) => { if (!cancelled) setFacets(result); },
      () => { if (!cancelled) setFacetsError(true); },
    );
    return () => { cancelled = true; };
  }, [facetsRetry]);

  // A deck file dropped outside the import box must not make the browser leave the editor.
  useEffect(() => {
    function stopFileDrop(event: DragEvent) {
      if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
    }
    window.addEventListener("dragover", stopFileDrop);
    window.addEventListener("drop", stopFileDrop);
    return () => {
      window.removeEventListener("dragover", stopFileDrop);
      window.removeEventListener("drop", stopFileDrop);
    };
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // A test duel sends the player back here (?from=test-duel): the deck comes back as it was, unsaved edits included.
  // Any other visit drops the kept copy and loads the saved deck. A saved deck that changed since the copy was made wins.
  useEffect(() => {
    if (pool || routeId === "invalid" || viewerId == null) return;
    pruneTestDuelStorage();
    const path = window.location.pathname;
    const back = cameBackFromTestDuel(window.location.search);
    const draft = takeTestDuelDraft(viewerId, path);
    if (back) window.history.replaceState(window.history.state, "", path);
    if (!draft || !back) return;
    restoredDraft.current = true;
    if (draft.savedId == null || typeof routeId !== "number") {
      applyDraft(draft);
      return;
    }
    setLoading(true);
    setLoadError(null);
    void getSavedDeck(routeId).then(
      (record) => {
        setLoading(false);
        if (snapshotOf(record.name, record.mode, record.deck, record.genesys) === draft.baseline) {
          applyDraft(draft);
        } else {
          applyRecord(record);
          setNotice("This deck changed since you left, so your unsaved edits were dropped.");
        }
      },
      (reason: unknown) => {
        setLoading(false);
        setLoadError(reason instanceof Error ? reason.message : "Could not load this deck.");
      },
    );
  }, []);

  useEffect(() => {
    if (routeId === "invalid" || routeId === "new" || routeId === savedId || restoredDraft.current) return;
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    void getSavedDeck(routeId).then(
      (record) => {
        if (cancelled) return;
        setLoading(false);
        if (dirtyRef.current) return;
        applyRecord(record);
      },
      (reason: unknown) => {
        if (cancelled) return;
        setLoading(false);
        setLoadError(reason instanceof Error ? reason.message : "Could not load this deck.");
      },
    );
    return () => { cancelled = true; };
  }, [routeId]);

  useEffect(() => {
    const metadataCodes = new Set(allCodes(deck));
    // Follow loaded alias chains; a missing original is fetched on the next render.
    for (const code of metadataCodes) {
      const alias = catalog.get(code)?.alias ?? 0;
      if (alias > 0) metadataCodes.add(alias);
    }
    const needed = [...metadataCodes].filter((code) => !catalog.has(code) && !unknown.has(code) && !blocked.has(code));
    if (needed.length === 0) return;
    let cancelled = false;
    setMetaError(null);
    void getDeckCards(needed, { mode }).then(
      ({ cards, missing }) => {
        if (cancelled) return;
        rememberCatalog(cards);
        setUnknown((prev) => {
          const next = new Set(prev);
          for (const code of missing) next.add(code);
          return next;
        });
      },
      (reason: unknown) => {
        if (cancelled) return;
        setBlocked((prev) => {
          const next = new Set(prev);
          for (const code of needed) next.add(code);
          return next;
        });
        setMetaError(reason instanceof Error ? reason.message : "Could not load card details.");
      },
    );
    return () => { cancelled = true; };
  }, [deck, catalog, metaRetry, mode]);

  // A test hand shows one draw of the current Main Deck; a changed deck needs a new draw.
  const mainKey = deck.main.join(",");
  useEffect(() => { setHand(null); }, [mainKey]);

  const rememberCatalog = useCallback((cards: DeckCardInfo[]) => {
    if (cards.length === 0) return;
    setCatalog((prev) => {
      if (cards.every((card) => prev.get(card.code) === card)) return prev;
      const next = new Map(prev);
      for (const card of cards) next.set(card.code, card);
      return next;
    });
  }, []);

  function applyDraft(draft: TestDuelDraft) {
    setSavedId(draft.savedId);
    setRegistration(readRegistration(draft.registration));
    setName(draft.name);
    setMode(draft.mode);
    setGenesys(draft.genesys);
    if (draft.genesys) lastCap.current = draft.genesys.pointCap;
    setFormatBanlist(formatOf(draft.mode, draft.genesys != null));
    setSelection({ deck: cloneDeck(draft.deck), masterOrigin: draft.masterOrigin });
    setHistory({ past: [], future: [] });
    setBaseline(draft.baseline);
    setLoading(false);
    setLoadError(null);
  }

  function applyRecord(record: SavedDeckView) {
    setSavedId(record.id);
    if (record.registration !== undefined) setRegistration(readRegistration(record.registration));
    setName(record.name);
    setMode(record.mode);
    setGenesys(record.genesys ?? null);
    if (record.genesys) lastCap.current = record.genesys.pointCap;
    setFormatBanlist(formatOf(record.mode, record.genesys != null));
    setSelection({ deck: cloneDeck(record.deck), masterOrigin: null });
    setHistory({ past: [], future: [] });
    setParseError(null);
    setRepair(record.extraDeckRepair ?? null);
    setBaseline(snapshotOf(record.name, record.mode, record.deck, record.genesys));
  }

  /** The banlist a format starts on. A format change, a loaded deck and an import that changes the format all use it; the select can still change it by hand. */
  function setFormatBanlist(format: DeckFormat) {
    const banlist = defaultBanlist(format);
    setQuery((current) => ({ ...current, banlist, limits: banlist === "none" ? [] : current.limits }));
  }

  /** The Genesys tag is not an undo step; the mode is. The banlist goes to the default of the new format. */
  function chooseFormat(next: DeckFormat) {
    if (busy || next === formatOf(mode, genesys != null)) return;
    const wanted = formatParts(next);
    if (wanted.genesys !== (genesys != null)) {
      setGenesys(wanted.genesys ? { pointCap: lastCap.current } : null);
      setSavedFlash(false);
    }
    commit(selection, wanted.mode);
    setFormatBanlist(next);
  }

  /** False when a section limit refused the change (the notice says which); true otherwise, also when nothing changed. */
  function commit(next: DeckMasterSelection, nextMode: DuelMode = mode): boolean {
    if (busy || (next === selection && nextMode === mode)) return true;
    // The last line of defence: whatever the change is (add, move, copy, import, Deck Master), no section grows past its limit.
    const full = overLimitSection(selection.deck, next.deck);
    if (full) {
      setNotice(deckSectionFullMessage(full));
      return false;
    }
    importGeneration.current += 1;
    setHistory((current) => ({ past: [...current.past.slice(-(HISTORY_LIMIT - 1)), { selection, mode }], future: [] }));
    setSelection(next);
    setMode(nextMode);
    setParseError(null);
    setSavedFlash(false);
    return true;
  }

  /**
   * Undo and redo can change the art of the copy the panel shows. The panel then follows the copy
   * (the same card in another art), so its picker never claims an art the deck no longer has.
   */
  function repointPanel(step: Snapshot) {
    if (inspectCode == null) return;
    const sameCard = (code: number | undefined): code is number =>
      code != null && canonicalCardCode(code, catalog) === canonicalCardCode(inspectCode, catalog);
    if (selected?.index != null) {
      const code = step.selection.deck[selected.section][selected.index];
      if (sameCard(code) && code !== inspectCode) {
        setInspectCode(code);
        setSelected({ section: selected.section, code, index: selected.index });
      }
    } else if (masterPick && step.mode === "domain") {
      const code = step.selection.deck.deckMaster;
      if (sameCard(code) && code !== inspectCode) setInspectCode(code);
    }
  }

  function restore(step: Snapshot) {
    importGeneration.current += 1;
    // The note describes an import: it goes when undo takes the import out, not for a later edit.
    if (step.selection === importBase.current) {
      importBase.current = null;
      setImportMessages([]);
    }
    repointPanel(step);
    setSelection(step.selection);
    setMode(step.mode);
    setSavedFlash(false);
  }

  /** Undo and redo never bring back a section that is over its limit and bigger than the one on screen. */
  function stepBlocked(step: Snapshot): boolean {
    const full = overLimitSection(selection.deck, step.selection.deck);
    if (!full) return false;
    setNotice(deckSectionFullMessage(full));
    return true;
  }

  function undo() {
    const previous = history.past.at(-1);
    if (busy || !previous || stepBlocked(previous)) return;
    setHistory({ past: history.past.slice(0, -1), future: [{ selection, mode }, ...history.future] });
    restore(previous);
  }

  function redo() {
    const next = history.future[0];
    if (busy || !next || stepBlocked(next)) return;
    setHistory({ past: [...history.past, { selection, mode }], future: history.future.slice(1) });
    restore(next);
  }

  // Genesys points replace the banlist, so a Genesys deck is built with no banlist. Choosing a Genesys format already sets it to none; this keeps a loaded Genesys deck on none too.
  const banlistOff = pool != null || genesysOn || query.banlist === "none";
  const browserQuery = useMemo<CardQuery>(() => (genesysOn ? { ...query, banlist: "none", limits: [], excludeGenesysForbidden: true } : { ...query, genesysPoints: undefined, excludeGenesysForbidden: false }), [genesysOn, query]);
  const limits = banlistOff ? null : facets?.banlists[query.banlist] ?? null;
  const limitsPending = !banlistOff && facets == null && !facetsError;
  const banlistName = banlistOff ? null : banlistLabel(query.banlist);
  const counts = useMemo(() => copyCounts(deck, catalog), [deck, catalog]);
  const problems = useMemo(
    () => (pool ? (mode === "domain" ? copyProblems(deck, catalog, null, true) : []) : copyProblems(deck, catalog, limits, mode === "domain")),
    [pool, deck, catalog, limits, mode],
  );
  const poolMap = useMemo(() => (pool ? poolCounts(pool.cards, catalog) : null), [pool, catalog]);
  const forcedMap = useMemo(() => forcedCounts(pool?.forcedCopies, catalog), [pool, catalog]);
  const usage = useMemo(() => deckUsage(deck, catalog), [deck, catalog]);
  const settled = useMemo(() => new Set([...unknown, ...blocked]), [unknown, blocked]);
  const genesysSummary = useMemo(
    () => (genesysOn && genesys ? summarizeGenesys(deck, mode, catalog, genesys, settled) : null),
    [genesysOn, genesys, deck, mode, catalog, settled],
  );
  const misplaced = useMemo(() => misplacedCards(deck, catalog), [deck, catalog]);
  const over = useMemo(() => new Set(problems.map((problem) => problem.key)), [problems]);
  const archetypes = facets?.archetypes ?? [];
  // The archetype with the most cards in Main + Extra, at least six; a tie goes to the smaller archetype.
  const deckArchetype = useMemo(() => {
    const counts = new Map<CardArchetype, number>();
    for (const code of [...deck.main, ...deck.extra]) {
      for (const archetype of cardArchetypes(catalog.get(code)?.setcodes, archetypes)) counts.set(archetype, (counts.get(archetype) ?? 0) + 1);
    }
    let best: CardArchetype | null = null;
    for (const [archetype, count] of counts) {
      if (count < 6) continue;
      if (!best || count > counts.get(best)! || (count === counts.get(best) && archetype.count < best.count)) best = archetype;
    }
    return best?.name ?? null;
  }, [deck.main, deck.extra, catalog, archetypes]);
  // What the card list sends to ask for Suggestions. Points left count only in a Genesys deck.
  const suggest = useMemo<BrowserSuggest>(() => ({
    deck,
    banlist: banlistOff ? "none" : query.banlist,
    deckMaster: mode === "domain" ? deck.deckMaster ?? null : null,
    deckId: savedId ?? (typeof routeId === "number" ? routeId : null),
    ...(genesysSummary ? { genesysRemaining: Math.max(0, genesysSummary.cap - genesysSummary.known) } : {}),
  }), [deck, banlistOff, query.banlist, mode, genesysSummary, savedId, routeId]);
  const [deckGuide, setDeckGuide] = useState<ArchetypeGuide | null>(null);
  const [guideOpen, setGuideOpen] = useState(false);
  useEffect(() => {
    if (!insightsOn || !deckArchetype) { setDeckGuide(null); return; }
    const controller = new AbortController();
    void fetchGuide([deckArchetype], controller.signal).then((found) => { if (!controller.signal.aborted) setDeckGuide(found); }, () => { if (!controller.signal.aborted) setDeckGuide(null); });
    return () => controller.abort();
  }, [insightsOn, deckArchetype]);

  const poolCode = (code: number) => canonicalCardCode(code, catalog);

  // Same-card artworks share the drafted copy count, including old saved decks.
  const deckCount = useCallback(
    (card: DeckCardInfo) => (poolMap
      ? usage.get(canonicalCardCode(card.code, catalog)) ?? 0
      : counts.get(`name:${card.name}`) ?? counts.get(`code:${card.code}`) ?? 0),
    [counts, poolMap, usage, catalog],
  );

  // Copies in Main and Extra only: the Side Deck is not part of a bridge's path.
  const heldCounts = useMemo(() => copyCounts({ ...deck, side: [] }, catalog), [deck, catalog]);
  const heldUsage = useMemo(() => deckUsage({ ...deck, side: [] }, catalog), [deck, catalog]);
  const held = useCallback(
    (card: DeckCardInfo) => (poolMap
      ? heldUsage.get(canonicalCardCode(card.code, catalog)) ?? 0
      : heldCounts.get(`name:${card.name}`) ?? heldCounts.get(`code:${card.code}`) ?? 0),
    [heldCounts, heldUsage, poolMap, catalog],
  );

  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const catalogRef = useRef(catalog);
  catalogRef.current = catalog;
  const panelRef = useRef({ inspectCode, selected, masterPick });
  panelRef.current = { inspectCode, selected, masterPick };

  /** Card details for every art of a family, so names, types and pool copies resolve for any of them. */
  async function loadFamilyCards(family: CardArtworksResponse): Promise<boolean> {
    const requestedMode = modeRef.current;
    const missing = family.artworks.map((art) => art.passcode).filter((code) => !catalogRef.current.has(code));
    if (missing.length === 0) return true;
    try {
      const { cards } = await getDeckCards(missing, { mode: requestedMode });
      if (modeRef.current !== requestedMode) return false;
      rememberCatalog(cards);
      return missing.every((code) => cards.some((card) => card.code === code));
    } catch {
      return false;
    }
  }

  function inspect(code: number, stack: SelectedStack | null = null, openSheet = true, fromMaster = false) {
    window.clearTimeout(hoverTimer.current);
    setHover(null);
    setInspectCode(code);
    setSelected(stack);
    setMasterPick(fromMaster);
    setArtError(null);
    if (isPhone && openSheet) setCardSheetOpen(true);
  }

  /** After a swap, the panel follows the copy it shows (the same card in its new art). */
  function followSwap(target: SwapTarget, from: number, to: number) {
    const panel = panelRef.current;
    const onCopy = panel.inspectCode === from && panel.selected?.section === target.section && panel.selected.index === target.index;
    const onMaster = target.section === "deckMaster" && panel.masterPick && panel.inspectCode === from;
    if (!onCopy && !onMaster) return;
    setInspectCode(to);
    setSelected(target.section === "deckMaster" ? null : { section: target.section, code: to, index: target.index });
  }

  /**
   * Swaps one deck copy to another art of the same card through the server, and commits the new deck.
   * Returns why it failed, or null. Save stays locked while it runs, and a late answer never lands on newer edits.
   */
  async function swapCopy(target: SwapTarget, from: number, art: SelectableCardArtwork, family: CardArtworksResponse): Promise<string | null> {
    setArtBusy(true);
    const started = selectionRef.current;
    const startedMode = modeRef.current;
    try {
      await loadFamilyCards(family);
      const next = await swapDeckArtwork({ deck: started.deck, section: target.section, index: target.index, from, to: art.passcode });
      if (selectionRef.current !== started || modeRef.current !== startedMode) {
        return "The deck changed while the art loaded. Pick the art again.";
      }
      commit({ deck: cloneDeck(next), masterOrigin: started.masterOrigin });
      followSwap(target, from, art.passcode);
      return null;
    } catch (reason) {
      return reason instanceof DeckRequestError && reason.status === 409
        ? "The deck changed. Pick the art again."
        : reason instanceof Error ? reason.message : "Could not change the art.";
    } finally {
      setArtBusy(false);
    }
  }

  /**
   * A new art for the open card in the panel. A copy opened from the deck is swapped in place through the
   * server; a card opened from the list only changes the art that Add uses.
   */
  async function pickArtwork(art: SelectableCardArtwork, family: CardArtworksResponse) {
    const from = inspectCode;
    if (from == null || art.passcode === from || artBusy || busy) return;
    setArtError(null);
    const target = swapTarget;
    if (target) {
      const failure = await swapCopy(target, from, art, family);
      if (failure) setArtError(failure);
      return;
    }
    setArtBusy(true);
    try {
      if (!await loadFamilyCards(family)) setArtError("Could not load that art. Try again.");
      else inspect(art.passcode, null, false);
    } finally {
      setArtBusy(false);
    }
  }

  /** A pick in the art menu: the menu closes and the copy under it swaps. A failure shows as the editor's notice. */
  async function pickMenuArtwork(art: SelectableCardArtwork, family: CardArtworksResponse) {
    const menu = artMenu;
    if (!menu || art.passcode === menu.code || artBusy || busy) return;
    setArtMenu(null);
    const failure = await swapCopy({ section: menu.section, index: menu.index }, menu.code, art, family);
    if (failure) setNotice(failure);
  }

  /** Right-click, long press or the menu key on a deck card. A card with one art only says so. */
  function openArtMenu(request: { section: ArtMenuTarget["section"]; index: number; code: number; anchor: HTMLElement }) {
    const name = cardName(request.code);
    if (altArtCount(request.code, catalog) === 0) {
      setArtMenu(null);
      setNotice(`${name} has no other arts.`);
      return;
    }
    setArtMenu({ ...request, name });
  }

  function pointAt(target: HoverTarget | null) {
    window.clearTimeout(hoverTimer.current);
    hoverTimer.current = window.setTimeout(() => setHover(target), target ? HOVER_IN_MS : HOVER_OUT_MS);
  }

  /** A draft deck holds at most 3 copies of a card, plus one per forced pick, and no more than the player drafted. */
  function poolRoomFor(code: number): boolean {
    code = poolCode(code);
    if (!poolMap || canAddFromPool(poolMap, usage, code, forcedMap)) return true;
    setNotice(poolMap.has(code)
      ? `${cardName(code)}: no copies left in your pool.`
      : `${cardName(code)} is not in your draft pool.`);
    return false;
  }

  /** The hard stop for every add: a full section takes no card, and the notice says so. */
  function refuseFull(section: DeckSection): boolean {
    const reason = sectionFullReason(selectionRef.current.deck, section);
    if (reason) setNotice(reason);
    return reason != null;
  }

  function roomFor(card: DeckCardInfo): boolean {
    if (card.unavailableReason) {
      setNotice(`${card.name} is unavailable: ${card.unavailableReason}`);
      return false;
    }
    if (genesysOn && genesysMark(card)?.kind === "forbidden") {
      setNotice(`${card.name}: ${GENESYS_FORBIDDEN_MESSAGE}`);
      return false;
    }
    // Domain is singleton in a draft deck too: the pool may hold more copies, the deck takes one.
    if (mode === "domain" && deckCount(card) >= 1) {
      setNotice(DOMAIN_ONE_COPY);
      return false;
    }
    if (poolMap) return poolRoomFor(card.code);
    if (limitsPending) {
      setNotice("Loading the banlist. Try again in a moment.");
      return false;
    }
    const listed = limits ? cardLimit(limits, card) : 3;
    // Domain decks are singleton: one copy of each card, alternate arts included.
    const max = mode === "domain" ? Math.min(1, listed) : listed;
    const have = deckCount(card);
    if (have < max) return true;
    if (mode === "domain" && listed >= 1) setNotice(DOMAIN_ONE_COPY);
    else setNotice(max === 3
      ? `${card.name}: you already have 3 copies.`
      : `${card.name}: ${banlistName ?? "the banlist"} ${copiesText(max)}.`);
    return false;
  }

  /** "Find cards that work with this": the card list shows its partners, on the Cards tab on a phone. */
  function findPartners(card: DeckCardInfo) {
    rememberCatalog([card]);
    setPartner({ code: card.code, name: card.name });
    // The search text named the card itself; the partners would not match it. Other filters stay.
    setQuery((current) => ({ ...current, text: "", effectOmit: [] }));
    setTab("cards");
    setCardSheetOpen(false);
  }

  /** A hook of the deck's "How it plays" panel: the card list shows the cards that fit it. */
  function findHookCards(guide: ArchetypeGuide, index: number, find: HookFind) {
    setGuideOpen(false);
    setPartner(hookPartner(guide, index, find));
    setQuery((current) => ({ ...current, text: "", effectOmit: [] }));
    setTab("cards");
    setCardSheetOpen(false);
  }

  function addFromList(card: DeckCardInfo, wanted?: DeckSection) {
    rememberCatalog([card]);
    if (!roomFor(card)) return;
    // An add goes to the section the card belongs in; Side is the only other choice.
    const to = wanted === "side" ? "side" : defaultAddSection(card);
    if (refuseFull(to)) return;
    commit(placeCardAt(selection, { code: card.code, from: "list" }, to).selection);
    const why = wanted && wanted !== to ? placementBlock(card, wanted) : null;
    if (why) setNotice(why);
  }

  /** Shift+double-click or Shift+right-click in the card browser: add up to a full legal playset in one undo step. */
  function addPlaysetFromList(card: DeckCardInfo) {
    rememberCatalog([card]);
    const listed = limits ? cardLimit(limits, card) : 3;
    const max = mode === "domain" ? Math.min(1, listed) : listed;
    const needed = Math.max(1, max - deckCount(card));
    addCopies([{ card, copies: needed }]);
  }

  /**
   * A drop, or a move by key. Main takes the cards that belong there, Extra takes only Fusion, Synchro, Xyz and
   * Link monsters, and Side takes any card. A card the section does not take stays where it is, with the reason.
   */
  function dropCard(source: CardSource, to: DeckSection, at?: number) {
    const why = placementBlock(catalog.get(source.code), to, source.from);
    if (why) {
      setNotice(why);
      return;
    }
    // A move inside one section keeps its size; any other drop needs room in the target.
    if (source.from !== to && refuseFull(to)) return;
    if (source.from === "list") {
      const card = catalog.get(source.code);
      if (card ? !roomFor(card) : !poolRoomFor(source.code)) return;
    }
    const placed = placeCardAt(selection, source, to, at);
    if (placed.full) return;
    commit(placed.selection);
    // The placed copy is the selection, so the art picker swaps that copy.
    setSelected(placed.index >= 0 ? { section: to, code: source.code, index: placed.index } : { section: to, code: source.code });
    setInspectCode(source.code);
  }

  function removeCopy(source: CardSource) {
    const next = removeCard(selection, source);
    commit(next);
    if (source.from !== "list" && source.from !== "master" && !next.deck[source.from].includes(source.code)) {
      setSelected(null);
    }
  }

  /** Ctrl+click or Cmd+click: a copy goes to the Side Deck, and a Side Deck copy goes back to Main or Extra. */
  function toggleSide(source: CardSource & { from: DeckSection; index: number }) {
    if (source.from !== "side") {
      if (mode === "domain") {
        setNotice("Domain has no Side Deck.");
        return;
      }
      dropCard(source, "side");
      return;
    }
    const card = catalog.get(source.code);
    if (!card) {
      setNotice("Card details are still loading. Try again in a moment.");
      return;
    }
    dropCard(source, defaultAddSection(card));
  }

  /**
   * Ctrl+right-click or the + key on a deck card: one more copy, with the same art passcode, goes into the
   * same section right after it. It takes the add path of the card list (roomFor and poolRoomFor), so the
   * copy limit, the banlist and the draft pool count apply, and a blocked add shows their notice. One undo step.
   */
  function copyCard(source: { code: number; section: DeckSection; index: number }) {
    if (busy) return;
    // A Domain deck is singleton, so a deck card never has room for a copy, and the pool rules do not apply.
    if (mode === "domain") {
      setNotice(DOMAIN_ONE_COPY);
      return;
    }
    if (unknown.has(source.code)) {
      setNotice(`${source.code} is not in the card database.`);
      return;
    }
    const card = catalog.get(source.code);
    // A copy of a card that sits in a section that does not take it (an old save) would be one more in the wrong place.
    const why = placementBlock(card, source.section, source.section);
    if (why) {
      setNotice(why);
      return;
    }
    if (card) {
      if (!roomFor(card)) return;
    } else if (poolMap) {
      if (!poolRoomFor(source.code)) return;
    } else {
      setNotice("Card details are still loading. Try again in a moment.");
      return;
    }
    const to = source.section;
    if (refuseFull(to)) return;
    const placed = placeCardAt(selection, { code: source.code, from: "list" }, to, source.index + 1);
    if (placed.full) return;
    commit(placed.selection);
    setSelected({ section: to, code: source.code, index: placed.index });
    setInspectCode(source.code);
    // The notice region is a status line, so a screen reader hears that the copy went in.
    const have = card ? deckCount(card) + 1 : (usage.get(poolCode(source.code)) ?? 0) + 1;
    const max = poolMap ? deckAllowance(poolMap, poolCode(source.code), forcedMap) : copyLimit(source.code, catalog, limits);
    setNotice(`Added ${cardName(source.code)} (${have} of ${max}).`);
  }

  /** What "Add cards" would do for these cards, with the same rules as one add from the card list. Changes nothing. */
  function planAdds(cards: readonly DeckCardInfo[]) {
    return planCardAdds({
      cards, deck, mode, deckCount, held, limits, limitsPending, banlistName,
      poolBlock: poolMap ? (card) => (canAddFromPool(poolMap, usage, poolCode(card.code), forcedMap) ? null : poolMap.has(poolCode(card.code)) ? "no copies left in your pool." : "it is not in your draft pool.") : undefined,
      genesys: genesysOn,
    });
  }

  /** Several cards from a list in one go (a bridge's path). One undo step; what cannot go in is named in the notice. */
  function addCards(cards: readonly DeckCardInfo[]) {
    if (busy) {
      setNotice("Saving, try again in a moment.");
      return;
    }
    const plan = planAdds(cards);
    if (plan.add.length === 0) {
      setNotice(plan.blocked.length ? `Nothing added. ${plan.blocked.map((entry) => `${entry.card.name}: ${entry.reason}`).join(" ")}` : "Those cards are already in your deck.");
      return;
    }
    rememberCatalog(plan.add.map((entry) => entry.card));
    let next = selection;
    for (const { card, section } of plan.add) next = placeCardAt(next, { code: card.code, from: "list" }, section).selection;
    if (!commit(next)) return;
    const names = plan.add.map((entry) => entry.card.name).join(", ");
    const unknown = plan.unknownPoints.length ? ` Genesys points unknown: ${plan.unknownPoints.map((card) => card.name).join(", ")}.` : "";
    const left = plan.blocked.length ? ` Not added: ${plan.blocked.map((entry) => `${entry.card.name} (${entry.reason.replace(/\.$/, "")})`).join("; ")}.` : "";
    setNotice(`Added ${plan.add.length} ${plan.add.length === 1 ? "card" : "cards"}: ${names}.${unknown}${left} Press Ctrl+Z to undo.`);
  }

  /** What "Add engine" would do for these copies: `planAdds` for several copies of a card. Changes nothing. */
  function planCopies(requests: readonly CopyRequest[]) {
    return planCopyAdds({
      requests, deck, mode, deckCount, limits, limitsPending, banlistName,
      poolBlock: poolMap ? (card) => (canAddFromPool(poolMap, usage, poolCode(card.code), forcedMap) ? null : poolMap.has(poolCode(card.code)) ? "no copies left in your pool." : "it is not in your draft pool.") : undefined,
      poolRoom: poolMap ? (card) => remainingCopies(poolMap, usage, poolCode(card.code), forcedMap) : undefined,
      genesys: genesysOn,
    });
  }

  /** The copies of an engine's core in one go. One undo step; the copies that cannot go in are named in the notice. */
  function addCopies(requests: readonly CopyRequest[]) {
    if (busy) {
      setNotice("Saving, try again in a moment.");
      return;
    }
    const plan = planCopies(requests);
    const of = (card: DeckCardInfo, copies: number) => (copies > 1 ? `${card.name} ×${copies}` : card.name);
    if (plan.add.length === 0) {
      setNotice(plan.blocked.length ? `Nothing added. ${plan.blocked.map((entry) => `${of(entry.card, entry.copies)}: ${entry.reason}`).join(" ")}` : "Those cards are already in your deck.");
      return;
    }
    rememberCatalog(plan.add.map((entry) => entry.card));
    let next = selection;
    for (const { card, section, copies } of plan.add) {
      for (let copy = 0; copy < copies; copy += 1) next = placeCardAt(next, { code: card.code, from: "list" }, section).selection;
    }
    if (!commit(next)) return;
    const total = plan.add.reduce((sum, entry) => sum + entry.copies, 0);
    const unknown = plan.unknownPoints.length ? ` Genesys points unknown: ${plan.unknownPoints.map((card) => card.name).join(", ")}.` : "";
    const left = plan.blocked.length ? ` Not added: ${plan.blocked.map((entry) => `${of(entry.card, entry.copies)} (${entry.reason.replace(/\.$/, "")})`).join("; ")}.` : "";
    setNotice(`Added ${total} ${total === 1 ? "card" : "cards"}: ${plan.add.map((entry) => of(entry.card, entry.copies)).join(", ")}.${unknown}${left} Press Ctrl+Z to undo.`);
  }

  const adder: CardAdder = { held, plan: planAdds, add: addCards, planCopies, addCopies };

  function makeMaster(code: number, section?: DeckSection) {
    const card = catalog.get(code);
    if (card?.unavailableReason) {
      setNotice(`${card.name} is unavailable: ${card.unavailableReason}`);
      return;
    }
    if (card && !canBeDeckMaster(card.type)) {
      setNotice(isSpellOrTrapType(card.type) ? SPELL_TRAP_MASTER_MESSAGE : "The Deck Master must be a monster.");
      return;
    }
    if (card && genesysOn && genesysMark(card)?.kind === "forbidden") {
      setNotice(`${card.name}: ${GENESYS_FORBIDDEN_MESSAGE}`);
      return;
    }
    // A Deck Master that is not in the deck yet is a new copy, so it must fit the copy limit.
    const inDeck = deck.main.includes(code) || deck.extra.includes(code) || deck.side.includes(code);
    // Another art of the current Master (no copy of it waits in a section) replaces it and adds no copy.
    const swapsArt = deck.deckMaster != null && masterOrigin == null && copyKey(code, catalog) === copyKey(deck.deckMaster, catalog);
    if (card && !inDeck && !swapsArt && !roomFor(card)) return;
    if (!commit(chooseMaster(selection, code, section))) return;
    setInspectCode(code);
    setSelected(null);
    // The notice region is a status line, so a screen reader hears the change.
    setNotice(`${cardName(code)} is now your Deck Master.`);
  }

  function cardName(code: number): string {
    return catalog.get(code)?.name ?? `Passcode ${code}`;
  }

  function showArchetype(archetype: CardArchetype) {
    setQuery((current) => ({ ...current, archetypes: [...archetype.codes], archetypeMode: "member", text: "" }));
    setCardSheetOpen(false);
    focusSearch();
  }

  function focusSearch() {
    setTab("cards");
    requestAnimationFrame(() => { searchRef.current?.focus(); searchRef.current?.select(); });
  }

  function applyImported(imported: DuelDeck, importedMessages: string[] = []) {
    if (allCodes(imported).length === 0) {
      throw new Error("No cards found. Import a YDK deck or a ydke:// link.");
    }
    // The server already cuts an import to the limits; this keeps a section from ever growing past them if it did not.
    const capped = capDeckSections(imported);
    const raw = capped.deck;
    const messages = [...importedMessages, ...deckLeftOutMessages(capped.leftOut).filter(line => !importedMessages.includes(line))];
    const nextMode = raw.deckMaster != null ? "domain" : mode;
    if (nextMode !== mode) setFormatBanlist(formatOf(nextMode, genesys != null));
    importBase.current = selection;
    commit(importForLibrary(raw, nextMode), nextMode);
    setSelected(null);
    setImportOpen(false);
    setImportMessages(messages);
    // The note itself is not a live region; the polite notice says that it is there.
    setNotice(messages.length > 0
      ? `Deck imported. ${messages.length === 1 ? "1 note" : `${messages.length} notes`} about moved cards above. Press Ctrl+Z to undo.`
      : "Deck imported. Press Ctrl+Z to undo.");
  }

  /** Resolves when the file is read and answered, so the import button can show that it works. */
  function onFile(file: File): Promise<void> {
    if (busy) return Promise.resolve();
    if (file.size > MAX_IMPORT_FILE_BYTES) {
      setParseError("This file is too large to be a YDK deck.");
      return Promise.resolve();
    }
    const generation = ++importGeneration.current;
    setFileName(file.name);
    return file.text().then(
      async (text) => {
        if (generation !== importGeneration.current) return;
        try {
          const prepared = await prepareDeckTextImport(text, mode);
          if (generation !== importGeneration.current) return;
          applyImported(prepared.deck, prepared.messages);
          // A new deck that still has the default name takes the file's name.
          if (savedId == null && name.trim() === DEFAULT_NAME) setName(deckNameFromFile(file.name));
        } catch (reason: unknown) {
          if (generation === importGeneration.current) {
            setImportMessages([]);
            setParseError(reason instanceof Error ? reason.message : "Could not parse that deck.");
          }
        }
      },
      (reason: unknown) => {
        if (generation === importGeneration.current) {
          setImportMessages([]);
          setParseError(reason instanceof Error ? reason.message : "Could not read that file.");
        }
      },
    );
  }

  async function onPaste(text: string) {
    const generation = ++importGeneration.current;
    try {
      const prepared = await prepareDeckTextImport(text, mode);
      if (generation !== importGeneration.current) return;
      applyImported(prepared.deck, prepared.messages);
    } catch (reason: unknown) {
      if (generation === importGeneration.current) {
        setImportMessages([]);
        setParseError(reason instanceof Error ? reason.message : "Could not parse that deck.");
      }
    }
  }

  function chooseTestDuelPrefs(next: TestDuelPrefs) {
    setTestDuelPrefs(next);
    saveTestDuelPrefs(next);
  }

  /** Starts the bot duel with this deck, keeps the editor state for the way back, and goes to the duel. */
  const validCustomTestHand = useMemo(() => {
    if (customTestHand.length === 0) return [];
    const available = new Map<number, number>();
    for (const code of deck.main) available.set(code, (available.get(code) ?? 0) + 1);
    const kept: number[] = [];
    for (const code of customTestHand) {
      const left = available.get(code) ?? 0;
      if (left > 0 && kept.length < HAND_SIZE) {
        kept.push(code);
        available.set(code, left - 1);
      }
    }
    return kept;
  }, [customTestHand, deck.main]);

  async function duplicateCurrentDeck() {
    if (duplicateBusy || busy || pool || savedId == null) return;
    setDuplicateBusy(true);
    setSaveError(null);
    try {
      const base = name.trim() || "Untitled Deck";
      const copyName = `${base} (Copy)`.slice(0, 80);
      const created = await createSavedDeck({ name: copyName, mode, deck, ...(genesys ? { genesys } : {}) });
      router.push(`/decks/${created.id}`);
    } catch (reason: unknown) {
      setSaveError(reason instanceof Error ? reason.message : "Could not duplicate this deck.");
      setDuplicateBusy(false);
    }
  }

  async function runTestDuel() {
    if (testDuelBusy || pool || viewerId == null) return;
    setTestDuelBusy(true);
    setTestDuelError(null);
    try {
      const path = window.location.pathname;
      // A deck with no edits comes back from the server; only edits and a deck that was never saved need the kept copy.
      const kept = dirty || savedId == null
        ? saveTestDuelDraft(viewerId, path, { name, mode, genesys, deck: cloneDeck(deck), masterOrigin, baseline, savedId, registration })
        : (takeTestDuelDraft(viewerId, path), true);
      if (!kept) throw new Error("Your browser cannot keep this deck while you duel. Save the deck first, then try again.");
      let duelDeck = deck;
      if (!testDuelPrefs.shuffle && validCustomTestHand.length > 0) {
        const remaining = deck.main.slice();
        for (const code of validCustomTestHand) {
          const at = remaining.indexOf(code);
          if (at >= 0) remaining.splice(at, 1);
        }
        duelDeck = { ...deck, main: [...validCustomTestHand, ...shuffled(remaining)] };
      }
      const launchConfig = { mode, deck: duelDeck, ...(genesys ? { genesys } : {}), shuffle: testDuelPrefs.shuffle, goFirst: testDuelPrefs.goFirst };
      const { slug } = await startTestDuel(launchConfig);
      rememberTestDuelReturn(slug, path);
      rememberTestDuelConfig(slug, launchConfig);
      flushSync(() => setLeavingForDuel(true));
      router.push(`/duels/${encodeURIComponent(slug)}`);
    } catch (reason: unknown) {
      // The deck stays here: drop the kept copy so a later visit does not restore a stale one.
      takeTestDuelDraft(viewerId, window.location.pathname);
      setTestDuelError(reason instanceof Error ? reason.message : "Could not start the test duel.");
      setTestDuelBusy(false);
    }
  }

  function dealHand() {
    const pile = shuffled(deck.main);
    setHand({ drawn: pile.slice(0, HAND_SIZE), pile: pile.slice(HAND_SIZE) });
  }

  async function save() {
    // Ctrl+S also works on the loading and error screens; there is no deck to save there.
    // A swap that is still in flight would land on a deck that is already saved.
    if (busy || artBusy || loading || loadError != null || routeId === "invalid" || (typeof routeId === "number" && savedId == null)) return;
    importGeneration.current += 1;
    const trimmed = name.trim();
    if (!trimmed) {
      setSaveError("Deck name is required.");
      return;
    }
    // The server rejects a bad Extra card (INVALID_EXTRA_DECK_CARD); stop it here with a clearer way out.
    if (misplaced.inExtra.length > 0) {
      setSaveError("Some cards in the Extra Deck are not Extra Deck monsters. Use Move to Main Deck in the warning first.");
      return;
    }
    if (pool && deck.main.length < draftMainMinimum(pool.mainPoolCount)) {
      setSaveError(`A draft deck needs at least ${draftMainMinimum(pool.mainPoolCount)} main deck cards.`);
      return;
    }
    setSaveBusy(true);
    setSaveError(null);
    const body = { name: trimmed, mode, deck: cloneDeck(deck) };
    try {
      let record: SavedDeckView;
      if (pool) {
        const saved = await saveDraftDeck(savedId, { ...body, draftId: pool.draftId });
        record = saved.deck;
        if (saved.warning) setNotice(saved.warning);
      } else {
        // The tag goes with every save: null on an update takes it off.
        record = savedId == null
          ? await createSavedDeck({ ...body, ...(genesys ? { genesys } : {}) })
          : await updateSavedDeck(savedId, { ...body, genesys: genesys ?? null });
      }
      flushSync(() => {
        // A save that does not say keeps the mark it had.
        if (record.registration !== undefined) setRegistration(readRegistration(record.registration));
        setName(record.name);
        setMode(record.mode);
        if (!pool) setGenesys(record.genesys ?? null);
        setSelection({ deck: cloneDeck(record.deck), masterOrigin });
        setBaseline(snapshotOf(record.name, record.mode, record.deck, pool ? null : record.genesys));
        setSavedId(record.id);
        setRepair(null);
        setImportMessages([]);
        setSavedFlash(true);
      });
      // Keep selection provenance when a new deck acquires its permanent URL.
      if (savedId == null && !pool) window.history.replaceState(null, "", `/decks/${record.id}`);
    } catch (reason: unknown) {
      // The server refuses a bad Extra card with INVALID_EXTRA_DECK_CARD and names the card in its message.
      // The local check above normally stops that first; if the server still refuses, point at the way on.
      const message = reason instanceof Error ? reason.message : "Could not save this deck.";
      setSaveError(reason instanceof DeckRequestError && reason.code === "INVALID_EXTRA_DECK_CARD"
        ? `${message} Then save again.`
        : message);
    } finally {
      setSaveBusy(false);
    }
  }

  async function confirmDelete() {
    if (savedId == null || deleteBusy) return;
    importGeneration.current += 1;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await deleteSavedDeck(savedId);
      flushSync(() => setBaseline(snapshotOf(name.trim(), mode, deck, genesys)));
      router.push("/decks");
    } catch (reason: unknown) {
      setDeleteError(reason instanceof Error ? reason.message : "Could not delete this deck.");
      setDeleteBusy(false);
    }
  }

  const shortcuts = useRef({ undo, redo, save, focusSearch });
  shortcuts.current = { undo, redo, save, focusSearch };
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (mod && key === "s") {
        event.preventDefault();
        void shortcuts.current.save();
        return;
      }
      if (typingTarget(event.target)) return;
      if (mod && key === "z") {
        event.preventDefault();
        if (event.shiftKey) shortcuts.current.redo();
        else shortcuts.current.undo();
      } else if (mod && key === "y") {
        event.preventDefault();
        shortcuts.current.redo();
      } else if (!mod && !event.altKey && event.key === "/") {
        event.preventDefault();
        shortcuts.current.focusSearch();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const notes = pool ? draftDeckNotes(deck, pool.mainPoolCount) : guidanceNotes(mode, deck);
  // The repair notice already says it, so the summary does not repeat it.
  if (misplaced.inExtra.length > 0 && !repair) notes.unshift(`Extra holds ${misplaced.inExtra.length} ${misplaced.inExtra.length === 1 ? "card" : "cards"} that ${misplaced.inExtra.length === 1 ? "is" : "are"} not Extra Deck monsters. Use Move to Main Deck.`);
  if (misplaced.inMain.length > 0) notes.unshift(`Main holds ${misplaced.inMain.length} Extra Deck ${misplaced.inMain.length === 1 ? "monster" : "monsters"}. Use Move to Extra Deck.`);
  const mainMinimum = pool ? draftMainMinimum(pool.mainPoolCount) : 40;
  const inspected = inspectCode == null ? undefined : catalog.get(inspectCode);
  const swapTarget: { section: "main" | "extra" | "side" | "deckMaster"; index: number } | null =
    inspectCode == null ? null
      : selected?.index != null && deck[selected.section][selected.index] === inspectCode ? { section: selected.section, index: selected.index }
        : masterPick && mode === "domain" && deck.deckMaster === inspectCode ? { section: "deckMaster", index: 0 }
          : null;
  const hoverCode = hoveredCode(hover, deck, hand, mode);
  const shownCode = hoverCode ?? inspectCode;
  const shown = shownCode == null ? undefined : catalog.get(shownCode);
  // Deck controls belong to the selected card, so they hide while the pane shows another card.
  const previewing = hoverCode != null && hoverCode !== inspectCode;

  useEffect(() => {
    if (inspectScrollRef.current) inspectScrollRef.current.scrollTop = 0;
  }, [shownCode]);

  // The menu belongs to one copy; when that copy changes or goes (undo, import, another edit) it closes.
  useEffect(() => {
    if (!artMenu) return;
    const now = artMenu.section === "deckMaster" ? (mode === "domain" ? deck.deckMaster : undefined) : deck[artMenu.section][artMenu.index];
    if (now !== artMenu.code) setArtMenu(null);
  }, [artMenu, deck, mode]);
  // Opened from a duel room: the way back leads to the room, not to the deck list.
  const inRoom = !pool && !!roomSlug;
  const backHref = pool ? `/draft/${pool.slug}` : inRoom ? `/duels/${roomSlug}` : "/decks";
  const backLabel = pool ? "Back to the draft" : inRoom ? "Back to room" : "Back to decks";
  const statusTone = saveError ? "bad" : dirty ? "warn" : savedId != null ? "ok" : undefined;
  const statusText = saveBusy
    ? "Saving…"
    : saveError
      ? saveError
      : dirty
        ? "Unsaved changes"
        : savedFlash || savedId != null
          ? "Saved"
          : "New deck";

  if (routeId === "invalid" || (loadError && savedId == null)) {
    return (
      <EditorState pool={!!pool} backHref={backHref}>
        <div ref={pool ? undefined : editorRef} role="alert" className={styles["de-fail"]}><StatusLine tone="block">{loadError ?? "That deck id is not valid."}</StatusLine></div>
        <div><SvButton as="a" href={backHref} variant="ghost">{backLabel}</SvButton></div>
      </EditorState>
    );
  }
  if (loading) {
    return (
      <EditorState pool={!!pool} backHref={backHref}>
        <p ref={pool ? undefined : editorRef} className={styles["de-wait"]} role="status">Loading deck…</p>
      </EditorState>
    );
  }

  const mainLow = pool ? mainMinimum : mode === "domain" ? 60 : 40;
  const sizeTone = problems.length ? "bad" : notes.length ? "warn" : "ok";
  const sizeFlag = problems.length
    ? `${problems.length} ${problems.length === 1 ? "card has" : "cards have"} too many copies`
    : deck.main.length < mainLow ? `Main needs ${mainLow - deck.main.length} more ${mainLow - deck.main.length === 1 ? "card" : "cards"}`
      : notes[0] ?? `Deck size is correct for ${pool ? "a draft deck" : mode === "domain" ? "Domain" : "Standard"}.`;
  // Too many copies come first, then what Genesys refuses, then size notes, then Genesys data that is not final.
  const verdict = genesysSummary ? genesysVerdict(genesysSummary) : null;
  const tone: "bad" | "warn" | "ok" = verdict && sizeTone !== "bad"
    ? verdict.tone === "bad" ? "bad" : sizeTone === "ok" ? verdict.tone : sizeTone
    : sizeTone;
  const flag = verdict && sizeTone !== "bad"
    ? verdict.tone === "bad" || (sizeTone === "ok" && verdict.tone === "warn") ? verdict.flag
      : sizeFlag // the meter already shows the points, so a good Genesys total adds no words here
    : sizeFlag;

  function showProblem(problem: CopyProblem) {
    const code = allCodes(deck).find((value) => copyKey(value, catalog) === problem.key);
    if (code == null) return;
    const section = (["main", "extra", "side"] as const).find((value) => deck[value].includes(code));
    inspect(code, section ? { section, code, index: deck[section].indexOf(code) } : null);
  }
  /** Takes the Deck Master out of its slot; a card with no origin goes back into the deck, not away. */
  function removeDeckMaster() {
    const card = deck.deckMaster != null ? catalog.get(deck.deckMaster) : undefined;
    commit(removeMaster(selection, card ? defaultAddSection(card) : "main"));
  }
  const masterArts = deck.deckMaster != null ? altArtCount(deck.deckMaster, catalog) : 0;
  const masterIsSpellTrap = deck.deckMaster != null && isSpellOrTrapType(catalog.get(deck.deckMaster)?.type);
  const masterGesture = press({
    remove: removeDeckMaster,
    moveSide: () => setNotice("Domain has no Side Deck."),
    select: () => { if (deck.deckMaster != null) inspect(deck.deckMaster, null, true, true); },
    menu: (anchor) => { if (deck.deckMaster != null) openArtMenu({ section: "deckMaster", index: 0, code: deck.deckMaster, anchor }); },
    // The Master cannot also be in Main, Extra or Side, so Ctrl+right-click copies nothing (and opens no menu).
    copy: () => setNotice("The Deck Master cannot also be in the deck."),
  });
  /** A card the Genesys check names: open it, in the place it sits. */
  function showGenesysCard(ref: DuelDeckCardRef) {
    if (ref.section === "deckMaster") inspect(ref.code, null, true, true);
    else inspect(ref.code, { section: ref.section, code: ref.code, index: ref.index });
  }
  const checkProps: DeckCheckProps = {
    problems, notes, banlistName, flag, tone, pool: !!pool, onProblem: showProblem,
    genesys: genesysSummary ? { summary: genesysSummary, onCard: showGenesysCard } : undefined,
  };
  const sectionProps = {
    catalog, unknown, limits, over, selected,
    onSelect: (stack: SelectedStack, openSheet?: boolean) => inspect(stack.code, stack, openSheet),
    onHover: pointAt,
    onRemove: removeCopy,
    onMoveSide: toggleSide,
    onCopy: copyCard,
    copyable: mode !== "domain",
    onDrop: dropCard,
    onArtMenu: openArtMenu,
    artMenu,
    genesys: genesysOn,
    // Domain only: the crown and the M key on a deck card. Whether a card can be the Master is decided by canBeDeckMaster.
    canMaster: mode === "domain" && !isPhone ? (code: number) => { const card = catalog.get(code); return !!card && !card.unavailableReason && canBeDeckMaster(card.type); } : undefined,
    onMaster: mode === "domain" && !isPhone ? (copy: { code: number; section: DeckSection }) => makeMaster(copy.code, copy.section) : undefined,
  };
  /** The warning or notice that held focus goes away; focus moves to the heading of the section it was about. */
  function focusSection(section: "main" | "extra") {
    document.querySelector<HTMLElement>(`[data-section="${section}"] h2`)?.focus();
  }
  /** One click moves the cards of this section that it does not take; one undo step. */
  function fixSection(from: "main" | "extra") {
    if (busy) return;
    const moved = (from === "extra" ? misplaced.inExtra : misplaced.inMain).length;
    if (!commit(fixMisplaced(selection, catalog, from))) return;
    setSelected(null);
    setSaveError(null);
    focusSection(from);
    setNotice(`Moved ${moved} ${moved === 1 ? "card" : "cards"} to the ${from === "extra" ? "Main" : "Extra"} Deck. Press Ctrl+Z to undo.`);
  }
  const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);
  const mainCap = pool ? DRAFT_MAIN_MAX : 60;
  const repairText = repair
    ? repair.applied
      ? `We moved ${repair.moves.length} ${plural(repair.moves.length, "card", "cards")} from your Extra Deck to your Main Deck. Only Fusion, Synchro, Xyz and Link monsters go in the Extra Deck.${deck.main.length > mainCap ? ` Main now has ${deck.main.length} cards. Trim it to ${mainCap} or fewer. You can still edit and save.` : ""} This note stays until you save the deck.`
      : repair.message
    : null;
  const extraWarning: SectionWarning | undefined = misplaced.inExtra.length > 0 ? {
    message: `${misplaced.inExtra.length} ${plural(misplaced.inExtra.length, "card here is", "cards here are")} not ${plural(misplaced.inExtra.length, "an Extra Deck monster", "Extra Deck monsters")}. Only Fusion, Synchro, Xyz and Link monsters go in the Extra Deck.`,
    // When the server could not move the cards (Main would pass the save limit), moving them here would not save either.
    ...(repair && !repair.applied ? {} : { actionLabel: "Move to Main Deck", onAction: () => fixSection("extra"), disabled: busy }),
  } : undefined;
  const mainWarning: SectionWarning | undefined = misplaced.inMain.length > 0 ? {
    message: `${misplaced.inMain.length} ${plural(misplaced.inMain.length, "card here is an Extra Deck monster", "cards here are Extra Deck monsters")}. Fusion, Synchro, Xyz and Link monsters cannot go in the Main Deck.`,
    actionLabel: "Move to Extra Deck",
    onAction: () => fixSection("main"),
    disabled: busy,
  } : undefined;
  const clearButton = (section: DeckSection, label: string) => (
    <SvButton
      variant="quiet"
      disabled={deck[section].length === 0 || busy}
      aria-label={`Remove every card from the ${label} Deck`}
      onClick={() => {
        commit(clearSection(selection, section));
        setNotice(`${label} deck cleared. Press Ctrl+Z to undo.`);
      }}
    >
      <Trash2 className="ic sm" aria-hidden />
      <span>Clear</span>
    </SvButton>
  );
  const historyControls = (
    <span className={styles["de-hist"]}>
      <button type="button" className={styles["de-ib"]} aria-label="Undo" title="Undo (Ctrl+Z)" disabled={busy || history.past.length === 0} onClick={undo}><Undo2 className="ic" aria-hidden /></button>
      <button type="button" className={styles["de-ib"]} aria-label="Redo" title="Redo (Ctrl+Shift+Z)" disabled={busy || history.future.length === 0} onClick={redo}><Redo2 className="ic" aria-hidden /></button>
    </span>
  );
  const cardControls = inspected && !previewing ? (
    <CardActions
      card={inspected}
      deck={deck}
      mode={mode}
      copies={deckCount(inspected)}
      limit={copyLimit(inspected.code, catalog, limits)}
      poolCopies={poolMap ? deckAllowance(poolMap, poolCode(inspected.code), forcedMap) : undefined} forced={forcedMap.get(poolCode(inspected.code)) ?? 0}
      banlistName={banlistName}
      archetypes={archetypes}
      hideSummary={isPhone && cardSheetOpen}
      genesys={genesysOn}
      onAdd={(section) => addFromList(inspected, section)}
      onRemove={(section) => removeCopy({ code: inspected.code, from: section })}
      onMaster={() => makeMaster(inspected.code, selected?.code === inspected.code ? selected.section : undefined)}
      onClearMaster={removeDeckMaster}
      onArchetype={showArchetype}
      onWorksWith={insightsOn ? () => findPartners(inspected) : undefined}
      artwork={
        <ArtworkPicker
          code={inspected.code}
          knownCount={(inspected as BrowserCard).altArtCount == null ? undefined : (inspected as BrowserCard).altArtCount! + 1}
          busy={artBusy}
          disabled={busy}
          error={artError}
          label={swapTarget ? "Art of this copy" : "Art to add"}
          onFamily={(family) => { void loadFamilyCards(family); }}
          onPick={(art, family) => { void pickArtwork(art, family); }}
        />
      }
    />
  ) : null;
  const missingReader = (
    <p className={styles.inspectNotice}>
      Passcode {shownCode}: {unknown.has(shownCode ?? 0)
        ? "this card is not in the card database. It stays in your deck."
        : metaError ? "card details are not available." : "loading card details…"}
    </p>
  );

  return (
    <SheetRoot className={styles.host} data-pool={pool ? "" : undefined} aria-hidden={isPhone && cardSheetOpen ? true : undefined}>
      {pool ? <OwnsPageBar room /> : null}
      {copyToast}
      <div ref={editorRef} className={styles.de} data-tab={phoneTab} data-pane-dir={phoneDir}>
        <header className={styles["de-bar"]}>
          <Link href={backHref} className={cn(styles["de-back"], inRoom && styles["de-back-room"])} aria-label={backLabel}>
            <ChevronLeft size={18} strokeWidth={2} aria-hidden />
            {inRoom ? (
              <>
                <span className={styles["de-back-long"]}>Back to room</span>
                <span className={styles["de-back-short"]}>Room</span>
              </>
            ) : <span>{pool ? "Draft" : "Decks"}</span>}
          </Link>
          <label className={styles["de-namef"]}>
            <span className={styles.brandName}>Dueling Domain</span>
            <span className="sr">Deck name</span>
            <input
              className={styles["de-name"]}
              value={name}
              maxLength={MAX_NAME_LENGTH}
              disabled={busy}
              onChange={(event) => {
                importGeneration.current += 1;
                setName(event.target.value);
                setSavedFlash(false);
              }}
            />
          </label>
          <div className={styles["de-prow"]}>
            {pool ? (
              <>
                <p className={styles["de-rule"]} title={draftRuleText(pool.mainPoolCount)}>
                  <b>Draft deck from {pool.draftName}</b>
                  <span>{draftRuleShort(pool.mainPoolCount)}</span>
                </p>
                {isPhone ? <><SvButton variant="quiet" onClick={() => downloadYdkFile(name, deck)}><Download className="ic sm" aria-hidden />Export YDK</SvButton><SvButton variant="quiet" onClick={() => void copyYdke(deck)}><Copy className="ic sm" aria-hidden />Copy YDKE</SvButton></> : null}
              </>
            ) : (
              <>
                <DeckSegmented label="Format" value={formatOf(mode, genesys != null)} disabled={busy} choices={FORMAT_CHOICES} full={isPhone} className={styles["de-fmt"]} onChange={chooseFormat} />
                <DeckSelect
                  label="Banlist"
                  value={genesysOn ? "none" : query.banlist}
                  choices={genesysOn ? [{ value: "none", label: GENESYS_NO_BANLIST_NOTE }] : BANLIST_CHOICES}
                  disabled={genesysOn}
                  className={styles["de-banf"]}
                  onChange={(value) => setQuery((current) => ({ ...current, banlist: value, limits: value === "none" ? [] : current.limits }))}
                />
              </>
            )}
          </div>
          <p className={styles["de-status"]} data-tone={statusTone} aria-live="polite"><span className={styles["de-dot"]} aria-hidden="true" />{statusText}</p>
          <div className={styles["de-acts"]}>
            {!isPhone ? historyControls : null}
            {!pool ? (
              <DeckImportPopover
                className={styles["de-import"]}
                iconOnly={isCompact}
                open={importOpen}
                onOpenChange={(open) => { setImportOpen(open); if (open) setParseError(null); }}
                disabled={busy}
                mode={mode}
                fileName={fileName}
                error={parseError}
                onFile={onFile}
                onPaste={onPaste}
              />
            ) : null}
            {!isPhone ? (
              <Popover label="Export" dialogLabel="Export deck" icon={<Download className="ic sm" aria-hidden />} role="menu" iconOnly={isCompact} open={exportOpen} onOpenChange={setExportOpen} className={styles["de-export"]}>
                <SvButton variant="quiet" role="menuitem" onClick={() => { setExportOpen(false); downloadYdkFile(name, deck); }}>Download YDK</SvButton>
                <SvButton variant="quiet" role="menuitem" onClick={() => { setExportOpen(false); void copyYdke(deck); }}>Copy as YDKE</SvButton>
              </Popover>
            ) : null}
            {!pool ? (
              <Popover
                label="More deck actions"
                icon={<MoreHorizontal className="ic" aria-hidden />}
                iconOnly
                open={moreOpen || deleteOpen}
                role={deleteOpen ? "dialog" : "menu"}
                dialogLabel={deleteOpen ? `Delete ${name.trim() || "this deck"}?` : "More deck actions"}
                focusKey={deleteOpen ? "delete" : "more"}
                className={styles["de-more"]}
                disabled={busy && !deleteOpen}
                onOpenChange={(open) => { setMoreOpen(open); setDeleteOpen(false); setDeleteError(null); }}
              >
                {deleteOpen ? (
                  <>
                    <p className={styles["de-pop-h"]}>Delete {name.trim() || "this deck"}?</p>
                    <p className="small">You cannot undo this.</p>
                    {deleteError ? <p role="alert" className={styles.errorText}>{deleteError}</p> : null}
                    <div className={styles["de-pop-a"]}>
                      <SvButton variant="quiet" data-autofocus disabled={deleteBusy} onClick={() => { setDeleteOpen(false); setMoreOpen(false); }}>Keep</SvButton>
                      <SvButton variant="danger" aria-busy={deleteBusy || undefined} disabled={deleteBusy} onClick={() => void confirmDelete()}>Delete deck</SvButton>
                    </div>
                  </>
                ) : (
                  <>
                    {isPhone ? <><SvButton variant="quiet" role="menuitem" onClick={() => { setMoreOpen(false); setParseError(null); setImportOpen(true); }}>Import</SvButton><SvButton variant="quiet" role="menuitem" onClick={() => { setMoreOpen(false); downloadYdkFile(name, deck); }}>Export YDK</SvButton><SvButton variant="quiet" role="menuitem" onClick={() => { setMoreOpen(false); void copyYdke(deck); }}>Copy YDKE</SvButton></> : null}
                    <SvButton variant="danger" role="menuitem" disabled={savedId == null || busy} onClick={() => { setMoreOpen(false); setDeleteOpen(true); setDeleteError(null); }}>
                      <Trash2 className="ic sm" aria-hidden />Delete
                    </SvButton>
                  </>
                )}
              </Popover>
            ) : null}
            <SvButton variant="primary" className={styles["de-save"]} aria-busy={saveBusy || undefined} disabled={busy || artBusy} title="Save (Ctrl+S)" onClick={() => void save()}><Save className="ic sm" aria-hidden />Save</SvButton>
          </div>
          {pool ? <span className={styles["de-menu"]}><ShellMenuButton /></span> : null}
        </header>
        <EditorTabList variant="seg" idPrefix="deck-editor" label="Editor" className={styles["de-tabs"]} tabs={["deck", ...columnTabs]} tab={phoneTab} onChange={setTab} deckCount={deck.main.length} bridgesDot={bridgesDot} />
        <div className={styles["de-body"]}>
          <aside className={styles["de-read"]} aria-label="Card details" ref={inspectScrollRef}>
            {shownCode == null ? <DeckSummary {...checkProps} deck={deck} catalog={catalog} emptyNew={savedId == null && allCodes(deck).length === 0} /> : shown ? <CardPreview insightsEnabled={insightsOn} card={shown} /> : missingReader}
            {cardControls}
            <ControlsLegend domain={mode === "domain"} />
          </aside>
          <main ref={deckFitRef} className={styles["de-deck"]} aria-label="Deck" id="deck-editor-deck">
            {registration ? (
              <div className={styles["de-reg"]}>
                <RegistrationMark registration={registration} />
                {lockedNote(registration) ? <StatusLine tone="warn">{lockedNote(registration)}</StatusLine> : null}
              </div>
            ) : null}
            {repairText ? (
              <div className={styles["de-alert"]} role="group" aria-label="Extra Deck repair" data-testid="extra-repair-notice">
                <StatusLine tone="warn">{repairText}</StatusLine>
                <SvButton variant="quiet" onClick={() => { setRepair(null); focusSection("main"); }}>Dismiss</SvButton>
              </div>
            ) : null}
            {importMessages.length > 0 ? (
              <div className={styles["de-alert"]} role="group" aria-label="Import changes" data-testid="import-messages">
                {importMessages.map((message, index) => <StatusLine key={index} tone="warn">{message}</StatusLine>)}
                <SvButton variant="quiet" onClick={() => { setImportMessages([]); focusSection("main"); }}>Dismiss</SvButton>
              </div>
            ) : null}
            {isPhone ? <details className={styles["de-pchk"]} data-s={tone}><summary>{tone === "ok" ? <Check className="ic sm" aria-hidden /> : <AlertTriangle className="ic sm" aria-hidden />}<span>{flag}</span><ChevronDown className="ic sm" aria-hidden /></summary><DeckSummary {...checkProps} deck={deck} catalog={catalog} emptyNew={savedId == null && allCodes(deck).length === 0} /></details> : null}
            <div className={styles["de-dbar"]} data-gx={genesysSummary ? "" : undefined}>
              {!genesysSummary && !isPhone && shownCode != null ? <button className={styles["de-flag"]} type="button" data-s={tone} onClick={() => { window.clearTimeout(hoverTimer.current); setHover(null); setSelected(null); setInspectCode(null); inspectScrollRef.current?.scrollTo?.({ top: 0 }); }}>{tone === "ok" ? <Check className="ic sm" aria-hidden /> : <AlertTriangle className="ic sm" aria-hidden />}{flag}</button> : null}
              {genesysSummary ? (
                <GenesysMeter
                  summary={genesysSummary}
                  disabled={busy}
                  onCapChange={(cap) => {
                    lastCap.current = cap;
                    setGenesys({ pointCap: cap });
                    setSavedFlash(false);
                  }}
                />
              ) : null}
              {genesysSummary && !isPhone && shownCode != null ? <button className={styles["de-flag"]} title={flag} type="button" data-s={tone} onClick={() => { window.clearTimeout(hoverTimer.current); setHover(null); setSelected(null); setInspectCode(null); inspectScrollRef.current?.scrollTo?.({ top: 0 }); }}>{tone === "ok" ? <Check className="ic sm" aria-hidden /> : <AlertTriangle className="ic sm" aria-hidden />}<span className={styles["de-flagt"]}>{flag}</span></button> : genesysSummary && !isPhone ? <span className={styles["de-flag"]} aria-hidden="true" /> : null}
              <span className={styles["de-tools"]}>
                <Popover label="Sort" dialogLabel="Sort deck" icon={<ArrowDownUp className="ic sm" aria-hidden />} open={sortOpen} onOpenChange={setSortOpen} disabled={busy || allCodes(deck).length === 0} align="start">
                  <p className={styles["de-pop-h"]}>Sort deck</p>
                  <div className={styles["de-menu-acts"]} role="group" aria-label="Sort options">
                    {([
                      ["default", "Default (Type & Level)"],
                      ["level", "Level / Rank / Link"],
                      ["atk", "ATK (High → Low)"],
                      ["name", "Alphabetical (A–Z)"],
                      ...(genesysOn ? [["genesys", "Genesys points"]] : []),
                    ] as [DeckSortBy, string][]).map(([by, label]) => (
                      <button key={by} type="button" className={styles["de-menu-act"]} data-testid={`sort-by-${by}`} onClick={() => { commit(sortDeck(selection, catalog, by)); setSortOpen(false); }}>
                        {label}
                      </button>
                    ))}
                  </div>
                </Popover>
                {!pool && savedId != null ? (
                  <SvButton variant="quiet" disabled={busy || duplicateBusy} aria-busy={duplicateBusy || undefined} data-testid="duplicate-deck" onClick={() => void duplicateCurrentDeck()}>
                    <Copy className="ic sm" aria-hidden />Duplicate
                  </SvButton>
                ) : null}
                {deckGuide ? <Popover label="How it plays" dialogLabel={`How ${deckGuide.archetype} plays`} icon={<BookOpen className="ic sm" aria-hidden />} open={guideOpen} onOpenChange={setGuideOpen}><HowItPlays guide={deckGuide} testId="deck-how-it-plays" onHook={(index, find) => findHookCards(deckGuide, index, find)} /></Popover> : null}
                {!pool && viewerId != null ? <TestDuelPopover open={testDuelOpen} onOpenChange={(open) => { setTestDuelOpen(open); if (open) { setTestDuelError(null); warmTestDuel(); } }} disabled={busy || artBusy || loading || deck.main.length < HAND_SIZE} busy={testDuelBusy} error={testDuelError} prefs={testDuelPrefs} onPrefsChange={chooseTestDuelPrefs} mainCodes={deck.main} cardName={cardName} customHand={validCustomTestHand} onCustomHandChange={setCustomTestHand} onStart={() => void runTestDuel()} /> : null}
              </span>
              {isPhone ? historyControls : null}
            </div>
            {isPhone ? <ControlsLegend phone /> : null}
            {notice ? <p className={styles.notice} role="status" data-keep>{notice}<button type="button" className={styles["de-ib"]} aria-label="Close message" onClick={() => setNotice(null)}><X className="ic sm" aria-hidden /></button></p> : null}
            {facetsError ? <div className={styles["de-alert"]}><StatusLine tone="warn"><b>Filters and banlists are not available.</b> {pool ? "Archetype filters do not load." : "Archetype filters do not load and the editor does not check banlist limits."}</StatusLine><SvButton variant="quiet" onClick={() => setFacetsRetry((value) => value + 1)}>Try again</SvButton></div> : null}
            {pool && pool.unresolved.length > 0 ? <div className={styles["de-alert"]}><StatusLine tone="warn"><b>{pool.unresolved.length} {pool.unresolved.length === 1 ? "card" : "cards"} cannot be used.</b> The duel engine does not know {pool.unresolved.length === 1 ? "this card" : "these cards"}, so {pool.unresolved.length === 1 ? "it is" : "they are"} not in the list.</StatusLine></div> : null}
            {poolError ? <div className={styles["de-alert"]}><StatusLine tone="block"><b>Your draft pool is not available.</b> {poolError}</StatusLine><SvButton variant="quiet" onClick={() => setPoolRetry((value) => value + 1)}>Try again</SvButton></div> : null}
            {metaError ? <div className={styles["de-alert"]}><StatusLine tone="warn"><b>Card details are not available.</b> {metaError} The passcodes stay in the deck.</StatusLine><SvButton variant="quiet" onClick={() => { setBlocked(new Set()); setMetaRetry((value) => value + 1); }}>Try again</SvButton></div> : null}
            {hand ? (
              <section className={styles["de-hand"]} aria-label="Test hand">
                <header className={styles["de-sh"]}><h2 className={styles["de-st"]}>Test hand</h2><span className={cn("num", styles["de-tg"])}>{hand.drawn.length} {hand.drawn.length === 1 ? "card" : "cards"}, {hand.pile.length} left</span><span className={styles["de-tools"]}><SvButton variant="quiet" disabled={hand.pile.length === 0} onClick={() => setHand({ drawn: [...hand.drawn, hand.pile[0]!], pile: hand.pile.slice(1) })}>Draw</SvButton><SvButton variant="quiet" onClick={dealHand}>New hand</SvButton><button type="button" className={styles["de-ib"]} aria-label="Close test hand" onClick={() => setHand(null)}><X className="ic sm" aria-hidden /></button></span></header>
                <ul className={cn(styles["de-grid"], styles["de-hand-g"])}>{hand.drawn.map((code, index) => <li key={`${index}-${code}`}><button type="button" className={styles["de-c"]} aria-label={cardName(code)} title={cardName(code)} onClick={(event) => { event.currentTarget.focus(); inspect(code); }} onPointerEnter={(event) => { if (event.pointerType !== "touch") pointAt({ code, from: "hand", index }); }} onPointerLeave={() => pointAt(null)}><CardArt code={code} name={cardName(code)} /></button></li>)}</ul>
              </section>
            ) : null}
            {mode === "domain" ? (
              <section className={styles["de-master"]} aria-label="Deck Master" data-fit-area data-dropping={masterDropping || undefined}
                onDragOver={(event) => { if (hasCardDrag(event)) { event.preventDefault(); setMasterDropping(true); } }}
                onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setMasterDropping(false); }}
                onDrop={(event) => { setMasterDropping(false); const drag = readCardDrag(event); if (!drag || drag.from === "master") return; event.preventDefault(); makeMaster(drag.code, drag.from === "list" ? undefined : drag.from); }}>
                <div className={styles["de-mslot"]}>{deck.deckMaster != null ? <button type="button" className={styles["de-c"]} aria-label={`Deck Master: ${cardName(deck.deckMaster)}${masterArts > 0 ? `, ${artCountLabel(masterArts)}` : ""}`} aria-keyshortcuts="ContextMenu Shift+F10" aria-pressed={inspectCode === deck.deckMaster && selected == null} title={cardName(deck.deckMaster)} draggable {...masterGesture} onPointerEnter={(event) => { if (event.pointerType !== "touch") pointAt({ code: deck.deckMaster!, from: "master" }); }} onPointerLeave={() => pointAt(null)} onDragStart={(event) => { masterGesture.onDragStart(); const master = catalog.get(deck.deckMaster!); writeCardDrag(event, { code: deck.deckMaster!, from: "master" }, master ? cardKind(master) : undefined); }}><CardArt code={deck.deckMaster} name={cardName(deck.deckMaster)} /><ArtChip otherArts={masterArts} corner open={artMenu?.section === "deckMaster"} onOpen={(anchor) => openArtMenu({ section: "deckMaster", index: 0, code: deck.deckMaster!, anchor })} />{genesysOn ? <GenesysBadge card={catalog.get(deck.deckMaster)} zero /> : null}</button> : <Zone state="dashed" size="md" style={{ "--zw": "var(--fit-tw, 58px)" } as CSSProperties} />}</div>
                <div className={styles.masterText}><h2 className={styles["de-st"]}>Deck Master</h2><p className="small">{deck.deckMaster != null ? `${cardName(deck.deckMaster)}. ` : ""}{genesysOn && deck.deckMaster != null ? "Counts toward the points total. " : ""}Drag a monster here, press M on a deck card, or select one and press Use as Deck Master.</p>{masterIsSpellTrap ? <p role="alert" className={styles.errorText}>{SPELL_TRAP_MASTER_MESSAGE}</p> : null}{deck.deckMaster != null ? <SvButton variant="quiet" disabled={busy} onClick={removeDeckMaster}>Remove as Deck Master</SvButton> : null}</div>
              </section>
            ) : null}
            <DeckSectionGrid {...sectionProps} title="Main" section="main" codes={deck.main} minimum={mainLow} maximum={DRAFT_MAIN_MAX} target={mode === "domain" ? "60" : `${mainLow}–${DRAFT_MAIN_MAX}`} emptyHint="Add cards from the list on the right." actions={clearButton("main", "Main")} warning={mainWarning} />
            <DeckSectionGrid {...sectionProps} title="Extra" section="extra" codes={deck.extra} maximum={DRAFT_EXTRA_MAX} target="up to 15" emptyHint="Fusion, Synchro, Xyz and Link monsters go here." actions={clearButton("extra", "Extra")} warning={extraWarning} />
            <DeckSectionGrid {...sectionProps} title="Side" section="side" codes={deck.side} unused={mode === "domain"} maximum={mode === "domain" ? 0 : 15} target={mode === "domain" ? "Not used in Domain" : "up to 15"} emptyHint="Drag cards here, Ctrl+click a deck card, or use Side on a selected card." actions={clearButton("side", "Side")} />
          </main>
          <CardBrowser adder={adder} suggest={suggest} columns={columns} onEffectCapability={setInsightsOn} partner={partner} onPartnerChange={setPartner} onWorksWith={findPartners} mode={mode} genesys={genesysOn} id="deck-editor-column" pool={poolMap ? { cards: poolCards, remaining: (card) => remainingCopies(poolMap, usage, poolCode(card.code), forcedMap), totalCopies: [...poolMap.values()].reduce((sum, count) => sum + count, 0), notInDeck: [...poolMap.keys()].reduce((sum, code) => sum + remainingCopies(poolMap, usage, code, forcedMap), 0) } : undefined} query={browserQuery} onQueryChange={(next) => setQuery(genesysOn ? { ...next, banlist: query.banlist, limits: query.limits } : next)} archetypes={archetypes} limits={limits} view={view} onViewChange={setView} deckCount={deckCount} inspectCode={selected == null ? inspectCode : null} onInspect={(card, openSheet) => { rememberCatalog([card]); inspect(card.code, null, openSheet); }} onHover={(card) => { if (card) rememberCatalog([card]); pointAt(card ? { code: card.code, from: "list" } : null); }} onAdd={(card) => addFromList(card)} onAddPlayset={addPlaysetFromList} fullReason={(card) => sectionFullReason(deck, defaultAddSection(card))} onCatalog={rememberCatalog} onRemoveDrop={(drag) => removeCopy(drag)} searchRef={searchRef} />
        </div>
        {artMenu ? (() => {
          const card = catalog.get(artMenu.code);
          const isMasterSlot = artMenu.section === "deckMaster";
          const canMaster = mode === "domain" && card != null && canBeDeckMaster(card.type) && !card.unavailableReason;
          const menuActions = [
            {
              id: "inspect",
              label: "Inspect card",
              onClick: () => inspect(artMenu.code, isMasterSlot ? null : { section: artMenu.section as DeckSection, code: artMenu.code, index: artMenu.index }, isPhone),
            },
            ...(canMaster ? [{
              id: "master",
              label: isMasterSlot || deck.deckMaster === artMenu.code ? "Remove as Deck Master" : "Use as Deck Master",
              onClick: () => {
                if (isMasterSlot || deck.deckMaster === artMenu.code) removeDeckMaster();
                else makeMaster(artMenu.code, artMenu.section as DeckSection);
              },
            }] : []),
            ...(!isMasterSlot && card ? [{
              id: "add-one",
              label: "Add 1 copy",
              disabled: !!card.unavailableReason || (poolMap ? remainingCopies(poolMap, usage, poolCode(card.code), forcedMap) <= 0 : deckCount(card) >= copyLimit(card.code, catalog, limits)),
              onClick: () => addFromList(card, artMenu.section as DeckSection),
            }] : []),
            ...(!isMasterSlot && mode !== "domain" ? [{
              id: "toggle-side",
              label: artMenu.section === "side" ? `Move to ${card && defaultAddSection(card) === "extra" ? "Extra" : "Main"} Deck` : "Move to Side Deck",
              onClick: () => toggleSide({ from: artMenu.section as DeckSection, code: artMenu.code, index: artMenu.index }),
            }] : []),
            {
              id: "remove",
              label: isMasterSlot ? "Remove Deck Master" : "Remove 1 copy",
              danger: true,
              onClick: () => {
                if (isMasterSlot) removeDeckMaster();
                else removeCopy({ from: artMenu.section as DeckSection, code: artMenu.code, index: artMenu.index });
              },
            },
          ];
          return <DeckArtMenu key={`${artMenu.section}-${artMenu.index}`} target={artMenu} knownCount={altArtCount(artMenu.code, catalog) + 1} busy={artBusy} disabled={busy} actions={menuActions} onClose={() => setArtMenu(null)} onFamily={(family) => { void loadFamilyCards(family); }} onPick={(art, family) => { void pickMenuArtwork(art, family); }} />;
        })() : null}
        {isPhone && cardSheetOpen && inspectCode != null ? <CardBottomSheet label={cardName(inspectCode)} onClose={() => { setCardSheetOpen(false); setHover(null); }}>{shown ? <CardPreview insightsEnabled={insightsOn} card={shown} compact copySummary={inspected && !previewing ? <><CardCopyCount copies={deckCount(inspected)} limit={copyLimit(inspected.code, catalog, limits)} poolCopies={poolMap ? deckAllowance(poolMap, poolCode(inspected.code), forcedMap) : undefined} forced={forcedMap.get(poolCode(inspected.code)) ?? 0} />{genesysOn ? <GenesysCardLine card={inspected} /> : null}</> : undefined} /> : missingReader}{cardControls}</CardBottomSheet> : null}
      </div>
    </SheetRoot>
  );
}
