import { recordProductEvent } from "@yugidraft/shared/analytics";
import { log } from "@yugidraft/shared/observability";
import { auth as clerkAuth } from "@clerk/nextjs/server";
import { cookies, headers } from "next/headers";
import { ClerkBackendError } from "@yugidraft/shared/clerk";
import { createUserService, type User } from "@yugidraft/shared/services";
import { getDb } from "./db";
import { syncClerkUser } from "./clerk-sync";
import { E2E_SESSION_COOKIE, isE2EAuthEnabled, verifyE2ESession } from "./e2e-auth";
import { activityBearer, isDiscordActivityEnabled, verifyActivitySession } from "./discord-activity-token";
/** How this request signed in. `discord_activity` is the DuelCam Activity Bearer token (no Clerk, no waitlist). */
export type SessionSource = "clerk" | "e2e" | "discord_activity";
export interface SessionIdentity {
  userId: number; clerkUserId: string | null; name: string; email: string | null;
  image: string | null; discordUserId: string | null; conflict: "discord_claimed" | "both_have_history" | null;
  source: SessionSource;
}
export type SessionResult = { ok: true; identity: SessionIdentity } | { ok: false; status: 401 | 503 };
function identity(user: User, conflict: SessionIdentity["conflict"] = null, source: SessionSource = "clerk"): SessionResult {
  return { ok: true, identity: { userId: user.id, clerkUserId: user.clerkUserId, name: user.displayName,
    email: user.email, image: null, discordUserId: user.discordUserId, conflict, source } };
}
/**
 * The Activity Bearer token, or null when the request has none. proxy.ts lets it through only on the Activity API paths.
 * The row must still hold the Discord ID of the token: an unlinked or folded account loses the session at once.
 * With DISCORD_ACTIVITY_ENABLED off the header is ignored, so sign-in works exactly as before.
 */
async function activityIdentity(): Promise<SessionResult | null> {
  if (!isDiscordActivityEnabled()) return null;
  const token = activityBearer((await headers()).get("authorization"));
  if (token === null) return null;
  const claims = verifyActivitySession(token);
  if (!claims) return { ok: false, status: 401 };
  const user = createUserService(getDb()).findById(claims.userId);
  return user && user.discordUserId === claims.discordUserId ? identity(user, null, "discord_activity") : { ok: false, status: 401 };
}
export async function resolveSessionIdentity(opts: { forceSync?: boolean } = {}): Promise<SessionResult> {
  const startedAt = performance.now();
  const unavailable = (reason: string): SessionResult => {
    // Emit only fixed reasons and elapsed time. Provider errors can contain private data.
    log("warn", "[web-access] session check unavailable", { reason, durationMs: Math.round(performance.now() - startedAt) });
    return { ok: false, status: 503 };
  };
  if (isE2EAuthEnabled()) {
    const cookie = (await cookies()).get(E2E_SESSION_COOKIE)?.value;
    const userId = verifyE2ESession(cookie, process.env.E2E_AUTH_SECRET ?? "");
    if (userId === null) return await activityIdentity() ?? { ok: false, status: 401 };
    const user = createUserService(getDb()).findById(userId);
    return user ? identity(user, null, "e2e") : { ok: false, status: 401 };
  }
  const activity = await activityIdentity();
  if (activity) return activity;
  try {
    const { userId } = await clerkAuth();
    if (!userId) return { ok: false, status: 401 };
    const db = getDb();
    const users = createUserService(db);
    const signedIn = (user: User, conflict: SessionIdentity["conflict"] = null): SessionResult => {
      db.transaction(() => {
        if (db.prepare("update users set first_sign_in_at=? where id=? and first_sign_in_at is null").run(Date.now(), user.id).changes > 0) {
          recordProductEvent(db, "first_sign_in", user.id);
        }
      }).immediate();
      return identity(user, conflict);
    };
    const user = users.findByClerkId(userId);
    if (!opts.forceSync && !users.needsSync(user)) return signedIn(user!);
    const outcome = await syncClerkUser(userId);
    return outcome?.user ? signedIn(outcome.user, outcome.conflict) : unavailable("missing_user");
  } catch (error) {
    if (error instanceof ClerkBackendError && error.status === 404) return { ok: false, status: 401 };
    const reason = error instanceof ClerkBackendError
      ? error.message === "Clerk request timed out" ? "timeout"
        : error.status === 429 ? "rate_limited"
        : error.status >= 500 ? "provider_unavailable"
        : error.code === "missing_secret" ? "missing_secret" : "provider_check_failed"
      : "session_check_failed";
    return unavailable(reason);
  }
}
