import { log } from "@yugidraft/shared/observability";
import { createRateLimiter } from "@/lib/rate-limit";

/** What Discord says about one running Activity instance: where it runs. */
export type VerifiedInstance = { channelId: string | null; guildId: string | null };
export type InstanceCheck =
  | { ok: true; instance: VerifiedInstance; verified: boolean }
  | { ok: false; status: 403 | 404 | 429 | 503; error: string; retryAfter?: number };
type Entry = { fetchedAt: number; channelId: string | null; guildId: string | null; users: Set<string> };

const CACHE_MS = 30_000;
const cache = new Map<string, Entry>();
const take = createRateLimiter(60_000);
let warnedUnverified = false;
const snowflake = (value: unknown): string | null => typeof value === "string" && /^[0-9]{1,25}$/.test(value) ? value : null;

/** Discord's answer for one instance, or a failure. Never echoes Discord's body. */
async function fetchInstance(applicationId: string, token: string, instanceId: string, now: number): Promise<Entry | Extract<InstanceCheck, { ok: false }>> {
  let response: Response;
  try {
    response = await fetch(`https://discord.com/api/v10/applications/${applicationId}/activity-instances/${encodeURIComponent(instanceId)}`, {
      cache: "no-store", signal: AbortSignal.timeout(5000), headers: { Authorization: `Bot ${token}` } });
  } catch { return { ok: false, status: 503, error: "discord_unavailable" }; }
  // 404: the instance is not running, or it belongs to another application.
  if (response.status === 404) return { ok: false, status: 404, error: "instance_not_found" };
  if (!response.ok) { log("warn", "[discord-activity] instance check failed", { status: response.status }); return { ok: false, status: 503, error: "discord_unavailable" }; }
  const body = await response.json().catch(() => null) as { instance_id?: unknown; location?: { channel_id?: unknown; guild_id?: unknown }; users?: unknown } | null;
  if (!body || body.instance_id !== instanceId || !Array.isArray(body.users)) return { ok: false, status: 503, error: "discord_unavailable" };
  const entry: Entry = { fetchedAt: now, channelId: snowflake(body.location?.channel_id), guildId: snowflake(body.location?.guild_id),
    users: new Set(body.users.filter((user): user is string => typeof user === "string")) };
  if (cache.size >= 1000) for (const [key, value] of cache) if (value.fetchedAt + CACHE_MS <= now) cache.delete(key);
  if (cache.size < 1000) cache.set(instanceId, entry);
  return entry;
}

/**
 * Proves that the asking Discord user is in this Activity instance before the instance gets a table. With
 * DISCORD_ACTIVITY_BOT_TOKEN set: GET /applications/{id}/activity-instances/{instance} (Bot token); the user must be in
 * `users`, and the channel and server ids come from Discord's answer, never from the client (answers kept 30 s; a user
 * missing from an older cached answer makes one fresh lookup). Without the token: the client's ids are used as labels
 * after the route's format check, and one warning is logged. Both ways have a per-user rate limit.
 */
export async function verifyActivityInstance(instanceId: string, discordUserId: string | null, claimed: { channelId?: string; guildId?: string },
  env: NodeJS.ProcessEnv = process.env, now = Date.now()): Promise<InstanceCheck> {
  // DuelCam checks in every 20 s, and every 4 s on a finished table that waits for a rematch (15 a minute); the limit only stops floods and repeated Discord lookups.
  const retry = take([[`activity-instance:${discordUserId ?? "none"}`, 30]], now);
  if (retry !== null) return { ok: false, status: 429, error: "rate_limited", retryAfter: retry };
  const token = env.DISCORD_ACTIVITY_BOT_TOKEN?.trim(), applicationId = env.DISCORD_ACTIVITY_CLIENT_ID?.trim();
  if (!token || !applicationId) {
    if (!warnedUnverified) { warnedUnverified = true; log("warn", "[discord-activity] DISCORD_ACTIVITY_BOT_TOKEN is not set: Activity instances are not verified with Discord"); }
    return { ok: true, verified: false, instance: { channelId: claimed.channelId ?? null, guildId: claimed.guildId ?? null } };
  }
  if (!discordUserId) return { ok: false, status: 403, error: "not_in_instance" };
  let entry: Entry | Extract<InstanceCheck, { ok: false }> | undefined = cache.get(instanceId);
  if (entry && entry.fetchedAt + CACHE_MS <= now) { cache.delete(instanceId); entry = undefined; }
  const cached = !!entry;
  entry ??= await fetchInstance(applicationId, token, instanceId, now);
  if ("ok" in entry) return entry;
  if (!entry.users.has(discordUserId) && cached) {
    cache.delete(instanceId);
    entry = await fetchInstance(applicationId, token, instanceId, now);
    if ("ok" in entry) return entry;
  }
  if (!entry.users.has(discordUserId)) return { ok: false, status: 403, error: "not_in_instance" };
  return { ok: true, verified: true, instance: { channelId: entry.channelId, guildId: entry.guildId } };
}

/** Test hook: forget cached answers and the one-time warning. */
export function resetActivityInstanceChecks() { cache.clear(); warnedUnverified = false; }
