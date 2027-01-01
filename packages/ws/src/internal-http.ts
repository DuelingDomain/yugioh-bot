import { remoteSocketRoom, type RemoteSnapshot } from "@yugidraft/shared/remote";
import { createServer, type Server } from "node:http";
import type { TypedServer } from "./events.js";
import { readSignedRequest } from "@yugidraft/shared/internal-auth";
import { log, report } from "@yugidraft/shared/observability";
import { draftSocketRoom } from "./rooms.js";
import { isTalkLine, type TalkLineId } from "@yugidraft/shared/ws";

type StatusBody = { slug: string; status: "active" | "cancelled" | "completed" };
type PickBody = { slug: string; playerId: number; packRound: number; pickStep: number };
type ResyncBody = { slug: string; packRound: number; pickStep: number };
type CompleteBody = { slug: string };

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function parseStatus(v: unknown): StatusBody | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!isNonEmptyString(o.slug)) return null;
  if (o.status !== "active" && o.status !== "cancelled" && o.status !== "completed") return null;
  return { slug: o.slug, status: o.status };
}

function parsePick(v: unknown): PickBody | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!isNonEmptyString(o.slug)) return null;
  if (typeof o.playerId !== "number" || typeof o.packRound !== "number" || typeof o.pickStep !== "number") return null;
  return { slug: o.slug, playerId: o.playerId, packRound: o.packRound, pickStep: o.pickStep };
}

function parseResync(v: unknown): ResyncBody | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!isNonEmptyString(o.slug)) return null;
  if (typeof o.packRound !== "number" || typeof o.pickStep !== "number") return null;
  return { slug: o.slug, packRound: o.packRound, pickStep: o.pickStep };
}

function parseComplete(v: unknown): CompleteBody | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!isNonEmptyString(o.slug)) return null;
  return { slug: o.slug };
}

function parseSeats(v: unknown): { slug: string } | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!isNonEmptyString(o.slug)) return null;
  return { slug: o.slug };
}

type TalkBody = { slug: string; playerId: number; line: TalkLineId };

/** The line must be one of the fixed ids; anything else never reaches a browser. */
function parseTalk(v: unknown): TalkBody | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!isNonEmptyString(o.slug)) return null;
  if (typeof o.playerId !== "number" || !Number.isInteger(o.playerId)) return null;
  if (!isTalkLine(o.line)) return null;
  return { slug: o.slug, playerId: o.playerId, line: o.line };
}

type TournamentJoinedBody = { slug: string; playerId: number; displayName: string };
type TournamentLeftBody = { slug: string; playerId: number };
type TournamentSlugOnlyBody = { slug: string };

function parseTournamentJoined(v: unknown): TournamentJoinedBody | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!isNonEmptyString(o.slug)) return null;
  if (typeof o.playerId !== "number") return null;
  if (!isNonEmptyString(o.displayName)) return null;
  return { slug: o.slug, playerId: o.playerId, displayName: o.displayName };
}

function parseTournamentLeft(v: unknown): TournamentLeftBody | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!isNonEmptyString(o.slug)) return null;
  if (typeof o.playerId !== "number") return null;
  return { slug: o.slug, playerId: o.playerId };
}

function parseTournamentSlugOnly(v: unknown): TournamentSlugOnlyBody | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!isNonEmptyString(o.slug)) return null;
  return { slug: o.slug };
}

function parseDuelChanged(v: unknown): { slug: string; guildId: string } | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!isNonEmptyString(o.slug) || !isNonEmptyString(o.guildId)) return null;
  return { slug: o.slug, guildId: o.guildId };
}

type BroadcastOptions = {
  io: TypedServer;
  secret: string;
  maxBytes?: number;
  beforeDraftBroadcast?: (slug: string) => void;
  beforeTournamentBroadcast?: (slug: string) => void;
  /** Check the stored target and prune unauthorized subscriptions before duel events. */
  readRemoteBroadcast?: (slug: string, guildId: string) => RemoteSnapshot | null;
  /** Sends each viewer its own message (a patch for patch sockets, the old messages for the rest). False when the table does not exist. Preferred over `readRemoteBroadcast`. */
  publishRemote?: (slug: string, guildId: string) => boolean;
  beforeDuelBroadcast?: (slug: string, guildId: string) => boolean;
  /** Closes the relay cameras of a remote table that may not publish any more. */
  recheckRemoteVideo?: (slug: string, guildId: string) => void;
};

