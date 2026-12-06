import { signToken, verifyToken } from "@yugidraft/shared/internal-auth";

/**
 * Discord Activity (DuelCam) session token. No database or Clerk code here: proxy.ts imports this file.
 * The Activity iframe keeps the token in memory only and sends it as `Authorization: Bearer dd_da_...`.
 * The key is derived from DISCORD_ACTIVITY_CLIENT_SECRET with its own purpose, like the other internal tokens,
 * so a new client secret ends every Activity session. No extra secret is needed.
 */
export const ACTIVITY_TOKEN_PREFIX = "dd_da_";
export const ACTIVITY_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const ACTIVITY_SOURCE = "discord_activity";
export type ActivitySessionClaims = { v: 1; userId: number; discordUserId: string; source: typeof ACTIVITY_SOURCE; expiresAt: number };

/** Only literal 1, with the client ID and secret, turns the Activity sign-in on. */
export function isDiscordActivityEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.DISCORD_ACTIVITY_ENABLED === "1" && !!env.DISCORD_ACTIVITY_CLIENT_ID?.trim() && !!env.DISCORD_ACTIVITY_CLIENT_SECRET?.trim();
}

/**
 * Approval kill-switch for official card artwork in the Activity. Only literal 0 replaces the artwork with original
 * Dueling Domain text/stat SVG placeholders, read at request time so no rebuild is needed. Default ON.
 */
export function isDiscordActivityCardArtEnabled(): boolean {
  return process.env.DISCORD_ACTIVITY_CARD_ART !== "0";
}
const secret = (env: NodeJS.ProcessEnv) => env.DISCORD_ACTIVITY_CLIENT_SECRET?.trim() ?? "";

export function signActivitySession(userId: number, discordUserId: string, now = Date.now(), env: NodeJS.ProcessEnv = process.env): { token: string; expiresAt: number } {
  if (!Number.isSafeInteger(userId) || userId <= 0 || !/^[0-9]{1,25}$/.test(discordUserId) || !secret(env)) throw new Error("Invalid Activity session input");
  const claims: ActivitySessionClaims = { v: 1, userId, discordUserId, source: ACTIVITY_SOURCE, expiresAt: now + ACTIVITY_SESSION_TTL_MS };
  return { token: ACTIVITY_TOKEN_PREFIX + signToken("discord-activity-session", claims, secret(env)), expiresAt: claims.expiresAt };
}

function parse(value: unknown): ActivitySessionClaims | null {
  const claims = value as Partial<ActivitySessionClaims> | null;
  return claims && claims.v === 1 && claims.source === ACTIVITY_SOURCE && Number.isSafeInteger(claims.userId) && claims.userId! > 0
    && typeof claims.discordUserId === "string" && /^[0-9]{1,25}$/.test(claims.discordUserId) && Number.isSafeInteger(claims.expiresAt)
    ? claims as ActivitySessionClaims : null;
}

/** Signature and expiry only. The caller still checks that the user row exists and keeps this Discord ID. */
export function verifyActivitySession(token: string | null | undefined, now = Date.now(), env: NodeJS.ProcessEnv = process.env): ActivitySessionClaims | null {
  if (!isDiscordActivityEnabled(env) || typeof token !== "string" || !token.startsWith(ACTIVITY_TOKEN_PREFIX)) return null;
  const claims = verifyToken("discord-activity-session", token.slice(ACTIVITY_TOKEN_PREFIX.length), secret(env), parse);
  return claims && claims.expiresAt > now ? claims : null;
}

/** The token from an `Authorization: Bearer dd_da_...` header, or null when the header is not an Activity one. */
export function activityBearer(header: string | null | undefined): string | null {
  const match = /^Bearer (dd_da_[A-Za-z0-9_.-]{1,4096})$/.exec(header?.trim() ?? "");
  return match ? match[1] : null;
}
