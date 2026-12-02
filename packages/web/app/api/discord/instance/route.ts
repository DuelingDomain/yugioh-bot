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

/** The person's running duel at another table (another voice channel, a DM, the website), for "Return to your table". */
function activeElsewhere(instanceId: string, guildId: string, userId: number): ActivityElsewhere | null {
  return (getDb().prepare(`select t.slug,t.status from remote_tables t join remote_seats s on s.table_id=t.id and s.user_id=?
    where t.guild_id=? and t.status='active' and t.solo=0 and (t.discord_instance_id is null or t.discord_instance_id!=?)
    order by t.last_event_at desc limit 1`).get(userId, guildId, instanceId) as ActivityElsewhere | undefined) ?? null;
}

/**
 * DuelCam voice-channel routing (plan §5.2). Body `{ instanceId, channelId?, guildId? }` from the Discord SDK.
 * Every call checks the person in (instancePresence: they may watch the table when it is private; a seat of someone who
 * stopped checking in frees in a lobby) and answers the live table of this Activity instance or null, the names of seated
 * players who are away from a running duel (`away`), and the person's running duel at another table (`elsewhere`).
 * - `enter` (what DuelCam does when it opens): one transaction finds the instance's table, or makes one with the website's
 *   defaults (1v1, the first open format, tap reading, public to the channel) and binds it. With `enter: true` the person takes
 *   an open seat of a lobby; `false` (they left their seat before) only finds or makes the table. A full or running table: they
 *   watch. With a running duel elsewhere nothing is made or taken unless `stay` is true (the launch pad asks first).
 *   Two people who open DuelCam at the same moment get one table (BEGIN IMMEDIATE and the live-instance unique index).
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
    let replaced: string[] = [];
    const result = db.transaction(() => {
      let existing = liveTable(instanceId, actor.guildId, actor.userId);
      const before = existing ? { slug: existing.slug, seatsTaken: existing.seatsTaken, hostedByMe: existing.hostedByMe } : null;
      const away = existing ? actor.remote.instancePresence(existing.slug, actor.guildId, actor.userId).away : [];
      if (existing) existing = liveTable(instanceId, actor.guildId, actor.userId);
      // A seat that freed (or a table that ended) changes what the others see.
      const changed = !!before && (existing?.slug !== before.slug || existing.seatsTaken !== before.seatsTaken);
      const elsewhere = existing?.mySeat != null ? null : activeElsewhere(instanceId, actor.guildId, actor.userId);
      const base = { away, elsewhere, changed: changed ? before!.slug : null };
      if (lookup || (elsewhere && body.stay !== true && body.create === undefined)) return { ...base, table: existing, created: false, seated: false };
      if (existing) {
        if (body.enter !== true || existing.status !== "lobby" || existing.mySeat !== null || existing.seatsTaken >= existing.seatCount) return { ...base, table: existing, created: false, seated: false };
        // An open seat: take it. A refusal leaves the person watching; it never fails the open.
        try { actor.remote.join(existing.slug, actor.guildId, actor.userId, actor.displayName); }
        catch (error) { if (error instanceof RemoteDuelError) return { ...base, table: existing, created: false, seated: false }; throw error; }
        return { ...base, table: liveTable(instanceId, actor.guildId, actor.userId)!, created: false, seated: true };
      }
      const room = actor.remote.create({ replaceEmptyLobbies: slugs => { replaced = slugs; }, maxLiveRooms: remoteMaxLiveRooms(), guildId: actor.guildId, userId: actor.userId,
        displayName: actor.displayName, gameId: "ygo", seatCount: remoteSeatCount(create.seatCount ?? 2), format: create.format ?? REMOTE_OPEN_FORMATS[0], rules: create.rules,
        // A voice-channel table is public by default, so the channel can watch (owner decision: spectators on).
        visibility: (create.visibility as RemoteVisibility | undefined) ?? "public", matchTimeMinutes: create.matchTimeMinutes,
        showCardsSetFromDeck: create.showCardsSetFromDeck as boolean | undefined });
      db.prepare("update remote_tables set discord_instance_id=?,discord_channel_id=?,discord_guild_id=? where slug=?")
        .run(instanceId, check.instance.channelId, check.instance.guildId, room.slug);
      actor.remote.instancePresence(room.slug, actor.guildId, actor.userId);
      return { ...base, table: liveTable(instanceId, actor.guildId, actor.userId)!, created: true, seated: true };
    }).immediate();
    const notify = [...new Set([...(result.created || result.seated ? [result.table!.slug] : []), ...(result.changed ? [result.changed] : []), ...replaced])];
    await Promise.all(notify.map(slug => notifyRemoteChange(slug, actor.guildId)));
    const { changed: _changed, ...answer } = result;
    if (lookup) return remoteJson({ table: answer.table, away: answer.away, elsewhere: answer.elsewhere });
    return remoteJson(answer, result.created ? 201 : 200);
  } catch (error) { return remoteError(error); }
}