export function createInternalHttpHandler(opts: BroadcastOptions) {
  return async function handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    // Liveness for the admin System section. No secrets, no per-user data.
    if (req.method === "GET" && url.pathname === "/health") {
      const connections = (opts.io as { engine?: { clientsCount?: number } }).engine?.clientsCount;
      return Response.json({ ok: true, uptime: Math.round(process.uptime()), connections: typeof connections === "number" ? connections : 0 });
    }
    if (req.method !== "POST") return new Response("Not found", { status: 404 });

    const result = await readSignedRequest(req, { secret: opts.secret, purpose: "ws-broadcast", maxBytes: opts.maxBytes });
    if (!result.ok) return new Response(result.status === 401 ? "Unauthorized" : result.status === 413 ? "Request too large" : "Bad JSON", { status: result.status });
    const parsed = result.body;

    switch (url.pathname) {
      case "/internal/draft/status": {
        const data = parseStatus(parsed);
        if (!data) return new Response("Bad payload", { status: 400 });
        opts.beforeDraftBroadcast?.(data.slug);
        opts.io.to(draftSocketRoom(data.slug)).emit("draft:status", { status: data.status });
        return new Response(null, { status: 204 });
      }
      case "/internal/draft/pick": {
        const data = parsePick(parsed);
        if (!data) return new Response("Bad payload", { status: 400 });
        opts.beforeDraftBroadcast?.(data.slug);
        opts.io.to(draftSocketRoom(data.slug)).emit("draft:pick", {
          playerId: data.playerId,
          packRound: data.packRound,
          pickStep: data.pickStep,
        });
        return new Response(null, { status: 204 });
      }
      case "/internal/draft/resync": {
        const data = parseResync(parsed);
        if (!data) return new Response("Bad payload", { status: 400 });
        opts.beforeDraftBroadcast?.(data.slug);
        opts.io.to(draftSocketRoom(data.slug)).emit("draft:resync", {
          packRound: data.packRound,
          pickStep: data.pickStep,
        });
        return new Response(null, { status: 204 });
      }
      case "/internal/draft/complete": {
        const data = parseComplete(parsed);
        if (!data) return new Response("Bad payload", { status: 400 });
        opts.beforeDraftBroadcast?.(data.slug);
        opts.io.to(draftSocketRoom(data.slug)).emit("draft:complete", {});
        return new Response(null, { status: 204 });
      }
      case "/internal/draft/seats": {
        const data = parseSeats(parsed);
        if (!data) return new Response("Bad payload", { status: 400 });
        opts.beforeDraftBroadcast?.(data.slug);
        opts.io.to(draftSocketRoom(data.slug)).emit("draft:seats", {});
        return new Response(null, { status: 204 });
      }
      case "/internal/draft/talk": {
        const data = parseTalk(parsed);
        if (!data) return new Response("Bad payload", { status: 400 });
        opts.beforeDraftBroadcast?.(data.slug);
        opts.io.to(draftSocketRoom(data.slug)).emit("draft:talk", { playerId: data.playerId, line: data.line });
        return new Response(null, { status: 204 });
      }
      case "/internal/tournament/participant-joined": {
        const data = parseTournamentJoined(parsed);
        if (!data) return new Response("Bad payload", { status: 400 });
        opts.beforeTournamentBroadcast?.(data.slug);
        opts.io
          .to(`tournament:${data.slug}`)
          .emit("tournament:participant-joined", { playerId: data.playerId, displayName: data.displayName });
        return new Response(null, { status: 204 });
      }
      case "/internal/tournament/participant-left": {
        const data = parseTournamentLeft(parsed);
        if (!data) return new Response("Bad payload", { status: 400 });
        opts.beforeTournamentBroadcast?.(data.slug);
        opts.io
          .to(`tournament:${data.slug}`)
          .emit("tournament:participant-left", { playerId: data.playerId });
        return new Response(null, { status: 204 });
      }
      case "/internal/tournament/started": {
        const data = parseTournamentSlugOnly(parsed);
        if (!data) return new Response("Bad payload", { status: 400 });
        opts.beforeTournamentBroadcast?.(data.slug);
        opts.io.to(`tournament:${data.slug}`).emit("tournament:started", {});
        return new Response(null, { status: 204 });
      }
      case "/internal/tournament/cancelled": {
        const data = parseTournamentSlugOnly(parsed);
        if (!data) return new Response("Bad payload", { status: 400 });
        opts.beforeTournamentBroadcast?.(data.slug);
        opts.io.to(`tournament:${data.slug}`).emit("tournament:cancelled", {});
        return new Response(null, { status: 204 });
      }
      case "/internal/tournament/completed": {
        const data = parseTournamentSlugOnly(parsed);
        if (!data) return new Response("Bad payload", { status: 400 });
        opts.beforeTournamentBroadcast?.(data.slug);
        opts.io.to(`tournament:${data.slug}`).emit("tournament:completed", {});
        return new Response(null, { status: 204 });
      }
      case "/internal/tournament/match-updated": {
        const data = parseTournamentSlugOnly(parsed);
        if (!data) return new Response("Bad payload", { status: 400 });
        opts.beforeTournamentBroadcast?.(data.slug);
        opts.io.to(`tournament:${data.slug}`).emit("tournament:match-updated", {});
        return new Response(null, { status: 204 });
      }
      case "/internal/remote/changed": {
        const data = parseDuelChanged(parsed);
        if (!data) return new Response("Bad payload", { status: 400 });
        if (!opts.publishRemote && !opts.readRemoteBroadcast) return new Response("Remote access unavailable", { status: 503 });
        try {
          if (opts.publishRemote) return opts.publishRemote(data.slug, data.guildId) ? new Response(null, { status: 204 }) : new Response("Not found", { status: 404 });
          const snapshot = opts.readRemoteBroadcast!(data.slug, data.guildId);
          if (!snapshot) return new Response("Not found", { status: 404 });
          opts.io.to(remoteSocketRoom(data.guildId, data.slug)).emit("remote:changed", snapshot);
          return new Response(null, { status: 204 });
        } catch { return new Response("Remote access unavailable", { status: 503 }); }
      }
      case "/internal/remote/video-revoked": {
        const data = parseDuelChanged(parsed);
        if (!data) return new Response("Bad payload", { status: 400 });
        opts.recheckRemoteVideo?.(data.slug, data.guildId); // No relay: nothing to close.
        return new Response(null, { status: 204 });
      }
      case "/internal/duel/changed": {
        const data = parseDuelChanged(parsed);
        if (!data) return new Response("Bad payload", { status: 400 });
        if (!opts.beforeDuelBroadcast) return new Response("Duel access unavailable", { status: 503 });
        try {
          if (!opts.beforeDuelBroadcast(data.slug, data.guildId)) return new Response("Not found", { status: 404 });
        } catch { return new Response("Duel access unavailable", { status: 503 }); }
        opts.io.to(`duel:${data.guildId}:${data.slug}`).emit("duel:changed", { slug: data.slug });
        return new Response(null, { status: 204 });
      }
      default:
        return new Response("Not found", { status: 404 });
    }
  };
}

