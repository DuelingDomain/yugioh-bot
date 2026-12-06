"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { DiscordSDK, patchUrlMappings } from "@discord/embedded-app-sdk";
import { installActivityBearer, setActivityBearer, setActivityReauth } from "@/lib/activity/bearer-fetch";
import { setActivityRuntime } from "@/lib/activity/runtime";
import { PRIVACY_URL, TERMS_URL } from "@/components/auth/legal-links";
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
    throw new Error(SIGN_IN_ERRORS[body.error ?? ""] ?? `Sign-in failed (HTTP ${response.status}).`);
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
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return; started.current = true;
    let refresh: ReturnType<typeof setTimeout> | undefined;
    void (async () => {
      restoreLaunchQuery();
      let sdk: DiscordSDK;
      try {
        sdk = new DiscordSDK(clientId);
        await withTimeout(sdk.ready(), 10_000);
      } catch {
        setProblem("Open DuelCam from a Discord voice channel (Activities). This page works only inside Discord.");
        return;
      }
      // Other hosts are reachable only through Discord's proxy. LiveKit signaling goes through the /livekit URL Mapping.
      if (livekitHost) patchUrlMappings([{ prefix: "/livekit", target: livekitHost }], { patchFetch: true, patchWebSocket: true, patchXhr: true, patchSrcAttributes: false });
      try {
        const signedIn = await signIn(sdk, clientId);
        installActivityBearer(signedIn.sessionToken);
        // A request that gets 401 (session ended, key changed) signs in again silently once and retries.
        setActivityReauth(() => signIn(sdk, clientId).then(next => next.sessionToken, () => null));
        // Sign in again 10 minutes before the session ends; a failure keeps the old token until it expires.
        const renew = (expiresAt: number) => {
          refresh = setTimeout(() => void signIn(sdk, clientId).then(next => { setActivityBearer(next.sessionToken); renew(next.expiresAt); }).catch(() => renew(Date.now() + 11 * 60_000)),
            Math.max(60_000, expiresAt - Date.now() - 10 * 60_000));
        };
        renew(signedIn.expiresAt);
        await sdk.commands.authenticate({ access_token: signedIn.access_token }).catch(() => undefined);
        const openExternal = (url: string) => { void sdk.commands.openExternalLink({ url: new URL(url, publicOrigin).href }).catch(() => undefined); };
        setActivityRuntime({ publicOrigin, openExternal, navigate: (path, options) => options?.replace ? router.replace(path) : router.push(path) });
        const openInvite = () => sdk.commands.openInviteDialog().then(() => true, () => false);
        setSession({ instanceId: sdk.instanceId, channelId: sdk.channelId, guildId: sdk.guildId, user: signedIn.user, openExternal, openInvite, publicOrigin });
      } catch (error) {
        setProblem(error instanceof Error && error.message ? error.message : "Sign-in failed.");
      }
    })();
    return () => { clearTimeout(refresh); };
    // The shell signs in once per document.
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
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, [session, router]);

  if (!session) return <main className="mx-auto flex min-h-dvh max-w-xl flex-col items-center justify-center gap-4 px-4 text-center">
    <p className="text-xs uppercase tracking-widest text-text-secondary">Dueling Domain · DuelCam</p>
    <p role="status" className="text-sm text-text-secondary">{problem || "Connecting to Discord…"}</p>
    {problem ? <a className="text-xs text-text-secondary underline" href={`/discord/diagnostics${typeof window === "undefined" ? "" : window.location.search}`}>Run the Activity check</a> : null}
  </main>;
  // The presence heartbeat runs on every Activity page (see presence.ts).
  return <ActivityContext.Provider value={session}><ActivityPresence />{children}</ActivityContext.Provider>;
}

/** The disclaimer line for the Activity's own pages (launch pad and list), with the Privacy and Terms links (the shell's
 * click handler opens them outside Discord). */
export function ActivityFooter() {
  return <footer className="mt-auto pt-6 text-xs text-text-secondary">
    Dueling Domain is an unofficial fan-made tabletop companion. It is not affiliated with or endorsed by Konami, Discord or YGOPRODeck.
    {" "}<a className="underline-offset-2 hover:text-text-primary hover:underline" href={PRIVACY_URL}>Privacy</a>
    {" · "}<a className="underline-offset-2 hover:text-text-primary hover:underline" href={TERMS_URL}>Terms</a>
  </footer>;
}
