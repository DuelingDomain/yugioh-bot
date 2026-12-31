import { recordProductEvent } from "@yugidraft/shared/analytics";
import { recordPresence } from "@yugidraft/shared/presence";
import { REMOTE_OPEN_FORMATS, RemoteDuelError, remoteAssert, type RemoteVisibility } from "@yugidraft/shared/remote";
import { getDb } from "@/lib/db";
import type { ActivityElsewhere, ActivityInstanceTable } from "@/lib/activity/instance-types";
import { verifyActivityInstance } from "@/lib/activity/verify-instance";
import { isDiscordActivityEnabled } from "@/lib/discord-activity-token";
import { notifyRemoteChange, remoteBody, remoteError, remoteJson, remoteMaxLiveRooms, remoteSeatCount, requireRemoteActor } from "@/lib/remote-duels";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Row = { id: number; slug: string; status: "lobby" | "active"; seat_count: number; visibility: RemoteVisibility; created_by: number; format_json: string | null };

function withRetry(response: Response, seconds?: number) { if (seconds) response.headers.set("Retry-After", String(seconds)); return response; }
const snowflake = (value: unknown) => value === undefined || value === null || (typeof value === "string" && /^[0-9]{1,25}$/.test(value));

function liveTable(instanceId: string, guildId: string, userId: number): ActivityInstanceTable | null {
  const db = getDb();
  const row = db.prepare(`select id,slug,status,seat_count,visibility,created_by,format_json from remote_tables
    where discord_instance_id=? and guild_id=? and status!='ended'`).get(instanceId, guildId) as Row | undefined;
  if (!row) return null;
  const humans = db.prepare("select seat,user_id from remote_seats where table_id=?").all(row.id) as { seat: number; user_id: number }[];
  const bots = (db.prepare("select count(*) as n from remote_bot_seats where table_id=?").get(row.id) as { n: number }).n;
  let formatId: string | null = null;
  try { formatId = row.format_json ? (JSON.parse(row.format_json) as { id?: string }).id ?? null : null; } catch { formatId = null; }
  return { slug: row.slug, status: row.status, seatCount: row.seat_count, seatsTaken: humans.length + bots, visibility: row.visibility,
    mySeat: humans.find(seat => seat.user_id === userId)?.seat ?? null, hostedByMe: row.created_by === userId, formatId };
}

/** A private table lets in only its players and its host; other people of the voice channel get no seat, no view and no code. */
const shutOut = (table: ActivityInstanceTable) => table.visibility === "private" && table.mySeat === null && !table.hostedByMe;

/** The person's running duel at another table (another voice channel, a DM, the website), for "Return to your table". */
function activeElsewhere(instanceId: string, guildId: string, userId: number): ActivityElsewhere | null {
  return (getDb().prepare(`select t.slug,t.status from remote_tables t join remote_seats s on s.table_id=t.id and s.user_id=?
    where t.guild_id=? and t.status='active' and t.solo=0 and (t.discord_instance_id is null or t.discord_instance_id!=?)
    order by t.last_event_at desc limit 1`).get(userId, guildId, instanceId) as ActivityElsewhere | undefined) ?? null;
}

/** After a finished match, the channel waits this long for a rematch before a new opener makes a new table. */
const REMATCH_HOLD_MS = 2 * 60_000;
/** An asked rematch holds the channel while someone answered in the last 5 minutes; an abandoned request frees it. */
const REMATCH_ASKED_HOLD_MS = 5 * 60_000;
/**
 * The channel's last table, while it may still become a rematch: it ended with a finished match and a rematch is asked, not
 * declined and answered less than REMATCH_ASKED_HOLD_MS ago, or nobody asked yet and it ended less than REMATCH_HOLD_MS ago. Then DuelCam opens that table (result screen,
 * Rematch) instead of a new one, so the rematch can still take the channel (openRematchTable needs no live table here).
 */
function rematchHold(instanceId: string, guildId: string, userId: number, now: number): { slug: string; shutOut: boolean } | null {
  const last = getDb().prepare(`select t.slug,t.ended_at,t.end_reason,t.started_at,r.table_id as asked,r.declined_by,r.new_slug,r.updated_at,
    t.visibility='private' and t.created_by!=? and not exists(select 1 from remote_seats s where s.table_id=t.id and s.user_id=?) as shut_out from remote_tables t
    left join remote_rematches r on r.table_id=t.id where t.discord_instance_id=? and t.guild_id=? and t.status='ended'
    order by t.ended_at desc,t.id desc limit 1`).get(userId, userId, instanceId, guildId) as { slug: string; ended_at: number; end_reason: string | null; started_at: number | null; asked: number | null; declined_by: number | null; new_slug: string | null; updated_at: number | null; shut_out: number } | undefined;
  if (!last || (last.end_reason !== "game" && last.end_reason !== "forfeit") || last.started_at === null || last.new_slug) return null;
  const open = last.asked !== null ? last.declined_by === null && (last.updated_at ?? 0) > now - REMATCH_ASKED_HOLD_MS : last.ended_at > now - REMATCH_HOLD_MS;
  return open ? { slug: last.slug, shutOut: !!last.shut_out } : null;
}