export function listenInternalHttp(opts: BroadcastOptions & { port: number }): Server {
  const handle = createInternalHttpHandler(opts);
  const server = createServer(async (nodeReq, nodeRes) => {
    try {
      const maxBytes = opts.maxBytes ?? 65536;
      const url = `http://${nodeReq.headers.host ?? "localhost"}${nodeReq.url ?? "/"}`;
      const rejectSize = () => {
        log("warn", "internal request rejected", { purpose: "ws-broadcast", path: new URL(url).pathname, reason: "body too large" });
        nodeReq.pause();
        nodeRes.writeHead(413, { connection: "close" });
        nodeRes.end("Request too large");
      };
      if (Number(nodeReq.headers["content-length"]) > maxBytes) { rejectSize(); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of nodeReq.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > maxBytes) { rejectSize(); return; }
        chunks.push(chunk as Buffer);
      }
      const buf = Buffer.concat(chunks, size);
      const res = await handle(new Request(url, {
        method: nodeReq.method,
        headers: nodeReq.headers as any,
        body: buf.length ? buf : undefined,
      }));
      nodeRes.writeHead(res.status, Object.fromEntries(res.headers));
      nodeRes.end(await res.text());
    } catch (error) {
      report(error, { tags: { operation: "Internal request handler failed" } });
      if (!nodeRes.headersSent) nodeRes.writeHead(500);
      nodeRes.end("Something went wrong");
    }
  });
  server.listen(opts.port, () => console.log(`[ws-internal] listening on :${opts.port}`));
  return server;
}
