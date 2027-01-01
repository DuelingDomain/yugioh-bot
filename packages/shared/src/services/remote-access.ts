import Database from "better-sqlite3";
import type { RemoteConnectionTokenClaims, RemoteVideoPublishClaims } from "../ws/remote-token.js";
import type { RemotePhoneClaims } from "../ws/remote-phone-token.js";
import { isRemoteDuelAccount } from "../access/remote-duel-users.js";
import { isOwnerUser, phoneCameraAllowed } from "../access/owner-access.js";
import { createRemoteDuelService, REMOTE_IDLE_CLOSE_MS, REMOTE_NO_IDLE_LIMIT_SQL, REMOTE_SPECTATOR_SLOT_MS } from "./remote-duels.js";
import { readRemoteState } from "../remote/storage.js";
import { resolveDraftDatabasePath } from "./draft-access.js";

/** Recheck the rollout list and exact persisted user/seat identity. No seat overrides or stale grants. A spectator needs a live slot and a public table, or the owner list for a private one. */
export function canReadRemote(db: Database.Database, claims: RemoteConnectionTokenClaims, now = Date.now()): boolean {
  try {
    if (claims.seat === null) return isRemoteDuelAccount(db, claims.userId) && !!db.prepare(`select 1 from remote_tables t join remote_spectators v on v.table_id=t.id join users u on u.id=v.user_id
      where t.slug=? and t.guild_id=? and (t.visibility='public' or ?) and t.solo=0 and v.user_id=? and v.last_seen_at>?
      and not exists (select 1 from remote_seats s where s.table_id=t.id and s.user_id=v.user_id)`)
      .get(claims.slug, claims.guildId, Number(isOwnerUser(claims.userId)), claims.userId, now - REMOTE_SPECTATOR_SLOT_MS);
    return isRemoteDuelAccount(db, claims.userId) && !!db.prepare(`select 1 from remote_tables t join remote_seats s on s.table_id=t.id join users u on u.id=s.user_id
      where t.slug=? and t.guild_id=? and s.user_id=? and s.seat=?`)
      .get(claims.slug, claims.guildId, claims.userId, claims.seat);
  } catch { return false; }
}
/** The claimed player still holds the claimed seat at a table that has not ended. */
export function canPublishRemote(db: Database.Database, claims: RemoteVideoPublishClaims): boolean {
  try {
    return isRemoteDuelAccount(db, claims.userId) && !!db.prepare(`select 1 from remote_tables t join remote_seats s on s.table_id=t.id join users u on u.id=s.user_id
      where t.slug=? and t.guild_id=? and s.user_id=? and s.seat=? and t.status<>'ended'`)
      .get(claims.slug, claims.guildId, claims.userId, claims.seat);
  } catch { return false; }
}
/** This seat left the match for good (Quit match). A conceded game is not a quit. */
export function remoteSeatQuit(db: Database.Database, stateJson: string, seat: number): boolean {
  return !!readRemoteState(db, stateJson).seats[seat]?.accountDeleted;
}
/**
 * The one rule for "this phone or webcam pair may send video now": not revoked or expired, the account and owner lists,
 * the same seat at a table that is not ended or idle, no Quit match, the seat's camera choice, and for a followed camera the
 * recorded consent for this table (a follow that another process granted without it gets nothing). Every path asks it:
 * redemption, renewal, the last look before a video token, camera reports, the roster, the SFU sweep and the relay.
 */
export function phonePairMayPublish(db: Database.Database, pairId: string, now = Date.now()): boolean {
  try {
    // A pair table that nothing has upgraded yet has no follow columns, and so no follows.
    const follows = (db.prepare("pragma table_info(remote_phone_pairs)").all() as { name: string }[]).some(c => c.name === "consent_slug");
    const p = db.prepare(`select p.user_id as userId, p.seat as seat, p.kind as kind, m.mode as mode, t.state_json as state,
      ${follows ? "p.follow_of is null or p.consent_slug is p.slug" : "1"} as consented from remote_phone_pairs p
      join remote_tables t on t.slug=p.slug and t.guild_id=p.guild_id
      join remote_seats s on s.table_id=t.id and s.user_id=p.user_id and s.seat=p.seat
      left join remote_phone_modes m on m.slug=p.slug and m.user_id=p.user_id
      where p.id=? and p.revoked=0 and p.device_expires_at>? and t.status<>'ended' and (t.last_event_at>? or ${REMOTE_NO_IDLE_LIMIT_SQL})`)
      .get(pairId, now, now - REMOTE_IDLE_CLOSE_MS) as { userId: number; seat: number; kind: string; mode: string | null; state: string; consented: number } | undefined;
    return !!p && !!p.consented && isRemoteDuelAccount(db, p.userId) && (p.kind !== "phone" || phoneCameraAllowed(p.userId))
      && (p.mode === null || p.mode === (p.kind === "phone" ? "phone" : "webcam"))
      && !remoteSeatQuit(db, p.state, p.seat);
  } catch { return false; } // The web app creates the pair tables on first use; until then no pair may publish.
}
/** The relay's check: the device token matches a used pair, and that pair may publish. */
export function isPhonePairActive(db: Database.Database, claims: RemotePhoneClaims, now = Date.now()): boolean {
  try {
    return !!db.prepare("select 1 from remote_phone_pairs where id=? and slug=? and guild_id=? and user_id=? and seat=? and device_expires_at=? and used_at is not null")
      .get(claims.id, claims.slug, claims.guildId, claims.userId, claims.seat, claims.expiresAt) && phonePairMayPublish(db, claims.id, now);
  } catch { return false; }
}
/** Lazy connection: ws never creates or migrates the DB. The timer sweeps need write access. */
export function createRemoteAccessReader(databasePath = process.env.DATABASE_PATH ?? "./data/bot.sqlite") {
  let db: Database.Database | undefined;
  const path = resolveDraftDatabasePath(databasePath);
  function connection() {
    db ??= new Database(path, { fileMustExist: true, timeout: 5000 });
    db.pragma("foreign_keys=on"); return db;
  }
  return {
    canRead: (claims: RemoteConnectionTokenClaims) => { try { return canReadRemote(connection(), claims); } catch { return false; } },
    canPublish: (claims: RemoteVideoPublishClaims) => { try { return canPublishRemote(connection(), claims); } catch { return false; } },
    phonePairActive: (claims: RemotePhoneClaims, now = Date.now()) => { try { return isPhonePairActive(connection(), claims, now); } catch { return false; } },
    snapshot: (slug: string, guildId: string, userId?: number) => createRemoteDuelService(connection()).snapshot(slug, guildId, userId),
    views: (slug: string, guildId: string, want: { userIds: readonly number[]; spectator: boolean; publicView: boolean }) => createRemoteDuelService(connection()).views(slug, guildId, want),
    spectatorSnapshot: (slug: string, guildId: string) => createRemoteDuelService(connection()).spectatorSnapshot(slug, guildId),
    sweepIdle: (now?: number) => createRemoteDuelService(connection()).sweepIdle(now),
    sweepMatchTime: (now?: number) => createRemoteDuelService(connection()).sweepMatchTime(now),
    tournamentSlug: (matchId: number, guildId: string) => (connection().prepare(`select t.web_slug from tournaments t
      join tournament_matches tm on tm.tournament_id=t.id where tm.id=? and t.guild_id=?`).get(matchId, guildId) as { web_slug: string | null } | undefined)?.web_slug,
    close() { db?.close(); db = undefined; },
  };
}
