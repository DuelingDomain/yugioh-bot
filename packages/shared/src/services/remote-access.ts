import Database from "better-sqlite3";
import type { RemoteConnectionTokenClaims, RemoteVideoPublishClaims } from "../ws/remote-token.js";
import type { RemotePhoneClaims } from "../ws/remote-phone-token.js";
import { isRemoteDuelAccount } from "../access/remote-duel-users.js";
import { isOwnerUser, phoneCameraAllowed } from "../access/owner-access.js";
import { createRemoteDuelService, REMOTE_SPECTATOR_SLOT_MS } from "./remote-duels.js";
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
/** The phone/webcam device token still matches a used, unrevoked pair whose owner holds the same seat at a live table. A phone also needs the owner rule. */
export function isPhonePairActive(db: Database.Database, claims: RemotePhoneClaims, now = Date.now()): boolean {
  try {
    if (!isRemoteDuelAccount(db, claims.userId)) return false;
    const pair = db.prepare(`select p.kind as kind from remote_phone_pairs p
      join remote_tables t on t.slug=p.slug and t.guild_id=p.guild_id
      join remote_seats s on s.table_id=t.id and s.user_id=p.user_id and s.seat=p.seat
      where p.id=? and p.slug=? and p.guild_id=? and p.user_id=? and p.seat=? and p.used_at is not null and p.revoked=0
      and p.device_expires_at=? and p.device_expires_at>? and t.status<>'ended'`)
      .get(claims.id, claims.slug, claims.guildId, claims.userId, claims.seat, claims.expiresAt, now) as { kind: string } | undefined;
    return !!pair && (pair.kind !== "phone" || phoneCameraAllowed(claims.userId));
  } catch { return false; } // The web app creates the pair table on first use; until then no pair is active.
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
