import { registerRemoteEventHandlers } from "./remote-events.js";
import { attachRemoteVideoRelay } from "./remote-video-relay.js";
import { createRemoteAccessReader } from "@yugidraft/shared/services";
import Database from "better-sqlite3";
import { createServiceReporter } from "@yugidraft/shared/health";
import { registerAdminSpectateHandlers } from "./admin-spectate-events.js";
import { createAdminSpectateAccessReader } from "@yugidraft/shared/services";
import { log } from "@yugidraft/shared/observability";
import "dotenv/config";
import { createServer } from "http";
import { Server } from "socket.io";
import { DraftRoomManager } from "./rooms.js";
import { registerEventHandlers } from "./events.js";
import { registerDuelEventHandlers } from "./duel-events.js";
import { presenceHeartbeat } from "./socket-options.js";
import { listenInternalHttp } from "./internal-http.js";
import type { TypedServer } from "./events.js";
import { createDraftAccessReader, createTournamentAccessReader, createDuelAccessReader, resolveDraftDatabasePath } from "@yugidraft/shared/services";

const WEB_URL = process.env.WEB_URL ?? "http://localhost:3000";
const WS_PORT = Number(process.env.WS_PORT ?? 3001);
const WS_INTERNAL_PORT = Number(process.env.WS_INTERNAL_PORT ?? 4002);
const WS_INTERNAL_SECRET = process.env.WS_INTERNAL_SECRET ?? "";

const httpServer = createServer();
const io: TypedServer = new Server(httpServer, {
  ...presenceHeartbeat,
  cors: { origin: WEB_URL, methods: ["GET", "POST"], credentials: true },
});

let healthDb: Database.Database | undefined;
try {
  // Health is optional: ws neither creates the database nor runs migrations.
  healthDb = new Database(resolveDraftDatabasePath(process.env.DATABASE_PATH), { fileMustExist: true, timeout: 5000 });
  healthDb.pragma("busy_timeout = 5000");
  const health = createServiceReporter({ db: healthDb, service: "ws", capacity: () => ({ connectedSockets: io.engine.clientsCount }) });
  health.start();
  const db = healthDb;
  httpServer.on("close", () => { health.stop(); db.close(); });
} catch {
  try { healthDb?.close(); } catch { /* Health must never prevent ws startup. */ }
}
const roomManager = new DraftRoomManager();
const adminAccess = createAdminSpectateAccessReader();
const adminEvents = registerAdminSpectateHandlers(io, { secret: WS_INTERNAL_SECRET, canRead: adminAccess.canRead });
httpServer.on("close", () => adminAccess.close());
const draftAccess = createDraftAccessReader();
const tournamentAccess = createTournamentAccessReader();
const duelAccess = createDuelAccessReader();
httpServer.on("close", () => duelAccess.close());
httpServer.on("close", () => tournamentAccess.close());
httpServer.on("close", () => draftAccess.close());
const draftEvents = registerEventHandlers(io, roomManager, {
  secret: WS_INTERNAL_SECRET,
  canReadDraft: draftAccess.canReadDraft,
  canReadTournament: tournamentAccess.canReadTournament,
});
const duelEvents = registerDuelEventHandlers(io, { secret: WS_INTERNAL_SECRET, canReadDuel: duelAccess.canReadDuel,
  beforePresence: (slug, guildId) => adminEvents.prune("duel", slug, guildId) });

const remoteAccess = process.env.REMOTE_DUELS === "1" ? createRemoteAccessReader() : null;
const remoteEvents = remoteAccess ? registerRemoteEventHandlers(io, {
  secret: WS_INTERNAL_SECRET, canRead: remoteAccess.canRead,
  readPrivateSnapshot: claims => remoteAccess.snapshot(claims.slug,claims.guildId,claims.userId),
  readViews: (slug, guildId, want) => {
    try { return remoteAccess.views(slug, guildId, want); }
    catch (error) { if (error instanceof Error && "status" in error && error.status === 404) return null; throw error; }
  },
  readSpectatorSnapshot: (slug, guildId) => {
    try { return remoteAccess.spectatorSnapshot(slug, guildId); } catch { return null; }
  },
  readSnapshot: (slug, guildId) => {
    try { return remoteAccess.snapshot(slug, guildId); }
    catch (error) { if (error instanceof Error && "status" in error && error.status === 404) return null; throw error; }
  },
}) : null;
let videoRelay: ReturnType<typeof attachRemoteVideoRelay> | null = null;
if (remoteAccess && remoteEvents) {
  const publishTimers = (tables: ReturnType<typeof remoteAccess.sweepMatchTime>) => {
    // First, for every table that the sweep ended or changed: its cameras that may not publish go now, not at the next
    // heartbeat. A failed broadcast below holds back none of them.
    for (const table of tables) videoRelay?.recheck(table.guildId, table.slug);
    for (const table of tables) {
      remoteEvents.publish(table.slug, table.guildId);
      if (table.status === "ended" && table.endReason === "game" && table.tournamentMatchId) {
        const slug = remoteAccess.tournamentSlug(table.tournamentMatchId, table.guildId);
        if (slug) io.to(`tournament:${slug}`).emit("tournament:match-updated", {});
      }
    }
  };
  const sweep = () => {
    try { publishTimers(remoteAccess.sweepIdle()); }
    catch { log("warn", "[ws] Remote idle sweep unavailable"); }
  };
  const timer = setInterval(sweep, 30_000); timer.unref();
  const matchTimer = setInterval(() => {
    try { publishTimers(remoteAccess.sweepMatchTime()); }
    catch { log("warn", "[ws] Remote match timer sweep unavailable"); }
  }, 1000); matchTimer.unref();
  sweep();
  httpServer.on("close", () => { clearInterval(timer); clearInterval(matchTimer); remoteAccess.close(); });
  // Binary video relay on /remote-video for Discord Activities, where WebRTC is off. Socket.IO keeps /socket.io/.
  if (WS_INTERNAL_SECRET) {
    const relay = videoRelay = attachRemoteVideoRelay(httpServer, {
      secret: WS_INTERNAL_SECRET, canRead: remoteAccess.canRead, canPublish: remoteAccess.canPublish, checkPhoneActive: claims => remoteAccess.phonePairActive(claims),
    });
    httpServer.on("close", () => { void relay.close(); });
  } else {
    log("warn", "[ws] WS_INTERNAL_SECRET not set - remote video relay disabled");
  }
}

httpServer.listen(WS_PORT, () => {
  console.log(`[ws] Socket.IO server listening on port ${WS_PORT}`);
  console.log(`[ws] CORS configured for origin: ${WEB_URL}`);
});

if (WS_INTERNAL_SECRET) {
  listenInternalHttp({
    io, secret: WS_INTERNAL_SECRET, port: WS_INTERNAL_PORT,
    readRemoteBroadcast: remoteEvents?.snapshot,
    publishRemote: remoteEvents?.publish,
    recheckRemoteVideo: (slug, guildId) => videoRelay?.recheck(guildId, slug),
    beforeDraftBroadcast: slug => { adminEvents.prune("draft", slug); draftEvents.pruneDraftRoom(slug); },
    beforeTournamentBroadcast: draftEvents.pruneTournamentRoom,
    beforeDuelBroadcast: (slug, guildId) => {
      adminEvents.prune("duel", slug, guildId);
      duelEvents.pruneDuelRoom(slug, guildId);
      return duelAccess.findDuelEventTarget(slug, guildId) !== null;
    },
  });
} else {
  log("warn", "[ws] WS_INTERNAL_SECRET not set - broadcast endpoint disabled");
}

export { io, roomManager };
