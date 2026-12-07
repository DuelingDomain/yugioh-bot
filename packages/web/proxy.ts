import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";
import { NextResponse, type NextRequest, type NextMiddleware, type NextFetchEvent } from "next/server";
import { E2E_SESSION_COOKIE, isE2EAuthEnabled, verifyE2ESession } from "@/lib/e2e-auth";
import { activityBearer, isDiscordActivityEnabled, verifyActivitySession } from "@/lib/discord-activity-token";
import { ACTIVITY_SHELL_HEADER } from "@/lib/activity/shell-header";
import { fxLabEnabled, isFxLabPublicPath, visionAssetsEnabled } from "@/lib/fx-lab";
import { TOURNAMENT_BRIDGE_START } from "@/lib/auth-return";
import { tournamentSignInRedirect, tournamentStartFailure } from "@/lib/tournament-auth-return";
const PUBLIC = ["/sign-in(.*)", "/sign-up(.*)", "/join/(.*)", "/sso-callback(.*)", "/welcome-back", "/monitoring", "/access", "/waitlist", "/login", "/favicon.ico", "/icon.svg", "/apple-icon.png", "/icons/(.*)"];
const isPublic = createRouteMatcher(PUBLIC);
function beforeAuth(request: NextRequest): Response | null {
  const path = request.nextUrl.pathname;
  if (path === "/dev/fx-lab" && !fxLabEnabled()) return new NextResponse(null, { status: 404 });
  if (path.startsWith("/api/test-auth/")) return isE2EAuthEnabled() ? NextResponse.next() : NextResponse.json({ error: "not_found" }, { status: 404 });
  if ((request.method === "GET" && ["/api/auth/existing-player/start", "/api/auth/callback/discord"].includes(path))
    || (request.method === "POST" && ["/api/auth/existing-player/complete", "/api/auth/existing-player/ticket", "/api/auth/invite-method"].includes(path))) return NextResponse.next();
  if (isPublic(request) || (path === "/api/waitlist" && request.method === "POST")
    || (request.method === "POST" && /^\/api\/join\/[A-Za-z0-9]{1,32}$/.test(path)) || (path === "/api/auth/session" && request.method === "GET") || (fxLabEnabled() && isFxLabPublicPath(path))) return NextResponse.next();
  return null;
}
function unauthorized(request: NextRequest) {
  if (request.method === "GET" && request.nextUrl.pathname === TOURNAMENT_BRIDGE_START) {
    return tournamentSignInRedirect(new URL(request.url), 307);
  }
  if (request.nextUrl.pathname.startsWith("/api/")) return NextResponse.json({ error: "unauthorized" }, { status: 401,
    headers: { "cache-control": "private, no-store" } });
  const url = new URL("/sign-in", request.url);
  url.searchParams.set("redirect_url", request.nextUrl.pathname + request.nextUrl.search);
  return NextResponse.redirect(url);
}
// A Bearer is accepted only on these. POST /api/discord/token has its own rule in activityGate.
const ACTIVITY_API = ["/api/remote/", "/api/cards/"];
/** Exact method + path pairs that also take the Bearer: saved decks, deck import (lobby deck step), the table list and instance routing. */
const ACTIVITY_EXACT = new Set(["GET /api/remote", "POST /api/remote", "GET /api/decks", "POST /api/decks/import/preview", "POST /api/decks/import/bulk", "POST /api/discord/instance", "POST /api/discord/instance/table"]);
/**
 * The card reader's files, for the Activity: its Web Worker has no Clerk cookie and cannot carry the Bearer, so these reads are
 * anonymous. Never /dev/vision-lab. The route still blocks diagnostics. With a Hybrid allow list the route needs the signed-in
 * viewer for hybrid/*, so Clerk must run there.
 */
function isActivityVisionRead(request: NextRequest): boolean {
  const path = request.nextUrl.pathname;
  const hybrid = path === "/dev/vision-assets/hybrid" || path.startsWith("/dev/vision-assets/hybrid/");
  // REMOTE_DUELS, as in the route: it serves the Activity (no session) only with Remote Duels on.
  return (request.method === "GET" || request.method === "HEAD") && path.startsWith("/dev/vision-assets/") && process.env.REMOTE_DUELS === "1"
    && (!hybrid || process.env.REMOTE_HYBRID_USER_IDS === undefined);
}
/**
 * DuelCam Discord Activity, only with DISCORD_ACTIVITY_ENABLED=1 (off: null, so every request goes on exactly as before).
 * The Activity shell, its sign-in exchange and a valid Activity Bearer on the Activity APIs skip Clerk. A Bearer anywhere
 * else, or an invalid one, is refused here, so a route behind Clerk never sees an Activity token.
 */
