import { remoteAssert, type RemoteVisibility } from "@yugidraft/shared/remote";
import { getDb } from "@/lib/db";
import type { ActivityInstanceTable } from "@/lib/activity/instance-types";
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

/**
 * DuelCam voice-channel routing (plan §5.2). Body `{ instanceId, channelId?, guildId? }` from the Discord SDK.
 * Answers the live table bound to this Activity instance, or null. With `create` (the launch pad's Start table), it makes
 * a new table and binds it to the instance in one transaction; when another person was first, it answers that table.
 * The channel and server ids are labels only (from Discord when DISCORD_ACTIVITY_BOT_TOKEN is set, see verify-instance.ts):
 * the table lives in the one community (DISCORD_GUILD_ID).
 * Activity sessions only; 404 unless DISCORD_ACTIVITY_ENABLED=1.
 */
export async function POST(request: Request) {
  if (!isDiscordActivityEnabled()) return remoteJson({ error: "Not found" }, 404);
  const actor = await requireRemoteActor(); if (!actor.ok) return actor.response;
  if (actor.source !== "discord_activity") return remoteJson({ error: "Not found" }, 404);
  try {
    const body = await remoteBody(request, ["instanceId", "channelId", "guildId", "create"]);
    remoteAssert(typeof body.instanceId === "string" && /^[A-Za-z0-9_-]{1,120}$/.test(body.instanceId), "Invalid Activity instance");
    remoteAssert(snowflake(body.channelId) && snowflake(body.guildId), "Invalid Discord channel or server");
    const instanceId = body.instanceId as string;
    // With DISCORD_ACTIVITY_BOT_TOKEN, Discord proves that this person is in the instance and names its channel and server.
    const check = await verifyActivityInstance(instanceId, actor.discordUserId, { channelId: body.channelId as string | undefined, guildId: body.guildId as string | undefined });
    if (!check.ok) return withRetry(remoteJson({ error: check.error }, check.status), check.retryAfter);
    if (body.create === undefined) return remoteJson({ table: liveTable(instanceId, actor.guildId, actor.userId) });

    const create = body.create as Record<string, unknown> | null;
    remoteAssert(!!create && typeof create === "object" && !Array.isArray(create), "Invalid table settings");
    const allowed = new Set(["seatCount", "format", "rules", "visibility", "matchTimeMinutes", "showCardsSetFromDeck"]);
    remoteAssert(Object.keys(create).every(key => allowed.has(key)), "Invalid table settings");
    remoteAssert(create.visibility === undefined || create.visibility === "public" || create.visibility === "private", "Invalid visibility");
    remoteAssert(create.showCardsSetFromDeck === undefined || typeof create.showCardsSetFromDeck === "boolean", "Invalid Deck publicity setting");
    const db = getDb();
    let replaced: string[] = [];
    const result = db.transaction(() => {
      const existing = liveTable(instanceId, actor.guildId, actor.userId);
      if (existing) return { table: existing, created: false };
      const room = actor.remote.create({ replaceEmptyLobbies: slugs => { replaced = slugs; }, maxLiveRooms: remoteMaxLiveRooms(), guildId: actor.guildId, userId: actor.userId,
        displayName: actor.displayName, gameId: "ygo", seatCount: remoteSeatCount(create.seatCount), format: create.format, rules: create.rules,
        // A voice-channel table is public by default, so the channel can watch (owner decision: spectators on).
        visibility: (create.visibility as RemoteVisibility | undefined) ?? "public", matchTimeMinutes: create.matchTimeMinutes,
        showCardsSetFromDeck: create.showCardsSetFromDeck as boolean | undefined });
      db.prepare("update remote_tables set discord_instance_id=?,discord_channel_id=?,discord_guild_id=? where slug=?")
        .run(instanceId, check.instance.channelId, check.instance.guildId, room.slug);
      return { table: liveTable(instanceId, actor.guildId, actor.userId)!, created: true };
    }).immediate();
    if (result.created) await Promise.all([result.table.slug, ...replaced].map(slug => notifyRemoteChange(slug, actor.guildId)));
    return remoteJson(result, result.created ? 201 : 200);
  } catch (error) { return remoteError(error); }
}
