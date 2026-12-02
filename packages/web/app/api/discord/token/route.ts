import { NextResponse } from "next/server";
import { log } from "@yugidraft/shared/observability";
import { readJsonBody } from "@/lib/bug-reports/read-body";
import { ActivityAuthError, isDiscordActivityEnabled, signInWithActivityCode } from "@/lib/discord-activity-auth";
import { clientIpKey, createRateLimiter } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store" };
const reply = (body: unknown, status = 200, extra: Record<string, string> = {}) => NextResponse.json(body, { status, headers: { ...headers, ...extra } });
// Every Activity request reaches us through Discord's proxy, so many people share one address. The limit only stops floods.
const take = createRateLimiter(60_000);

/**
 * DuelCam Activity sign-in. Body `{ code }` from `discordSdk.commands.authorize({ scope: ["identify"] })`.
 * Returns `{ access_token, sessionToken, expiresAt, user }`: `access_token` goes to `discordSdk.commands.authenticate`,
 * `sessionToken` is the Bearer for /api/discord/*, /api/remote/* and /api/cards/* (memory only, 12 hours).
 * No Clerk, no email, no waitlist. 404 unless DISCORD_ACTIVITY_ENABLED=1.
 */
export async function POST(request: Request) {
  if (!isDiscordActivityEnabled()) return reply({ error: "not_found" }, 404);
  const retry = take([[`activity-token:${clientIpKey(request)}`, 300]]);
  if (retry !== null) return reply({ error: "rate_limited" }, 429, { "Retry-After": String(retry) });
  const body = await readJsonBody(request, 4096);
  if (!body.ok) return reply({ error: "invalid_request" }, body.response.status);
  const value = body.value as { code?: unknown } | null;
  const code = value && typeof value === "object" && Object.keys(value).length === 1 ? value.code : undefined;
  if (typeof code !== "string" || !/^[A-Za-z0-9_-]{1,512}$/.test(code)) return reply({ error: "invalid_request" }, 400);
  try {
    const result = await signInWithActivityCode(code);
    return reply({ access_token: result.accessToken, sessionToken: result.sessionToken, expiresAt: result.expiresAt, user: result.user });
  } catch (error) {
    if (error instanceof ActivityAuthError) {
      // Fixed codes only: Discord replies and tokens never reach the log.
      if (error.status >= 500) log("warn", "[discord-activity] sign-in unavailable", { reason: error.code });
      return reply({ error: error.code }, error.status);
    }
    log("warn", "[discord-activity] sign-in failed", { reason: "unexpected" });
    return reply({ error: "sign_in_unavailable" }, 503);
  }
}
