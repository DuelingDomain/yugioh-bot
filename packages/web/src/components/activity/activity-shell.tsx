"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { DiscordSDK, patchUrlMappings } from "@discord/embedded-app-sdk";
import { installActivityBearer, setActivityBearer, setActivityReauth } from "@/lib/activity/bearer-fetch";
import { setActivityRuntime } from "@/lib/activity/runtime";
import { ACTIVITY_DISCLAIMER, PRIVACY_URL, TERMS_URL } from "@/components/auth/legal-links";
import { SheetButton, sheetRoot } from "@/components/duel/sheet-ui";
import { DuelcamThemeScope } from "@/components/remote/ui/duelcam-theme";
import { ActivityPipMode } from "./pip-mode";
import { ActivityPresence } from "./presence";

export type ActivitySession = {
  instanceId: string; channelId: string | null; guildId: string | null;
  user: { id: number; displayName: string };
  /** Opens a URL outside Discord. A website path is resolved against the public origin. */
  openExternal: (url: string) => void;
  /** Discord's own invite dialog for this Activity (discordSdk.commands.openInviteDialog). False when Discord refused. */
  openInvite: () => Promise<boolean>;
  publicOrigin: string;
};
const ActivityContext = createContext<ActivitySession | null>(null);
/** The signed-in Activity session. Set for every page under the shell; null on the website. */
export const useActivitySession = () => useContext(ActivityContext);

const LAUNCH_KEY = "dd-activity-launch";
const SIGN_IN_ERRORS: Record<string, string> = {
  account_blocked: "This account cannot sign in.",
  account_check_unavailable: "Sign-in is not available right now. Try again in a minute.",
  discord_refused: "Discord did not confirm the sign-in. Close and open the Activity again.",
  discord_unavailable: "Discord did not answer. Try again in a minute.",
  not_configured: "DuelCam is not set up on this server.",
  rate_limited: "Too many sign-ins. Try again in a minute.",
};

const CANCELLED = "Sign-in was cancelled. Click Try again when ready.";
const NOT_FINISHED = "Sign-in did not finish. Click Try again.";
const OUTSIDE_DISCORD = "Open DuelCam from a Discord voice channel (Activities). This page works only inside Discord.";

/** A sign-in message written for the player (never a raw Discord RPC or server error). */
class SignInProblem extends Error {}

/** The player's text for a failed sign-in. Discord's OAuth cancel (RPC error 4002, or "cancel"/"denied") is not a fault. */
export function signInProblemText(error: unknown): string {
  const raw = error && typeof error === "object" ? error as { code?: unknown; message?: unknown } : {};
  const text = `${typeof raw.message === "string" ? raw.message : typeof error === "string" ? error : ""} ${String(raw.code ?? "")}`;
  if (raw.code === 4002 || /cancel|denied|4002/i.test(text)) return CANCELLED;
  return error instanceof SignInProblem && error.message ? error.message : NOT_FINISHED;
}

/**
 * Discord puts its launch values (frame_id, instance_id, ...) in the query of the first page, and the SDK reads them
 * from the URL. Client navigation drops the query, so a reload inside the Activity would lose them: keep a copy in the
 * tab and put it back before the SDK starts.
 */
function restoreLaunchQuery() {
  const params = new URLSearchParams(window.location.search);
  try {
    if (params.has("frame_id") && params.has("instance_id")) { sessionStorage.setItem(LAUNCH_KEY, window.location.search); return; }
    const saved = sessionStorage.getItem(LAUNCH_KEY);
    if (saved) window.history.replaceState(window.history.state, "", `${window.location.pathname}${saved}${window.location.hash}`);
  } catch { /* storage blocked: the SDK reports the missing launch values */ }
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  return Promise.race([work, new Promise<T>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms))]);
}