/**
 * DuelCam voice-channel routing (plan §5.2). Body `{ instanceId, channelId?, guildId? }` from the Discord SDK.
 * Every call checks the person in (instancePresence: they may watch the table when it is private; a seat of someone who
 * stopped checking in frees in a lobby) and answers the live table of this Activity instance or null, the names of seated
 * players who are away from a running duel (`away`), and the person's running duel at another table (`elsewhere`).
 * Check-ins are written only when Discord verified the instance (DISCORD_ACTIVITY_BOT_TOKEN); unverified ids grant nothing.
 * - `enter` (what DuelCam does when it opens): one transaction finds the instance's table, or makes one with the website's
 *   defaults (1v1, the first open format, tap reading, public to the channel) and binds it. With `enter: true` the person takes
 *   an open seat of a lobby. `false` (they left their seat before) takes no seat at an existing table; when the channel has no
 *   table, they are the only one here, so it is made for them (on purpose). A full or running table: they watch. A lobby past
 *   the idle close is closed first. With a running duel elsewhere nothing is made or taken unless `stay` is true (the launch
 *   pad asks first). After a finished match the channel's ended table is answered as `hold` while a rematch may still come.
 *   Two people who open DuelCam at the same moment get one table (BEGIN IMMEDIATE and the live-instance unique index).
 *   A private table answers `privateTable: true` and no table to a person with no seat there who is not its host; the launch
 *   pad then offers their own table or a table code.
 * - `create` (settings for a new table, the older Start table): makes the table, or answers the one another person made first.
 * The channel and server ids are labels only (from Discord when DISCORD_ACTIVITY_BOT_TOKEN is set, see verify-instance.ts):
 * the table lives in the one community (DISCORD_GUILD_ID). In a DM or group DM there is no server id; it works the same.
 * Activity sessions only; 404 unless DISCORD_ACTIVITY_ENABLED=1.
 */
