"use client";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { DiscordSDK, patchUrlMappings } from "@discord/embedded-app-sdk";
import { io, type Socket } from "socket.io-client";
import { ConnectionState } from "livekit-client";
import { SpectatorVideo } from "@/lib/remote/spectator-video";

type Status = "pending" | "pass" | "fail" | "skip";
type Check = { status: Status; detail: string };
const CHECKS = {
  sdk: "Discord SDK ready",
  context: "Activity context (instance, channel, server)",
  authorize: "Discord authorize (identify)",
  token: "Token exchange (/api/discord/token)",
  authenticate: "Discord authenticate",
  api: "Bearer accepted by the Remote API",
  socketProxy: "Socket.IO via /.proxy/socket.io",
  socketRoot: "Socket.IO via /socket.io",
  external: "openExternalLink",
  livekitSignal: "LiveKit signaling",
  livekitIce: "LiveKit ICE",
  livekitFrames: "LiveKit video frames decoded",
} as const;
type CheckId = keyof typeof CHECKS;
const initial = () => Object.fromEntries(Object.keys(CHECKS).map(id => [id, { status: "pending", detail: "" }])) as Record<CheckId, Check>;
const message = (error: unknown) => error instanceof Error ? error.message : typeof error === "object" && error && "message" in error ? String((error as { message: unknown }).message) : String(error);
function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([work, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000} s`)), ms))]);
}

/**
 * Adds the Activity Bearer to same-origin /api/ requests. The token stays in memory: no cookie, no storage.
 * Installed after patchUrlMappings, so a mapped request keeps its rewritten URL.
 */
function installBearer(token: string) {
  const original = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.origin !== window.location.origin || !url.pathname.startsWith("/api/")) return original(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set("Authorization", `Bearer ${token}`);
    return original(input, { ...init, headers });
  };
}

function testSocket(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    const socket: Socket = io(window.location.origin, { path, reconnection: false, timeout: 8000 });
    const done = (fn: () => void) => { clearTimeout(timer); socket.close(); fn(); };
    const timer = setTimeout(() => done(() => reject(new Error("No connection after 10 s"))), 10_000);
    socket.on("connect", () => {
      // Wait a moment for the upgrade, so the row shows whether WebSocket works or only polling.
      setTimeout(() => done(() => resolve(`connected in ${Math.round(performance.now() - started)} ms, transport ${socket.io.engine?.transport?.name ?? "unknown"}`)), 1500);
    });
    socket.on("connect_error", error => done(() => reject(error)));
  });
}

export function ActivityDiagnostics({ clientId, livekitHost }: { clientId: string; livekitHost: string | null }) {
  const [checks, setChecks] = useState(initial);
  const [context, setContext] = useState<{ instanceId: string; channelId: string | null; guildId: string | null; platform: string } | null>(null);
  const [user, setUser] = useState<string>("");
  const sdkRef = useRef<DiscordSDK | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  const set = useCallback((id: CheckId, status: Status, detail = "") => setChecks(old => ({ ...old, [id]: { status, detail } })), []);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return; started.current = true;
    void (async () => {
      let sdk: DiscordSDK;
      try {
        sdk = new DiscordSDK(clientId);
        await withTimeout(sdk.ready(), 10_000, "ready()");
        sdkRef.current = sdk;
        set("sdk", "pass", `SDK ${sdk.sdkVersion}`);
      } catch (error) {
        set("sdk", "fail", `${message(error)}. Open this page as the DuelCam Activity in Discord.`);
        for (const id of ["context", "authorize", "token", "authenticate", "api", "external"] as const) set(id, "skip", "Needs the Discord SDK");
        return;
      }
      // External hosts are reachable only through Discord's proxy. The /livekit URL Mapping must point at the LiveKit host.
      if (livekitHost) patchUrlMappings([{ prefix: "/livekit", target: livekitHost }], { patchFetch: true, patchWebSocket: true, patchXhr: true, patchSrcAttributes: false });
      setContext({ instanceId: sdk.instanceId, channelId: sdk.channelId, guildId: sdk.guildId, platform: String(sdk.platform) });
      set("context", sdk.instanceId ? "pass" : "fail", `instance ${sdk.instanceId || "missing"}`);
      let stage: CheckId = "authorize";
      try {
        const { code } = await sdk.commands.authorize({ client_id: clientId, response_type: "code", state: "", prompt: "none", scope: ["identify"] });
        set("authorize", "pass", "code received");
        stage = "token";
        const response = await fetch("/api/discord/token", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }) });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) { set("token", "fail", `HTTP ${response.status} ${body.error ?? ""}`); for (const id of ["authenticate", "api"] as const) set(id, "skip", "Needs a session"); return; }
        set("token", "pass", `users.id ${body.user?.id}, session until ${new Date(body.expiresAt).toLocaleTimeString()}`);
        installBearer(body.sessionToken);
        stage = "api";
        setSignedIn(true);
        try {
          const auth = await sdk.commands.authenticate({ access_token: body.access_token });
          setUser(auth.user.global_name ?? auth.user.username);
          set("authenticate", "pass", `scopes ${auth.scopes.join(", ")}`);
        } catch (error) { set("authenticate", "fail", message(error)); }
        const api = await fetch("/api/remote?scope=mine", { cache: "no-store" });
        set("api", api.ok ? "pass" : "fail", api.ok ? `HTTP ${api.status}` : `HTTP ${api.status} (Remote Duels off or not admitted)`);
      } catch (error) {
        set(stage, "fail", message(error));
      }
    })();
    for (const [id, path] of [["socketProxy", "/.proxy/socket.io"], ["socketRoot", "/socket.io"]] as const) testSocket(path).then(detail => set(id, "pass", detail), error => set(id, "fail", message(error)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openExternal = async () => {
    const sdk = sdkRef.current; if (!sdk) return;
    try {
      const result = await sdk.commands.openExternalLink({ url: "https://duelingdomain.com" });
      set("external", result.opened ? "pass" : "fail", result.opened ? "opened" : "Discord did not open the link (cancelled or blocked)");
    } catch (error) { set("external", "fail", message(error)); }
  };

  return <main className="mx-auto flex min-h-dvh max-w-3xl flex-col gap-5 px-4 py-6">
    <header className="flex flex-col gap-1">
      <p className="text-xs uppercase tracking-widest text-text-secondary">Dueling Domain · DuelCam</p>
      <h1 className="font-display text-2xl">Activity diagnostics</h1>
      <p className="text-sm text-text-secondary">{user ? `Signed in as ${user}.` : "Checks the Discord platform before the full Activity is built."}</p>
    </header>
    {context && <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-lg border border-border bg-bg-surface p-3 font-mono text-xs">
      <dt className="text-text-secondary">instanceId</dt><dd className="break-all">{context.instanceId}</dd>
      <dt className="text-text-secondary">channelId</dt><dd>{context.channelId ?? "none"}</dd>
      <dt className="text-text-secondary">guildId</dt><dd>{context.guildId ?? "none"}</dd>
      <dt className="text-text-secondary">platform</dt><dd>{context.platform}</dd>
    </dl>}
    <ul className="flex flex-col divide-y divide-border rounded-lg border border-border bg-bg-surface">
      {(Object.keys(CHECKS) as CheckId[]).map(id => <li key={id} className="flex items-start gap-3 px-3 py-2 text-sm" data-check={id} data-status={checks[id].status}>
        <span className={`w-14 shrink-0 font-mono text-xs uppercase ${checks[id].status === "pass" ? "text-accent-success" : checks[id].status === "fail" ? "text-red-400" : "text-text-secondary"}`}>{checks[id].status}</span>
        <span className="flex min-w-0 flex-col"><span>{CHECKS[id]}</span>{checks[id].detail && <span className="break-words text-xs text-text-secondary">{checks[id].detail}</span>}</span>
      </li>)}
    </ul>
    <section className="flex flex-wrap items-center gap-3">
      <button type="button" onClick={() => void openExternal()} disabled={!sdkRef.current}
        className="rounded-md border border-border bg-bg-elevated px-3 py-2 text-sm disabled:opacity-50">Test openExternalLink</button>
    </section>
    <LiveKitCheck enabled={signedIn} livekitHost={livekitHost} report={set} />
    <footer className="mt-auto pt-6 text-xs text-text-secondary">
      Dueling Domain is an unofficial fan-made project. It is not affiliated with or endorsed by Konami or Discord.
    </footer>
  </main>;
}

/** Receive-only video from a public table, through the spectator path of the website, without its relay backup. No camera or microphone is used. */
function LiveKitCheck({ enabled, livekitHost, report }: { enabled: boolean; livekitHost: string | null; report: (id: CheckId, status: Status, detail?: string) => void }) {
  const [slug, setSlug] = useState("");
  const [video, setVideo] = useState<SpectatorVideo | null>(null);
  const [error, setError] = useState("");
  const element = useRef<HTMLVideoElement>(null);
  const tab = useRef(Math.random().toString(36).slice(2, 12));
  const none = { subscribe: () => () => undefined, snapshot: { connection: ConnectionState.Disconnected, feeds: [], error: "" } };
  const snapshot = useSyncExternalStore(video?.subscribe ?? none.subscribe, video?.getSnapshot ?? (() => none.snapshot), () => none.snapshot);

  const start = async () => {
    setError(""); video?.dispose(); setVideo(null);
    const name = slug.trim();
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(name)) { setError("Type a table code."); return; }
    try {
      const response = await fetch(`/api/remote/${name}/spectate`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tab: tab.current }) });
      const room = await response.json();
      if (!response.ok) throw new Error(`${room.error ?? "Cannot watch"} (HTTP ${response.status})`);
      const controller = new SpectatorVideo({ slug: room.slug, guildId: room.guildId, members: room.seats.map(({ seat, userId }: { seat: number; userId: number | null }) => ({ seat, userId })), relayBackup: false });
      setVideo(controller); void controller.connect();
      report("livekitSignal", "pending", "connecting"); report("livekitIce", "pending"); report("livekitFrames", "pending");
    } catch (error) { setError(message(error)); }
  };

  // Keep the spectator slot (it ends 90 s after the last poll) and free it on leave.
  useEffect(() => {
    if (!video) return;
    const name = slug.trim();
    const keep = setInterval(() => void fetch(`/api/remote/${name}/spectate`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tab: tab.current }) }), 30_000);
    return () => { clearInterval(keep); video.dispose(); void fetch(`/api/remote/${name}/spectate?tab=${tab.current}`, { method: "DELETE" }); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video]);

  const feed = snapshot.feeds[0]?.video;
  useEffect(() => {
    if (snapshot.connection === ConnectionState.Connected) report("livekitSignal", "pass", "connected");
    else if (snapshot.error) report("livekitSignal", "fail", snapshot.error);
  }, [snapshot.connection, snapshot.error, report]);
  useEffect(() => {
    const target = element.current;
    if (!feed || !target) return;
    feed.attach(target);
    // Stats every 2 s: ICE state and the selected candidate type show whether media needs TURN over TCP/TLS inside Discord.
    const timer = setInterval(async () => {
      const stats = await feed.getRTCStatsReport().catch(() => undefined);
      if (!stats) return;
      let frames = 0, ice = "", pairId = "", local = "";
      const byId = new Map<string, Record<string, unknown>>();
      stats.forEach((value: Record<string, unknown>) => {
        byId.set(String(value.id), value);
        if (value.type === "inbound-rtp" && value.kind === "video") frames = Number(value.framesDecoded ?? 0);
        if (value.type === "transport") { ice = String(value.iceState ?? ""); pairId = String(value.selectedCandidatePairId ?? ""); }
      });
      const pair = byId.get(pairId);
      const candidate = pair ? byId.get(String(pair.localCandidateId)) : undefined;
      if (candidate) local = `${candidate.candidateType ?? "?"}/${candidate.protocol ?? "?"}${candidate.relayProtocol ? ` relay ${candidate.relayProtocol}` : ""}`;
      if (ice) report("livekitIce", ice === "connected" || ice === "completed" ? "pass" : ice === "failed" ? "fail" : "pending", `${ice}${local ? `, ${local}` : ""}`);
      report("livekitFrames", frames > 0 ? "pass" : "pending", `framesDecoded ${frames}`);
    }, 2000);
    return () => { clearInterval(timer); feed.detach(target); };
  }, [feed, report]);

  return <section className="flex flex-col gap-3 rounded-lg border border-border bg-bg-surface p-3">
    <h2 className="text-sm font-semibold">Receive-only video</h2>
    <p className="text-xs text-text-secondary">Start a public Remote Duels table on the website with a camera on, then type its code here. {livekitHost ? `LiveKit host ${livekitHost} needs the /livekit URL Mapping.` : "LiveKit is not configured on this server."}</p>
    <div className="flex flex-wrap gap-2">
      <input value={slug} onChange={event => setSlug(event.target.value)} placeholder="Table code" aria-label="Table code"
        className="min-w-0 flex-1 rounded-md border border-border bg-bg-deep px-3 py-2 text-sm" />
      <button type="button" onClick={() => void start()} disabled={!enabled}
        className="rounded-md border border-border bg-bg-elevated px-3 py-2 text-sm disabled:opacity-50">Watch</button>
    </div>
    {!enabled && <p className="text-xs text-text-secondary">Sign-in must pass first.</p>}
    {error && <p className="text-xs text-red-400">{error}</p>}
    <p className="font-mono text-xs text-text-secondary">connection {snapshot.connection}{snapshot.error ? ` · ${snapshot.error}` : ""} · feeds {snapshot.feeds.length}</p>
    {/* Muted and inline so autoplay works in Discord's iframe; spectators get no audio. */}
    <video ref={element} autoPlay playsInline muted className="aspect-video w-full rounded-md bg-black" />
  </section>;
}