function activityGate(request: NextRequest): Response | null {
  if (!isDiscordActivityEnabled()) return null;
  const path = request.nextUrl.pathname;
  if ((request.method === "GET" || request.method === "HEAD") && (path === "/discord" || path.startsWith("/discord/"))) {
    const headers = new Headers(request.headers); headers.set(ACTIVITY_SHELL_HEADER, "1");
    return NextResponse.next({ request: { headers } });
  }
  // Discord opens the root of the "/" URL Mapping with its launch parameters. Send that launch to the Activity shell, query kept (the SDK reads frame_id).
  if (request.method === "GET" && path === "/" && request.nextUrl.searchParams.has("frame_id") && request.nextUrl.searchParams.has("instance_id")) {
    const url = request.nextUrl.clone(); url.pathname = "/discord";
    return NextResponse.redirect(url, 307);
  }
  if (request.method === "POST" && path === "/api/discord/token") return NextResponse.next();
  const bearer = activityBearer(request.headers.get("authorization"));
  if (bearer === null) return isActivityVisionRead(request) ? NextResponse.next() : null;
  if ((ACTIVITY_API.some(prefix => path.startsWith(prefix)) || ACTIVITY_EXACT.has(`${request.method} ${path}`)) && verifyActivitySession(bearer)) return NextResponse.next();
  return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: { "cache-control": "private, no-store" } });
}
// Construct Clerk lazily: an E2E request must never initialize its middleware.
let clerkProxy: NextMiddleware | undefined;
export default async function proxy(request: NextRequest, event: NextFetchEvent) {
  const path = request.nextUrl.pathname;
  // Only this proxy sets the Activity shell header, and only for /discord pages. Anywhere else a client sent it: refuse, so no
  // website page can be told to drop Clerk (browsers never send this header on their own).
  if (request.headers.has(ACTIVITY_SHELL_HEADER) && path !== "/discord" && !path.startsWith("/discord/")) {
    return NextResponse.json({ error: "invalid_request" }, { status: 400, headers: { "cache-control": "private, no-store" } });
  }
  // Tournament bridge: disabled routes never initialize Clerk. Only these signed API methods bypass it.
  if (path === "/api/tournament-bridge" || path.startsWith("/api/tournament-bridge/")) {
    if (!process.env.TOURNAMENT_URL?.trim()) {
      const failure = NextResponse.json({ error: "not_found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
      return request.method === "GET" && path === TOURNAMENT_BRIDGE_START ? tournamentStartFailure(request, failure) : failure;
    }
    if ((request.method === "GET" && path === "/api/tournament-bridge/users/search")
      || (request.method === "POST" && path === "/api/tournament-bridge/users/lookup")
      || (request.method === "PUT" && /^\/api\/tournament-bridge\/users\/[1-9]\d*\/member-id$/.test(path))) return NextResponse.next();
  }
  // Keep local models and the camera lab unavailable even if Clerk cannot initialize.
  if ((path === "/dev/vision-lab" || path === "/dev/voice-check" || path.startsWith("/dev/voice-check/")) && !fxLabEnabled()) return new NextResponse(null, { status: 404 });
  if ((path.startsWith("/dev/vision-lab/assets/") || path === "/dev/vision-assets" || path.startsWith("/dev/vision-assets/")) && !visionAssetsEnabled()) {
    return new NextResponse(null, { status: 404 });
  }
  // Public camera shell + one narrowly scoped capability exchange. All other APIs retain session auth.
  if ((request.method === "GET" && /^\/duels\/remote\/[A-Za-z0-9_-]{1,100}\/cam$/.test(path)) ||
      (request.method === "POST" && /^\/api\/remote\/[A-Za-z0-9_-]{1,100}\/phone\/connect$/.test(path)) ||
      // The remembered camera companion: its own credential, checked in the route (404 while DISCORD_ACTIVITY_ENABLED is off).
      (request.method === "POST" && path === "/api/remote/camera-device")) return NextResponse.next();
  if (request.nextUrl.pathname === "/monitoring") return NextResponse.next();
  if (request.nextUrl.pathname === "/unsubscribe" && ["GET", "POST"].includes(request.method)) return NextResponse.next();
  // Clerk calls this signed endpoint without a browser session. Do not initialize
  // session middleware here; the route verifies the signature before any writes.
  if (request.method === "POST" && request.nextUrl.pathname === "/api/webhooks/clerk") return NextResponse.next();
  // Disabled test endpoints remain unavailable even when Clerk cannot initialize.
  if (request.nextUrl.pathname.startsWith("/api/test-auth/") && !isE2EAuthEnabled()) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  const activity = activityGate(request); if (activity) return activity;
  if (isE2EAuthEnabled()) {
    const early = beforeAuth(request); if (early) return early;
    const id = verifyE2ESession(request.cookies.get(E2E_SESSION_COOKIE)?.value, process.env.E2E_AUTH_SECRET ?? "");
    return id === null ? unauthorized(request) : NextResponse.next();
  }
  clerkProxy ??= clerkMiddleware(async (auth, req) => {
    const early = beforeAuth(req); if (early) return early;
    const { userId } = await auth();
    return userId ? NextResponse.next() : unauthorized(req);
  });
  return clerkProxy(request, event);
}
export const config = { matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"] };