export async function POST(request: Request) {
  if (!isDiscordActivityEnabled()) return remoteJson({ error: "Not found" }, 404);
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  if (actor.source !== "discord_activity") return remoteJson({ error: "Not found" }, 404);
  try {
    const body = await remoteBody(request, ["instanceId", "channelId", "guildId", "create", "enter", "stay"]);
    remoteAssert(typeof body.instanceId === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(body.instanceId), "Invalid Activity instance");
    remoteAssert(snowflake(body.channelId) && snowflake(body.guildId), "Invalid Discord channel or server");
    remoteAssert(body.enter === undefined || typeof body.enter === "boolean", "Invalid enter setting");
    remoteAssert(body.stay === undefined || typeof body.stay === "boolean", "Invalid stay setting");
    const instanceId = body.instanceId as string;
    // With DISCORD_ACTIVITY_BOT_TOKEN, Discord proves that this person is in the instance and names its channel and server.
    const check = await verifyActivityInstance(instanceId, actor.discordUserId, { channelId: body.channelId as string | undefined, guildId: body.guildId as string | undefined });
    if (!check.ok) return withRetry(remoteJson({ error: check.error }, check.status), check.retryAfter);
    const lookup = body.create === undefined && body.enter === undefined;
    const create = (body.create ?? {}) as Record<string, unknown> | null;
    remoteAssert(!!create && typeof create === "object" && !Array.isArray(create), "Invalid table settings");
    const allowed = new Set(["seatCount", "format", "rules", "visibility", "matchTimeMinutes", "showCardsSetFromDeck"]);
    remoteAssert(Object.keys(create).every(key => allowed.has(key)), "Invalid table settings");
    remoteAssert(create.visibility === undefined || create.visibility === "public" || create.visibility === "private", "Invalid visibility");
    remoteAssert(create.showCardsSetFromDeck === undefined || typeof create.showCardsSetFromDeck === "boolean", "Invalid Deck publicity setting");
    const db = getDb();
    const record = check.verified;
    const result = db.transaction(() => {
      const now = Date.now();
      let existing = liveTable(instanceId, actor.guildId, actor.userId);
      recordPresence(db, actor.userId, existing?.status === "active" ? "/discord/remote/[slug]" : "/discord", now);
      if (!lookup) recordProductEvent(db, "activity_opened", actor.userId, { inServer: Boolean(check.instance.guildId) });
      const before = existing ? { slug: existing.slug, seatsTaken: existing.seatsTaken } : null;
      // A lobby past the idle close that the sweep has not closed yet: close it, never open a dead table.
      if (existing?.status === "lobby" && actor.remote.closeIdleLobby(existing.slug, actor.guildId, now)) existing = null;
      const away = existing && record ? actor.remote.instancePresence(existing.slug, actor.guildId, actor.userId, now, { admit: !shutOut(existing) }).away : [];
      if (existing) existing = liveTable(instanceId, actor.guildId, actor.userId);
      // A seat that freed (or a table that ended) changes what the others see.
      const changed = !!before && (existing?.slug !== before.slug || existing.seatsTaken !== before.seatsTaken);
      const elsewhere = existing?.mySeat != null ? null : activeElsewhere(instanceId, actor.guildId, actor.userId);
      const held = existing ? null : rematchHold(instanceId, actor.guildId, actor.userId, now);
      const hold = held && { slug: held.slug };
      // A private channel table (or its held rematch) answers nothing about itself to a person it keeps out.
      if ((existing && shutOut(existing)) || held?.shutOut)
        return { away: [], elsewhere, hold: null, changed: changed ? before!.slug : null, table: null, privateTable: true, created: false, seated: false };
      // The people of the channel keep watching the held table (a private one too) while they wait for the rematch.
      if (hold && record) actor.remote.instancePresence(hold.slug, actor.guildId, actor.userId, now);
      const base = { away, elsewhere, hold, changed: changed ? before!.slug : null };
      if (lookup || (elsewhere && body.stay !== true && body.create === undefined) || (hold && body.create === undefined)) return { ...base, table: existing, created: false, seated: false };
      if (existing) {
        if (body.enter !== true || existing.status !== "lobby" || existing.mySeat !== null || existing.seatsTaken >= existing.seatCount) return { ...base, table: existing, created: false, seated: false };
        // An open seat: take it. A refusal leaves the person watching; it never fails the open.
        try { actor.remote.join(existing.slug, actor.guildId, actor.userId, actor.displayName); }
        catch (error) { if (error instanceof RemoteDuelError) return { ...base, table: existing, created: false, seated: false }; throw error; }
        return { ...base, table: liveTable(instanceId, actor.guildId, actor.userId)!, created: false, seated: true };
      }
      // No replaceEmptyLobbies here: opening DuelCam must not close the person's other lobbies (another channel, the website).
      const room = actor.remote.create({ maxLiveRooms: remoteMaxLiveRooms(), guildId: actor.guildId, userId: actor.userId, source: "discord_activity",
        displayName: actor.displayName, gameId: "ygo", seatCount: remoteSeatCount(create.seatCount ?? 2), format: create.format ?? REMOTE_OPEN_FORMATS[0], rules: create.rules,
        // A voice-channel table is public by default, so the channel can watch (owner decision: spectators on).
        visibility: (create.visibility as RemoteVisibility | undefined) ?? "public", matchTimeMinutes: create.matchTimeMinutes,
        showCardsSetFromDeck: create.showCardsSetFromDeck as boolean | undefined });
      db.prepare("update remote_tables set discord_instance_id=?,discord_channel_id=?,discord_guild_id=?,source='discord_activity' where slug=?")
        .run(instanceId, check.instance.channelId, check.instance.guildId, room.slug);
      if (record) actor.remote.instancePresence(room.slug, actor.guildId, actor.userId, now);
      return { ...base, table: liveTable(instanceId, actor.guildId, actor.userId)!, created: true, seated: true };
    }).immediate();
    const notify = [...new Set([...(result.created || result.seated ? [result.table!.slug] : []), ...(result.changed ? [result.changed] : [])])];
    await Promise.all(notify.map(slug => notifyRemoteChange(slug, actor.guildId)));
    const { changed: _changed, ...answer } = result;
    if (lookup) return remoteJson({ table: answer.table, away: answer.away, elsewhere: answer.elsewhere, hold: answer.hold, ...("privateTable" in answer ? { privateTable: true } : {}) });
    return remoteJson(answer, result.created ? 201 : 200);
  } catch (error) { return remoteError(error); }
}