async function signIn(sdk: DiscordSDK, clientId: string) {
  const { code } = await sdk.commands.authorize({ client_id: clientId, response_type: "code", state: "", prompt: "none", scope: ["identify"] });
  const response = await fetch("/api/discord/token", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
  const body = await response.json().catch(() => ({})) as { error?: string; access_token?: string; sessionToken?: string; expiresAt?: number; user?: { id: number; displayName: string } };
  if (!response.ok || !body.sessionToken || !body.access_token || !body.user || !body.expiresAt) {
    throw new SignInProblem(SIGN_IN_ERRORS[body.error ?? ""] ?? `Sign-in failed (HTTP ${response.status}).`);
  }
  return body as Required<typeof body>;
}

/**
 * The DuelCam Activity shell: Discord SDK, Discord sign-in, the Bearer fetch layer, the `/livekit` URL Mapping, the
 * runtime for the shared Remote Duels UI, and link handling. It stays mounted while the player moves between the
 * Activity pages (client navigation), so the SDK and the in-memory session live for the whole Activity.
 */
export function ActivityShell({ clientId, livekitHost, publicOrigin, children }: { clientId: string; livekitHost: string | null; publicOrigin: string; children: ReactNode }) {
  const router = useRouter();
  const [session, setSession] = useState<ActivitySession | null>(null);
  const [problem, setProblem] = useState("");
  const [sdkReady, setSdkReady] = useState<DiscordSDK | null>(null);
  const started = useRef(false);
  const running = useRef(false);
  const sdkRef = useRef<DiscordSDK | null>(null);
  const mapped = useRef(false);
  const refresh = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // Starts the SDK (once it is ready, it is kept) and signs in. Try again runs it again after a failure or a cancel.
  const start = useCallback(async () => {
    if (running.current) return; running.current = true;
    setProblem("");
    try {
      restoreLaunchQuery();
      let sdk = sdkRef.current;
      if (!sdk) {
        try {
          sdk = new DiscordSDK(clientId);
          await withTimeout(sdk.ready(), 10_000);
          sdkRef.current = sdk;
        } catch {
          setProblem(OUTSIDE_DISCORD);
          return;
        }
      }
      const ready = sdk;
      // Other hosts are reachable only through Discord's proxy. LiveKit signaling goes through the /livekit URL Mapping.
      if (livekitHost && !mapped.current) {
        mapped.current = true;
        patchUrlMappings([{ prefix: "/livekit", target: livekitHost }], { patchFetch: true, patchWebSocket: true, patchXhr: true, patchSrcAttributes: false });
      }
      try {
        const signedIn = await signIn(ready, clientId);
        installActivityBearer(signedIn.sessionToken);
        // A request that gets 401 (session ended, key changed) signs in again silently once and retries.
        setActivityReauth(() => signIn(ready, clientId).then(next => next.sessionToken, () => null));
        // Sign in again 10 minutes before the session ends; a failure keeps the old token until it expires.
        const renew = (expiresAt: number) => {
          clearTimeout(refresh.current);
          refresh.current = setTimeout(() => void signIn(ready, clientId).then(next => { setActivityBearer(next.sessionToken); renew(next.expiresAt); }).catch(() => renew(Date.now() + 11 * 60_000)),
            Math.max(60_000, expiresAt - Date.now() - 10 * 60_000));
        };
        renew(signedIn.expiresAt);
        await ready.commands.authenticate({ access_token: signedIn.access_token }).catch(() => undefined);
        const openExternal = (url: string) => { void ready.commands.openExternalLink({ url: new URL(url, publicOrigin).href }).catch(() => undefined); };
        setActivityRuntime({ publicOrigin, openExternal, navigate: (path, options) => options?.replace ? router.replace(path) : router.push(path) });
        const openInvite = () => ready.commands.openInviteDialog().then(() => true, () => false);
        setSdkReady(ready);
        setSession({ instanceId: ready.instanceId, channelId: ready.channelId, guildId: ready.guildId, user: signedIn.user, openExternal, openInvite, publicOrigin });
      } catch (error) {
        setProblem(signInProblemText(error));
      }
    } finally { running.current = false; }
  }, [clientId, livekitHost, publicOrigin, router]);

  useEffect(() => {
    if (started.current) return; started.current = true;
    void start();
    const timer = refresh;
    return () => { clearTimeout(timer.current); };
    // The shell signs in once per document (Try again starts it again).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Links of the shared UI: an Activity page opens by client navigation (a document load would lose the session);
  // anything else (website pages, other sites, new-tab links) opens outside Discord. Next <Link> handles its own clicks.
  useEffect(() => {
    if (!session) return;
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = (event.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!anchor || anchor.hasAttribute("download") || anchor.getAttribute("href")!.startsWith("#")) return;
      const url = new URL(anchor.href, window.location.href);
      if (url.protocol !== "https:" && url.protocol !== "http:") return;
      event.preventDefault();
      const same = url.origin === window.location.origin;
      if (same && anchor.target !== "_blank" && (url.pathname === "/discord" || url.pathname.startsWith("/discord/"))) router.push(`${url.pathname}${url.search}${url.hash}`);
      else session.openExternal(same ? `${url.pathname}${url.search}${url.hash}` : url.href);
    };
    // Capture phase: a stopPropagation() inside a dialog or popover never keeps a link inside the Discord frame.
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [session, router]);

  if (!session) return <main className={`${sheetRoot} mx-auto flex min-h-dvh max-w-xl flex-col items-center justify-center gap-4 px-4 text-center`}>
    <p className="text-xs uppercase tracking-widest text-text-secondary">Dueling Domain · DuelCam</p>
    <p role="status" className="text-sm text-text-secondary">{problem || "Connecting to Discord…"}</p>
    {problem ? <SheetButton kind="secondary" size="sm" onClick={() => void start()} data-testid="activity-retry">Try again</SheetButton> : null}
  </main>;
  // The presence heartbeat runs on every Activity page (see presence.ts). The PiP switch follows Discord's layout mode.
  return <ActivityContext.Provider value={session}><ActivityPresence />{sdkReady ? <ActivityPipMode sdk={sdkReady} /> : null}<DuelcamThemeScope userId={session.user.id}>{children}</DuelcamThemeScope></ActivityContext.Provider>;
}

/** The disclaimer line for the Activity's own pages (launch pad and list), with the Privacy and Terms links (the shell's
 * click handler opens them outside Discord). */
export function ActivityFooter() {
  return <footer className="mt-auto pt-6 text-xs text-text-secondary">
    {ACTIVITY_DISCLAIMER}
    {" "}<a className="underline-offset-2 hover:text-text-primary hover:underline" href={PRIVACY_URL}>Privacy</a>
    {" · "}<a className="underline-offset-2 hover:text-text-primary hover:underline" href={TERMS_URL}>Terms</a>
  </footer>;
}
