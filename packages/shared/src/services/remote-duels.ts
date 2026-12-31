import { createTournamentRemoteResultService } from "./tournament-remote-results.js";
import { assertRemoteTournamentEntrants, assertRemoteTournamentUser } from "./tournament-remote-access.js";
import { readRemoteState, writeRemoteState, readRemoteEffects, writeRemoteEffects } from "../remote/storage.js";
import { remoteActionEventSchema, REMOTE_RESPOND_COOLDOWN_MS, REMOTE_SIGNAL_COOLDOWN_MS } from "../remote/actions.js";
import { freezeRemoteValue } from "../remote/position.js";
import { REMOTE_DETECTION_DEFAULT, type RemoteDetectionDefault, type RemoteRevealedHand, type RemoteVisibility } from "../remote/types.js";
import { remoteUndoLabel, remoteUndoLinkedIds } from "../remote/undo.js";
import { projectRemoteSnapshot, projectRemoteSpectator, projectRemoteState, projectRemoteTable } from "../remote/privacy.js";
import { randomInt, randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { applyRemoteFormat, REMOTE_REDUCTION_VERSIONS, initialDeckChecks, isInRemoteDeck, remotePublicCard, normalizeRemoteFormat, proposeRemoteDeckAddition, REMOTE_OPEN_FORMATS, type RemoteDeckRegistration, type RemoteFormat, type RemoteReductionContext } from "../remote/deck-checks.js";
import { createSavedDeckService } from "./saved-decks.js";
import { createRemoteDeckRules } from "./remote-deck-rules.js";
import { openRemoteChainLink, remoteAliveSeats, REMOTE_CHAIN_EVENT_WINDOW } from "../remote/chain.js";
import { deleteRemoteRooms, pruneRemoteSessions } from "./remote-cleanup.js";
import { captureRemoteTournamentEvidence } from "./tournament-remote-evidence.js";
import { HAND_ACTIVATION_FALLBACK_MS, initializeRemoteHandCounts, pendingRemoteHandActivations } from "../remote/hand.js";
import { diffView } from "../remote/delta.js";
import { obsoleteCameraTwinAction, remoteCardIsProxy, remoteFieldZone } from "../remote/twin-placement.js";
import type { RemoteHistoryItem, RemoteHistoryOptions, RemoteHistoryPage, RemoteReplay, RemoteReplayStep } from "../remote/history.js";
import type Database from "better-sqlite3";
import { recordProductEvent } from "../analytics/index.js";
import { isOwnerUser } from "../access/owner-access.js";
import { isRemoteTableRecorded } from "../access/remote-record-users.js";
import { generateWebSlug } from "../util/web-slug.js";
import { REMOTE_DEFAULT_VISIBILITY, getRemoteGame, remoteActionSchema, remoteAssert, type RemoteAction, type RemoteEvent, type RemoteRematch, type RemoteRoom, type RemoteSeat, type RemoteState, type RemotePosition, type RemoteStatus, type RemoteSystemAction, type RemoteTable, type SeatCount } from "../remote/index.js";

import { applyRemoteOpening, applyRemoteOwnFirst, ensureRemoteMatch, initialRemoteMatch, remoteFirstPending, remoteSideTimeoutDue, rollRemoteOpening, validateRemoteSideChange } from "../remote/match.js";
import { DEFAULT_REMOTE_MATCH_MINUTES, REMOTE_MATCH_MINUTES, remoteMatchMinutesSchema, type RemoteBestOf, type RemoteFirstPlayerMode, type RemoteMatch, type RemoteTimeEvent } from "../remote/match-contract.js";
import { applyRemoteTimeEvent, isRemoteTimerEdit, remoteConfiguredMatchMinutes, remoteExtraTurnEvent, remoteMatchDeadline, remoteTimeResultAfterGame, startRemoteMatchClock } from "../remote/match-clock.js";

export const REMOTE_IDLE_WARNING_MS = 8 * 60_000;
export const REMOTE_IDLE_CLOSE_MS = 10 * 60_000;
/** A solo practice table that has started has no idle time limit: its player tests for as long as they want. A practice lobby that never started still closes. */
export const remoteHasNoIdleLimit = (room: { seatCount: number; status: string }) => room.seatCount === 1 && room.status === "active";
/** The same rule for a query that names `remote_tables` as `t`. */
export const REMOTE_NO_IDLE_LIMIT_SQL = "(t.practice=1 and t.status='active')";
/** Spectators on one table. Each one is a video stream per camera from the SFU; see docs/remote-duels/contract.md. */
export const REMOTE_SPECTATOR_CAP = 10;
/** A slot is free this long after the viewer's last room poll (30 s while connected), for a browser that left without saying so. */
export const REMOTE_SPECTATOR_SLOT_MS = 90_000;
/** After an admin's last tab leaves, the "stopped watching" line waits this long. A reload returns within it and adds no lines. */
export const REMOTE_ADMIN_WATCH_GRACE_MS = 15_000;
type TableRow = { tournament_match_id: number | null; detection_default: RemoteDetectionDefault; id: number; slug: string; guild_id: string; game_id: string; seat_count: SeatCount; status: RemoteStatus; solo: number;
  created_by: number | null; privacy_revision: number; best_of: RemoteBestOf | null; last_seq: number; created_at: number; started_at: number | null; ended_at: number | null;
  last_event_at: number; idle_warning_at: number | null; end_reason: string | null; format_json: string | null; show_cards_set_from_deck: number; visibility: RemoteVisibility; discord_instance_id: string | null; source: "web" | "discord_activity"; revealed_hand?: RemoteRevealedHand | null; first_player?: RemoteFirstPlayerMode | null };
type Row = TableRow & { state_json: string };
/** The real number of seats of a `remote_tables` row: a practice row stores a placeholder in seat_count (see schema.ts). Selected as `seat_count`. */
export const REMOTE_SEAT_COUNT_SQL = "case when practice=1 then 1 else seat_count end as seat_count";
// Lists and idle notifications need metadata, never board/undo snapshots or event replay.
const tableColumns = "tournament_match_id,detection_default,id,slug,guild_id,game_id,status,solo,created_by,privacy_revision,last_seq,created_at,started_at,ended_at,last_event_at,idle_warning_at,end_reason,format_json,show_cards_set_from_deck,visibility,discord_instance_id,source"
  .split(",").map(column => `t.${column}`).join(",") + `,${REMOTE_SEAT_COUNT_SQL}` + ",json_extract(t.state_json,'$.match.bestOf') as best_of,json_extract(t.state_json,'$.revealedHand') as revealed_hand,json_extract(t.state_json,'$.firstPlayer') as first_player";
const REPLAY_CACHE_SIZE = 6;
/** One small cache per database: the web makes a new service for each request. */
const replayCaches = new WeakMap<Database.Database, Map<string, RemoteReplay>>();
const replayRebuilds = new WeakMap<Database.Database, Map<string, Promise<RemoteReplay>>>();
type EventRow = { seq: number; idempotency_key: string; actor_seat: number | null; user_id: number | null; action_json: string; created_at: number; effects_json: string | null; messages_json: string | null; facts_hash: string | null };
type EventMessage = { seat: number; text: string };

const presenceKey = Symbol.for("yugidraft.remote-lobby-presence");
/** The lobby presence times of one database, shared by every service on it (Next.js can load this module more than once). */
function presenceOf(db: Database.Database): Map<string, Map<number, number>> {
  const root = globalThis as typeof globalThis & { [presenceKey]?: WeakMap<Database.Database, Map<string, Map<number, number>>> };
  const all = root[presenceKey] ??= new WeakMap();
  let times = all.get(db);
  if (!times) all.set(db, times = new Map());
  return times;
}

/** All writes serialize through BEGIN IMMEDIATE; a successful return is already committed. */
export function createRemoteDuelService(db: Database.Database, options: {
  dataDirectory?: string; openFormats?: readonly string[];
  /** Roll a die at start to decide who chooses the first player of game 1. Off unless the caller asks; the web app turns it on. */
  openingRoll?: boolean;
  /**
   * False: the calling user never gets owner powers (private tables, scope "all", admin watch, replays of others, developer
   * tools), even when on the owner list. The web app sets it for DuelCam Discord Activity sessions. Default true.
   */
  actorOwnerPowers?: boolean;
} = {}) {
  const event = (e: EventRow, seats: RemoteSeat[]): RemoteEvent => ({ id: e.idempotency_key, seq: e.seq, actorSeat: e.actor_seat, userId: e.user_id, at: e.created_at, action: JSON.parse(e.action_json),
  ...((e.effects_json || e.facts_hash) ? { effects: readRemoteEffects(db,e.effects_json,e.facts_hash) } : {}),
  ...(e.messages_json ? { messages: (JSON.parse(e.messages_json) as EventMessage[]).map(message =>
    (seats.find(s => s.seat === message.seat)?.displayName ?? "Seat " + (message.seat + 1)) + message.text) } : {}) });
  const deckRules = createRemoteDeckRules(db, options.dataDirectory);
  const openFormats = options.openFormats ?? REMOTE_OPEN_FORMATS;
  /** A room can stay on the format it already has. Only a change to a format that is not open is refused. */
  const assertFormatOpen = (id: unknown, current?: string) =>
    remoteAssert(id === undefined || id === current || openFormats.includes(id as string), "This duel format is not open for Remote Duels yet");
  const transaction = <T>(work: () => T): T => db.transaction(work).immediate();
  /** Owner powers of the calling user. Only checks about the caller use this; lists about other people use isOwnerUser. */
  const actorOwner = (userId: number) => options.actorOwnerPowers !== false && isOwnerUser(userId);
  function load(slug: string, guildId: string): Row {
    const row = db.prepare("select *,json_extract(state_json,'$.match.bestOf') as best_of,json_extract(state_json,'$.revealedHand') as revealed_hand,json_extract(state_json,'$.firstPlayer') as first_player," + REMOTE_SEAT_COUNT_SQL + " from remote_tables where slug=? and guild_id=?").get(slug, guildId) as Row | undefined;
    remoteAssert(row, "Remote table not found", 404, "REMOTE_NOT_FOUND"); return row;
  }
  function loadTable(slug: string, guildId: string): TableRow {
    const row = db.prepare(`select ${tableColumns} from remote_tables t where t.slug=? and t.guild_id=?`).get(slug, guildId) as TableRow | undefined;
    remoteAssert(row, "Remote table not found", 404, "REMOTE_NOT_FOUND"); return row;
  }
  function seats(row: Pick<TableRow, "id">): RemoteSeat[] {
    return (db.prepare(`select seat,user_id,display_name,ready,0 as bot,deck_json from remote_seats where table_id=?
      union all select seat,null,display_name,1,1,deck_json from remote_bot_seats where table_id=? order by seat`).all(row.id, row.id) as
      { seat: number; user_id: number | null; display_name: string; ready: number; bot: number; deck_json: string | null }[])
      .map(s => ({ seat: s.seat, userId: s.user_id, bot: !!s.bot, displayName: s.display_name, ready: !!s.ready, deck: s.deck_json ? JSON.parse(s.deck_json) : null }));
  }
  function member(row: Row, userId: number): RemoteSeat {
    const seat = seats(row).find(s => s.userId === userId);
    if (!seat && db.prepare("select 1 from remote_spectators where table_id=? and user_id=?").get(row.id, userId)) remoteAssert(false, "Spectators cannot act at this table", 403, "SPECTATOR_READ_ONLY");
    remoteAssert(seat, "Remote table not found", 404, "REMOTE_NOT_FOUND"); return seat;
  }
  const spectatorCount = (row: Pick<TableRow, "id">, now = Date.now()) =>
    (db.prepare("select count(*) as n from remote_spectators where table_id=? and last_seen_at>?").get(row.id, now - REMOTE_SPECTATOR_SLOT_MS) as { n: number }).n;
  /** The last events, the same window as the socket snapshot, and always the spectator projection. */
  function spectatorView(row: Row) {
    const metadata = liveTable(row);
    return projectRemoteSpectator({ table: metadata, state: readState(row),
      events: (db.prepare("select * from remote_events where table_id=? and seq>? order by seq").all(row.id, Math.max(0, row.last_seq - 50)) as EventRow[]).map(e => event(e, metadata.seats)) });
  }
  /** An admin (the owner list) who asked to watch may open a private table. Everyone else keeps the public rule. */
  function assertWatchable(row: Pick<TableRow, "visibility" | "solo">, admin = false, member = false) {
    remoteAssert(!row.solo, "Remote table not found", 404, "REMOTE_NOT_FOUND");
    // A private DuelCam voice-channel table is open to the people of that voice channel (`member`), as a private website table is to admins.
    remoteAssert(row.visibility === "public" || admin || member, "This table is private. No spectators.", 403, "TABLE_PRIVATE");
  }
  /** Admins with a live spectator slot, for the "Admin watching" badge. A slot on a private table can only come from an admin. */
  function adminWatchers(row: Pick<TableRow, "id">, now = Date.now()): { userId: number; name: string }[] {
    return (db.prepare(`select v.user_id as userId,u.display_name as name from remote_spectators v join users u on u.id=v.user_id
      where v.table_id=? and v.last_seen_at>? order by v.last_seen_at,v.user_id`).all(row.id, now - REMOTE_SPECTATOR_SLOT_MS) as { userId: number; name: string }[])
      .filter(watcher => isOwnerUser(watcher.userId));
  }
  const liveTable = (row: TableRow, now = Date.now()): RemoteTable => {
    const base = table(row);
    return { ...base, adminWatchers: adminWatchers(row, now), spectatorCount: spectatorCount(row, now), ...rematchOf(row), ...(isRemoteTableRecorded(base.seats.map(s => s.userId)) ? { recorded: true } : {}) };
  };
  type RematchRow = { requested_by: number; accepted_json: string; declined_by: number | null; new_slug: string | null; lobby: number };
  /** The stored rematch of an ended table. A "Return to lobby" table that closed before it started counts as none, so the players can choose again. */
  function heldRematch(tableId: number): RematchRow | undefined {
    const r = db.prepare(`select r.requested_by,r.accepted_json,r.declined_by,r.new_slug,r.lobby,n.status as new_status,n.started_at as new_started
      from remote_rematches r left join remote_tables n on n.slug=r.new_slug where r.table_id=?`).get(tableId) as (RematchRow & { new_status: string | null; new_started: number | null }) | undefined;
    if (r?.lobby && (r.new_status === null || r.new_status === "ended" && r.new_started === null)) return undefined;
    return r;
  }
  /** The rematch of a finished match, for the end screen. Nothing for a table that is not over (an Undo can reopen a finished match). */
  function rematchOf(row: Pick<TableRow, "id" | "status">): { rematch: RemoteRematch } | undefined {
    if (row.status !== "ended") return undefined;
    const r = heldRematch(row.id);
    return r ? { rematch: { requestedBy: r.requested_by, accepted: JSON.parse(r.accepted_json) as number[], ...(r.declined_by !== null ? { declinedBy: r.declined_by } : {}), ...(r.new_slug ? { slug: r.new_slug } : {}), ...(r.lobby ? { lobby: true as const } : {}) } } : undefined;
  }
  /**
   * Writes the "stopped watching" line of every admin watch that is over: the last tab left more than the grace ago, or the slot ran out.
   * Returns how many lines it wrote, so the caller reloads its row (each line moves last_seq).
   */
  function settleAdminWatch(row: TableRow, now: number): number {
    const due = db.prepare(`select w.user_id as userId from remote_admin_watch w where w.table_id=? and ((w.ending_at is not null and w.ending_at<=?)
      or (w.ending_at is null and not exists(select 1 from remote_spectators v where v.table_id=w.table_id and v.user_id=w.user_id and v.last_seen_at>?)))`)
      .all(row.id, now - REMOTE_ADMIN_WATCH_GRACE_MS, now - REMOTE_SPECTATOR_SLOT_MS) as { userId: number }[];
    let written = 0;
    for (const { userId } of due) {
      db.prepare("delete from remote_admin_watch where table_id=? and user_id=?").run(row.id, userId);
      if (row.status !== "ended") { append({ ...row, last_seq: row.last_seq + written }, adminWatchAction(userId, false), now, userId, null, false); written += 1; }
    }
    return written;
  }
  /** A spectator leaves: the slot and the tabs go at once (the badge ends); an admin's stop line follows after the grace. */
  function releaseSpectator(row: TableRow, userId: number, now: number) {
    const held = db.prepare("select 1 from remote_spectators where table_id=? and user_id=? and last_seen_at>?").get(row.id, userId, now - REMOTE_SPECTATOR_SLOT_MS);
    db.prepare("delete from remote_spectators where table_id=? and user_id=?").run(row.id, userId);
    db.prepare("delete from remote_spectator_tabs where table_id=? and user_id=?").run(row.id, userId);
    if (held) db.prepare("update remote_admin_watch set ending_at=? where table_id=? and user_id=?").run(now, row.id, userId);
  }
  function adminWatchAction(userId: number, watching: boolean): RemoteSystemAction {
    const user = db.prepare("select display_name from users where id=?").get(userId) as { display_name: string } | undefined;
    return { type: "admin.watching", userId, name: user?.display_name ?? "Admin", watching };
  }
  function table(row: TableRow): RemoteTable {
    return { ...(row.tournament_match_id ? { tournamentMatchId: row.tournament_match_id, detectionDefault: row.detection_default } : {}), bestOf: row.best_of ?? 1, slug: row.slug, guildId: row.guild_id, gameId: row.game_id, seatCount: row.seat_count, status: row.status, solo: !!row.solo, createdBy: row.created_by,
      createdAt: row.created_at, startedAt: row.started_at, endedAt: row.ended_at, lastEventAt: row.last_event_at,
      lastSeq: row.last_seq, endReason: row.end_reason, idleWarningAt: row.idle_warning_at, seats: seats(row), format: format(row), showCardsSetFromDeck: !!row.show_cards_set_from_deck, revealedHand: row.revealed_hand ?? "until-played", firstPlayer: row.first_player ?? "dice", visibility: row.visibility };
  }
  const format = (row: TableRow): RemoteFormat => row.format_json ? JSON.parse(row.format_json) : normalizeRemoteFormat();
  function applyTableRule(state:RemoteState,row:Row):RemoteState {
    if (row.tournament_match_id != null) state.tournament = true;
    state.showCardsSetFromDeck=!!row.show_cards_set_from_deck;
    const overlay = (position: RemotePosition) => position.showCardsSetFromDeck === state.showCardsSetFromDeck
      ? position : freezeRemoteValue({...position,showCardsSetFromDeck:state.showCardsSetFromDeck});
    if(state.undo) state.undo = {...state.undo,before:overlay(state.undo.before)};
    state.undoHistory = state.undoHistory?.map(entry=>({...entry,
      ...(entry.before ? {before:overlay(entry.before)} : {}), ...(entry.after ? {after:overlay(entry.after)} : {})}));
    return state;
  }
  function readState(row: Row): RemoteState {
    const state = ensureRemoteMatch(readRemoteState(db,row.state_json));
    state.deckChecks ??= initialDeckChecks(format(row));
    return state.undo && (!state.undoHistory || state.undoHistory.some(e=>!e.undone && !e.before)) ? replayState(row) : applyTableRule(state,row);
  }
  function replayEvent(row: Row, state: RemoteState, action: RemoteEvent["action"], at: number, effects?: RemoteReductionContext): RemoteState {
    const game = getRemoteGame(row.game_id);
    if (remoteActionEventSchema.safeParse(action).success) {
      if(effects?.showCardsSetFromDeck!==undefined) state.showCardsSetFromDeck=effects.showCardsSetFromDeck;
      state = game.reduce(state, action as RemoteAction, {...effects,replay:true});
    }
    else if (action.type === "table.created") {
      if (action.tournament ?? (row.tournament_match_id != null)) state.tournament = true;
      state.match = initialRemoteMatch(row.seat_count, action.bestOf ?? 1);
      if (action.matchTimeMinutes !== undefined) state.match.clock = { minutes: action.matchTimeMinutes, tie: "draw" };
      if(action.format) state = applyRemoteFormat(state, action.format);
      state.showCardsSetFromDeck = action.showCardsSetFromDeck ?? false;
      state.revealedHand = action.revealedHand ?? "until-played";
      state.firstPlayer = action.firstPlayer ?? "dice";
    }
    else if (action.type === "table.configured") {
      state = applyRemoteFormat(state, action.format); state.deckChecks.registrations = action.registrations;
      if (action.bestOf !== undefined) state.match = initialRemoteMatch(row.seat_count, action.bestOf);
      if (action.matchTimeMinutes !== undefined) state.match.clock = { minutes: action.matchTimeMinutes, tie: "draw" };
      state.showCardsSetFromDeck = action.showCardsSetFromDeck ?? state.showCardsSetFromDeck ?? true;
      state.revealedHand = action.revealedHand ?? state.revealedHand ?? "until-played";
      state.firstPlayer = action.firstPlayer ?? state.firstPlayer ?? "dice";
    }
    else if (action.type === "table.started" && action.handCounts===1) {
      initializeRemoteHandCounts(state);
      if (action.opening) applyRemoteOpening(state, action.opening);
      if (action.ownFirst) applyRemoteOwnFirst(state);
      if (!remoteFirstPending(state.match)) startRemoteMatchClock(state.match, at);
    }
    else if (action.type === "time.called" || action.type === "time.result") state = applyRemoteTimeEvent(state, action, at);
    else if (action.type === "seat.deck") { state.deckChecks.registrations[action.seat] = action.registration; state.undo = null; delete state.undoHistory; }
    else if (action.type === "seat.left") delete state.deckChecks.registrations[action.seat];
    return state;
  }
  function replayState(row: Row): RemoteState {
    const game = getRemoteGame(row.game_id);
    let state = game.initialState({ seatCount: row.seat_count, bestOf: 1, tournament: row.tournament_match_id != null });
    for (const e of db.prepare("select * from remote_events where table_id=? order by seq").all(row.id) as EventRow[]) {
      state = replayEvent(row, state, JSON.parse(e.action_json), e.created_at, readRemoteEffects(db, e.effects_json, e.facts_hash));
    }
    return applyTableRule(state,row);
  }
  /** Capture all journal facts in one read transaction before yielding; retention can then safely delete the table. */
  function readReplay(slug: string, guildId: string, userId: number, shareRebuild = false) {
    return db.transaction(() => {
      const row = load(slug, guildId), metadata = table(row);
      const seated = metadata.seats.some(s => s.userId === userId), admin = actorOwner(userId);
      remoteAssert(seated || admin || (!row.solo && row.visibility === "public" && row.tournament_match_id == null), "Remote table not found", 404, "REMOTE_NOT_FOUND");
      remoteAssert(row.status === "ended" && row.started_at != null, "The replay opens when the duel has ended", 409, "REPLAY_NOT_READY");
      const mine = privateSeats(row, userId), spectator = !seated;
      const cache = replayCaches.get(db) ?? replayCaches.set(db, new Map()).get(db)!;
      const key = `${row.id}:${row.last_seq}:${row.privacy_revision}:${spectator ? "spectator" : [...mine].join(",")}`;
      const cached = cache.get(key);
      if (cached) { cache.delete(key); cache.set(key, cached); }
      // Authorization above applies to every request, including callers joining an existing rebuild.
      const rebuilds = replayRebuilds.get(db) ?? replayRebuilds.set(db, new Map()).get(db)!;
      const pending = shareRebuild ? rebuilds.get(key) : undefined;
      const events = cached || pending ? [] : (db.prepare("select * from remote_events where table_id=? order by seq").all(row.id) as EventRow[])
        .map(e => event(e, metadata.seats));
      return { row, metadata, mine, spectator, cache, key, cached, events, rebuilds, pending,
        mySeat: seated ? metadata.seats.find(s => s.userId === userId)!.seat : null };
    })();
  }
  function* replayFrames(saved: ReturnType<typeof readReplay>): Generator<void, RemoteReplay> {
    if (saved.cached) return saved.cached;
    const { row, metadata, mine, spectator, cache, key, events, mySeat } = saved;
    const project = (state: RemoteState, events: RemoteEvent[]) => {
      // Undo holds a board per action. Exclude it before the privacy projection copies the board.
      const board = { ...state, undo: null, undoHistory: [] } as RemoteState;
      return spectator ? projectRemoteSpectator({ table: metadata, state: board, events }) : projectRemoteSnapshot({ table: metadata, state: board, events }, mine);
    };
    let state = getRemoteGame(row.game_id).initialState({ seatCount: row.seat_count, bestOf: 1, tournament: row.tournament_match_id != null });
    const initial = project(state, []).state;
    let previous = initial;
    const steps: RemoteReplayStep[] = [];
    for (const event of events) {
      state = replayEvent(row, state, event.action, event.at, event.effects);
      const view = project(state, [event]);
      steps.push({ seq: event.seq, at: event.at, turn: view.state.turn, event: view.events[0]!, ops: diffView(previous, view.state) });
      previous = view.state;
      yield;
    }
    const replay: RemoteReplay = { table: projectRemoteTable(metadata, mine), viewer: spectator ? "spectator" : "player", mySeat, initial, steps };
    cache.set(key, replay);
    if (cache.size > REPLAY_CACHE_SIZE) cache.delete(cache.keys().next().value!);
    return replay;
  }
  function syncDecks(row: Row, state: RemoteState) {
    for (const seat of seats(row)) {
      const deck = state.deckChecks.registrations[seat.seat] ?? null;
      db.prepare("update " + (seat.bot ? "remote_bot_seats" : "remote_seats") + " set saved_deck_id=?,deck_json=? where table_id=? and seat=?")
        .run(deck?.savedDeckId ?? null, deck ? JSON.stringify(deck) : null, row.id, seat.seat);
    }
  }
  function assertDeckReady(row: Row, seat: RemoteSeat) {
    if (seat.deck) {
      const report = deckRules.inspect(format(row), seat.deck.deck);
      remoteAssert(!report.issues.length, report.issues.map(i => i.message).join("\n"), 409, "DECK_INVALID");
    }
  }
  function room(row: Row, userId: number, afterSeq?: number, knownState?: RemoteState): RemoteRoom {
    const viewer = member(row, userId);
    remoteAssert(afterSeq === undefined || (Number.isSafeInteger(afterSeq) && afterSeq >= 0), "Invalid event cursor");
    const events = db.prepare(`select * from remote_events where table_id=? and seq>? order by seq limit 200`)
      .all(row.id, afterSeq ?? Math.max(0, row.last_seq - 50)) as EventRow[];
    const metadata = liveTable(row);
    const projected=projectRemoteSnapshot({table:metadata,state:knownState ?? readState(row),events:events.map(e=>event(e,metadata.seats))}, privateSeats(row,userId));
    return {...projected.table,mySeat:viewer.seat,state:projected.state,events:projected.events,isDeveloper:actorOwner(userId),...(metadata.recorded?{recordingEnabled:true}:{}),spectatorCount:spectatorCount(row)};
  }
  function privateSeats(row:Row,userId:number):Set<number> {
    return new Set(seats(row).filter(s=>s.userId===userId || (!!row.solo && row.created_by===userId && s.bot)).map(s=>s.seat));
  }
  function append(row: TableRow, action: RemoteAction | RemoteSystemAction, at: number, userId: number | null = null, actorSeat: number | null = null, activity = true, effects?: RemoteReductionContext, messages?: EventMessage[]) {
    const id = "idempotencyKey" in action ? action.idempotencyKey : `sys:${randomUUID()}`;
    const storedEffects=writeRemoteEffects(db,effects);
    db.prepare("insert into remote_events(table_id,seq,idempotency_key,actor_seat,user_id,action_json,created_at,effects_json,messages_json,facts_hash) values(?,?,?,?,?,?,?,?,?,?)")
      .run(row.id, row.last_seq + 1, id, actorSeat, userId, JSON.stringify(action), at, storedEffects.json, messages?.length ? JSON.stringify(messages) : null, storedEffects.factsHash);
    db.prepare(`update remote_tables set last_seq=last_seq+1${activity ? ",last_event_at=?,idle_warning_at=null" : ""} where id=?`)
      .run(...(activity ? [at, row.id] : [row.id]));
  }
  function assertTournamentSeat(row: TableRow, userId: number, requestedSeat?: number): void {
    if (!row.tournament_match_id) return;
    const slot = db.prepare(`select tm.tournament_id,tm.player_one_id,tm.player_two_id,t.status,
      tm.status as match_status,trm.status as remote_status,trm.table_id,
      p1.user_id as user_one_id,p2.user_id as user_two_id from tournament_matches tm
      join tournaments t on t.id=tm.tournament_id join players p1 on p1.id=tm.player_one_id
      left join tournament_remote_matches trm on trm.tournament_match_id=tm.id
      join players p2 on p2.id=tm.player_two_id where tm.id=? and t.guild_id=?`)
      .get(row.tournament_match_id, row.guild_id) as { tournament_id: number; player_one_id: number; player_two_id: number; status: string;
        match_status: string; remote_status: string | null; table_id: number | null; user_one_id: number; user_two_id: number } | undefined;
    remoteAssert(slot && (userId === slot.user_one_id || userId === slot.user_two_id), "Only the paired players can take a seat", 403, "REMOTE_MATCH_PLAYER_REQUIRED");
    assertRemoteTournamentUser(userId);
    assertRemoteTournamentEntrants(db, slot.tournament_id, [slot.player_one_id, slot.player_two_id]);
    remoteAssert(slot.status === "active", "Tournament is not active", 409, "TOURNAMENT_NOT_ACTIVE");
    remoteAssert(slot.match_status === "open" && slot.remote_status === "playing" && slot.table_id === row.id,
      "Tournament match is unavailable", 409, "TOURNAMENT_MATCH_UNAVAILABLE");
    remoteAssert(requestedSeat === undefined || requestedSeat === (userId === row.created_by ? 0 : 1), "Seat is unavailable", 409, "SEAT_UNAVAILABLE");
  }
  /** One rule for "closed for inactivity", shared by the sweep and every request: a table that started less than the close time ago is never idle, and a started practice table never is. */
  const idleExpired = (row: { seat_count: SeatCount; status: RemoteStatus; last_event_at: number; started_at: number | null }, now: number) =>
    !remoteHasNoIdleLimit({ seatCount: row.seat_count, status: row.status }) &&
    now - row.last_event_at >= REMOTE_IDLE_CLOSE_MS && !(row.started_at !== null && now - row.started_at < REMOTE_IDLE_CLOSE_MS);
  function closeIdle(row: TableRow, now: number) {
    append(row, { type: "table.ended", reason: "idle" }, now, null, null, false);
    db.prepare("update remote_tables set status='ended',ended_at=?,end_reason='idle' where id=?").run(now, row.id);
    if (row.started_at !== null && row.created_by !== null) {
      recordProductEvent(db, "remote_duel_finished", row.created_by, {
        source: row.source === "discord_activity" || row.discord_instance_id ? "discord_activity" : "web",
        solo: row.solo === 1, seatCount: row.seat_count, detection: row.detection_default, endedBy: "idle",
        durationSeconds: Math.max(0, Math.round((now - row.started_at) / 1000)),
      });
    }
    captureRemoteTournamentEvidence(db, row.id, now);
  }
  function assertOpen(row: Row, now: number) {
    remoteAssert(row.status !== "ended", "Remote table has ended", 409, "TABLE_ENDED");
    remoteAssert(!idleExpired(row, now), "Remote table expired from inactivity", 409, "TABLE_IDLE");
  }
  function saveMatchState(row: Row, state: RemoteState, at: number, left = false): void {
    const matchDone = state.match.phase === "done";
    db.prepare("update remote_tables set state_json=?,status=?,ended_at=?,end_reason=? where id=?")
      .run(writeRemoteState(db,row.id,state), matchDone ? "ended" : "active", matchDone ? at : null, matchDone ? left ? "forfeit" : "game" : null, row.id);
    if (matchDone && row.status !== "ended" && row.started_at !== null && row.created_by !== null) {
      recordProductEvent(db, "remote_duel_finished", row.created_by, {
        source: row.source === "discord_activity" || row.discord_instance_id ? "discord_activity" : "web",
        solo: row.solo === 1, seatCount: row.seat_count, detection: row.detection_default, endedBy: left ? "forfeit" : "game",
        durationSeconds: Math.max(0, Math.round((at - row.started_at) / 1000)),
      });
    }
    if (!matchDone) db.prepare("delete from remote_rematches where table_id=? and new_slug is null").run(row.id);
    if (matchDone && row.tournament_match_id && state.match.winnerSeat != null) createTournamentRemoteResultService(db).propose(row.id,state,at,left);
    else if (matchDone) captureRemoteTournamentEvidence(db, row.id, at);
    else if (row.status === "ended") db.prepare("delete from tournament_remote_evidence where table_id=?").run(row.id);
  }

  function writeSideTimeout(row: Row, before: RemoteState, at: number): RemoteState {
    const action: RemoteAction = { type: "side.timeout", actorSeat: 0, idempotencyKey: `sys:${randomUUID()}`, at };
    const { matchFlowVersion, matchTimerEdits, matchTimerPause } = REMOTE_REDUCTION_VERSIONS;
    const effects: RemoteReductionContext = { matchFlowVersion, matchTimerEdits, matchTimerPause };
    const state = getRemoteGame(row.game_id).reduce(before, action, effects);
    append(row, action, at, null, null, at >= row.last_event_at, effects);
    db.prepare("update remote_tables set state_json=? where id=?").run(writeRemoteState(db,row.id,state), row.id);
    return state;
  }

  /** Called under the same write lock as player actions. At equal deadlines the match clock takes priority. */
  function settleMatchTime(row: Row, before: RemoteState, now: number, restoredAt?: number): RemoteState {
    const clock = before.match.clock;
    const deadline = remoteMatchDeadline(clock);
    // The match timer is paused between games, so time can only run out while a game is played.
    if (before.match.phase !== "duel" || deadline === undefined || deadline > now || clock?.called) return before;
    const calledAt = Math.max(deadline, restoredAt ?? deadline);
    const call: RemoteTimeEvent = { type: "time.called", turn: before.turn, seat: before.turnSeat };
    append(row, call, calledAt, null, null, false);
    const state = applyRemoteTimeEvent(before, call, calledAt);
    db.prepare("update remote_tables set state_json=? where id=?").run(writeRemoteState(db,row.id,state), row.id);
    return state;
  }

  function dueMatchTimes(now: number, seatedUserId?: number): { slug: string; guild_id: string }[] {
    return db.prepare(`select slug,guild_id from remote_tables t where status='active' and started_at <= ?
      ${seatedUserId === undefined ? "" : "and exists(select 1 from remote_seats s where s.table_id=t.id and s.user_id=?)"}
      and json_extract(state_json,'$.match.clock.minutes') > 0
      and json_extract(state_json,'$.match.clock.offAt') is null
      and json_extract(state_json,'$.match.clock.called') is null
      and coalesce(json_extract(state_json,'$.match.phase'),'duel')='duel'
      and json_extract(state_json,'$.match.clock.startedAt') + json_extract(state_json,'$.match.clock.minutes') * 60000 <= ?`)
      .all(now - REMOTE_MATCH_MINUTES[1] * 60_000, ...(seatedUserId === undefined ? [] : [seatedUserId]), now) as { slug: string; guild_id: string }[];
  }

  function settleDueMatchTimes(candidates: ReturnType<typeof dueMatchTimes>, now: number): RemoteTable[] {
    const changed: RemoteTable[] = [];
    for (const candidate of candidates) {
      const row = load(candidate.slug, candidate.guild_id);
      if (row.status !== "active" || idleExpired(row, now)) continue;
      const before = readState(row);
      if (settleMatchTime(row, before, now) !== before) changed.push(table(loadTable(row.slug, row.guild_id)));
    }
    return changed;
  }
  function name(value: string) { remoteAssert(typeof value === "string" && value.trim().length > 0 && value.length <= 100, "Invalid display name"); return value.trim(); }
  /**
   * The next table of a finished match: same players and seats, format, settings, host and deck choices. Returns its slug.
   * A rematch starts at once when every deck passes. `toLobby` leaves it in its lobby with nobody ready.
   */
  function openRematchTable(old: Row, all: RemoteSeat[], now: number, toLobby = false): string {
    const game = getRemoteGame(old.game_id);
    const before = readState(old);
    const chosenFormat = format(old);
    const host = all.find(s => s.userId === old.created_by) ?? all[0]!;
    const initial = applyRemoteFormat(game.initialState({ tournament: false, seatCount: old.seat_count, bestOf: old.best_of ?? 1 }), chosenFormat);
    initial.showCardsSetFromDeck = !!old.show_cards_set_from_deck;
    initial.revealedHand = old.revealed_hand ?? "until-played";
    initial.firstPlayer = old.first_player ?? "dice";
    const matchTimeMinutes = remoteConfiguredMatchMinutes(before.match.clock) ?? 0;
    initial.match.clock = { minutes: matchTimeMinutes, tie: "draw" };
    const slug = generateWebSlug();
    db.prepare("insert into remote_tables(slug,guild_id,game_id,seat_count,status,created_by,state_json,created_at,last_event_at,solo,format_json,show_cards_set_from_deck,visibility,tournament_match_id) values(?,?,?,?,'lobby',?,?,?,?,0,?,?,?,null)")
      .run(slug, old.guild_id, old.game_id, old.seat_count, host.userId, JSON.stringify(initial), now, now, JSON.stringify(chosenFormat), Number(initial.showCardsSetFromDeck), old.visibility);
    // A DuelCam voice-channel table hands its channel to the rematch, unless the channel already started another live table.
    db.prepare(`update remote_tables set (discord_instance_id,discord_channel_id,discord_guild_id)=(select discord_instance_id,discord_channel_id,discord_guild_id from remote_tables where id=@old)
      where slug=@slug and (select discord_instance_id from remote_tables where id=@old) is not null
      and not exists(select 1 from remote_tables t where t.discord_instance_id=(select discord_instance_id from remote_tables where id=@old) and t.status!='ended')`).run({ old: old.id, slug });
    const created = load(slug, old.guild_id);
    for (const s of all) db.prepare("insert into remote_seats(table_id,seat,user_id,display_name) values(?,?,?,?)").run(created.id, s.seat, s.userId, s.displayName);
    append(created, { type: "table.created", gameId: old.game_id, seatCount: old.seat_count, tournament: false, bestOf: initial.match.bestOf, solo: false, format: chosenFormat, showCardsSetFromDeck: initial.showCardsSetFromDeck, revealedHand: initial.revealedHand, firstPlayer: initial.firstPlayer, matchTimeMinutes }, now, host.userId, host.seat);
    for (const s of all) append(load(slug, old.guild_id), { type: "seat.joined", seat: s.seat, userId: s.userId }, now, s.userId, s.seat);
    // Deck choices carry over, checked again against the format. A seat with a deck that fails waits in the lobby.
    const state = readState(load(slug, old.guild_id));
    let allReady = true;
    for (const s of all) {
      const kept = before.deckChecks.registrations[s.seat];
      if (kept) state.deckChecks.registrations[s.seat] = { ...structuredClone(kept), validation: deckRules.inspect(chosenFormat, kept.deck) };
    }
    const target = load(slug, old.guild_id);
    db.prepare("update remote_tables set state_json=? where id=?").run(writeRemoteState(db, target.id, state), target.id);
    syncDecks(target, state);
    for (const s of all) {
      const registration = state.deckChecks.registrations[s.seat] ?? null;
      if (registration) append(load(slug, old.guild_id), { type: "seat.deck", seat: s.seat, registration }, now, s.userId, s.seat);
      if (toLobby || registration?.validation.issues.length) { allReady = false; continue; }
      db.prepare("update remote_seats set ready=1 where table_id=? and seat=?").run(target.id, s.seat);
      append(load(slug, old.guild_id), { type: "seat.ready", seat: s.seat, ready: true }, now, s.userId, s.seat);
    }
    // Everyone ready: skip the lobby. The same start as a normal table, so the opening roll and the start event are the usual ones.
    // A seat that a player left stays open in the lobby until someone takes it.
    if (allReady && all.length === old.seat_count) api.start(slug, old.guild_id, host.userId!, now);
    return slug;
  }
  /**
   * The players of a finished casual match who go to the next table (a rematch or the lobby). A player who quit a 3/4-player match
   * does not: their seat is free there. In a 1v1 a quit ends the match, so both players stay. A deleted account has no user.
   */
  function rematchSeats(row: Row): RemoteSeat[] {
    remoteAssert(row.status === "ended" && (row.end_reason === "game" || row.end_reason === "forfeit"), "A rematch can only be asked for after a finished match", 409, "REMATCH_UNAVAILABLE");
    remoteAssert(!row.solo && !row.tournament_match_id, "This table has no rematch", 409, "REMATCH_UNAVAILABLE");
    const all = seats(row);
    remoteAssert(all.length === row.seat_count && all.every(s => !s.bot), "Every seat needs a player for a rematch", 409, "REMATCH_UNAVAILABLE");
    const state = readState(row);
    return all.filter(s => s.userId !== null && (row.seat_count === 2 || !state.seats[s.seat]?.accountDeleted));
  }
  /** The calling player of an ended table, who must be one of those who go on. */
  function nextTableViewer(row: Row, userId: number, stayers: RemoteSeat[]): RemoteSeat {
    const viewer = member(row, userId);
    remoteAssert(stayers.some(s => s.seat === viewer.seat), "You left this match", 403, "LEFT_MATCH");
    return viewer;
  }
  /** A DuelCam voice-channel table (bound to a Discord Activity instance). */
  const voiceTable = (row: Pick<TableRow, "discord_instance_id">) => row.discord_instance_id != null;
  /**
   * A verified member of the table's voice-channel Activity who checked in recently: they may watch a private voice-channel table (see remote_instance_members).
   * Only a voice-channel table: a member row from `seenFromActivity` on another table gives no spectator access.
   */
  const instanceMember = (row: Pick<TableRow, "id" | "discord_instance_id">, userId: number, now = Date.now()) =>
    voiceTable(row) && !!db.prepare("select 1 from remote_instance_members where table_id=? and user_id=? and last_seen_at>?").get(row.id, userId, now - REMOTE_SPECTATOR_SLOT_MS);
  /**
   * When each seated player of a voice-channel lobby was last seen here: their lobby poll or their Activity check-in. In the
   * memory of this process, so after a restart or an outage nobody is absent before they had the full time again: a seat
   * that was not seen yet starts its clock at the first look.
   */
  const presence = presenceOf(db);
  /**
   * The one cleanup of absent seats, for the lobby poll and the Activity check-in. In a voice-channel lobby, a seated person
   * who was silent for REMOTE_SPECTATOR_SLOT_MS (Discord closed, the red leave button, a lost connection) loses the seat as
   * if they left: the host passes on, the last one ends the table. A check-in that is stored and recent also keeps the seat.
   * `callerId`: who is here now. Returns the users who lost their seat. Call inside a transaction.
   */
  function sweepAbsentSeats(row: Row, callerId: number, now: number): number[] {
    if (!voiceTable(row) || row.status !== "lobby" || idleExpired(row, now)) { presence.delete(row.slug); return []; }
    const seated = seats(row).flatMap(s => s.bot || s.userId === null ? [] : [s.userId]);
    const seen = presence.get(row.slug) ?? new Map<number, number>();
    presence.set(row.slug, seen);
    for (const id of seen.keys()) if (!seated.includes(id)) seen.delete(id);
    if (seated.includes(callerId)) seen.set(callerId, now);
    const freed: number[] = [];
    for (const userId of seated) {
      const at = seen.get(userId);
      if (at === undefined) { seen.set(userId, now); continue; }
      if (userId === callerId || now - at < REMOTE_SPECTATOR_SLOT_MS || instanceMember(row, userId, now)) continue;
      const current = load(row.slug, row.guild_id);
      if (current.status !== "lobby") break;
      const seat = seats(current).find(item => item.userId === userId);
      if (seat) { vacateLobbySeat(current, seat, now, true); seen.delete(userId); freed.push(userId); }
    }
    return freed;
  }
  /**
   * A seated player leaves a lobby. The host closes the table for everyone; a guest frees the seat. A DuelCam voice-channel
   * table belongs to the channel, not to its host: when the host leaves and another person sits there, that person becomes the
   * host and the lobby stays (`handover`: an Activity leave or a lost Activity seat; a website Close table still closes it).
   * It ends only when nobody else sits there.
   */
  function vacateLobbySeat(row: Row, s: RemoteSeat, now: number, handover: boolean) {
    const userId = s.userId!;
    presence.get(row.slug)?.delete(userId);
    const heir = handover && voiceTable(row) && row.created_by === userId ? seats(row).find(other => !other.bot && other.userId !== null && other.userId !== userId) : undefined;
    if (heir) db.prepare("update remote_tables set created_by=? where id=?").run(heir.userId, row.id);
    if (row.created_by === userId && !heir) {
      append(row, { type: "table.ended", reason: "creator-left" }, now, userId, s.seat);
      db.prepare("update remote_tables set status='ended',ended_at=?,end_reason='creator-left' where id=?").run(now, row.id);
      captureRemoteTournamentEvidence(db, row.id, now);
    } else {
      db.prepare("delete from remote_seats where table_id=? and user_id=?").run(row.id, userId);
      const state = readState(row); delete state.deckChecks.registrations[s.seat];
      db.prepare("update remote_tables set state_json=? where id=?").run(writeRemoteState(db,row.id,state), row.id);
      append(row, { type: "seat.left", seat: s.seat, userId }, now, userId, s.seat);
    }
  }
  const api = {
    /** Explicit retention cap, or only abandoned lobbies: at most `limit` rooms per transaction.
     * Started tables and their replay/Undo facts are kept by default by the hourly caller. */
    purgeEnded(before: number, limit = 100, now = Date.now(), unstartedOnly = false): number {
      remoteAssert(Number.isSafeInteger(before) && Number.isSafeInteger(limit) && limit > 0 && limit <= 100, "Invalid retention boundary");
      return transaction(() => {
        const rooms = db.prepare(`select id,slug from remote_tables${unstartedOnly ? " indexed by remote_tables_unstarted_retention" : ""} where status='ended' and ended_at<?${unstartedOnly ? " and started_at is null" : ""} order by ended_at limit ?`)
          .all(before,limit) as {id: number; slug: string}[];
        for (const room of rooms) captureRemoteTournamentEvidence(db, room.id, now);
        return deleteRemoteRooms(db, rooms);
      });
    },
    pruneSessions(now = Date.now()): void { transaction(() => pruneRemoteSessions(db, now)); },
    create(input: { tournamentMatchId?: number; detectionDefault?: RemoteDetectionDefault; source?: "web" | "discord_activity"; guildId: string; userId: number; displayName: string; gameId: string; seatCount: SeatCount; bestOf?: RemoteBestOf; solo?: boolean; format?: unknown; rules?: unknown; maxLiveRooms?: number; showCardsSetFromDeck?: boolean; revealedHand?: RemoteRevealedHand; firstPlayer?: RemoteFirstPlayerMode; visibility?: RemoteVisibility; matchTimeMinutes?: unknown;
      /** Ends the host's own empty lobbies in the same transaction, as a new online table does. Called with the slugs it ended, after the create committed. */
      replaceEmptyLobbies?: (slugs: string[]) => void }, now = Date.now()): RemoteRoom {
      const replaced: string[] = [];
      const created = transaction(() => {
        const game = getRemoteGame(input.gameId);
        remoteAssert(input.visibility === undefined || input.visibility === "public" || input.visibility === "private", "Invalid visibility");
        // Same rule as the online tables (replaceWaitingHostedTables in duels.ts): a host has one empty waiting room, so a setup that was left behind never stacks up.
        // A lobby with another player, a started table and a tournament table are kept. Done before the live count, so the ended room frees its place.
        if (input.replaceEmptyLobbies && input.tournamentMatchId == null) {
          const lobbies = db.prepare(`select ${tableColumns} from remote_tables t where t.guild_id=? and t.created_by=? and t.status='lobby' and t.started_at is null and t.tournament_match_id is null`)
            .all(input.guildId, input.userId) as TableRow[];
          for (const lobby of lobbies) {
            if (seats(lobby).some(s => !s.bot && s.userId !== input.userId)) continue;
            append(lobby, { type: "table.ended", reason: "creator-left" }, now, input.userId, 0);
            db.prepare("update remote_tables set status='ended',ended_at=?,end_reason='creator-left' where id=?").run(now, lobby.id);
            captureRemoteTournamentEvidence(db, lobby.id, now);
            replaced.push(lobby.slug);
          }
        }
        // In this transaction, so two creates at the same moment cannot both take the last place. A room past the idle close waits only for the sweep, so it does not count.
        if (!input.solo && input.maxLiveRooms !== undefined) {
          const live = db.prepare("select count(*) as n from remote_tables where solo=0 and status!='ended' and last_event_at>?").get(now - REMOTE_IDLE_CLOSE_MS) as { n: number };
          remoteAssert(live.n < input.maxLiveRooms, "Remote tables are full right now. Try again soon.", 409, "REMOTE_TABLES_FULL");
        }
        remoteAssert(game.seatsAllowed.includes(input.seatCount) && input.guildId, "Invalid table settings");
        remoteAssert(input.solo === undefined || typeof input.solo === "boolean", "Invalid solo setting");
        // One seat is the solo practice table: no opponent, no dice, no clock and one endless game.
        const practice = input.seatCount === 1;
        remoteAssert(!practice || input.solo === true && input.tournamentMatchId == null, "Only a solo practice table has one seat");
        remoteAssert(input.revealedHand === undefined || input.revealedHand === 'until-played' || input.revealedHand === 'one-turn', 'Invalid revealed hand setting');
        remoteAssert(input.firstPlayer === undefined || input.firstPlayer === "dice" || input.firstPlayer === "own", "Invalid first player setting");
        remoteAssert(input.showCardsSetFromDeck === undefined || typeof input.showCardsSetFromDeck === "boolean", "Invalid Deck publicity setting");
        const displayName = name(input.displayName);
        remoteAssert(db.prepare("select 1 from users where id=?").get(input.userId), "User not found", 404);
        const slug = generateWebSlug();
        assertFormatOpen(input.format);
        const chosenFormat = normalizeRemoteFormat(input.format, input.rules,input.seatCount);
        const initial = applyRemoteFormat(game.initialState({ tournament: input.tournamentMatchId != null, seatCount: input.seatCount, bestOf: practice ? 1 : input.bestOf ?? (input.solo ? 1 : input.seatCount === 2 ? 3 : 1) }), chosenFormat);
        const matchTime = remoteMatchMinutesSchema.optional().safeParse(input.matchTimeMinutes);
        remoteAssert(matchTime.success, "Invalid match time");
        const matchTimeMinutes = practice ? undefined : matchTime.data ?? DEFAULT_REMOTE_MATCH_MINUTES;
        if (matchTimeMinutes !== undefined) initial.match.clock = { minutes: matchTimeMinutes, tie: "draw" };
        initial.showCardsSetFromDeck = input.showCardsSetFromDeck ?? true;
        initial.revealedHand = input.revealedHand ?? "until-played";
        initial.firstPlayer = input.firstPlayer ?? "dice";
        db.prepare("insert into remote_tables(slug,guild_id,game_id,seat_count,status,created_by,state_json,created_at,last_event_at,solo,format_json,show_cards_set_from_deck,visibility,tournament_match_id,detection_default,source,practice) values(?,?,?,?,'lobby',?,?,?,?,?,?,?,?,?,?,?,?)")
          // The default is private (REMOTE_DEFAULT_VISIBILITY). A solo test table is always private, as a test duel is.
          .run(slug, input.guildId, input.gameId, practice ? 2 : input.seatCount, input.userId, JSON.stringify(initial), now, now, Number(input.solo ?? false), JSON.stringify(chosenFormat), Number(initial.showCardsSetFromDeck), input.solo ? "private" : input.visibility ?? REMOTE_DEFAULT_VISIBILITY, input.tournamentMatchId ?? null, input.detectionDefault ?? REMOTE_DETECTION_DEFAULT, input.source ?? "web", Number(practice));
        const row = load(slug, input.guildId);
        db.prepare("insert into remote_seats(table_id,seat,user_id,display_name) values(?,0,?,?)").run(row.id, input.userId, displayName);
        append(row, { type: "table.created", gameId: input.gameId, seatCount: input.seatCount, tournament: input.tournamentMatchId != null, bestOf: initial.match.bestOf, solo: input.solo ?? false, format: chosenFormat, showCardsSetFromDeck: initial.showCardsSetFromDeck, revealedHand: initial.revealedHand, firstPlayer: initial.firstPlayer, ...(matchTimeMinutes !== undefined ? { matchTimeMinutes } : {}) }, now, input.userId, 0);
        append(load(slug, input.guildId), { type: "seat.joined", seat: 0, userId: input.userId }, now, input.userId, 0);
        if (input.solo) for (let seat = 1; seat < input.seatCount; seat++) {
          db.prepare("insert into remote_bot_seats(table_id,seat,display_name) values(?,?,?)").run(row.id, seat, `Test Bot ${seat}`);
          append(load(slug, input.guildId), { type: "seat.joined", seat, userId: null, bot: true }, now, input.userId, 0);
        }
        return room(load(slug, input.guildId), input.userId);
      });
      if (replaced.length) input.replaceEmptyLobbies?.(replaced);
      return created;
    },
    configure(slug: string, guildId: string, userId: number, input: { format?: unknown; bestOf?: RemoteBestOf; rules?: unknown; showCardsSetFromDeck?: boolean; revealedHand?: RemoteRevealedHand; firstPlayer?: RemoteFirstPlayerMode; matchTimeMinutes?: unknown }, now = Date.now()): RemoteRoom {
      return transaction(() => {
        const row = load(slug, guildId); const viewer = member(row, userId); assertOpen(row, now);
        remoteAssert(!row.tournament_match_id, "Tournament table rules are locked", 409, "TOURNAMENT_RULES_LOCKED");
        remoteAssert(row.created_by === userId, "Only the host can choose rules", 403);
        remoteAssert(row.status === "lobby", "Rules can only change in the lobby", 409);
        remoteAssert(input.revealedHand === undefined || input.revealedHand === 'until-played' || input.revealedHand === 'one-turn', 'Invalid revealed hand setting');
        remoteAssert(input.firstPlayer === undefined || input.firstPlayer === "dice" || input.firstPlayer === "own", "Invalid first player setting");
        remoteAssert(input.showCardsSetFromDeck === undefined || typeof input.showCardsSetFromDeck === "boolean", "Invalid Deck publicity setting");
        assertFormatOpen(input.format, format(row).id);
        const chosenFormat = input.format === undefined && input.rules === undefined ? format(row) : normalizeRemoteFormat(input.format ?? format(row).id, input.rules,row.seat_count);
        const state = applyRemoteFormat(readState(row), chosenFormat);
        const matchTime = remoteMatchMinutesSchema.optional().safeParse(input.matchTimeMinutes);
        remoteAssert(matchTime.success, "Invalid match time");
        const practice = row.seat_count === 1;
        const minutes = practice ? undefined : matchTime.data ?? remoteConfiguredMatchMinutes(state.match.clock);
        if (input.bestOf !== undefined && !practice) state.match = initialRemoteMatch(row.seat_count, input.bestOf);
        if (minutes !== undefined) state.match.clock = { minutes, tie: "draw" };
        state.showCardsSetFromDeck = input.showCardsSetFromDeck ?? !!row.show_cards_set_from_deck;
        state.revealedHand = input.revealedHand ?? state.revealedHand ?? "until-played";
        state.firstPlayer = input.firstPlayer ?? state.firstPlayer ?? "dice";
        for (const registration of Object.values(state.deckChecks.registrations))
          if (registration) registration.validation = deckRules.inspect(chosenFormat, registration.deck);
        db.prepare("update remote_tables set format_json=?,state_json=?,show_cards_set_from_deck=? where id=?").run(JSON.stringify(chosenFormat), writeRemoteState(db,row.id,state), Number(state.showCardsSetFromDeck), row.id);
        db.prepare("update remote_seats set ready=0 where table_id=?").run(row.id);
        syncDecks(row, state);
        append(row, { type: "table.configured", format: chosenFormat, bestOf: state.match.bestOf, registrations: state.deckChecks.registrations, showCardsSetFromDeck: state.showCardsSetFromDeck, revealedHand: state.revealedHand, firstPlayer: state.firstPlayer, matchTimeMinutes: minutes }, now, userId, viewer.seat);
        return room(load(slug, guildId), userId);
      });
    },
    selectDeck(slug: string, guildId: string, userId: number, input: { savedDeckId: number | null; seat?: number }, now = Date.now()): RemoteRoom {
      return transaction(() => {
        const row = load(slug, guildId); const viewer = member(row, userId); assertOpen(row, now);
        remoteAssert(row.status === "lobby", "Choose saved decks in the lobby", 409);
        const target = seats(row).find(s => s.seat === (input.seat ?? viewer.seat));
        remoteAssert(target && (target.userId === userId || (row.solo && row.created_by === userId && target.bot)), "Only the seat owner can select its deck", 403);
        remoteAssert(input.savedDeckId === null || (Number.isSafeInteger(input.savedDeckId) && input.savedDeckId > 0), "Invalid saved deck");
        let registration: RemoteDeckRegistration | null = null;
        if (input.savedDeckId !== null) {
          remoteAssert(db.prepare("select 1 from saved_decks where id=? and guild_id=? and owner_user_id=?").get(input.savedDeckId, guildId, userId), "Saved deck not found", 404);
          const saved = createSavedDeckService(db).get(input.savedDeckId, guildId, userId);
          registration = { savedDeckId: saved.id, name: saved.name, deck: structuredClone(saved.deck), validation: deckRules.inspect(format(row), saved.deck) };
        }
        const state = readState(row); state.deckChecks.registrations[target.seat] = registration; state.undo = null; delete state.undoHistory;
        db.prepare("update remote_tables set state_json=? where id=?").run(writeRemoteState(db,row.id,state), row.id);
        if (!target.bot) db.prepare("update remote_seats set ready=0 where table_id=? and seat=?").run(row.id, target.seat);
        syncDecks(row, state);
        append(row, { type: "seat.deck", seat: target.seat, registration }, now, userId, viewer.seat);
        return room(load(slug, guildId), userId);
      });
    },
    tournamentTable(slug: string, guildId: string, userId: number): RemoteTable {
      return db.transaction(() => {
        const row = loadTable(slug, guildId);
        assertTournamentSeat(row, userId);
        remoteAssert(row.tournament_match_id, "Not a tournament table", 404, "REMOTE_NOT_FOUND");
        return projectRemoteTable(table(row));
      })();
    },
    get(slug: string, guildId: string, userId: number, afterSeq?: number): RemoteRoom {
      return db.transaction(() => room(load(slug, guildId), userId, afterSeq))();
    },
    searchCandidates(slug: string, guildId: string, userId: number, seat: number, recentCardId: number) {
      // Keep the row and its referenced values in one SQLite read snapshot while
      // another process may trim history or apply the retention boundary.
      return db.transaction(() => {
        const row = load(slug, guildId); member(row, userId);
        remoteAssert(privateSeats(row, userId).has(seat), 'Only the seat owner can query its deck', 403);
        remoteAssert(Number.isSafeInteger(recentCardId) && recentCardId > 0 && recentCardId <= 0xffffffff, 'Invalid source card');
        return deckRules.search(readState(row), seat, recentCardId);
      })();
    },
    /**
     * A reader that cannot see a seat's private decklist asks which of its candidate cards (best first) belongs at that seat.
     * Each read gets at most ONE id back: the best candidate that is in the seat's decklist, already public at the table or a token,
     * else the best one in another seated player's decklist (a card that changed control). Nothing else about any list leaves here.
     * `open` is true when the seat has no decklist, so the reader keeps its own answer.
     */
    checkDecklistReads(slug: string, guildId: string, userId: number, seat: number, reads: { cardId: number; score: number }[][]): { open: boolean; results: { cardId?: number }[] } {
      return db.transaction(() => {
        const row = load(slug, guildId); member(row, userId);
        const all = seats(row), target = all.find(s => s.seat === seat);
        remoteAssert(target, "Invalid seat");
        const decks = (list: RemoteSeat[]) => list.flatMap(s => s.deck?.deck ? [s.deck.deck] : []);
        const own = target.deck?.deck;
        if (!own) return { open: true, results: reads.map(() => ({})) };
        const others = decks(all.filter(s => s.seat !== seat));
        const codesOf = (deck: typeof own) => [...deck.main, ...deck.extra, ...deck.side, ...(deck.deckMaster ? [deck.deckMaster] : [])];
        const state = readState(row);
        const candidates = [...new Set(reads.flatMap(read => read.map(c => c.cardId)))];
        const facts = deckRules.facts(format(row), [...new Set([...candidates, ...codesOf(own), ...others.flatMap(codesOf)])]);
        const isIn = (deck: typeof own, code: number) => facts[code] ? isInRemoteDeck(deck, facts[code], facts) : codesOf(deck).includes(code);
        const seen = new Set(state.seats.flatMap(s => s.twin.filter(c => c.zone !== "hand" && remotePublicCard(c)).flatMap(c => (c.cardId ?? c.passcode) ? [(c.cardId ?? c.passcode)!] : [])));
        const TOKEN_TYPE = 0x4000, tokens = deckRules.tokenIds(candidates);
        const results = reads.map(read => {
          const ranked = [...read].sort((a, b) => b.score - a.score);
          const hit = ranked.find(c => seen.has(c.cardId) || tokens.has(c.cardId) || ((facts[c.cardId]?.type ?? 0) & TOKEN_TYPE) !== 0 || isIn(own, c.cardId))
            ?? ranked.find(c => others.some(deck => isIn(deck, c.cardId)));
          return hit ? { cardId: hit.cardId } : {};
        });
        return { open: false, results };
      })();
    },
    /**
     * Opens the table for a person with no seat, and keeps their slot while they poll. A seated person gets their normal room.
     * It writes only remote_spectators: no event, no seat change, no idle clock, so a spectator never holds a table open.
     */
    spectate(slug: string, guildId: string, userId: number, now = Date.now(), options: { admin?: boolean; tab?: string } = {}): RemoteRoom {
      return transaction(() => {
        let row = load(slug, guildId);
        if (seats(row).some(s => s.userId === userId)) return room(row, userId);
        // The override needs both the caller's request and the owner list; the route checks the list too.
        assertWatchable(row, options.admin === true && actorOwner(userId), instanceMember(row, userId, now));
        if (row.status !== "ended" && now - row.last_event_at < REMOTE_IDLE_CLOSE_MS) {
          db.prepare("delete from remote_spectators where table_id=? and last_seen_at<=?").run(row.id, now - REMOTE_SPECTATOR_SLOT_MS);
          db.prepare("delete from remote_spectator_tabs where table_id=? and last_seen_at<=?").run(row.id, now - REMOTE_SPECTATOR_SLOT_MS);
          if (settleAdminWatch(row, now)) row = load(slug, guildId);
          const holding = db.prepare("select 1 from remote_spectators where table_id=? and user_id=?").get(row.id, userId);
          remoteAssert(holding || spectatorCount(row, now) < REMOTE_SPECTATOR_CAP, `This table has reached its limit of ${REMOTE_SPECTATOR_CAP} spectators. Try again soon.`, 409, "SPECTATORS_FULL");
          db.prepare("insert into remote_spectators(table_id,user_id,last_seen_at) values(?,?,?) on conflict(table_id,user_id) do update set last_seen_at=excluded.last_seen_at").run(row.id, userId, now);
          if (options.tab) db.prepare("insert into remote_spectator_tabs(table_id,user_id,tab_id,last_seen_at) values(?,?,?,?) on conflict(table_id,user_id,tab_id) do update set last_seen_at=excluded.last_seen_at").run(row.id, userId, options.tab, now);
          if (actorOwner(userId)) {
            // One public line per admin watch (not per poll, not per reload within the grace). It keeps the idle clock, so an admin never holds a table open.
            const open = db.prepare("update remote_admin_watch set ending_at=null where table_id=? and user_id=?").run(row.id, userId).changes;
            if (!open) { db.prepare("insert into remote_admin_watch(table_id,user_id,ending_at) values(?,?,null)").run(row.id, userId); append(row, adminWatchAction(userId, true), now, userId, null, false); row = load(slug, guildId); }
          }
        }
        const view = spectatorView(row);
        return { ...view.table, state: view.state, events: view.events, mySeat: -1, spectator: true, isDeveloper: false, spectatorCount: spectatorCount(row, now) };
      });
    },
    /** With `tab`, only that tab leaves; the slot ends when the person has no other open tab here. Without it, all their tabs leave. */
    stopSpectating(slug: string, guildId: string, userId: number, now = Date.now(), tab?: string): void {
      transaction(() => {
        const row = loadTable(slug, guildId);
        if (tab) {
          db.prepare("delete from remote_spectator_tabs where table_id=? and user_id=? and tab_id=?").run(row.id, userId, tab);
          if (db.prepare("select 1 from remote_spectator_tabs where table_id=? and user_id=? and last_seen_at>?").get(row.id, userId, now - REMOTE_SPECTATOR_SLOT_MS)) return;
        }
        releaseSpectator(row, userId, now);
        settleAdminWatch(row, now);
      });
    },
    /**
     * Spectate from a seat, in a lobby: the seat goes and a spectator slot comes in one transaction. A table that takes no
     * spectators, a full one, or a leave that would end the table refuses, and the person keeps the seat.
     */
    leaveToWatch(slug: string, guildId: string, userId: number, now = Date.now(), options: { handover?: boolean; tab?: string } = {}): RemoteTable {
      return transaction(() => {
        let row = load(slug, guildId); const s = member(row, userId);
        assertOpen(row, now);
        remoteAssert(row.status === "lobby", "You can spectate only before the table starts.", 409);
        remoteAssert(!row.tournament_match_id, "You cannot spectate your own tournament match.", 409);
        assertWatchable(row, false, instanceMember(row, userId, now));
        remoteAssert(spectatorCount(row, now) < REMOTE_SPECTATOR_CAP, `This table has reached its limit of ${REMOTE_SPECTATOR_CAP} spectators. You keep your seat.`, 409, "SPECTATORS_FULL");
        vacateLobbySeat(row, s, now, options.handover === true);
        row = load(slug, guildId);
        remoteAssert(row.status === "lobby", "You are the only player. You can spectate when another player joins.", 409);
        db.prepare("insert into remote_spectators(table_id,user_id,last_seen_at) values(?,?,?) on conflict(table_id,user_id) do update set last_seen_at=excluded.last_seen_at").run(row.id, userId, now);
        if (options.tab) db.prepare("insert into remote_spectator_tabs(table_id,user_id,tab_id,last_seen_at) values(?,?,?,?) on conflict(table_id,user_id,tab_id) do update set last_seen_at=excluded.last_seen_at").run(row.id, userId, options.tab, now);
        return projectRemoteTable(table(loadTable(slug, guildId)));
      });
    },
    /** Whether this person holds a live spectator slot now (the route uses it to tell the players that a watch started). */
    isSpectating(slug: string, guildId: string, userId: number, now = Date.now()): boolean {
      const row = loadTable(slug, guildId);
      return !!db.prepare("select 1 from remote_spectators where table_id=? and user_id=? and last_seen_at>?").get(row.id, userId, now - REMOTE_SPECTATOR_SLOT_MS);
    },
    /** For the video and socket routes: the seat, null for a spectator with a live slot, a refusal for anyone else. */
    connectionAccess(slug: string, guildId: string, userId: number, now = Date.now()) {
      const row = loadTable(slug, guildId);
      const rows = seats(row), seat = rows.find(s => s.userId === userId);
      if (!seat) {
        remoteAssert((row.visibility === "public" || actorOwner(userId) || instanceMember(row, userId, now)) && !row.solo && db.prepare("select 1 from remote_spectators where table_id=? and user_id=? and last_seen_at>?").get(row.id, userId, now - REMOTE_SPECTATOR_SLOT_MS), "Remote table not found", 404, "REMOTE_NOT_FOUND");
      }
      // `recorded`: some seated player is a record user, so every seated player's own camera is recorded (the recording route asks this, not only the actor's own listing).
      return { slug: row.slug, status: row.status, seatCount: row.seat_count, solo: !!row.solo, lastEventAt: row.last_event_at, lastSeq: row.last_seq, seat: seat?.seat ?? null, displayName: seat?.displayName ?? "Spectator", recorded: isRemoteTableRecorded(rows.map(s => s.userId)) };
    },
    /**
     * Who may hold LiveKit media now, for non-solo tables that are live or ended in the last 15 minutes: the seated users and the live spectator slots.
     * A private table has slots only for admins, but a player who leaves its lobby must still lose the rooms.
     */
    mediaRosters(now = Date.now(), slug?: string): { slug: string; seated: number[]; slots: number[] }[] {
      const rows = db.prepare(`select id,slug,status,visibility,discord_instance_id from remote_tables where solo=0 and (status!='ended' or ended_at>?)${slug ? " and slug=?" : ""}`)
        .all(...(slug ? [now - 15 * 60_000, slug] : [now - 15 * 60_000])) as { id: number; slug: string; status: string; visibility: string; discord_instance_id: string | null }[];
      return rows.map(row => ({
        slug: row.slug,
        seated: (db.prepare("select user_id from remote_seats where table_id=? and user_id is not null").all(row.id) as { user_id: number }[]).map(seat => seat.user_id),
        slots: row.status === "ended" ? [] : (db.prepare("select user_id from remote_spectators where table_id=? and last_seen_at>?").all(row.id, now - REMOTE_SPECTATOR_SLOT_MS) as { user_id: number }[]).map(slot => slot.user_id)
          // A private table has slots only for admins.
          .filter(user => row.visibility === "public" || isOwnerUser(user) || instanceMember(row, user, now)),
      }));
    },
    list(guildId: string, userId: number, scope: "mine" | "open" | "live" | "all" = "mine"): RemoteTable[] {
      // "open": what a person can join or watch, as in the normal duel list. A private table is reached only by its invite.
      // "all": every live table of the guild, private ones too, for an admin who watches. The owner list is checked here as well as in the route.
      if (scope === "all") remoteAssert(actorOwner(userId), "Remote table not found", 404, "REMOTE_NOT_FOUND");
      const rows = db.prepare(`select ${tableColumns} from remote_tables t where t.guild_id=? and ${scope === "open"
        ? "t.solo=0 and t.visibility='public' and t.status!='ended'"
        : scope === "all" ? "t.solo=0 and t.status!='ended'"
        : `exists(select 1 from remote_seats s where s.table_id=t.id and s.user_id=?)${scope === "live" ? " and t.status!='ended'" : ""}`} order by t.created_at desc,t.id desc limit 100`)
        .all(...(scope === "open" || scope === "all" ? [guildId] : [guildId, userId])) as TableRow[];
      return rows.map(row => projectRemoteTable(table(row)));
    },
    join(slug: string, guildId: string, userId: number, displayName: string, requestedSeat?: number, now = Date.now()): RemoteRoom {
      return transaction(() => {
        const row = load(slug, guildId); assertOpen(row, now);
        assertTournamentSeat(row, userId, requestedSeat);
        if (seats(row).some(s => s.userId === userId)) return room(row, userId);
        remoteAssert(!row.solo, "Solo tables only accept their owner", 403, "SOLO_OWNER_ONLY");
        // A private table has no invite secret: its link is the invite. So the only live slot on it is an admin's watch, and that admin takes no seat
        // while watching (stop watching first). A paired tournament player always may: assertTournamentSeat above already let only them through.
        remoteAssert(!(row.visibility === "private" && !row.tournament_match_id && !instanceMember(row, userId, now)
          && db.prepare("select 1 from remote_spectators where table_id=? and user_id=? and last_seen_at>?").get(row.id, userId, now - REMOTE_SPECTATOR_SLOT_MS)),
          "An admin who is watching a private table cannot take a seat. Stop watching first.", 403, "ADMIN_SPECTATOR_NO_SEAT");
        remoteAssert(row.status === "lobby", "Table is no longer in its lobby", 409);
        const occupied = seats(row).map(s => s.seat);
        const seat = requestedSeat ?? Array.from({ length: row.seat_count }, (_, n) => n).find(n => !occupied.includes(n));
        remoteAssert(seat !== undefined && Number.isInteger(seat) && seat >= 0 && seat < row.seat_count && !occupied.includes(seat), "Seat is unavailable", 409, "SEAT_UNAVAILABLE");
        const display = name(displayName);
        db.prepare("insert into remote_seats(table_id,seat,user_id,display_name) values(?,?,?,?)").run(row.id, seat, userId, display);
        // A new seat starts its own clock.
        presence.get(row.slug)?.delete(userId);
        releaseSpectator(row, userId, now);
        append(row, { type: "seat.joined", seat, userId }, now, userId, seat);
        return room(load(slug, guildId), userId);
      });
    },
    /** `options.handover`: the caller is a DuelCam Activity session (see vacateLobbySeat). */
    leave(slug: string, guildId: string, userId: number, now = Date.now(), options: { handover?: boolean; hostOnly?: boolean } = {}): RemoteTable {
      return transaction(() => {
        const row = load(slug, guildId); const s = member(row, userId);
        // Leaving a table that is already over is not an error: the person only wants out. An idle lobby the sweep has not closed yet closes here.
        if (row.status === "ended") return projectRemoteTable(table(loadTable(slug, guildId)));
        if (row.status === "lobby" && idleExpired(row, now)) { closeIdle(row, now); return projectRemoteTable(table(loadTable(slug, guildId))); }
        assertOpen(row, now);
        remoteAssert(row.status === "lobby", "Use player.concede to leave an active game", 409);
        remoteAssert(!options.hostOnly || row.created_by === userId, "Only the host can close the table", 403);
        vacateLobbySeat(row, s, now, options.handover === true);
        return projectRemoteTable(table(loadTable(slug, guildId)));
      });
    },
    /**
     * DuelCam presence: a verified member of the table's voice-channel Activity checks in (every Activity open and a 20 s
     * heartbeat). That person may watch the table even when it is private. The check-in also runs the lobby's cleanup of
     * absent seats (see sweepAbsentSeats). A running duel keeps every seat; `away` names who stopped checking in.
     */
    instancePresence(slug: string, guildId: string, userId: number, now = Date.now(), options: { admit?: boolean } = {}): { away: string[] } {
      return transaction(() => {
        let row = load(slug, guildId);
        remoteAssert(voiceTable(row), "Remote table not found", 404, "REMOTE_NOT_FOUND");
        // `admit: false`: a person kept out of a private table. Their open still frees absent seats, but gives them no access.
        if (options.admit !== false) db.prepare("insert into remote_instance_members(table_id,user_id,last_seen_at) values(?,?,?) on conflict(table_id,user_id) do update set last_seen_at=excluded.last_seen_at").run(row.id, userId, now);
        sweepAbsentSeats(row, userId, now);
        row = load(slug, guildId);
        if (row.status !== "active") return { away: [] };
        const gone = db.prepare(`select s.seat,s.user_id from remote_seats s join remote_instance_members m on m.table_id=s.table_id and m.user_id=s.user_id
          where s.table_id=? and m.last_seen_at<=? order by s.seat`).all(row.id, now - REMOTE_SPECTATOR_SLOT_MS) as { seat: number; user_id: number }[];
        return { away: gone.map(absent => seats(row).find(item => item.userId === absent.user_id)?.displayName ?? "A player") };
      });
    },
    /**
     * A lobby poll of a seated player or a live spectator (website or Activity): it notes that they are here and runs the
     * same cleanup, so a closed Discord frees its seat without any Discord check. Returns who lost their seat.
     */
    lobbyPolled(slug: string, guildId: string, userId: number, now = Date.now()): number[] {
      const row = load(slug, guildId);
      if (!voiceTable(row) || row.status !== "lobby") { presence.delete(slug); return []; }
      const here = seats(row).some(s => s.userId === userId)
        || !!db.prepare("select 1 from remote_spectators where table_id=? and user_id=? and last_seen_at>?").get(row.id, userId, now - REMOTE_SPECTATOR_SLOT_MS);
      if (!here) return [];
      const seen = presence.get(slug);
      // Nothing to free in most polls: note the time without a write transaction.
      if (seen && !seats(row).some(s => !s.bot && s.userId !== null && s.userId !== userId && now - (seen.get(s.userId) ?? -Infinity) >= REMOTE_SPECTATOR_SLOT_MS)) {
        if (seats(row).some(s => s.userId === userId)) seen.set(userId, now);
        return [];
      }
      return transaction(() => sweepAbsentSeats(load(slug, guildId), userId, now));
    },
    /**
     * A seated player's Activity session read this table (voice-channel, solo or code-joined). The member row lets their
     * remembered camera PC find it; `viewed_at` makes the table they look at win over the voice channel's heartbeat.
     * A row that is already the newest view and under 10 s old is not written again, so polls take no write lock.
     */
    seenFromActivity(slug: string, guildId: string, userId: number, now = Date.now()): void {
      const row = db.prepare(`select t.id from remote_tables t join remote_seats s on s.table_id=t.id
        where t.slug=? and t.guild_id=? and s.user_id=? and t.status!='ended'`).get(slug, guildId, userId) as { id: number } | undefined;
      if (!row || db.prepare(`select 1 from remote_instance_members m where m.table_id=? and m.user_id=? and m.last_seen_at>? and m.viewed_at>?
        and not exists(select 1 from remote_instance_members o where o.user_id=m.user_id and o.viewed_at>m.viewed_at)`).get(row.id, userId, now - 10_000, now - 10_000)) return;
      transaction(() => {
        db.prepare(`insert into remote_instance_members(table_id,user_id,last_seen_at,viewed_at) values(?,?,?,?)
          on conflict(table_id,user_id) do update set last_seen_at=excluded.last_seen_at,viewed_at=excluded.viewed_at`).run(row.id, userId, now, now);
      });
    },
    /**
     * The person used this table from the website (a room read or an action of a website session). Their Activity check-ins
     * no longer say whether they are here, so their member row goes: a website player never loses a seat to a stale row, and
     * never shows as disconnected. For a seated player their Activity views of other tables end too, so a live camera page
     * stays here and does not go back to an older table. Read first, so an ordinary website poll takes no write lock.
     */
    seenFromWebsite(slug: string, guildId: string, userId: number): void {
      const row = db.prepare("select id from remote_tables where slug=? and guild_id=?").get(slug, guildId) as { id: number } | undefined;
      if (!row) return;
      const seated = !!db.prepare("select 1 from remote_seats where table_id=? and user_id=?").get(row.id, userId);
      if (!db.prepare("select 1 from remote_instance_members where user_id=? and (table_id=? or (? and viewed_at is not null))").get(userId, row.id, seated ? 1 : 0)) return;
      transaction(() => {
        db.prepare("delete from remote_instance_members where table_id=? and user_id=?").run(row.id, userId);
        if (seated) db.prepare("update remote_instance_members set viewed_at=null where user_id=? and viewed_at is not null").run(userId);
      });
    },
    /** A lobby past the idle close that the sweep has not closed yet closes now (true), so DuelCam does not open a dead table. */
    closeIdleLobby(slug: string, guildId: string, now = Date.now()): boolean {
      return transaction(() => {
        const row = load(slug, guildId);
        if (row.status !== "lobby" || !idleExpired(row, now)) return false;
        closeIdle(row, now); return true;
      });
    },
    /** The host transfers host ownership to another seated human player in the lobby. */
    transferHost(slug: string, guildId: string, userId: number, targetSeat: number, now = Date.now()): RemoteRoom {
      return transaction(() => {
        const row = load(slug, guildId); assertOpen(row, now);
        remoteAssert(row.status === "lobby", "Host can only be transferred before the table starts", 409);
        remoteAssert(row.created_by === userId, "Only the host can transfer host", 403);
        const target = seats(row).find(s => s.seat === targetSeat);
        remoteAssert(target && !target.bot && target.userId !== null && target.userId !== userId, "Choose another seated player", 400);
        db.prepare("update remote_tables set created_by=? where id=?").run(target.userId, row.id);
        return room(load(slug, guildId), userId);
      });
    },
    /** The host makes a lobby public or private (DuelCam voice-channel tables; the website chooses it at creation). */
    setVisibility(slug: string, guildId: string, userId: number, visibility: RemoteVisibility, now = Date.now()): RemoteRoom {
      return transaction(() => {
        const row = load(slug, guildId); const viewer = member(row, userId); assertOpen(row, now);
        remoteAssert(visibility === "public" || visibility === "private", "Invalid visibility");
        remoteAssert(row.status === "lobby", "Visibility can only change in the lobby", 409);
        remoteAssert(row.created_by === userId, "Only the host can change who may watch", 403);
        remoteAssert(!row.solo && !row.tournament_match_id, "This table cannot change who may watch", 409);
        if (row.visibility === visibility) return room(row, userId);
        db.prepare("update remote_tables set visibility=? where id=?").run(visibility, row.id);
        // A plain event, so every screen reloads the table (the settings themselves do not change).
        const state = readState(row);
        append(load(slug, guildId), { type: "table.configured", format: format(row), bestOf: state.match.bestOf, registrations: state.deckChecks.registrations, showCardsSetFromDeck: state.showCardsSetFromDeck, revealedHand: state.revealedHand, firstPlayer: state.firstPlayer,
          ...(remoteConfiguredMatchMinutes(state.match.clock) !== undefined ? { matchTimeMinutes: remoteConfiguredMatchMinutes(state.match.clock) } : {}) }, now, userId, viewer.seat);
        return room(load(slug, guildId), userId);
      });
    },
    /**
     * The host changes the number of seats of a table in its lobby (DuelCam voice-channel tables; the website chooses it at
     * creation). A seated player keeps a seat: a player above the new count moves to a free lower seat and keeps no deck.
     * The rules stay as set (best-of, starting LP and the rest); every ready mark clears.
     */
    resizeLobby(slug: string, guildId: string, userId: number, seatCount: SeatCount, now = Date.now()): RemoteRoom {
      return transaction(() => {
        let row = load(slug, guildId); member(row, userId); assertOpen(row, now);
        remoteAssert(row.status === "lobby", "Seats can only change in the lobby", 409);
        remoteAssert(row.created_by === userId, "Only the host can change the seats", 403);
        remoteAssert(!row.solo && !row.tournament_match_id, "This table has a fixed number of seats", 409);
        const game = getRemoteGame(row.game_id);
        remoteAssert(seatCount !== 1 && game.seatsAllowed.includes(seatCount), "Invalid seat count");
        if (seatCount === row.seat_count) return room(row, userId);
        const all = seats(row);
        remoteAssert(all.length <= seatCount, "More players sit here than that. Ask a player to leave first.", 409, "SEATS_TAKEN");
        const before = readState(row);
        const free = Array.from({ length: seatCount }, (_, n) => n).filter(n => !all.some(s => s.seat === n));
        for (const moved of all.filter(s => s.seat >= seatCount)) {
          const to = free.shift()!;
          db.prepare("update remote_seats set seat=?,saved_deck_id=null,deck_json=null where table_id=? and seat=?").run(to, row.id, moved.seat);
          delete before.deckChecks.registrations[moved.seat];
          append(row, { type: "seat.left", seat: moved.seat, userId: moved.userId! }, now, moved.userId, moved.seat); row = load(slug, guildId);
          append(row, { type: "seat.joined", seat: to, userId: moved.userId! }, now, moved.userId, to); row = load(slug, guildId);
        }
        // Owner rule: the rules stay as the host set them (best-of, starting LP, banlist, every other setting). Only the
        // first-turn draw, which exists only for Domain 3-way and 4-way, goes back to its default when the seats leave that.
        const { firstTurnDraw, ...kept } = format(row).settings;
        const chosenFormat = normalizeRemoteFormat(format(row).id, { ...kept, ...(firstTurnDraw !== undefined && format(row).mode === "domain" && seatCount > 2 && row.seat_count > 2 ? { firstTurnDraw } : {}) }, seatCount);
        const state = applyRemoteFormat(game.initialState({ seatCount, bestOf: before.match.bestOf }), chosenFormat);
        const minutes = remoteConfiguredMatchMinutes(before.match.clock);
        if (minutes !== undefined) state.match.clock = { minutes, tie: "draw" };
        state.showCardsSetFromDeck = before.showCardsSetFromDeck; state.revealedHand = before.revealedHand; state.firstPlayer = before.firstPlayer;
        for (const [seat, registration] of Object.entries(before.deckChecks.registrations))
          if (registration && Number(seat) < seatCount) state.deckChecks.registrations[Number(seat)] = { ...registration, validation: deckRules.inspect(chosenFormat, registration.deck) };
        db.prepare("update remote_tables set seat_count=?,format_json=?,state_json=? where id=?").run(seatCount, JSON.stringify(chosenFormat), writeRemoteState(db, row.id, state), row.id);
        db.prepare("update remote_seats set ready=0 where table_id=?").run(row.id);
        row = load(slug, guildId); syncDecks(row, state);
        append(row, { type: "table.configured", format: chosenFormat, bestOf: state.match.bestOf, registrations: state.deckChecks.registrations, showCardsSetFromDeck: state.showCardsSetFromDeck, revealedHand: state.revealedHand, firstPlayer: state.firstPlayer, ...(minutes !== undefined ? { matchTimeMinutes: minutes } : {}) }, now, userId, member(row, userId).seat);
        return room(load(slug, guildId), userId);
      });
    },
    ready(slug: string, guildId: string, userId: number, ready: boolean, now = Date.now()): RemoteRoom {
      return transaction(() => {
        const row = load(slug, guildId); const s = member(row, userId); assertOpen(row, now);
        remoteAssert(row.status === "lobby" && typeof ready === "boolean", "Ready is only available in the lobby", 409);
        if (ready) assertDeckReady(row, s);
        if (s.ready === ready) return room(row, userId);
        db.prepare("update remote_seats set ready=? where table_id=? and user_id=?").run(Number(ready), row.id, userId);
        append(row, { type: "seat.ready", seat: s.seat, ready }, now, userId, s.seat);
        return room(load(slug, guildId), userId);
      });
    },
    start(slug: string, guildId: string, userId: number, now = Date.now()): RemoteRoom {
      return transaction(() => {
        const row = load(slug, guildId); member(row, userId); assertOpen(row, now);
        assertTournamentSeat(row, userId);
        remoteAssert(row.created_by === userId, "Only the creator can start", 403);
        if (row.status === "active") return room(row, userId);
        const all = seats(row);
        // A practice table waits for nobody: no Ready step, no dice, and its one seat starts.
        const practice = row.seat_count === 1;
        remoteAssert(all.length === row.seat_count && (practice || all.every(s => s.ready)), "All seats must be filled and ready", 409);
        for (const seat of all) assertDeckReady(row, seat);
        const state=readState(row);initializeRemoteHandCounts(state);
        // The server rolls with crypto randomness and writes the dice into the public start event, so a replay or undo never re-rolls.
        // "Roll your own dice": no dice here. The players roll on camera and a seated player says who goes first (match.first).
        const ownDice = !practice && state.firstPlayer === "own";
        const opening = options.openingRoll && !ownDice && !practice ? rollRemoteOpening(row.seat_count, now, () => randomInt(1, 7)) : undefined;
        // A bot cannot choose: its roll decides the first player at once.
        if (opening && all.find(s => s.seat === opening.winnerSeat)?.bot) { opening.chosenSeat = opening.winnerSeat; opening.auto = true; }
        if (opening) applyRemoteOpening(state, opening);
        if (ownDice) applyRemoteOwnFirst(state);
        if (!remoteFirstPending(state.match)) startRemoteMatchClock(state.match, now);
        db.prepare("update remote_tables set status='active',started_at=?,state_json=? where id=?").run(now, writeRemoteState(db,row.id,state), row.id);
        append(row, { type: "table.started", handCounts:1, ...(opening ? { opening } : {}), ...(ownDice ? { ownFirst: 1 as const } : {}) }, now, userId, member(row, userId).seat);
        recordProductEvent(db, "remote_duel_started", userId, {
          source: row.source === "discord_activity" || row.discord_instance_id ? "discord_activity" : "web",
          solo: row.solo === 1, seatCount: row.seat_count, detection: row.detection_default,
        });
        return room(load(slug, guildId), userId);
      });
    },
    /**
     * A rematch after a finished match: one player asks, the others accept or decline. When every player agreed, a new table opens with the same
     * players in the same seats, the same format and settings, and the same deck choices. It starts at once when every deck passes, else it waits in its lobby
     * with everyone seated. The vote is kept in remote_rematches, because an ended table takes no more game actions.
     */
    rematch(slug: string, guildId: string, userId: number, answer: "request" | "accept" | "decline", now = Date.now()): RemoteRoom {
      return transaction(() => {
        remoteAssert(answer === "request" || answer === "accept" || answer === "decline", "Invalid rematch answer");
        const row = load(slug, guildId);
        const all = rematchSeats(row);
        const viewer = nextTableViewer(row, userId, all);
        remoteAssert(all.length >= 2, "There is no other player for a rematch", 409, "REMATCH_UNAVAILABLE");
        const held = heldRematch(row.id);
        // The new table exists: every answer is settled, and a repeat only returns the room with its link.
        if (held?.new_slug) return room(row, userId);
        const pending = held && held.declined_by === null ? { requestedBy: held.requested_by, accepted: JSON.parse(held.accepted_json) as number[] } : undefined;
        let accepted: number[];
        if (answer === "decline") {
          remoteAssert(pending && !pending.accepted.includes(viewer.seat), "There is no rematch to decline", 409, "REMATCH_UNAVAILABLE");
          db.prepare("update remote_rematches set declined_by=?,updated_at=? where table_id=?").run(viewer.seat, now, row.id);
          return room(load(slug, guildId), userId);
        }
        if (pending && !pending.accepted.includes(viewer.seat)) accepted = [...pending.accepted, viewer.seat];
        else if (pending) accepted = pending.accepted;
        else {
          remoteAssert(answer === "request", "There is no rematch to accept", 409, "REMATCH_UNAVAILABLE");
          accepted = [viewer.seat];
        }
        const requestedBy = pending?.requestedBy ?? viewer.seat;
        db.prepare("insert into remote_rematches(table_id,requested_by,accepted_json,declined_by,new_slug,updated_at) values(?,?,?,null,null,?) on conflict(table_id) do update set requested_by=excluded.requested_by,accepted_json=excluded.accepted_json,declined_by=null,new_slug=null,lobby=0,updated_at=excluded.updated_at")
          .run(row.id, requestedBy, JSON.stringify(accepted), now);
        if (all.every(s => accepted.includes(s.seat))) {
          const next = openRematchTable(row, all, now);
          db.prepare("update remote_rematches set new_slug=? where table_id=?").run(next, row.id);
        }
        return room(load(slug, guildId), userId);
      });
    },
    /**
     * "Return to lobby" after a finished match: the same players, seats, format, settings, visibility, host and deck choices in a new
     * table that waits in its lobby with nobody ready. One player is enough; the others join it from their end screen. It takes the
     * place of a pending rematch question, and every later press or rematch answer ends at this one table.
     */
    returnToLobby(slug: string, guildId: string, userId: number, now = Date.now()): RemoteRoom {
      return transaction(() => {
        const row = load(slug, guildId);
        const all = rematchSeats(row);
        const viewer = nextTableViewer(row, userId, all);
        if (!heldRematch(row.id)?.new_slug) {
          const next = openRematchTable(row, all, now, true);
          db.prepare("insert into remote_rematches(table_id,requested_by,accepted_json,declined_by,new_slug,lobby,updated_at) values(?,?,'[]',null,?,1,?) on conflict(table_id) do update set requested_by=excluded.requested_by,accepted_json=excluded.accepted_json,declined_by=null,new_slug=excluded.new_slug,lobby=1,updated_at=excluded.updated_at")
            .run(row.id, viewer.seat, next, now);
        }
        return room(load(slug, guildId), userId);
      });
    },
    act(slug: string, guildId: string, userId: number, input: { baseSeq: number; action: RemoteAction; postStartedAt?:number; onTiming?:(stage:'reducer',ms:number)=>void }, now = Date.now()): RemoteRoom {
      return transaction(() => {
        const first = loadTable(slug, guildId); if (first.status === "active") settleAdminWatch(first, now);
        let row = load(slug, guildId); const s = member(row, userId);
        const parsed = remoteActionSchema.safeParse(input.action); remoteAssert(parsed.success, "Invalid remote action");
        // A coin or die result is the server's: whatever the client sent is replaced.
        const command = parsed.data.type === "random.roll" ? { ...parsed.data, result: parsed.data.kind === "coin" ? randomInt(1, 3) : randomInt(1, 7) } : parsed.data;
        if (command.type === "effect.activated") { delete command.respondsTo; delete command.handDestination; }
        if (command.type === "undo") delete command.alsoUndid;
        const delegatedBot = row.solo && row.created_by === userId && seats(row).some(seat => seat.seat === command.actorSeat && seat.bot && seat.userId === null);
        remoteAssert(command.actorSeat === s.seat || delegatedBot, "Actor seat does not match session or an owned solo bot", 403, "ACTOR_SEAT_MISMATCH");
        const timerEdit = isRemoteTimerEdit(command);
        if (timerEdit) {
          remoteAssert(s.seat === command.actorSeat, "Only seated players can change match time", 403, "ACTOR_SEAT_MISMATCH");
          if (row.tournament_match_id !== null) {
            remoteAssert(command.type === "time.off", "Match time cannot be set at a tournament table", 403);
            remoteAssert(row.created_by === userId, "Only the host can turn off match time", 403);
          }
        }
        remoteAssert(!command.idempotencyKey.startsWith("sys:"), "Reserved idempotency key");
        const old = db.prepare("select * from remote_events where table_id=? and idempotency_key=?").get(row.id, command.idempotencyKey) as EventRow | undefined;
        if (old) {
          const { at: _oldTime, ...oldAction } = JSON.parse(old.action_json);
          const { at: _time, ...newAction } = command;
          // Server-side diagnostics are added after parsing the proposal and can vary across retries.
          if(oldAction.cam?.timing)delete oldAction.cam.timing.stagesMs.postServer;
          if(newAction.cam?.timing){
            const {postServer:_postServer,...stagesMs}=newAction.cam.timing.stagesMs;
            newAction.cam={...newAction.cam,timing:{...newAction.cam.timing,stagesMs}};
          }
          // A retried roll has a new random result; the first one stands.
          if (oldAction.type === "random.roll") { delete oldAction.result; delete (newAction as { result?: number }).result; }
          if (oldAction.type === "effect.activated") { delete oldAction.respondsTo; delete oldAction.handDestination; }
          if (oldAction.type === "undo") delete oldAction.alsoUndid;
          remoteAssert(old.user_id === userId && JSON.stringify(oldAction) === JSON.stringify(newAction), "Idempotency key was used for a different action", 409, "IDEMPOTENCY_CONFLICT");
          return room(row, userId);
        }
        // A timeout is a server-clock check. Another caller or the sweep may already
        // have handled it; a stale sequence must never turn that race into an error.
        if (command.type === "side.timeout" && row.status !== "active") return room(row, userId);
        const handFallback = command.type === "twin.place" && command.handFallback;
        if (command.type === "twin.place" && handFallback)
          remoteAssert(command.source === "auto" && command.fromActivation && command.seat === command.actorSeat && !command.give && !command.card.token,
            "Invalid timed hand activation placement", 409);
        if (handFallback && row.status !== "active") return room(row, userId);
        remoteAssert(Number.isSafeInteger(input.baseSeq) && input.baseSeq >= 0, "Invalid base sequence");
        // Admin watch notifications and player notes leave the board unchanged.
        // Quitting and conceding are final choices: another action in flight must not turn them into a refused click.
        // A response, Thinking and OK are public signals like a note: they neither waits for the board to settle nor makes other writes stale.
        // The place of a proxy on a camera picture is the same kind of signal: a drag must never refuse a camera write, or be refused by one.
        if (!handFallback && command.type !== "side.timeout" && !timerEdit && command.type !== "player.leave" && command.type !== "player.concede" && command.type !== "chain.respond" && command.type !== "chain.thinking" && command.type !== "chain.ok" && command.type !== "random.roll" && command.type !== "twin.layout") {
          remoteAssert(input.baseSeq === row.last_seq || (input.baseSeq < row.last_seq && !db.prepare(
            "select 1 from remote_events where table_id=? and seq>? and json_extract(action_json,'$.type') not in ('admin.watching','log.note','chain.respond','chain.thinking','chain.ok','random.roll','twin.layout','time.called','time.extraTurn','time.off','time.set') limit 1",
          ).get(row.id, input.baseSeq)), "Stale sequence; fetch state and retry", 409, "STALE_SEQUENCE");
        }
        // An idle table the sweep has not closed yet closes here, so the player sees the ended table at once instead of a refused move.
        if (row.status === "active" && idleExpired(row, now) && command.type !== "player.leave") { closeIdle(row, now); return room(load(slug, guildId), userId); }
        remoteAssert(row.status === "active" || (row.end_reason === "game" && command.type === "undo"), "Table is not active", 409, "TABLE_ENDED");
        // One response per seat per cooldown: a held key must not keep the other players' voice phase lines waiting or flood the log.
        if (command.type === "chain.respond") remoteAssert(!db.prepare(
          "select 1 from remote_events where table_id=? and actor_seat=? and json_extract(action_json,'$.type')='chain.respond' and created_at>? limit 1",
        ).get(row.id, command.actorSeat, now - REMOTE_RESPOND_COOLDOWN_MS), "You just responded. Wait a moment.", 409, "RESPOND_COOLDOWN");
        // Thinking and OK are quick signals: one per seat per second, whichever of the two it was.
        if (command.type === "chain.thinking" || command.type === "chain.ok") remoteAssert(!db.prepare(
          "select 1 from remote_events where table_id=? and actor_seat=? and json_extract(action_json,'$.type') in ('chain.thinking','chain.ok') and created_at>? limit 1",
        ).get(row.id, command.actorSeat, now - REMOTE_SIGNAL_COOLDOWN_MS), "Too fast. Wait a moment.", 409, "SIGNAL_COOLDOWN");
        let before = readState(row);
        if (row.status === "active" && !idleExpired(row, now)) {
          const timed = settleMatchTime(row, before, now);
          if (timed !== before) {
            before = timed;
            row = load(slug, guildId);
            if (row.status === "ended") return room(row, userId, undefined, before);
          }
        }
        if (command.type === "side.timeout" && !remoteSideTimeoutDue(before, now)) return room(row, userId, undefined, before);
        if (timerEdit) {
          remoteAssert(!before.seats[s.seat].accountDeleted, "You left this match", 403, "LEFT_MATCH");
          remoteAssert(!before.seats[s.seat].eliminated, "Actor seat is eliminated", 403);
        }
        if (handFallback && (before.ended || before.match.phase !== "duel" || before.seats[command.actorSeat]?.eliminated))
          return room(row, userId, undefined, before);
        // `now` was read before this write lock. A request that waited for another writer (a second web worker or the sweep) can carry a time just before the state it now sees; the reducer refuses a time before the state, which would drop a valid move. Event time never goes backward.
        const stamp = Math.max(now, before.updatedAt);
        if (command.type === "twin.place" && handFallback) {
          const activation = pendingRemoteHandActivations(before, command.actorSeat).find(entry => entry.actionId === command.fromActivation);
          if (activation && stamp - activation.at < HAND_ACTIVATION_FALLBACK_MS) return room(row, userId, undefined, before);
        }
        let action = { ...command, at: stamp };
        // The base sequence may have been refreshed while the camera was
        // waiting on recognition. Drop obsolete evidence before catalog work.
        if (obsoleteCameraTwinAction(before, action)) return room(row, userId, undefined, before);
        const effects: RemoteReductionContext = {...REMOTE_REDUCTION_VERSIONS,showCardsSetFromDeck:before.showCardsSetFromDeck};
        const target = 'cardRef' in command && 'seat' in command
          ? before.seats[command.seat]?.twin.find(c => c.ref === command.cardRef) : undefined;
        const played = command.type === 'twin.place' && !command.give && !command.practiceProxy && remoteFieldZone(command.zone) ? command.card :
          command.type === 'twin.move' && remoteFieldZone(command.zone) ? target :
          command.type === 'twin.flip' && command.faceUp && target && remoteFieldZone(target.zone) ? (command.cardId ? command : target) :
          command.type === 'card.identified' && target?.faceUp && remoteFieldZone(target.zone) ? command :
          command.type === 'effect.activated' && command.fromHand ? command.source : undefined;
        if(command.type==='hand.add')effects.privateHandIdentity=command.source==='deck'&&before.showCardsSetFromDeck===false||command.source==='field'&&
          !!before.seats[command.actorSeat].twin.find(c=>(c.cardId??c.passcode)===command.cardId&&['monster','extra-monster','spell-trap','field','pendulum'].includes(c.zone)&&!c.faceUp);
        if(command.type==='deck.count')effects.privateHandIdentity=true;
        if(command.type==='twin.move'&&command.zone==='hand')effects.privateHandIdentity=!!before.seats[command.seat].twin.find(c=>c.ref===command.cardRef&&!c.faceUp);
        if (command.type === "side.ready" && row.solo && command.actorSeat === s.seat) effects.soloBotSeats = seats(row).filter(seat => seat.bot).map(seat => seat.seat);
        if(command.type==="card.identified" || command.type==="cards.identified") {
          effects.privateRecognition=(command.type==="card.identified" ? [command] : command.cards).some(card=>{
            const twin=card.cardRef ? before.seats[command.seat].twin.find(c=>c.ref===card.cardRef) : undefined;
            const revealsOrigin=!!twin && !["deck","extra"].includes(twin.zone) && before.effectTracking?.origins.some(o=>o.seat===command.seat && o.ref===twin.ref && (before.showCardsSetFromDeck!==false || (o.destination==="set" && twin.zone!=="hand")));
            return !revealsOrigin && (twin ? !twin.faceUp || ["hand","deck","extra"].includes(twin.zone) : ["hand","deck","extra"].includes(card.zone ?? ""));
          });
        }
        if(command.type==="effect.choose") effects.publicEffectChoice=before.showCardsSetFromDeck!==false;
        if(command.type==="effect.activated") {
          remoteAssert(!command.fromHand || !command.source.cardRef, "Choose a card from hand without a board ref", 409);
          const twin=command.source.cardRef ? before.seats[command.actorSeat].twin.find(c=>c.ref===command.source.cardRef) : undefined;
          remoteAssert(!command.source.cardRef || twin,"Unknown source card",409);
          const { handDestination, handLimit, ...effect } = deckRules.effect({...command.source,...(twin ? {cardId:twin.cardId ?? twin.passcode ?? command.source.cardId,name:twin.name ?? command.source.name} : {})},before.deckChecks.registrations[command.actorSeat]?.deck.main,before.seats[command.actorSeat].twin, command.fromHand);
          effects.effect = effect;
          const recent = db.prepare("select seq,idempotency_key,actor_seat,action_json,created_at from remote_events where table_id=? and seq>? order by seq")
            .all(row.id, Math.max(0, row.last_seq - REMOTE_CHAIN_EVENT_WINDOW)) as EventRow[];
          const link = openRemoteChainLink(recent.map(e => ({ id: e.idempotency_key, seq: e.seq, actorSeat: e.actor_seat, userId: null, at: e.created_at, action: JSON.parse(e.action_json) })),
            remoteAliveSeats(before), command.actorSeat, stamp);
          action = { ...command, at: stamp, ...(handDestination ? { handDestination } : {}), ...(link ? { respondsTo: link.event.id } : {}) };
          if (handLimit) effects.spellTrapPlay = { activationLimit: handLimit };
        }
        if (command.type === "undo") {
          const alsoUndid = remoteUndoLinkedIds(before, command.targetActionId);
          if (alsoUndid.length) action = { ...command, at: stamp, alsoUndid };
        }
        const recognized: { cardId?: number; passcode?: number }[] = command.type === "card.identified" ? [command] : command.type === "cards.identified" ? command.cards :
          (command.type === "twin.flip" && command.faceUp || command.type === "twin.move") && command.cardId ? [{cardId:command.cardId}] : command.type === "twin.place" ? [command.card] : command.type === "deck.add" ? [command] :
          command.type === "pile.set" ? command.entries : command.type === "effect.activated" && effects.effect ? [{cardId:effects.effect.source.cardId}] :
          command.type === "effect.choose" || command.type === "hand.add" || command.type === "hand.reveal" ? [{cardId:command.cardId}, ...(command.type === "hand.add" && command.by ? [{cardId:command.by.cardId}] : [])] : [];
        const codes = recognized.flatMap(c => c.cardId ?? c.passcode ? [c.cardId ?? c.passcode!] : []);
        const registrations = before.deckChecks.registrations;
        const deckCodes = Object.values(registrations).flatMap(r => r ? [...r.deck.main, ...r.deck.extra, ...r.deck.side, ...(r.deck.deckMaster ? [r.deck.deckMaster] : [])] : []);
        const twinCodes = before.seats.flatMap(s => s.twin.flatMap(c => c.cardId ?? c.passcode ? [c.cardId ?? c.passcode!] : []));
        effects.facts = deckRules.facts(format(row), [...new Set([...codes, ...deckCodes, ...twinCodes])]);
        if (played) {
          const code = played.cardId ?? ('passcode' in played ? played.passcode : undefined);
          if (code || played.name) effects.spellTrapPlay ??= deckRules.spellTrapPlay({ cardId: code, name: played.name, type: code ? effects.facts[code]?.type : undefined });
        }
        if (command.type === "side.swap") {
          const registration = registrations[command.actorSeat];
          remoteAssert(registration, "Select an attached deck before side decking", 409);
          const deck = { ...registration.deck, ...command.deckChanges };
          validateRemoteSideChange(registration.deck, deck);
          const validation = deckRules.inspect(format(row), deck);
          remoteAssert(!validation.issues.length, validation.issues.map(i => i.message).join("\n"), 409, "DECK_INVALID");
          effects.registration = { ...structuredClone(registration), deck, validation };
        }
        if (command.type === "card.identified" || command.type === "cards.identified" || command.type === "deck.add" || command.type === "twin.flip" && command.faceUp && command.cardId) {
          const code = codes.at(-1); const fact = code ? effects.facts[code] : undefined;
          const registration = registrations[command.seat];
          let candidate: RemoteDeckRegistration | undefined;
          if (registration && fact) candidate = proposeRemoteDeckAddition(registration, fact, deck => deckRules.inspect(format(row), deck));
          const registeredCodes = registration ? [...registration.deck.main, ...registration.deck.extra, ...registration.deck.side, registration.deck.deckMaster] : [];
          effects.identified = { notInDecklist: !!registration && (fact ? !isInRemoteDeck(registration.deck, fact, effects.facts) : !registeredCodes.includes(code)),
            addErrors: !registration ? [] : candidate ? candidate.validation.issues.map(i => i.message) : ["Card validation metadata is unavailable."] };
          // A card another player owns (Monster Reborn on their Graveyard, Change of Heart) is not part of this player's deck.
          const sighted = command.type === "card.identified" || command.type === "twin.flip" ? command.cardRef : command.type === "cards.identified" ? command.cards.at(-1)?.cardRef : undefined;
          if (sighted && before.seats[command.seat]?.twin.some(c => c.ref === sighted && remoteCardIsProxy(c))) effects.identified.notInDecklist = false;
          if (command.type === "deck.add") {
            remoteAssert(command.seat === command.actorSeat, "Only the deck owner can edit their decklist", 403);
            remoteAssert(candidate && !candidate.validation.issues.length, effects.identified.addErrors.join("\n") || (registration ? "Invalid deck addition" : "Select a saved deck in the lobby first."), 409, "DECK_INVALID");
            effects.registration = candidate;
          }
        }
        const camera=action.cam;
        if(camera?.timing&&input.postStartedAt!==undefined)action={...action,cam:{...camera,timing:{...camera.timing,stagesMs:{
          ...camera.timing.stagesMs,postServer:Math.max(0,Math.round(performance.now()-input.postStartedAt)),
        }}}};
        const reduceAt=performance.now();
        let state = getRemoteGame(row.game_id).reduce(before, action, effects);
        input.onTiming?.('reducer',performance.now()-reduceAt);
        if(state===before)return room(row,userId,undefined,before);
        if (row.tournament_match_id && before.match.phase === "done" && before.match.winnerSeat != null && state.match.phase !== "done") {
          createTournamentRemoteResultService(db).retractProposal(row.id,now);
        }
        const messages = state.deckChecks.flags.filter(f => !f.private&&!before.deckChecks.flags.some(old => old.id === f.id))
          .map(f => ({ seat: f.seat, text: ": " + f.message }));
        if(command.type==="effect.choose" && effects.publicEffectChoice) {
          const origin=state.effectTracking?.origins.find(o=>o.id===command.originId);
          if(origin?.announcedCard) messages.push({seat:origin.seat,text:origin.destination==="set" ? `: Set from Deck by ${origin.source.name}: ${origin.announcedCard.name}` : `: ${origin.announcedCard.name} added to hand by ${origin.source.name}`});
        }
        if (command.type === "hand.add" || command.type === "hand.reveal") {
          const cardName = effects.privateHandIdentity ? 'a card' : effects.facts[command.cardId]?.name ?? "Card " + command.cardId;
          const by = command.type === "hand.add" && command.by;
          const effectName = by ? effects.facts[by.cardId]?.name ?? 'Card '+by.cardId : undefined;
          messages.push({seat:command.actorSeat, text:command.type === "hand.add" ? command.source==='field'&&effects.privateHandIdentity ? ' a Set card returned to hand' : ` added ${cardName} to hand${effectName ? ` (${effectName}'s effect)` : ''}` : ` revealed ${cardName} in hand`});
        }
        if(command.type==='twin.move'&&command.zone==='hand'&&effects.privateHandIdentity)messages.push({seat:command.actorSeat,text:' a Set card returned to hand'});
        if(command.type==='hand.count')messages.push({seat:command.actorSeat,text:` set hand to ${state.seats[command.actorSeat].handCount}`});
        if(command.type==='hand.forget')messages.push({seat:command.actorSeat,text:' forgot a known card'});
        if(command.type==='hand.draw')messages.push({seat:command.actorSeat,text:` drew ${command.count} card${command.count===1?'':'s'}`});
        if (command.type === "deck.add") messages.unshift({ seat: command.actorSeat, text: " added " + effects.facts[command.cardId]?.name + " to their decklist" });
        if (command.type === "deck.flag.dismiss") messages.push({ seat: command.actorSeat, text: " dismissed flag " + command.flagId + " as wrong: " + command.reason });
        if (command.type === "twin.merge") messages.push({ seat: command.actorSeat, text: " merged instances " + (command.keepInstanceId ?? command.keepRef) + " and " + (command.removeInstanceId ?? command.removeRef) + ": " + command.reason });
        const undone = command.type === "undo" ? before.undoHistory?.find(entry => entry.actionId === command.targetActionId) : undefined;
        if (undone) messages.push({seat:command.actorSeat,text:": Undone: "+remoteUndoLabel(undone.action, undone.after)});
        append(row, action, stamp, userId, command.actorSeat, command.type !== "chain.respond" && command.type !== "chain.thinking" && command.type !== "chain.ok", effects, messages);
        const result = remoteTimeResultAfterGame(before, state);
        if (result) {
          append(loadTable(slug, guildId), result, stamp, null, null, false);
          state = applyRemoteTimeEvent(state, result, stamp);
        } else if (state.turn > before.turn) {
          const extraTurn = remoteExtraTurnEvent(state);
          if (extraTurn) append(loadTable(slug, guildId), extraTurn, stamp, null, null, false);
        }
        syncDecks(row, state);
        // A forfeit is a quit between games. A quit during a live game was a conceded game, with a normal game result.
        const left = command.type === "player.leave" && !!state.seats[command.actorSeat]?.accountDeleted;
        saveMatchState(row, state, state.match.clock?.result ? stamp : now, left);
        // A restored deadline may have passed while the clock was off. Call time now, after the Undo.
        if (undone && isRemoteTimerEdit(undone.action) && state.match.phase !== "done") {
          state = settleMatchTime(load(slug, guildId), state, stamp, stamp);
        }
        return room(load(slug, guildId), userId, undefined, state);
      });
    },
    /** Trusted server transport only. Never expose this without the session/member guard. */
    snapshot(slug: string, guildId: string, userId?: number) {
      return db.transaction(() => {
        const row = load(slug, guildId);
        const metadata = liveTable(row);
        if(userId!==undefined) member(row,userId);
        return projectRemoteSnapshot({ table: metadata, state: readState(row),
          events: (db.prepare("select * from remote_events where table_id=? and seq>? order by seq").all(row.id, Math.max(0, row.last_seq - 50)) as EventRow[]).map(e => event(e, metadata.seats)) },userId===undefined ? new Set() : privateSeats(row,userId));
      })();
    },
    /**
     * Trusted server transport only: the views a socket publish needs, from one read of the table.
     * Each seated user gets that user's own projection (null when the user has no seat now), the spectators get theirs,
     * and `publicView` is the no-seat projection that old tabs expect. Every view is projected from the same raw snapshot.
     */
    views(slug: string, guildId: string, want: { userIds: readonly number[]; spectator: boolean; publicView: boolean }) {
      return db.transaction(() => {
        const row = load(slug, guildId), metadata = liveTable(row);
        const raw = { table: metadata, state: readState(row),
          events: (db.prepare("select * from remote_events where table_id=? and seq>? order by seq").all(row.id, Math.max(0, row.last_seq - 50)) as EventRow[]).map(e => event(e, metadata.seats)) };
        const players = new Map<number, ReturnType<typeof projectRemoteSnapshot> | null>();
        for (const userId of want.userIds) {
          const mine = metadata.seats.filter(s => s.userId === userId || (!!row.solo && row.created_by === userId && s.bot)).map(s => s.seat);
          players.set(userId, metadata.seats.some(s => s.userId === userId) ? projectRemoteSnapshot(raw, new Set(mine)) : null);
        }
        return { players, spectator: want.spectator ? projectRemoteSpectator(raw) : undefined, publicView: want.publicView ? projectRemoteSnapshot(raw) : undefined };
      })();
    },
    /** Trusted server transport only: what the socket pushes to the spectators of a table. */
    spectatorSnapshot(slug: string, guildId: string) {
      return db.transaction(() => spectatorView(load(slug, guildId)))();
    },

    /**
     * Ended Remote tables for Match history, newest first. Mine = tables the viewer played. All = an admin sees every
     * table, a member sees public tables (not tournament ones) and their own. Solo tests and tables that never started are not history.
     * The cursor holds the end time and table id of the last row.
     */
    listHistory(guildId: string, userId: number, options: RemoteHistoryOptions = {}): RemoteHistoryPage {
      const scope = options.scope ?? "mine";
      remoteAssert(scope === "mine" || scope === "all", "Scope must be mine or all");
      const canSeeAll = actorOwner(userId);
      const limit = Math.min(options.limit ?? 50, 100);
      remoteAssert(Number.isSafeInteger(limit) && limit > 0, "Limit must be a positive integer");
      const params: Record<string, string | number> = { guild: guildId, viewer: userId, limit: limit + 1 };
      const seated = "exists(select 1 from remote_seats s where s.table_id=t.id and s.user_id=@viewer)";
      const when = "coalesce(t.ended_at,t.created_at)";
      const where = ["t.guild_id=@guild", "t.status='ended'", "t.started_at is not null", "t.solo=0"];
      // A Bo3 cut off between games has a game winner, but no match winner.
      if (options.completed) where.push("(case when json_extract(t.state_json,'$.match.bestOf')=3 then json_extract(t.state_json,'$.match.winnerSeat') else coalesce(json_extract(t.state_json,'$.match.winnerSeat'),json_extract(t.state_json,'$.winnerSeat')) end) is not null");
      if (scope === "mine") where.push(seated);
      else if (!canSeeAll) where.push(`(${seated} or (t.visibility='public' and t.tournament_match_id is null))`);
      const instant = (value: string, field: string) => {
        const time = Date.parse(value);
        remoteAssert(typeof value === "string" && Number.isFinite(time), `Invalid ${field} date-time`); return time;
      };
      if (options.from !== undefined) { params.from = instant(options.from, "from"); where.push(`${when}>=@from`); }
      if (options.to !== undefined) { params.to = instant(options.to, "to"); where.push(`${when}<=@to`); }
      const seatCount = ({ "1v1": 2, ffa3: 3, ffa4: 4 } as Record<string, number>)[options.format ?? ""];
      if (options.format !== undefined) { if (seatCount === undefined) where.push("0"); else { params.seats = seatCount; where.push("t.seat_count=@seats"); } }
      const q = options.q?.trim();
      if (q) {
        params.q = `%${q.slice(0, 100).replace(/[\\%_]/g, "\\$&")}%`;
        where.push(`(exists(select 1 from remote_seats s where s.table_id=t.id and s.display_name like @q escape '\\') or 'remote duel' like lower(@q) escape '\\')`);
      }
      if (options.cursor) {
        let cursor: { t?: unknown; id?: unknown } = {};
        try { cursor = JSON.parse(Buffer.from(options.cursor, "base64url").toString()); } catch { /* handled below */ }
        remoteAssert(Number.isSafeInteger(cursor.t) && Number.isSafeInteger(cursor.id), "Invalid cursor");
        params.cursorTime = cursor.t as number; params.cursorId = cursor.id as number;
        where.push(`(${when}<@cursorTime or (${when}=@cursorTime and t.id<@cursorId))`);
      }
      type HistoryRow = TableRow & { outcome: string | null; history_time: number; tournament_slug: string | null; tournament_name: string | null };
      const rows = db.prepare(`select ${tableColumns},${when} as history_time,
        json_extract(t.state_json,'$.match.winnerSeat','$.winnerSeat','$.turn','$.match.games') as outcome,
        tr.web_slug as tournament_slug,tr.name as tournament_name
        from remote_tables t left join tournament_matches tm on tm.id=t.tournament_match_id
        left join tournaments tr on tr.id=tm.tournament_id and tr.guild_id=t.guild_id where ${where.join(" and ")} order by ${when} desc,t.id desc limit @limit`).all(params) as HistoryRow[];
      const page = rows.slice(0, limit);
      const iso = (ms: number | null) => ms == null ? null : new Date(ms).toISOString();
      const items = page.map((row): RemoteHistoryItem => {
        const [matchWinner, stateWinner, turn, games] = row.outcome ? JSON.parse(row.outcome) as [number | null, number | null, number | null, { winnerSeat: number | null }[] | null] : [null, null, null, null];
        const winnerSeat = typeof matchWinner === "number" ? matchWinner : row.best_of !== 3 && typeof stateWinner === "number" ? stateWinner : null;
        const wins = Array.from({ length: row.seat_count }, (_, seat) => (games ?? []).filter(game => game.winnerSeat === seat).length);
        const metadata = table(row);
        return { remote: true, slug: row.slug, cursor: Buffer.from(JSON.stringify({ t: row.history_time, id: row.id })).toString("base64url"), name: "Remote Duel", seatCount: row.seat_count, tableType: row.seat_count === 2 ? "1v1" : row.seat_count === 3 ? "ffa3" : "ffa4",
          formatId: metadata.format?.id ?? "normal", bestOf: (row.best_of ?? 1) as 1 | 3, visibility: row.visibility, status: "ended",
          tournament: row.tournament_match_id != null ? { slug: row.tournament_slug, name: row.tournament_name } : null,
          createdAt: iso(row.created_at), startedAt: iso(row.started_at), endedAt: iso(row.ended_at),
          durationMs: row.started_at != null && row.ended_at != null ? Math.max(0, row.ended_at - row.started_at) : null,
          turnCount: typeof turn === "number" ? turn : null, endReason: row.end_reason,
          mySeat: metadata.seats.find(s => s.userId === userId)?.seat ?? null, winnerSeat, wins,
          seats: metadata.seats.map(s => ({ seat: s.seat, displayName: s.displayName, bot: s.bot,
            result: winnerSeat === null ? null : s.seat === winnerSeat ? "win" : "loss" })) };
      });
      return { items, canSeeAll, nextCursor: rows.length > limit && items.length ? items[items.length - 1]!.cursor : null };
    },
    /**
     * An ended table as steps: the board before the first event, then each event with the patch it caused.
     * A player sees their own seats' private cards; an admin or any other viewer gets the spectator projection.
     * Same guild scope and privacy as the live views: a private table is only for its players and admins.
     */
    replayFrames(slug: string, guildId: string, userId: number): RemoteReplay {
      const frames = replayFrames(readReplay(slug, guildId, userId));
      let step = frames.next();
      while (!step.done) step = frames.next();
      return step.value;
    },
    /** The web path yields every ~8 ms while rebuilding a cold replay, so other requests can run. */
    async replayFramesAsync(slug: string, guildId: string, userId: number): Promise<RemoteReplay> {
      const saved = readReplay(slug, guildId, userId, true);
      if (saved.cached) return saved.cached;
      if (saved.pending) return saved.pending;
      const rebuild = (async () => {
        const frames = replayFrames(saved);
        let slice = performance.now(), step = frames.next();
        while (!step.done) {
          if (performance.now() - slice >= 8) { await setImmediate(); slice = performance.now(); }
          step = frames.next();
        }
        return step.value;
      })();
      saved.rebuilds.set(saved.key, rebuild);
      try { return await rebuild; }
      finally { saved.rebuilds.delete(saved.key); }
    },
    replay(slug: string, guildId: string, userId: number): RemoteState {
      return db.transaction(() => {
        const row = load(slug, guildId); member(row, userId);
        return projectRemoteState(replayState(row),privateSeats(row,userId));
      })();
    },
    /**
     * A seated player is still here (camera on, or recent input). Resets the idle clock and clears a pending warning.
     * It adds no event and does not move last_seq, so no client has to resync for it.
     */
    touch(slug: string, guildId: string, userId: number, now = Date.now()): { lastEventAt: number } {
      return transaction(() => {
        const row = load(slug, guildId); member(row, userId); assertOpen(row, now);
        db.prepare("update remote_tables set last_event_at=?,idle_warning_at=null where id=?").run(now, row.id);
        return { lastEventAt: now };
      });
    },
    /** Fast clock sweep for tables that have no incoming actions. Do not take a write lock when nothing is due. */
    sweepMatchTime(now = Date.now(), seatedUserId?: number): RemoteTable[] {
      return dueMatchTimes(now, seatedUserId).length ? transaction(() => settleDueMatchTimes(dueMatchTimes(now, seatedUserId), now)) : [];
    },
    /** Warnings append an event but deliberately leave last_event_at unchanged. Presence never calls this service's writes. */
    sweepIdle(now = Date.now()): RemoteTable[] {
      return transaction(() => {
        const changed = settleDueMatchTimes(dueMatchTimes(now), now);
        db.prepare("delete from remote_spectators where last_seen_at<=?").run(now - REMOTE_SPECTATOR_SLOT_MS);
        db.prepare("delete from remote_spectator_tabs where last_seen_at<=?").run(now - REMOTE_SPECTATOR_SLOT_MS);
        // Admin watches that ended write their "stopped" line here when no one else touched the table.
        const watched = db.prepare("select distinct w.table_id as id from remote_admin_watch w").all() as { id: number }[];
        for (const { id } of watched) {
          const found = db.prepare(`select ${tableColumns} from remote_tables t where t.id=?`).get(id) as TableRow | undefined;
          if (found && settleAdminWatch(found, now)) changed.push(table(loadTable(found.slug, found.guild_id)));
        }
        // The existing WS sweep publishes every changed table, including timer transitions.
        const sidingRows = db.prepare(`select slug,guild_id,seat_count,json_extract(state_json,'$.match') as match_json from remote_tables where status='active'
          and (json_extract(state_json,'$.match.phase')='siding' or json_extract(state_json,'$.match.opening.deadline') is not null and json_extract(state_json,'$.match.opening.chosenSeat') is null)`)
          .all() as { slug: string; guild_id: string; seat_count: SeatCount; match_json: string }[];
        for (const candidate of sidingRows) {
          if (!remoteSideTimeoutDue({ match: JSON.parse(candidate.match_json) as RemoteMatch, seatCount: candidate.seat_count }, now)) continue;
          const row = load(candidate.slug, candidate.guild_id);
          const before = readState(row);
          writeSideTimeout(row, before, Math.max(now, before.updatedAt));
          changed.push(table(loadTable(row.slug, row.guild_id)));
        }
        const due = db.prepare(`select ${tableColumns} from remote_tables t where t.status!='ended' and t.last_event_at<=? and not ${REMOTE_NO_IDLE_LIMIT_SQL}`).all(now - REMOTE_IDLE_WARNING_MS) as TableRow[];
        for (const row of due) {
          // A table that started less than the close time ago is never closed as idle, whatever its last event says.
          if (idleExpired(row, now)) closeIdle(row, now);
          else if (row.idle_warning_at === null) {
            append(row, { type: "idle.warning", closesAt: row.last_event_at + REMOTE_IDLE_CLOSE_MS }, now, null, null, false);
            db.prepare("update remote_tables set idle_warning_at=? where id=?").run(now, row.id);
          } else continue;
          changed.push(table(loadTable(row.slug, row.guild_id)));
        }
        return changed;
      });
    },
  };
  return api;
}
export type RemoteDuelService = ReturnType<typeof createRemoteDuelService>;
