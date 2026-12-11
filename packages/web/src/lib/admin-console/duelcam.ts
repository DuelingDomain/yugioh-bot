import type Database from "better-sqlite3";
import { getDb } from "@/lib/db";
import { env } from "@/lib/env";
import { addDays, resolveDuelRange } from "./duel-range";
import { adminGate, adminJson, failed, notConfigured, ok } from "./section";
import { easternDayKey, easternHour } from "./time";
import type { DuelRangeInfo } from "./types";

export interface DuelCamAnalyticsData {
  timezone: "America/New_York";
  range: DuelRangeInfo;
  includeBots: boolean;
  summary: {
    activePlayersDiscord: number;
    activePlayersWeb: number;
    uniqueDiscordServers: number;
    activityOpens: number;
    discordSignups: number;
    webSignups: number;
    duelcamDuels: number;
    duelcamSolo: number;
    webRemoteDuels: number;
    engineDuels: number;
    cameraReports: number;
  };
  funnel: {
    activityOpens: number;
    lobbiesCreated: number;
    duelsStarted: number;
    duelsCompleted: number;
  };
  modes: { oneVsOne: number; multi: number; solo: number };
  features: {
    rememberedWebcams: number;
    autodetectUsers: number;
    pipUsers: number;
    phoneCompanionUsers: number;
    webcamCompanionUsers: number;
  };
  perDay: { day: string; duelcam: number; webRemote: number; engine: number }[];
  perHour: number[];
  recentDiscordSignups: { userId: number; name: string; joinedAt: number }[];
}

const MS = (column: string) => `cast(round((julianday(${column}) - 2440587.5) * 86400000) as integer)`;
const iso = (ms: number) => new Date(ms).toISOString();

function countProductEvent(db: Database.Database, name: string, fromMs: number, toMs: number, extraWhere = "", extraParams: Record<string, unknown> = {}): number {
  const row = db.prepare(`select count(*) as n from product_events where name = @name and occurred_at >= @fromMs and occurred_at < @toMs ${extraWhere}`)
    .get({ name, fromMs, toMs, ...extraParams }) as { n: number };
  return row.n;
}

function countDistinctFeatureUsers(db: Database.Database, feature: string, fromMs: number, toMs: number): number {
  const row = db.prepare(`
    select count(distinct user_id) as n from product_events
    where name = 'remote_feature_used' and occurred_at >= @fromMs and occurred_at < @toMs
      and json_extract(props_json, '$.feature') = @feature`)
    .get({ feature, fromMs, toMs }) as { n: number };
  return row.n;
}

