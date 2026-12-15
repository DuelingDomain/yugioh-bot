import { clerkClient } from "@clerk/nextjs/server";
import { recordProductEvent } from "@yugidraft/shared/analytics";
import { enqueueJoinRequest, notifyJoinRequest, type JoinRequestNotice } from "@yugidraft/shared/notify";
import { recordPresence } from "@yugidraft/shared/presence";
import { createPlayerService, createUserService } from "@yugidraft/shared/services";
import { getDb } from "./db";
import { isDiscordActivityEnabled, signActivitySession } from "./discord-activity-token";

export { isDiscordActivityEnabled } from "./discord-activity-token";
const DISCORD_API = "https://discord.com/api";

export class ActivityAuthError extends Error {
  constructor(readonly code: "discord_unavailable" | "discord_refused" | "not_configured" | "account_blocked" | "account_check_unavailable", readonly status: number) { super(code); }
}
export type DiscordProfile = { id: string; displayName: string; username?: string };
export type ActivitySignIn = { accessToken: string; sessionToken: string; expiresAt: number; user: { id: number; discordUserId: string; displayName: string } };

/** Discord's display name rules: global name, else the username. Trimmed to the players column's practical size. */
function displayName(profile: { username?: unknown; global_name?: unknown }): string {
  const pick = [profile.global_name, profile.username].find(value => typeof value === "string" && value.trim());
  return (pick as string | undefined)?.trim().slice(0, 64) || "Duelist";
}

/** Exchanges the SDK `authorize()` code for an access token (scope `identify`) and reads the Discord user. */
export async function exchangeActivityCode(code: string, env: NodeJS.ProcessEnv = process.env): Promise<{ accessToken: string; profile: DiscordProfile }> {
  const clientId = env.DISCORD_ACTIVITY_CLIENT_ID?.trim(), clientSecret = env.DISCORD_ACTIVITY_CLIENT_SECRET?.trim();
  if (!isDiscordActivityEnabled(env) || !clientId || !clientSecret) throw new ActivityAuthError("not_configured", 404);
  let tokenResponse: Response;
  try {
    tokenResponse = await fetch(`${DISCORD_API}/oauth2/token`, { method: "POST", cache: "no-store", signal: AbortSignal.timeout(10_000),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: "authorization_code", code }) });
  } catch { throw new ActivityAuthError("discord_unavailable", 503); }
  // A 4xx is a bad or used code; never echo Discord's body (it can hold request details).
  if (!tokenResponse.ok) throw new ActivityAuthError(tokenResponse.status < 500 ? "discord_refused" : "discord_unavailable", tokenResponse.status < 500 ? 400 : 503);
  const token = await tokenResponse.json().catch(() => null) as { access_token?: unknown; scope?: unknown } | null;
  if (typeof token?.access_token !== "string" || !token.access_token) throw new ActivityAuthError("discord_unavailable", 503);
  let profileResponse: Response;
  try {
    profileResponse = await fetch(`${DISCORD_API}/users/@me`, { cache: "no-store", signal: AbortSignal.timeout(10_000), headers: { Authorization: `Bearer ${token.access_token}` } });
  } catch { throw new ActivityAuthError("discord_unavailable", 503); }
  if (!profileResponse.ok) throw new ActivityAuthError("discord_unavailable", 503);
  const profile = await profileResponse.json().catch(() => null) as { id?: unknown; username?: unknown; global_name?: unknown } | null;
  if (!profile || typeof profile.id !== "string" || !/^[0-9]{1,25}$/.test(profile.id)) throw new ActivityAuthError("discord_unavailable", 503);
  const username = typeof profile.username === "string" && profile.username.trim() ? profile.username.trim().slice(0, 64) : undefined;
  return { accessToken: token.access_token, profile: { id: profile.id, displayName: displayName(profile), username } };
}

/**
 * Finds or creates the application user for a proven Discord ID, with no Clerk account and no email, and makes sure a
 * players row exists in the one community (DISCORD_GUILD_ID). An existing user (web or Activity) keeps its name and history.
 * The Discord server the Activity runs in is never a scope: every server's players share the one community.
 */
export function linkActivityUser(profile: DiscordProfile, guildId: string, now = Date.now()) {
  const db = getDb();
  const discordUserLabel = profile.username && profile.username.toLowerCase() !== profile.displayName.toLowerCase()
    ? `${profile.displayName} (@${profile.username})`
    : profile.displayName;
  const notice: JoinRequestNotice = {
    source: "discord-activity",
    discordUserId: profile.id,
    discordUserLabel,
    createdAt: new Date(now).toISOString(),
  };
  let created = false;
  let queued = false;
  const user = db.transaction(() => {
    const users = createUserService(db), players = createPlayerService(db);
    const existing = users.findByDiscordId(profile.id);
    let account;
    if (existing) {
      account = existing;
      if (!players.findByGuildAndUser(guildId, account.id)) players.findOrCreate(guildId, account.id, account.displayName);
    } else {
      created = true;
      account = users.findById(players.findOrCreateByDiscord(guildId, profile.id, profile.displayName).userId)!;
      recordProductEvent(db, "account_created", account.id, { source: "discord_activity" });
      queued = enqueueJoinRequest(db, notice);
    }
    // The marker that admits this person to Remote Duels where no session exists (ws, SFU sweep, phones). See isRemoteDuelAccount.
    db.prepare("update users set activity_seen_at=? where id=?").run(now, account.id);
    recordPresence(db, account.id, "/discord", now);
    if (db.prepare("update users set first_sign_in_at=? where id=? and first_sign_in_at is null").run(now, account.id).changes > 0) {
      recordProductEvent(db, "first_sign_in", account.id, { source: "discord_activity" });
    }
    return account;
  }).immediate();
  if (created && !queued) void notifyJoinRequest(db, notice);
  return user;
}

/**
 * A Discord ID that already belongs to a website account must not get around a Clerk ban or lock (same rule as
 * existing-player recovery). Clerk is asked every time; when it cannot answer, sign-in is refused (503), never let through.
 * A Clerk user that no longer exists (deleted in Clerk) is a stale link with nothing to enforce, so the person may continue.
 */
export async function assertClerkAccountAllowed(clerkUserId: string | null): Promise<void> {
  if (!clerkUserId) return;
  let user;
  try { user = await (await clerkClient()).users.getUser(clerkUserId); }
  catch (error) {
    const failure = error as { status?: number; errors?: { code?: string }[] } | null;
    if (failure?.status === 404 && failure.errors?.[0]?.code === "resource_not_found") return;
    throw new ActivityAuthError("account_check_unavailable", 503);
  }
  if (!user || user.id !== clerkUserId) throw new ActivityAuthError("account_check_unavailable", 503);
  if (user.banned || user.locked) throw new ActivityAuthError("account_blocked", 403);
}

export async function signInWithActivityCode(code: string, env: NodeJS.ProcessEnv = process.env): Promise<ActivitySignIn> {
  const guildId = env.DISCORD_GUILD_ID?.trim();
  if (!guildId) throw new ActivityAuthError("not_configured", 500);
  const { accessToken, profile } = await exchangeActivityCode(code, env);
  await assertClerkAccountAllowed(createUserService(getDb()).findByDiscordId(profile.id)?.clerkUserId ?? null);
  const user = linkActivityUser(profile, guildId);
  const session = signActivitySession(user.id, profile.id, Date.now(), env);
  return { accessToken, sessionToken: session.token, expiresAt: session.expiresAt, user: { id: user.id, discordUserId: profile.id, displayName: user.displayName } };
}