export function loadDuelCamAnalytics(db: Database.Database, guild: string, range: DuelRangeInfo, includeBots: boolean): DuelCamAnalyticsData {
  const fromMs = range.fromMs;
  const toMs = range.toMs;
  const fromIso = iso(fromMs);
  const toIso = iso(toMs);
  const all = includeBots ? 1 : 0;

  const remoteRows = db.prepare(`
    select t.id, t.source, t.discord_instance_id, t.discord_guild_id, t.solo, t.seat_count,
      t.status, t.created_at, t.started_at, t.ended_at, t.end_reason,
      exists(select 1 from remote_bot_seats rb where rb.table_id = t.id) as has_bot
    from remote_tables t
    where t.guild_id = @guild and t.created_at >= @fromMs and t.created_at < @toMs`)
    .all({ guild, fromMs, toMs }) as {
      id: number; source: string; discord_instance_id: string | null; discord_guild_id: string | null;
      solo: number; seat_count: number; status: string; created_at: number; started_at: number | null;
      ended_at: number | null; end_reason: string | null; has_bot: number;
    }[];

  const servers = new Set<string>();
  let lobbiesCreated = 0;
  let duelcamDuels = 0;
  let duelcamSolo = 0;
  let webRemoteDuels = 0;
  let duelcamCompleted = 0;
  let oneVsOne = 0;
  let multi = 0;
  let solo = 0;
  const perDayMap = new Map<string, { duelcam: number; webRemote: number; engine: number }>();
  const ensureDay = (day: string) => {
    let entry = perDayMap.get(day);
    if (!entry) { entry = { duelcam: 0, webRemote: 0, engine: 0 }; perDayMap.set(day, entry); }
    return entry;
  };
  const perHour = Array.from({ length: 24 }, () => 0);

  for (const r of remoteRows) {
    const isDiscord = r.source === "discord_activity" || r.discord_instance_id !== null;
    if (isDiscord) {
      lobbiesCreated += 1;
      if (r.discord_guild_id) servers.add(r.discord_guild_id);
    }
    if (r.started_at === null || r.started_at < fromMs || r.started_at >= toMs) continue;
    if (!includeBots && r.has_bot === 1) continue;
    const day = easternDayKey(r.started_at);
    if (isDiscord) {
      perHour[easternHour(r.started_at)] += 1;
      ensureDay(day).duelcam += 1;
      if (r.solo === 1) { duelcamSolo += 1; solo += 1; }
      else {
        duelcamDuels += 1;
        if (r.seat_count > 2) multi += 1; else oneVsOne += 1;
      }
      if (r.status === "ended" && (r.end_reason === "game" || r.end_reason === "forfeit")) duelcamCompleted += 1;
    } else {
      ensureDay(day).webRemote += 1;
      webRemoteDuels += 1;
    }
  }

  // Also include Discord duel events from product_events in case older unstarted/pruned tables aged out.
  const activityOpens = countProductEvent(db, "activity_opened", fromMs, toMs);
  const eventStarted = countProductEvent(db, "remote_duel_started", fromMs, toMs, "and json_extract(props_json, '$.source') = 'discord_activity'");
  const eventCompleted = countProductEvent(db, "remote_duel_finished", fromMs, toMs, "and json_extract(props_json, '$.source') = 'discord_activity' and json_extract(props_json, '$.endedBy') in ('game','forfeit')");

  // Engine duels in range (for platform comparison chart).
  const engineRows = db.prepare(`
    select ${MS("d.started_at")} as ms from duels d
    where d.guild_id = @guild and d.kind = 'play' and d.started_at is not null
      and julianday(d.started_at) >= julianday(@fromIso) and julianday(d.started_at) < julianday(@toIso)
      and (@all = 1 or (
        (case when json_valid(d.setup_json) then coalesce(json_extract(d.setup_json, '$.testDuel'), 0) else 0 end) = 0
        and not exists(select 1 from duel_seats bs where bs.duel_id = d.id and bs.is_bot = 1)))`)
    .all({ guild, fromIso, toIso, all }) as { ms: number }[];
  for (const e of engineRows) ensureDay(easternDayKey(e.ms)).engine += 1;

  const activePlayersDiscord = (db.prepare(`
    select count(distinct u) as n from (
      select id as u from users where activity_seen_at >= @fromMs and activity_seen_at < @toMs
      union
      select rs.user_id as u from remote_seats rs join remote_tables t on t.id = rs.table_id
      where t.guild_id = @guild and (t.source = 'discord_activity' or t.discord_instance_id is not null)
        and t.created_at >= @fromMs and t.created_at < @toMs)`).get({ guild, fromMs, toMs }) as { n: number }).n;

  const activePlayersWeb = (db.prepare(`
    select count(distinct u) as n from (
      select id as u from users where last_seen_at >= @fromMs and last_seen_at < @toMs and (last_route is null or last_route not like '/discord%')
      union
      select pl.user_id as u from duel_seats s join players pl on pl.id = s.player_id join duels d on d.id = s.duel_id
      where s.is_bot = 0 and pl.user_id is not null and d.guild_id = @guild and d.kind = 'play'
        and d.started_at is not null and julianday(d.started_at) >= julianday(@fromIso) and julianday(d.started_at) < julianday(@toIso))`)
    .get({ guild, fromMs, toMs, fromIso, toIso }) as { n: number }).n;

  const totalSignups = (db.prepare("select count(*) as n from users where first_sign_in_at >= @fromMs and first_sign_in_at < @toMs").get({ fromMs, toMs }) as { n: number }).n;
  const discordSignups = (db.prepare("select count(*) as n from users where first_sign_in_at >= @fromMs and first_sign_in_at < @toMs and clerk_user_id is null and activity_seen_at is not null").get({ fromMs, toMs }) as { n: number }).n;

  let cameraReports = 0;
  try {
    cameraReports = (db.prepare("select count(*) as n from remote_camera_reports where created_at >= @fromMs and created_at < @toMs").get({ fromMs, toMs }) as { n: number }).n;
  } catch { /* older DB without remote_camera_reports */ }

  let rememberedWebcams = 0;
  try {
    rememberedWebcams = (db.prepare("select count(distinct user_id) as n from remote_camera_devices where last_used_at >= @fromMs and last_used_at < @toMs").get({ fromMs, toMs }) as { n: number }).n;
  } catch { /* table created on first camera remember */ }

  const recentDiscordSignups = (db.prepare(`
    select id as userId, coalesce(display_name, username, 'Duelist') as name, first_sign_in_at as joinedAt
    from users
    where clerk_user_id is null and activity_seen_at is not null and first_sign_in_at is not null
    order by first_sign_in_at desc limit 6`).all() as { userId: number; name: string; joinedAt: number }[]);

  const perDay = Array.from({ length: range.days }, (_, i) => {
    const day = addDays(range.from, i);
    const entry = perDayMap.get(day);
    return { day, duelcam: entry?.duelcam ?? 0, webRemote: entry?.webRemote ?? 0, engine: entry?.engine ?? 0 };
  });

  const startedTotal = Math.max(duelcamDuels + duelcamSolo, eventStarted);
  const completedTotal = Math.max(duelcamCompleted, eventCompleted);

  return {
    timezone: "America/New_York",
    range,
    includeBots,
    summary: {
      activePlayersDiscord,
      activePlayersWeb,
      uniqueDiscordServers: servers.size,
      activityOpens,
      discordSignups,
      webSignups: Math.max(0, totalSignups - discordSignups),
      duelcamDuels,
      duelcamSolo,
      webRemoteDuels,
      engineDuels: engineRows.length,
      cameraReports,
    },
    funnel: {
      activityOpens: Math.max(activityOpens, lobbiesCreated),
      lobbiesCreated: Math.max(lobbiesCreated, startedTotal),
      duelsStarted: startedTotal,
      duelsCompleted: completedTotal,
    },
    modes: { oneVsOne, multi, solo },
    features: {
      rememberedWebcams,
      autodetectUsers: countDistinctFeatureUsers(db, "autodetect_on", fromMs, toMs),
      pipUsers: countDistinctFeatureUsers(db, "pip_mode", fromMs, toMs),
      phoneCompanionUsers: countDistinctFeatureUsers(db, "phone_companion", fromMs, toMs),
      webcamCompanionUsers: countDistinctFeatureUsers(db, "webcam_companion", fromMs, toMs),
    },
    perDay,
    perHour,
    recentDiscordSignups,
  };
}

/** GET /api/admin/console/duelcam?range=today|7d|30d | ?from=&to=, &bots=1 */
export async function duelCamAnalyticsResponse(request: Request): Promise<Response> {
  const gate = await adminGate();
  if (!gate.ok) return gate.response;
  const now = Date.now();
  const guild = env.discordGuildId;
  if (!guild) return adminJson(notConfigured("Set DISCORD_GUILD_ID to load DuelCam analytics.", now));
  const query = new URL(request.url).searchParams;
  const range = resolveDuelRange(query, now);
  if (!range.ok) return adminJson(failed(range.message, now), 400);
  try {
    return adminJson(ok(loadDuelCamAnalytics(getDb(), guild, range.range, query.get("bots") === "1"), now));
  } catch {
    return adminJson(failed("DuelCam analytics could not be read from the database.", now));
  }
}
