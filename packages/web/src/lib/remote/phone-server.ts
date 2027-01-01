import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { AccessToken, RoomServiceClient, TrackSource } from "livekit-server-sdk";
import { isRemoteDuelAccount } from "@yugidraft/shared/access/remote-duel-users";
import { phoneCameraAllowed } from "@yugidraft/shared/access/owner-access";
import { isRemoteRecordingPossible } from "@yugidraft/shared/access/remote-record-users";
import { recordProductEvent } from "@yugidraft/shared/analytics";
import { createRemotePhoneToken, verifyRemotePhoneToken, REMOTE_PHONE_PAIR_TTL_MS, type RemotePhoneClaims } from "@yugidraft/shared/ws";
import { createRemoteDuelService, phonePairMayPublish, remoteHasNoIdleLimit, remoteSeatQuit, REMOTE_NO_IDLE_LIMIT_SQL, REMOTE_SPECTATOR_SLOT_MS } from "@yugidraft/shared/services";
import { remoteAssert, type RemoteRoom } from "@yugidraft/shared/remote";
import { signedTransport } from "@yugidraft/shared/internal-auth";
import { log, report } from "@yugidraft/shared/observability";
import { getDb } from "@/lib/db";
import { makeRoomForPlayer } from "./spectator-server";
import { isOwnerUser } from "@/lib/owner-access";

const runningKey = Symbol.for("yugidraft.remote-phone-cleaning");
/** Three relay tries of a player's own revoke fit in about 2 seconds. */
const RELAY_TRIES = 3, RELAY_TIMEOUT_MS = 600, RELAY_RETRY_MS = 100;
/** The longest a player's own revoke waits for the relay and LiveKit together. */
const CONFIRM_LIMIT_MS = 5_000;
/** `phone`: the QR / code camera page. `desktop`: the browser webcam companion that the DuelCam Activity opens (2-minute link, no code). */
export type PairKind = "phone" | "desktop";
type Pair = { id: string; slug: string; guild_id: string; user_id: number; seat: number; expires_at: number; used_at: number | null; revoked: number; device_expires_at: number; mode: string; code_hash: string; cleanup_pending: number; kind: PairKind; device_id: string | null; desktop_from: string | null; table_ended_at: number | null; follow_of: string | null; returned_to: string | null; consent_slug: string | null; unconfirmed: number | null };
/** The DuelCam colour themes are the site owner's only: the camera page is told so for the seat's player. */
const themeAccess = (userId: number) => isOwnerUser(userId) ? { duelcamThemes: true } : {};
/** The Activity opens the desktop companion with a short single-use link; Discord sees the full URL, so it must die fast. */
export const DESKTOP_PAIR_TTL_MS = 2 * 60_000;
/** After a finished match, the phone can move to the rematch or lobby table for this long. */
export const PHONE_FOLLOW_WINDOW_MS = 10 * 60_000;
/** Ends follows in one statement: the older phones lose their mark, and the links and cameras that came from a follow are revoked. */
const END_FOLLOWS = `UPDATE remote_phone_pairs SET table_ended_at=NULL,
  cleanup_pending=CASE WHEN follow_of IS NOT NULL AND revoked=0 AND used_at IS NOT NULL THEN 1 ELSE cleanup_pending END,
  revoked=CASE WHEN follow_of IS NULL THEN revoked ELSE 1 END
  WHERE (table_ended_at IS NOT NULL OR follow_of IS NOT NULL) AND`;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const secret = () => { const value = process.env.WS_INTERNAL_SECRET; if (!value) throw new Error("Missing phone signing secret"); return value; };
const FOLLOW_TRIGGERS: [string, string][] = [
  // BEFORE, so the mark is set before `remote_phone_table_ended` revokes the pair (SQLite gives two AFTER triggers no order).
  // A table that an Undo opened again and that ends again moves the mark. Only a match that can have a rematch is marked.
  ["remote_phone_follow_mark", `CREATE TRIGGER remote_phone_follow_mark BEFORE UPDATE OF status ON remote_tables
    WHEN NEW.status='ended' AND OLD.status<>'ended' AND NEW.end_reason IN ('game','forfeit') AND NEW.solo=0 AND NEW.tournament_match_id IS NULL BEGIN
    UPDATE remote_phone_pairs SET table_ended_at=NEW.ended_at WHERE slug=NEW.slug AND kind='phone' AND (revoked=0 OR table_ended_at IS NOT NULL);
    END`],
  // Leave and Close table of a rematch or lobby table: no phone of that player comes to it any more. Cameras of other
  // tables are not touched (`remote_phone_seat_left` already revokes the ones bound to the left table).
  ["remote_phone_follow_left", `CREATE TRIGGER remote_phone_follow_left AFTER DELETE ON remote_seats BEGIN
    UPDATE remote_phone_pairs SET table_ended_at=NULL WHERE user_id=OLD.user_id AND table_ended_at IS NOT NULL AND EXISTS(
      SELECT 1 FROM remote_tables o JOIN remote_rematches r ON r.table_id=o.id JOIN remote_tables n ON n.slug=r.new_slug
      WHERE o.slug=remote_phone_pairs.slug AND n.id=OLD.table_id);
    END`],
  ["remote_phone_follow_closed", `CREATE TRIGGER remote_phone_follow_closed AFTER UPDATE OF status ON remote_tables
    WHEN NEW.status='ended' AND NEW.end_reason='creator-left' BEGIN
    UPDATE remote_phone_pairs SET table_ended_at=NULL WHERE user_id=NEW.created_by AND table_ended_at IS NOT NULL AND EXISTS(
      SELECT 1 FROM remote_tables o JOIN remote_rematches r ON r.table_id=o.id WHERE o.slug=remote_phone_pairs.slug AND r.new_slug=NEW.slug);
    END`],
];
/** An older definition is dropped and made again (`IF NOT EXISTS` would keep it). A current database is only read. */
function replaceTriggers(db: ReturnType<typeof getDb>) {
  const stored = (name: string) => (db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").get(name) as { sql: string } | undefined)?.sql;
  if (FOLLOW_TRIGGERS.every(([name, sql]) => stored(name) === sql)) return;
  db.transaction(() => {
    for (const [name, sql] of FOLLOW_TRIGGERS) if (stored(name) !== sql) { db.exec(`DROP TRIGGER IF EXISTS ${name}`); db.exec(sql); }
  }).immediate();
}
let schemaPrepared = false;
/** Additive web-owned schema; no game events/images are stored here. */
function database() {
  const db = getDb();
  db.exec(`CREATE TABLE IF NOT EXISTS remote_phone_pairs (
    id TEXT PRIMARY KEY, slug TEXT NOT NULL, guild_id TEXT NOT NULL, user_id INTEGER NOT NULL, seat INTEGER NOT NULL,
    code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, revoked INTEGER NOT NULL DEFAULT 0,
    device_expires_at INTEGER NOT NULL, mode TEXT NOT NULL DEFAULT 'video', cleanup_pending INTEGER NOT NULL DEFAULT 0);
    CREATE UNIQUE INDEX IF NOT EXISTS remote_phone_active_owner ON remote_phone_pairs(slug,user_id) WHERE revoked=0;
    CREATE INDEX IF NOT EXISTS remote_phone_owner ON remote_phone_pairs(slug,user_id);
    CREATE TABLE IF NOT EXISTS remote_phone_modes (slug TEXT NOT NULL,user_id INTEGER NOT NULL,seat INTEGER NOT NULL,mode TEXT NOT NULL,PRIMARY KEY(slug,user_id));
    CREATE TABLE IF NOT EXISTS remote_phone_attempts (bucket TEXT PRIMARY KEY, started_at INTEGER NOT NULL, count INTEGER NOT NULL, slug TEXT);
    CREATE INDEX IF NOT EXISTS remote_phone_attempts_room ON remote_phone_attempts(slug);`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS remote_phone_seat_left AFTER DELETE ON remote_seats BEGIN
    UPDATE remote_phone_pairs SET revoked=1,cleanup_pending=CASE WHEN used_at IS NULL THEN 0 ELSE 1 END
    WHERE slug=(SELECT slug FROM remote_tables WHERE id=OLD.table_id) AND user_id=OLD.user_id AND revoked=0;
    END;
    CREATE TRIGGER IF NOT EXISTS remote_phone_table_ended AFTER UPDATE OF status ON remote_tables WHEN NEW.status='ended' BEGIN
    UPDATE remote_phone_pairs SET revoked=1,cleanup_pending=CASE WHEN used_at IS NULL THEN 0 ELSE 1 END WHERE slug=NEW.slug AND revoked=0;
    END;`);
  // Added columns are nullable or have a default, so older code keeps working. The check repeats under the write lock, so
  // two processes that start together do not add a column twice.
  const added = [["kind", "TEXT NOT NULL DEFAULT 'phone'"], ["device_id", "TEXT"],
    // The previous pair of a moving webcam. Separate from phone follow tokens and rematch consent.
    ["desktop_from", "TEXT"],
    // Follow to the next table. `table_ended_at`: this pair was live when its match ended. `follow_of`: the older pair that this link continues.
    ["table_ended_at", "INTEGER"], ["follow_of", "TEXT"],
    // The next table that this player asked for (Return to lobby, Join lobby). A Rematch vote is read from the vote itself.
    ["returned_to", "TEXT"],
    // A follow pair only: the table that the player's consent was checked for. Without it the pair gets no video.
    ["consent_slug", "TEXT"],
    // The player removed this camera. While `cleanup_pending` stays 1, their PC still shows it.
    ["unconfirmed", "INTEGER"]] as const;
  const columns = () => new Set((db.prepare("PRAGMA table_info(remote_phone_pairs)").all() as { name: string }[]).map(c => c.name));
  const present = columns();
  if (added.some(([name]) => !present.has(name))) db.transaction(() => {
    const now = columns();
    for (const [name, type] of added) if (!now.has(name)) db.exec(`ALTER TABLE remote_phone_pairs ADD COLUMN ${name} ${type}`);
  }).immediate();
  db.exec("CREATE INDEX IF NOT EXISTS remote_phone_user ON remote_phone_pairs(user_id)");
  replaceTriggers(db);
  // "Remember this PC": a revocable credential of one user, for the Remote camera companion only (no session, no other API).
  db.exec(`CREATE TABLE IF NOT EXISTS remote_camera_devices (
    id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, guild_id TEXT NOT NULL, secret_hash TEXT NOT NULL, label TEXT NOT NULL,
    created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER);
    CREATE INDEX IF NOT EXISTS remote_camera_devices_user ON remote_camera_devices(user_id) WHERE revoked_at IS NULL;`);
  schemaPrepared = true;
  return db;
}
/**
 * Web startup: the columns and triggers are current before this process accepts a write. An older trigger body would
 * otherwise run for the first Leave or table end.
 */
export function preparePhoneSchema() { database(); }
/**
 * Before a remote write, when the startup preparation failed: try again. It never stops the write. Until it succeeds
 * there is no phone pairing and no follow, so an older trigger has no new follow to act on.
 */
export function retryPhoneSchema(): boolean {
  if (schemaPrepared) return true;
  try { database(); return true; } catch (error) { report(error, { tags: { operation: "phone-schema" } }); return false; }
}
export function phoneConfig() {
  remoteAssert(process.env.LIVEKIT_URL && process.env.LIVEKIT_API_KEY && process.env.LIVEKIT_API_SECRET, "Phone video is not configured", 503, "LIVEKIT_UNAVAILABLE");
  return { url: process.env.LIVEKIT_URL!, key: process.env.LIVEKIT_API_KEY!, secret: process.env.LIVEKIT_API_SECRET! };
}
function service() {
  const c = phoneConfig();
  return new RoomServiceClient(c.url.replace(/^ws/, "http"), c.key, c.secret);
}
export const phoneIdentity = (id: string) => `remote-phone-${id}`;
function claimsFor(p: Pair, expiresAt: number): RemotePhoneClaims {
  return { id: p.id, slug: p.slug, guildId: p.guild_id, userId: p.user_id, seat: p.seat, expiresAt };
}
let olderRelayLogged = false;
/**
 * The ws relay closes its cameras that may not publish any more, and drops their pictures. Its heartbeat is the fallback.
 * True when the relay answered, or when there is none to ask.
 */
async function notifyVideoRevoked(slug: string, guildId: string, kind: PairKind): Promise<boolean> {
  const url = process.env.WS_INTERNAL_URL, key = process.env.WS_INTERNAL_SECRET;
  if (!url || !key) return true;
  const result = await signedTransport({ url, secret: key, purpose: "ws-broadcast", timeoutMs: RELAY_TIMEOUT_MS })
    .post("/internal/remote/video-revoked", JSON.stringify({ slug, guildId }));
  // 404: a ws server from before this endpoint (web deployed first, or ws rolled back). For a normal webcam that is as
  // before: its heartbeat closes a revoked camera. A phone camera stays unconfirmed, with its warning and retries.
  if (result.status === 404) {
    if (!olderRelayLogged) log("warn", "Remote video relay has no recheck endpoint", { status: 404 });
    olderRelayLogged = true;
    return kind === "desktop";
  }
  if (!result.ok) log("warn", "Remote video relay recheck unavailable", { status: result.status });
  return result.ok;
}
/** Steps in progress per pair, shared by every module instance of this web process (routes and the cleanup loop). */
const running: Map<string, Promise<unknown>> = ((globalThis as { [runningKey]?: Map<string, Promise<unknown>> })[runningKey] ??= new Map());
/** A second caller joins the step that runs. A finished step, failed or not, is gone, so the next caller starts anew. */
function joined<T>(step: string, work: () => Promise<T>): Promise<T> {
  const current = running.get(step) as Promise<T> | undefined;
  if (current) return current;
  const next = work().finally(() => running.delete(step));
  running.set(step, next);
  return next;
}
const relayRecheck = (p: Pair) => joined(`relay:${p.id}`, () => notifyVideoRevoked(p.slug, p.guild_id, p.kind));
const videoRemoval = (p: Pair) => joined(`video:${p.id}`, async () => {
  const sdk=service();const room=`remote-${p.slug}`;const identity=phoneIdentity(p.id);
  const ignoreMissing=(e:unknown)=>{if((e as {status?:number}).status!==404 && (e as {code?:string}).code!=="not_found")throw e;};
  try {await sdk.updateParticipant(room,identity,{permission:{canPublish:false,canSubscribe:false,canPublishData:false}});}catch(e){ignoreMissing(e);}
  // Future cutoff also covers LiveKit-refreshed tokens minted during this device session.
  try {await sdk.removeParticipant(room,identity,{revokeTokenTs:BigInt(Math.ceil(p.device_expires_at/1000))});}catch(e){ignoreMissing(e);}
});
const cleanupDone = (p: Pair) => database().prepare("UPDATE remote_phone_pairs SET cleanup_pending=0 WHERE id=?").run(p.id);
/**
 * The one cleanup of a revoked pair, in two steps that run and fail on their own: the ws relay recheck and the LiveKit
 * removal. Revocation is durable before this. The row stays pending until both succeeded, so a later call tries again.
 */
async function cleanupPair(p: Pair) {
  const [relayed] = await Promise.all([relayRecheck(p), videoRemoval(p)]);
  if (relayed) cleanupDone(p);
}
/** For a player's own revoke: true only when the relay confirmed it and LiveKit removed the camera. About 2 s for the relay. */
async function confirmPair(p: Pair): Promise<boolean> {
  // A running step may be an older one that fails: then a new one is made.
  const video = videoRemoval(p).catch(() => videoRemoval(p)).then(() => true, () => false);
  let relayed = await relayRecheck(p);
  for (let tries = 1; !relayed && tries < RELAY_TRIES; tries++) {
    await new Promise(resolve => setTimeout(resolve, RELAY_RETRY_MS));
    relayed = await relayRecheck(p);
  }
  const removed = await video;
  if (relayed && removed) cleanupDone(p);
  return relayed && removed;
}
/** Each pair on its own: one failure holds back no other pair's relay call or cleanup. The first failure is thrown. */
async function cleanupPairs(pairs: Pair[]) {
  const failed = (await Promise.allSettled(pairs.map(async p => cleanupPair(p)))).find(result => result.status === "rejected");
  if (failed) throw (failed as PromiseRejectedResult).reason;
}
/** The pending pairs of one table. */
export async function cleanupPhones(slug:string) {
  await cleanupPairs(database().prepare("SELECT * FROM remote_phone_pairs WHERE slug=? AND cleanup_pending=1").all(slug) as Pair[]);
}
/**
 * For a request that only found the work (a table action, a poll, a new link): camera cleanup never delays or fails it.
 * The relay call goes at once; pending rows are retried by the cleanup loop.
 */
export function startCleanup(slug: string) {
  void cleanupPhones(slug).catch(error => report(error, { tags: { operation: "phone-cleanup" } }));
}
/** The tables of one rematch chain around `slug`, as far as this user's pairs touch it. Other tables are not in it. */
function chainSlugs(db: ReturnType<typeof database>, userId: number, slug: string) {
  const pairs = db.prepare(`SELECT p.id,p.slug,p.follow_of AS followOf,r.new_slug AS next FROM remote_phone_pairs p
    LEFT JOIN remote_tables t ON t.slug=p.slug LEFT JOIN remote_rematches r ON r.table_id=t.id WHERE p.user_id=?`)
    .all(userId) as { id: string; slug: string; followOf: string | null; next: string | null }[];
  const slugOf = new Map(pairs.map(pair => [pair.id, pair.slug]));
  const links = pairs.flatMap(pair => [[pair.slug, pair.next], [pair.slug, pair.followOf ? slugOf.get(pair.followOf) : undefined]])
    .filter((link): link is [string, string] => !!link[1]);
  const chain = new Set([slug]);
  for (let size = 0; size !== chain.size;) { size = chain.size; for (const [a, b] of links) if (chain.has(a) || chain.has(b)) chain.add(a).add(b); }
  return [...chain];
}
/** Revoke, a camera choice and a new camera link end the follows of this table's chain. */
function endFollows(db: ReturnType<typeof database>, userId: number, slug: string) {
  const chain = chainSlugs(db, userId, slug);
  db.prepare(`${END_FOLLOWS} user_id=? AND slug IN (${chain.map(() => "?").join(",")})`).run(userId, ...chain);
}
/** Off the owner list: every phone pair and the phone choice of that user go, so a remembered webcam can take over. */
function dropPhones(db: ReturnType<typeof database>, userId: number) {
  db.prepare(`UPDATE remote_phone_pairs SET table_ended_at=NULL,cleanup_pending=CASE WHEN revoked=0 AND used_at IS NOT NULL THEN 1 ELSE cleanup_pending END,
    revoked=1 WHERE user_id=? AND kind='phone'`).run(userId);
  db.prepare("DELETE FROM remote_phone_modes WHERE user_id=? AND mode='phone'").run(userId);
}
/** The owner rule at every use of a phone pair. A user who lost it loses the phone for good. */
function phoneRefused(db: ReturnType<typeof database>, p: Pair) {
  if (p.kind !== "phone" || phoneCameraAllowed(p.user_id)) return false;
  dropPhones(db, p.user_id);
  return true;
}
/** The player's own Return to lobby or Join lobby, bound to that one next table: their waiting phone may move there. */
export function markPhoneReturn(next: string, userId: number) {
  database().prepare(`UPDATE remote_phone_pairs SET returned_to=? WHERE user_id=? AND table_ended_at IS NOT NULL AND EXISTS(
    SELECT 1 FROM remote_tables o JOIN remote_rematches r ON r.table_id=o.id WHERE o.slug=remote_phone_pairs.slug AND r.new_slug=?)`)
    .run(next, userId, next);
}
/** Follow only redeemed desktop moves backwards, by exact pair ID. Another camera on an earlier table stays live. */
const withEarlierPairs = (seed: string) => `WITH RECURSIVE camera(id) AS (
    ${seed}
    UNION SELECT p.desktop_from FROM camera c JOIN remote_phone_pairs p ON p.id=c.id
      WHERE p.used_at IS NOT NULL AND p.desktop_from IS NOT NULL)
  SELECT id FROM camera`;
const revokeOnly = (ids: string) => `UPDATE remote_phone_pairs SET revoked=1,unconfirmed=1,cleanup_pending=CASE WHEN used_at IS NULL THEN 0 ELSE 1 END
  WHERE revoked=0 AND id IN (${ids})`;
const revokePairs = (seed: string) => revokeOnly(withEarlierPairs(seed));
const pendingPairs = (seed: string) => `SELECT * FROM remote_phone_pairs WHERE cleanup_pending=1 AND id IN (${withEarlierPairs(seed)})`;
/** Phone follows include both directions. Desktop moves include only the earlier pairs of this companion. */
const seatPairs = (userId: number, slug: string) => database().prepare(pendingPairs(`
    SELECT id FROM remote_phone_pairs WHERE user_id=? AND slug=?
    UNION SELECT p.id FROM camera c JOIN remote_phone_pairs own ON own.id=c.id AND own.kind='phone'
      JOIN remote_phone_pairs p ON p.follow_of=own.id OR p.id=own.follow_of`)).all(userId, slug) as Pair[];
/**
 * After a player's own Revoke, camera choice, Stop or Forget is committed. The answer depends on `mine` only, also the
 * pairs that an earlier request revoked. Other pending pairs of the player are only started; the cleanup loop retries them.
 */
async function finishRevoke(userId: number, mine: Pair[]) {
  remoteAssert(await confirmRevoked(userId, mine), "The camera is revoked, but the video server did not confirm it yet. Try again.", 503, "PHONE_REVOKE_UNCONFIRMED");
}
/** False: not confirmed within the limit. The rows stay marked `unconfirmed`, so the player keeps a warning. */
async function confirmRevoked(userId: number, mine: Pair[]) {
  const mark = database().prepare("UPDATE remote_phone_pairs SET unconfirmed=1 WHERE id=? AND cleanup_pending=1");
  for (const p of mine) mark.run(p.id);
  const pending = database().prepare("SELECT * FROM remote_phone_pairs WHERE user_id=? AND cleanup_pending=1").all(userId) as Pair[];
  for (const p of pending) if (!mine.some(own => own.id === p.id)) void cleanupPair(p).catch(error => report(error, { tags: { operation: "phone-cleanup" } }));
  // At the limit the answer is "not confirmed"; the steps that still run go on and clear their own rows.
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    Promise.all(mine.map(confirmPair)).then(results => results.every(Boolean)),
    new Promise<false>(resolve => { timer = setTimeout(resolve, CONFIRM_LIMIT_MS, false); }),
  ]).finally(() => clearTimeout(timer));
}
/** The unconfirmed removals of this table's camera (its follow chain). Another table's camera is never in it. */
const unconfirmedPairs = (userId: number, slug: string) => seatPairs(userId, slug).filter(p => p.unconfirmed);
/**
 * Cameras that the user removed and the video servers have not confirmed yet. A reloaded PC reads them here. `slug` says
 * which table a row belongs to: this table for its own follow chain, else the other table, where it is only a warning.
 */
export function unremovedPhones(userId: number, slug: string, seat: number) {
  const here = new Set(unconfirmedPairs(userId, slug).map(p => p.id));
  const all = database().prepare("SELECT * FROM remote_phone_pairs WHERE user_id=? AND cleanup_pending=1 AND unconfirmed=1").all(userId) as Pair[];
  return all.map(p => ({ id: p.id, slug: here.has(p.id) ? slug : p.slug, seat: here.has(p.id) ? seat : p.seat, userId,
    paired: !!p.used_at, mode: p.mode, expiresAt: p.expires_at, kind: p.kind ?? "phone" }));
}
/**
 * The retry of an unconfirmed removal: it asks the video servers again and revokes nothing new. The answer is about this
 * table's camera; the removals of other tables are started again and do not change it.
 */
export async function confirmRemoval(userId: number, slug: string) {
  await finishRevoke(userId, unconfirmedPairs(userId, slug));
}
/** The database part of a revoke; the caller holds the transaction. `phoneOnly`: a webcam companion stays. */
function revokeSeatPhones(db: ReturnType<typeof database>, slug: string, userId: number, phoneOnly = false) {
  endFollows(db, userId, slug);
  // A table-end trigger may have revoked the destination already. Its earlier pairs still need this revoke.
  db.prepare(revokePairs("SELECT id FROM remote_phone_pairs WHERE slug=? AND user_id=? AND (?=0 OR kind='phone')"))
    .run(slug, userId, phoneOnly ? 1 : 0);
}
export async function removePhones(slug:string,userId:number) {
  const db = database();
  db.transaction(() => revokeSeatPhones(db, slug, userId)).immediate();
  await finishRevoke(userId, seatPairs(userId, slug));
}
/** After a `player.leave`: a real Quit match revokes the pair now. A leave that only conceded a game keeps it. */
export async function removeQuitPhones(slug: string, userId: number) {
  const db = database();
  const row = db.prepare("SELECT t.state_json AS state,s.seat AS seat FROM remote_tables t JOIN remote_seats s ON s.table_id=t.id WHERE t.slug=? AND s.user_id=?")
    .get(slug, userId) as { state: string; seat: number } | undefined;
  if (row && remoteSeatQuit(db, row.state, row.seat)) await removePhones(slug, userId);
}
/** A DuelCam (voice-channel) table. A solo test table or a website table joined by code has no Discord instance. */
const isDiscordTable = (slug: string) => !!database().prepare("SELECT 1 FROM remote_tables WHERE slug=? AND discord_instance_id IS NOT NULL").get(slug);
/** `allowDesktop`: the request itself comes from the Discord Activity, so a desktop link is fine on any table the player sits at. */
/** `follow`: the link continues an older phone pair. It has no short code, ends with the follow window and keeps the first scan's 12 hours. */
export async function issuePhone(room: RemoteRoom, userId: number, options: IssueOptions = {}) {
  const pair = insertPair(room, userId, options);
  startCleanup(room.slug);
  return { ...pair, ...await replacedCamera(userId, room.slug) };
}
/** A new link can replace a camera: the same confirmation as Revoke. The link is given either way, with this warning. */
async function replacedCamera(userId: number, slug: string): Promise<{ earlierCamera?: "unconfirmed" }> {
  return await confirmRevoked(userId, seatPairs(userId, slug)) ? {} : { earlierCamera: "unconfirmed" };
}
type IssueOptions = { desktopFrom?: string; kind?: PairKind; deviceId?: string; allowDesktop?: boolean; follow?: { of: string; until: number; deviceExpiresAt: number } };
/** The database part of `issuePhone`, with no `await`, so that a caller can hold one transaction around its checks and this. */
function insertPair(room: RemoteRoom, userId: number, options: IssueOptions) {
  phoneConfig();
  const kind = options.kind ?? "phone";
  const follow = options.follow;
  if (kind === "phone") remoteAssert(phoneCameraAllowed(userId), "The phone camera is not available for your account yet", 403, "PHONE_CAMERA_NOT_ALLOWED");
  if (kind === "desktop") remoteAssert(options.allowDesktop === true || isDiscordTable(room.slug), "The browser camera link is for DuelCam tables in Discord", 400, "DESKTOP_CAMERA_DISCORD_ONLY");
  const now = Date.now(); const db = database();
  db.prepare("DELETE FROM remote_phone_pairs WHERE device_expires_at<? AND cleanup_pending=0").run(now-20*60_000);
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const code = [...randomBytes(8)].map(byte => alphabet[byte % 32]).join("");
  const id = randomBytes(16).toString("hex");
  const p: Pair = { id, slug: room.slug, guild_id: room.guildId, user_id: userId, seat: room.mySeat,
    // A follow link is never typed, so no 8-character code may match it.
    code_hash: hash(follow ? randomBytes(32).toString("hex") : code),
    expires_at: follow ? Math.min(now + REMOTE_PHONE_PAIR_TTL_MS, follow.until) : now + (kind === "desktop" ? DESKTOP_PAIR_TTL_MS : REMOTE_PHONE_PAIR_TTL_MS),
    used_at: null, revoked: 0, device_expires_at: follow?.deviceExpiresAt ?? now + 12 * 60 * 60_000, mode: "video", cleanup_pending:0, kind, device_id: options.deviceId ?? null, desktop_from: options.desktopFrom ?? null,
    table_ended_at: null, follow_of: follow?.of ?? null, returned_to: null, consent_slug: follow ? room.slug : null, unconfirmed: null };
  db.transaction(()=>{
  if (!follow) endFollows(db, userId, room.slug);
  const replaced = "SELECT id FROM remote_phone_pairs WHERE slug=? AND user_id=? AND revoked=0";
  // A companion that moves here is still live at its earlier table until this link is used: revoke only the pair at this table.
  if (options.desktopFrom) db.prepare(revokeOnly(replaced)).run(room.slug,userId);
  else db.prepare(revokePairs(replaced)).run(room.slug,userId);
  db.prepare("DELETE FROM remote_phone_modes WHERE slug=? AND user_id=?").run(room.slug,userId);
  // The phone choice outlives an expired or unpaired QR, so a remembered webcam PC never takes the seat back by itself.
  if (kind === "phone") db.prepare("INSERT INTO remote_phone_modes VALUES(?,?,?,'phone')").run(room.slug,userId,room.mySeat);
  db.prepare(`INSERT INTO remote_phone_pairs(id,slug,guild_id,user_id,seat,code_hash,expires_at,device_expires_at,kind,device_id,desktop_from,follow_of,consent_slug) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id,p.slug,p.guild_id,userId,p.seat,p.code_hash,p.expires_at,p.device_expires_at,kind,p.device_id,p.desktop_from,p.follow_of,p.consent_slug);
  }).immediate();
  // The desktop link carries only the token: no short code, nothing to type.
  const token = createRemotePhoneToken(follow ? "follow" : "pair", claimsFor(p,p.expires_at), secret());
  return kind === "desktop" ? { token, expiresAt: p.expires_at, kind } : { token, code, expiresAt: p.expires_at };
}
/** Uniform failure for wrong table, expired, replayed, revoked or changed membership. */
const invalid = (): never => { remoteAssert(false, "Pairing expired or revoked. Get a new code on your desktop.", 401, "PHONE_PAIR_INVALID"); throw new Error("unreachable"); };
function member(p: Pair) {
  try {
    const room = createRemoteDuelService(getDb()).get(p.slug,p.guild_id,p.user_id);
    if (room.status === "ended" || room.mySeat !== p.seat || (!remoteHasNoIdleLimit(room) && Date.now() - room.lastEventAt >= 10 * 60_000)) return invalid();
    return room;
  } catch { return invalid(); }
}
/** The camera choice of one seat; undefined: none made. */
const seatMode = (db: ReturnType<typeof database>, slug: string, userId: number) =>
  (db.prepare("SELECT mode FROM remote_phone_modes WHERE slug=? AND user_id=?").get(slug, userId) as { mode: string } | undefined)?.mode;
/**
 * Where the phone of `old` can go now. Throws: never (revoked, left, other camera, window over). Null: not yet.
 * Else the rematch or lobby table of the ended match. The caller checks the account and the seat there.
 */
function followTarget(db: ReturnType<typeof database>, old: Pair, now: number): { slug: string; until: number } | null {
  if (old.kind !== "phone" || !old.used_at || old.device_expires_at <= now || (old.follow_of && old.consent_slug !== old.slug)) return invalid();
  const table = db.prepare("SELECT id,status,ended_at,state_json FROM remote_tables WHERE slug=? AND guild_id=?").get(old.slug, old.guild_id) as { id: number; status: string; ended_at: number | null; state_json: string } | undefined;
  const mode = seatMode(db, old.slug, old.user_id);
  if (!table || (mode !== undefined && mode !== "phone")) return invalid();
  // Quit match is final. A conceded game is not: the player can still take the rematch.
  if (remoteSeatQuit(db, table.state_json, old.seat)) return invalid();
  // Still running, or opened again by an Undo: wait. A pair that was removed during the match stays dead.
  if (table.status !== "ended") { if (old.revoked && old.table_ended_at === null) invalid(); return null; }
  if (!old.revoked || table.ended_at === null || old.table_ended_at !== table.ended_at || now - table.ended_at >= PHONE_FOLLOW_WINDOW_MS) return invalid();
  const next = db.prepare("SELECT n.slug,r.lobby,r.accepted_json FROM remote_rematches r JOIN remote_tables n ON n.slug=r.new_slug WHERE r.table_id=? AND n.guild_id=? AND n.status<>'ended'")
    .get(table.id, old.guild_id) as { slug: string; lobby: number; accepted_json: string } | undefined;
  // The server seats everybody at the next table, so a seat proves nothing. The player's consent names this table: they are
  // in the accepted Rematch vote that made it, or they asked for it (`markPhoneReturn`). A declined vote grants nothing.
  if (!next || !((!next.lobby && (JSON.parse(next.accepted_json) as number[]).includes(old.seat)) || old.returned_to === next.slug)) return null;
  return { slug: next.slug, until: table.ended_at + PHONE_FOLLOW_WINDOW_MS };
}
/** A follow link is checked again at every use: the older pair must still be allowed to come to this table. */
function assertFollowPair(db: ReturnType<typeof database>, p: Pair, now = Date.now()) {
  if (!p.follow_of) return;
  const old = db.prepare("SELECT * FROM remote_phone_pairs WHERE id=?").get(p.follow_of) as Pair | undefined;
  const mode = seatMode(db, p.slug, p.user_id);
  if (!old || (mode !== undefined && mode !== "phone") || old.user_id !== p.user_id || old.guild_id !== p.guild_id || followTarget(db, old, now)?.slug !== p.slug) invalid();
}
/** A scanned or typed link, or a follow link. A follow link is its own token kind, so a server without follow refuses it. */
function linkClaims(token: string) {
  const pair = verifyRemotePhoneToken("pair", token, secret());
  if (pair) return { claims: pair, follow: false };
  const claims = verifyRemotePhoneToken("follow", token, secret());
  return claims ? { claims, follow: true } : null;
}
export type PhoneFollow = { state: "idle" } | { state: "pair"; slug: string; token: string };
/**
 * The phone keeps its camera after a match and asks for the next table. Its only proof is the device token of the old table.
 * The answer is one single-use link for the same user, at the rematch or lobby table, only while that user has a seat there
 * and chose no other camera. Null: the user is not on the rollout lists.
 */
export async function followPhonePair(slug: string, deviceToken: unknown): Promise<PhoneFollow | null> {
  const claims = typeof deviceToken === "string" ? verifyRemotePhoneToken("device", deviceToken, secret()) : null;
  // The phone waits; it asks again.
  if (claims && !retryPhoneSchema()) return { state: "idle" };
  const db = database(); const now = Date.now();
  const old = claims?.slug === slug ? db.prepare("SELECT * FROM remote_phone_pairs WHERE id=? AND slug=?").get(claims.id, slug) as Pair | undefined : undefined;
  if (!old || JSON.stringify(claimsFor(old, old.device_expires_at)) !== JSON.stringify(claims)) { invalid(); throw new Error("unreachable"); }
  // One write transaction around the checks and the insert: a second process cannot replace a camera in between.
  const result = db.transaction((): PhoneFollow | null => {
    // Read again under the lock: a Revoke may have come in.
    const root = db.prepare("SELECT * FROM remote_phone_pairs WHERE id=?").get(old.id) as Pair | undefined;
    if (!root) return invalid();
    if (!isRemoteDuelAccount(db, root.user_id) || phoneRefused(db, root)) return null;
    const idle = { state: "idle" } as const;
    const target = followTarget(db, root, now);
    if (!target) return idle;
    let room: RemoteRoom;
    try { room = createRemoteDuelService(getDb()).get(target.slug, root.guild_id, root.user_id); } catch { return idle; }
    if (room.status === "ended" || room.mySeat === undefined || room.mySeat < 0 || (!remoteHasNoIdleLimit(room) && now - room.lastEventAt >= 10 * 60_000)) return idle;
    const mode = seatMode(db, target.slug, root.user_id);
    if (mode !== undefined && mode !== "phone") return idle;
    const current = db.prepare("SELECT * FROM remote_phone_pairs WHERE slug=? AND user_id=? AND revoked=0").get(target.slug, root.user_id) as Pair | undefined;
    // A follow pair without a recorded consent gets no video, so it is replaced.
    if (current && (current.used_at || current.expires_at > now) && !(current.follow_of && current.consent_slug !== current.slug)) {
      // Another camera, or this follow link was used already: never replaced.
      if (current.follow_of !== root.id || current.used_at || current.seat !== room.mySeat) return idle;
      return { state: "pair", slug: target.slug, token: createRemotePhoneToken("follow", claimsFor(current, current.expires_at), secret()) };
    }
    const pair = insertPair(room, root.user_id, { follow: { of: root.id, until: target.until, deviceExpiresAt: root.device_expires_at } });
    return { state: "pair", slug: target.slug, token: pair.token };
  }).immediate();
  if (result?.state === "pair") startCleanup(result.slug);
  return result;
}
/**
 * The ended table whose phone still waits for this player. Somebody else moved them to `slug`, so the server does not know
 * yet that they are back. Their "Use my phone again" press is a return to the lobby of that table. Null: nothing to ask.
 */
export function phoneWaitingAt(slug: string, userId: number, now = Date.now()): string | null {
  if (!phoneCameraAllowed(userId)) return null;
  const db = database();
  const mode = seatMode(db, slug, userId);
  if (mode !== undefined && mode !== "phone") return null;
  const old = db.prepare(`SELECT p.* FROM remote_rematches r JOIN remote_tables t ON t.id=r.table_id JOIN remote_phone_pairs p ON p.slug=t.slug
    WHERE r.new_slug=? AND p.user_id=? AND p.table_ended_at IS NOT NULL`).all(slug, userId) as Pair[];
  return old.find(pair => {
    // No target yet: the match ended, the next table is there and the player did not come back. A dead pair throws.
    try { return followTarget(db, pair, now) === null; } catch { return false; }
  })?.slug ?? null;
}
export function phoneRoster(room: RemoteRoom) {
  const rows = database().prepare("SELECT * FROM remote_phone_pairs WHERE slug=? AND revoked=0 AND device_expires_at>?").all(room.slug,Date.now()) as Pair[];
  return rows.filter(p => room.seats.some(s => s.seat === p.seat && s.userId === p.user_id) && phonePairMayPublish(database(), p.id)).map(p => ({ id:p.id, seat:p.seat, userId:p.user_id, paired:!!p.used_at, mode:p.mode, expiresAt:p.expires_at, kind:p.kind ?? "phone", ...(p.follow_of ? { follow:true } : {}) }));
}
export function limitPhoneAttempts(request: Request, slug: string) {
  const db = database(); const now = Date.now();
  // Deployments must strip/splice forwarding headers at their trusted reverse proxy.
  const bucket = hash(`${slug}:${request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "direct"}`);
  db.prepare("DELETE FROM remote_phone_attempts WHERE started_at<?").run(now-REMOTE_PHONE_PAIR_TTL_MS);
  db.prepare("INSERT INTO remote_phone_attempts(bucket,started_at,count,slug) VALUES(?,?,1,?) ON CONFLICT(bucket) DO UPDATE SET count=count+1").run(bucket,now,slug);
  const row = db.prepare("SELECT count FROM remote_phone_attempts WHERE bucket=?").get(bucket) as { count:number };
  remoteAssert(row.count <= 30, "Wait before trying another pairing code", 429, "PHONE_RATE_LIMIT");
}
/** The phone page says what it is (header `x-camera-page: phone`): a webcam companion link does not open there. */
function assertPageKind(p: Pair, phonePage: boolean) {
  remoteAssert(!phonePage || p.kind !== "desktop", "This link opens the webcam page, not the phone page.", 409, "CAMERA_LINK_DESKTOP");
}
/** Returns null when the pair's owner is not on a rollout list; the phone has no session, so the check uses the stored owner. */
export async function connectPhone(slug: string, body: Record<string, unknown>, phonePage = false) {
  const db = database(); const now = Date.now(); let p: Pair | undefined;
  const device = typeof body.device === "string" ? verifyRemotePhoneToken("device",body.device,secret()) : null;
  if (device) {
    p = db.prepare("SELECT * FROM remote_phone_pairs WHERE id=? AND used_at IS NOT NULL AND revoked=0 AND device_expires_at>?").get(device.id,now) as Pair | undefined;
    if (!p || p.slug !== slug || JSON.stringify(claimsFor(p,p.device_expires_at)) !== JSON.stringify(device)) return invalid();
    if (!isRemoteDuelAccount(db, p.user_id) || phoneRefused(db, p)) return null;
    if (!phonePairMayPublish(db, p.id, now)) return invalid();
    assertPageKind(p, phonePage);
  } else {
    const link = typeof body.pair === "string" ? linkClaims(body.pair) : null;
    // The checks and the redemption are one write transaction: a Revoke or a camera choice comes before or after, never between.
    const redeemed = db.transaction(() => {
      let p: Pair | undefined;
      if (link?.claims.slug === slug) p = db.prepare("SELECT * FROM remote_phone_pairs WHERE id=? AND slug=?").get(link.claims.id,slug) as Pair | undefined;
      else if (typeof body.code === "string" && /^[A-Z2-9]{8}$/.test(body.code)) p = db.prepare("SELECT * FROM remote_phone_pairs WHERE slug=? AND code_hash=? AND revoked=0 AND used_at IS NULL AND expires_at>?").get(slug,hash(body.code),now) as Pair | undefined;
      if (!p || p.revoked || p.used_at || p.expires_at <= now || (link && (!!p.follow_of !== link.follow || JSON.stringify(claimsFor(p,p.expires_at)) !== JSON.stringify(link.claims)))) return invalid();
      if (!isRemoteDuelAccount(db, p.user_id) || phoneRefused(db, p)) return null;
      if (!phonePairMayPublish(db, p.id, now)) return invalid();
      assertFollowPair(db, p, now);
      assertPageKind(p, phonePage); // Before the link is used, so the webcam page can still use it.
      const result = db.prepare("UPDATE remote_phone_pairs SET used_at=? WHERE id=? AND used_at IS NULL AND revoked=0 AND expires_at>?").run(now,p.id,now);
      if (result.changes !== 1) return invalid();
      const tableRow = db.prepare("SELECT source, discord_instance_id FROM remote_tables WHERE slug=?").get(slug) as { source?: string; discord_instance_id?: string | null } | undefined;
      recordProductEvent(db, "remote_feature_used", p.user_id, {
        source: tableRow?.source === "discord_activity" || tableRow?.discord_instance_id ? "discord_activity" : "web",
        feature: p.kind === "desktop" ? "webcam_companion" : "phone_companion",
      });
      return p;
    }).immediate();
    if (!redeemed) return null;
    p = redeemed;
  }
  const c = phoneConfig();
  await makeRoomForPlayer(slug, phoneIdentity(p.id));
  const token = new AccessToken(c.key,c.secret,{ identity:phoneIdentity(p.id), name:p.kind === "desktop" ? "Desktop camera" : "Phone camera", ttl:30,
    metadata:JSON.stringify({ guildId:p.guild_id,tableId:p.slug,userId:p.user_id,seat:p.seat,role:"field-phone",pairId:p.id,kind:p.kind ?? "phone" }) });
  token.addGrant({roomJoin:true,room:`remote-${slug}`,canPublish:true,canSubscribe:false,canPublishData:true,
    canPublishSources:[TrackSource.CAMERA],canUpdateOwnMetadata:false});
  const jwt = await token.toJwt();
  // No `await` after this read: a Revoke, Leave, Quit, camera choice, idle close or lost owner rule that came in wins.
  if (!phonePairMayPublish(db, p.id)) {
    db.prepare("UPDATE remote_phone_pairs SET revoked=1,cleanup_pending=1 WHERE id=?").run(p.id);
    startCleanup(slug);
    return invalid();
  }
  return { url:c.url, token:jwt, room:`remote-${slug}`, seat:p.seat, userId:p.user_id, guildId:p.guild_id, id:p.id, kind:p.kind ?? "phone",
    device:createRemotePhoneToken("device",claimsFor(p,p.device_expires_at),secret()), ...themeAccess(p.user_id) };
}

/**
 * Who a camera page (webcam companion or phone) speaks for, for its setup-status report: the device token of its camera, or the unused link it
 * still holds before Start camera. It redeems nothing. One small query, so a report every few seconds stays cheap.
 */
export function companionSeat(slug: string, token: unknown) {
  const device = typeof token === "string" ? verifyRemotePhoneToken("device", token, secret()) : null;
  const link = !device && typeof token === "string" ? linkClaims(token) : null;
  const claims = device ?? link?.claims;
  const db = database(); const now = Date.now();
  const p = claims?.slug === slug ? db.prepare("SELECT * FROM remote_phone_pairs WHERE id=? AND slug=? AND revoked=0").get(claims.id, slug) as Pair | undefined : undefined;
  const expires = p && (device ? p.device_expires_at : p.expires_at);
  if (!p || !expires || expires <= now || !!p.used_at !== !!device || JSON.stringify(claimsFor(p, expires)) !== JSON.stringify(claims)
    || (link && !!p.follow_of !== link.follow) || !isRemoteDuelAccount(db, p.user_id) || phoneRefused(db, p) || !phonePairMayPublish(db, p.id, now)) { invalid(); throw new Error("unreachable"); }
  if (!device) assertFollowPair(db, p, now);
  return { userId: p.user_id, seat: p.seat, guildId: p.guild_id, pairId: p.id };
}

export function cameraModes(room:RemoteRoom) {
  const rows=database().prepare("SELECT seat,user_id,mode FROM remote_phone_modes WHERE slug=?").all(room.slug) as {seat:number;user_id:number;mode:string}[];
  return rows.filter(p=>room.seats.some(s=>s.seat===p.seat&&s.userId===p.user_id)).map(p=>({seat:p.seat,mode:p.mode}));
}
export async function setCameraMode(room:RemoteRoom,userId:number,mode:unknown) {
  // "off": the player stopped the webcam companion; a remembered PC waits until they choose the webcam again.
  remoteAssert(mode === "manual" || mode === "webcam" || (mode === "off" && cameraDevicesEnabled()), "Invalid camera mode");
  const db = database();
  // The revoke and the choice commit together, before any `await`: a remembered PC sees both or neither.
  db.transaction(() => {
    // Webcam closes an open QR code and any phone of this seat; No camera and Stop close every camera of the seat.
    revokeSeatPhones(db, room.slug, userId, mode === "webcam");
    db.prepare("INSERT INTO remote_phone_modes VALUES(?,?,?,?) ON CONFLICT(slug,user_id) DO UPDATE SET seat=excluded.seat,mode=excluded.mode").run(room.slug,userId,room.mySeat,mode);
  }).immediate();
  await finishRevoke(userId, seatPairs(userId, room.slug));
}

/** One unref'd maintenance loop per web process, including idle closures made by the WS process. */
const janitorKey=Symbol.for("yugidraft.remote-phone-cleanup");
export function startPhoneCleanup() {
  if(process.env.REMOTE_DUELS!=="1" || !process.env.LIVEKIT_URL)return;
  const root=globalThis as typeof globalThis & {[janitorKey]?:ReturnType<typeof setInterval>};
  if(root[janitorKey])return;
  let listing=false;
  root[janitorKey]=setInterval(async()=>{
    try{
      const db=database(),now=Date.now();
      db.prepare(`UPDATE remote_phone_pairs SET revoked=1,cleanup_pending=CASE WHEN used_at IS NULL THEN 0 ELSE 1 END
        WHERE revoked=0 AND (device_expires_at<=? OR (used_at IS NULL AND expires_at<=?) OR NOT EXISTS (
          SELECT 1 FROM remote_tables t JOIN remote_seats s ON s.table_id=t.id
          WHERE t.slug=remote_phone_pairs.slug AND t.status!='ended' AND (t.last_event_at>? OR ${REMOTE_NO_IDLE_LIMIT_SQL})
          AND s.user_id=remote_phone_pairs.user_id AND s.seat=remote_phone_pairs.seat))`).run(now,now,now-10*60_000);
      // A user taken off the owner list loses the phone even when it asks for nothing.
      for(const {user_id} of db.prepare("SELECT user_id FROM remote_phone_pairs WHERE revoked=0 AND kind='phone' UNION SELECT user_id FROM remote_phone_modes WHERE mode='phone'").all() as {user_id:number}[])
        if(!phoneCameraAllowed(user_id))dropPhones(db,user_id);
      // Remembered PCs that ran out or were forgotten a day ago are gone for good.
      db.prepare("DELETE FROM remote_camera_devices WHERE expires_at<=? OR revoked_at<=?").run(now,now-24*60*60_000);
      // The pending rows first and on every tick: a slow or failed room holds back no other table.
      for(const {slug} of db.prepare("SELECT DISTINCT slug FROM remote_phone_pairs WHERE cleanup_pending=1").all() as {slug:string}[])startCleanup(slug);
      if(listing)return;listing=true;
      try{
        // OSS 1.13 does not enforce revokeTokenTs. Rejoined revoked identities remain untrusted
        // to subscribers and are removed again here, including server-refreshed JWTs.
        const revoked=db.prepare("SELECT * FROM remote_phone_pairs WHERE revoked=1 AND used_at IS NOT NULL").all() as Pair[];
        await Promise.allSettled([...new Set(revoked.map(p=>p.slug))].map(async slug=>{
          const present=new Set((await service().listParticipants(`remote-${slug}`)).map(v=>v.identity));
          const back=revoked.filter(p=>p.slug===slug&&present.has(phoneIdentity(p.id)));
          for(const p of back)db.prepare("UPDATE remote_phone_pairs SET cleanup_pending=1 WHERE id=?").run(p.id);
          if(back.length)startCleanup(slug);
        }));
      }finally{listing=false;}
    }catch{ /* Durable pending rows are retried at the next tick. No capabilities are logged. */ }
  },15_000);
  root[janitorKey].unref();
}

/* ---------- "Remember this PC": the remembered camera companion (DuelCam Activity only) ---------- */
type CameraDevice = { id: string; user_id: number; guild_id: string; secret_hash: string; label: string; created_at: number; last_seen_at: number; expires_at: number; revoked_at: number | null };
export const CAMERA_DEVICE_PREFIX = "dd_cd_";
/** Unused for this long, a remembered PC is forgotten. Each use moves the limit. */
export const CAMERA_DEVICE_TTL_MS = 30 * 24 * 60 * 60_000;
const MAX_CAMERA_DEVICES = 5;
/** Only an Activity seat uses the companion; the switch also hides the remembered PC endpoints. */
export const cameraDevicesEnabled = () => process.env.DISCORD_ACTIVITY_ENABLED === "1";
const deviceInvalid = (): never => { remoteAssert(false, "This PC is not remembered any more. Open the camera from DuelCam again.", 401, "CAMERA_DEVICE_INVALID"); throw new Error("unreachable"); };
function parseCredential(value: unknown) {
  const match = typeof value === "string" ? /^dd_cd_([a-f0-9]{32})\.([A-Za-z0-9_-]{43})$/.exec(value) : null;
  return match ? { id: match[1], secret: match[2] } : null;
}
function revokeDevicePairs(db: ReturnType<typeof database>, ids: string[]) {
  if (!ids.length) return [];
  const marks = ids.map(() => "?").join(",");
  const revoke = revokePairs(`SELECT id FROM remote_phone_pairs WHERE device_id IN (${marks})`);
  const rows = db.prepare(`${revoke} RETURNING slug`).all(...ids) as { slug: string }[];
  return [...new Set(rows.map(row => row.slug))];
}
/** The signed-in owner of a remembered PC, or an error. Expired and revoked credentials look the same. */
function deviceFor(credential: unknown, now = Date.now()) {
  const parsed = parseCredential(credential); if (!parsed) return deviceInvalid();
  const row = database().prepare("SELECT * FROM remote_camera_devices WHERE id=? AND revoked_at IS NULL AND expires_at>?").get(parsed.id, now) as CameraDevice | undefined;
  const given = Buffer.from(hash(parsed.secret), "hex");
  if (!row || !timingSafeEqual(Buffer.from(row.secret_hash, "hex"), given)) return deviceInvalid();
  if (!isRemoteDuelAccount(getDb(), row.user_id, "discord_activity")) return deviceInvalid();
  return row;
}
/**
 * Opt-in. The companion proves it holds a live desktop pair (its device token, which only a redeemed pair gets) and receives a
 * credential for this user. It can do one thing: ask for a camera link to the user's next seated DuelCam table.
 */
export async function rememberCameraDevice(deviceToken: unknown, label: unknown) {
  const claims = typeof deviceToken === "string" ? verifyRemotePhoneToken("device", deviceToken, secret()) : null;
  const db = database(); const now = Date.now();
  const p = claims ? db.prepare("SELECT * FROM remote_phone_pairs WHERE id=? AND used_at IS NOT NULL AND revoked=0 AND device_expires_at>?").get(claims.id, now) as Pair | undefined : undefined;
  if (!p || p.kind !== "desktop" || JSON.stringify(claimsFor(p, p.device_expires_at)) !== JSON.stringify(claims)) return invalid();
  if (!isRemoteDuelAccount(db, p.user_id, "discord_activity")) return invalid();
  const id = randomBytes(16).toString("hex"), key = randomBytes(32).toString("base64url");
  const name = typeof label === "string" && label.trim() ? label.trim().replace(/[^\w .()-]/g, "").slice(0, 60) || "This PC" : "This PC";
  let dropped: string[] = [];
  db.transaction(() => {
    db.prepare("INSERT INTO remote_camera_devices(id,user_id,guild_id,secret_hash,label,created_at,last_seen_at,expires_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(id, p.user_id, p.guild_id, hash(key), name, now, now, now + CAMERA_DEVICE_TTL_MS);
    db.prepare("UPDATE remote_phone_pairs SET device_id=? WHERE id=?").run(id, p.id);
    // A few PCs per player; the oldest is forgotten first.
    const extra = (db.prepare("SELECT id FROM remote_camera_devices WHERE user_id=? AND revoked_at IS NULL ORDER BY last_seen_at DESC LIMIT -1 OFFSET ?").all(p.user_id, MAX_CAMERA_DEVICES) as { id: string }[]).map(r => r.id);
    if (extra.length) { db.prepare(`UPDATE remote_camera_devices SET revoked_at=? WHERE id IN (${extra.map(() => "?").join(",")})`).run(now, ...extra); dropped = revokeDevicePairs(db, extra); }
  })();
  dropped.forEach(startCleanup); // The new credential reaches its PC also when the video server is down.
  return { credential: `${CAMERA_DEVICE_PREFIX}${id}.${key}`, id, label: name, expiresAt: now + CAMERA_DEVICE_TTL_MS };
}
export type CameraClaim = { state: "idle" } | { state: "connected" | "busy"; slug: string; earlierCamera?: "unconfirmed" } | { state: "pair"; slug: string; token: string; expiresAt: number; earlierCamera?: "unconfirmed" };
/** The companion has no roster: each camera answer for a table says whether an earlier camera there is still not confirmed off. */
const warnClaim = (userId: number, claim: CameraClaim): CameraClaim => (claim.state === "connected" || claim.state === "pair")
  && unconfirmedPairs(userId, claim.slug).length ? { ...claim, earlierCamera: "unconfirmed" } : claim;
/** A remembered PC counts as open while it asks; it asks every 1.5 to 3 s and writes at most every 10 s. Server time only. */
const DEVICE_OPEN_MS = 20_000;
const hasTable = (db: ReturnType<typeof database>, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
/** The player's seat on a live table (voice-channel, solo or code-joined) where they checked in from the Activity recently
 *  (they are in Discord now). The table the Activity showed last wins; the voice channel's heartbeat alone does not. */
function activitySeat(db: ReturnType<typeof database>, userId: number, guildId: string, now: number) {
  if (!hasTable(db, "remote_instance_members")) return undefined;
  const seats = db.prepare(`SELECT t.slug AS slug, m.viewed_at AS viewedAt, t.state_json AS state, s.seat AS seat FROM remote_tables t JOIN remote_seats s ON s.table_id=t.id
    JOIN remote_instance_members m ON m.table_id=t.id AND m.user_id=s.user_id
    WHERE s.user_id=? AND t.guild_id=? AND t.status!='ended' AND (t.last_event_at>? OR ${REMOTE_NO_IDLE_LIMIT_SQL}) AND m.last_seen_at>?
    ORDER BY COALESCE(m.viewed_at,0) DESC, m.last_seen_at DESC`).all(userId, guildId, now - 10 * 60_000, now - REMOTE_SPECTATOR_SLOT_MS) as { slug: string; viewedAt: number | null; state: string; seat: number }[];
  // A seat that quit its match gets no camera there: no link that redemption would refuse.
  return seats.find(row => !remoteSeatQuit(db, row.state, row.seat));
}
/** A phone of this user can still follow into this table. */
const phoneFollows = (db: ReturnType<typeof database>, slug: string, userId: number) => !!db.prepare(`SELECT 1 FROM remote_rematches r
  JOIN remote_tables o ON o.id=r.table_id JOIN remote_phone_pairs p ON p.slug=o.slug
  WHERE r.new_slug=? AND p.user_id=? AND p.used_at IS NOT NULL AND p.table_ended_at>?`).get(slug, userId, Date.now() - PHONE_FOLLOW_WINDOW_MS);
/** Only a seat that wants the webcam (no choice yet, or Webcam): never over phone, No camera, a stopped camera or a phone on its way. */
const wantsWebcam = (db: ReturnType<typeof database>, slug: string, userId: number) => {
  const mode = seatMode(db, slug, userId);
  // A phone choice of a user who may not use a phone does not count.
  if (mode === "phone" && !phoneCameraAllowed(userId)) return true;
  return mode === undefined ? !(phoneCameraAllowed(userId) && phoneFollows(db, slug, userId)) : mode === "webcam";
};
async function participantPresent(slug: string, identity: string) {
  try { return (await service().listParticipants(`remote-${slug}`)).some(p => p.identity === identity); }
  catch (error) {
    // No such room: the camera is gone. Any other error (SFU unreachable): do not replace a camera that may be live.
    const e = error as { status?: number; code?: string };
    return !(e?.status === 404 || e?.code === "not_found");
  }
}
/**
 * The open remembered companion asks every few seconds. It gets a desktop camera link only for a live table where its user
 * sits and checked in from the Activity recently, chose no other camera (no phone, no QR on screen, not "No camera", not
 * stopped), and the table is not idle. A website table is never claimed.
 * `liveToken`: the device token of the camera this companion shows now. It moves only to another table of the same player,
 * and never gets a new link for the table it already shows.
 */
export async function claimCameraDevice(credential: unknown, liveToken?: unknown): Promise<CameraClaim> {
  const { user_id } = deviceFor(credential);
  return warnClaim(user_id, await claimSeatCamera(credential, liveToken));
}
async function claimSeatCamera(credential: unknown, liveToken?: unknown): Promise<CameraClaim> {
  const device = deviceFor(credential); const db = database(); const now = Date.now();
  if (now - device.last_seen_at > 10_000) db.prepare("UPDATE remote_camera_devices SET last_seen_at=?,expires_at=? WHERE id=?").run(now, now + CAMERA_DEVICE_TTL_MS, device.id);
  const live = typeof liveToken === "string" ? verifyRemotePhoneToken("device", liveToken, secret()) : null;
  if (liveToken !== undefined) {
    // A camera of another player (a shared PC) stays where it is.
    if (!live || live.userId !== device.user_id) return { state: "idle" };
    // A camera started by a Discord link becomes this PC's own, so the PC can start it again when the player comes back.
    db.prepare("UPDATE remote_phone_pairs SET device_id=? WHERE id=? AND user_id=? AND kind='desktop' AND device_id IS NULL AND revoked=0").run(device.id, live.id, device.user_id);
  }
  const seat = activitySeat(db, device.user_id, device.guild_id, now);
  if (!seat) return { state: "idle" };
  if (live?.slug === seat.slug) return { state: "connected", slug: seat.slug };
  // A live camera moves only to a table its player looks at in the Activity: a voice heartbeat is no view, and a website read ends older views.
  if (live && !seat.viewedAt) return { state: "connected", slug: live.slug };
  if (!wantsWebcam(db, seat.slug, device.user_id)) return { state: "busy", slug: seat.slug };
  // 30 s grace: a camera that just used its link is still joining the room. No grace when this PC's camera is live on
  // another table: it left this one, so only the room list counts and a quick switch back gets a new link at once.
  return offerSeatCamera(db, { slug: seat.slug, userId: device.user_id, guildId: device.guild_id, now, deviceId: device.id, desktopFrom: live?.id,
    taken: current => current.device_id !== device.id, joinGraceMs: live ? 0 : 30_000,
    allowed: () => !!db.prepare("SELECT 1 FROM remote_camera_devices WHERE id=? AND revoked_at IS NULL AND expires_at>?").get(device.id, Date.now()) });
}
/**
 * The camera of one seat that wants the webcam: "connected" while a camera is there, the unused link, or a new desktop link.
 * `taken`: this pair belongs to another camera, which is never replaced. `allowed`: whoever asks may still have a link.
 */
async function offerSeatCamera(db: ReturnType<typeof database>, target: { slug: string; userId: number; guildId: string; now: number;
  deviceId?: string; desktopFrom?: string; taken: (current: Pair) => boolean; joinGraceMs: number; allowed?: () => boolean }): Promise<CameraClaim> {
  const { slug, userId, guildId, now } = target;
  const currentPair = () => db.prepare("SELECT * FROM remote_phone_pairs WHERE slug=? AND user_id=? AND revoked=0 AND device_expires_at>?").get(slug, userId, now) as Pair | undefined;
  const current = currentPair();
  if (current && target.taken(current)) return { state: "busy", slug };
  // Connected only while its camera is in the room; a stale pair (window closed) is replaced.
  if (current?.used_at) {
    const joining = now - current.used_at < target.joinGraceMs;
    const present = joining || await participantPresent(slug, phoneIdentity(current.id));
    // The player may have changed the camera while the SFU answered: the next poll decides on fresh rows.
    if (currentPair()?.id !== current.id || !wantsWebcam(db, slug, userId)) return { state: "busy", slug };
    if (present) return { state: "connected", slug };
  }
  // Two windows with one credential get the same unused link while it is valid (the token is a pure signature of the row).
  if (current && !current.used_at && current.expires_at > now) {
    if (target.desktopFrom && current.desktop_from !== target.desktopFrom) return { state: "busy", slug };
    return { state: "pair", slug, token: createRemotePhoneToken("pair", claimsFor(current, current.expires_at), secret()), expiresAt: current.expires_at };
  }
  // The checks and the insert are one write transaction: another process can have saved No camera, ended the seat or
  // forgotten this PC.
  const pair = db.transaction(() => {
    if (target.allowed && !target.allowed()) return "idle" as const;
    if (target.desktopFrom && !db.prepare(`SELECT 1 FROM remote_phone_pairs WHERE id=? AND user_id=? AND kind='desktop'
      AND used_at IS NOT NULL AND revoked=0 AND device_id IS ?`).get(target.desktopFrom, userId, target.deviceId ?? null)) return "idle" as const;
    if (currentPair()?.id !== current?.id || !wantsWebcam(db, slug, userId)) return "busy" as const;
    let room: RemoteRoom;
    try { room = createRemoteDuelService(getDb()).get(slug, guildId, userId); } catch { return "idle" as const; }
    if (room.status === "ended" || room.mySeat === undefined || room.mySeat < 0 || room.state.seats[room.mySeat]?.accountDeleted) return "idle" as const;
    // The check-in behind `activitySeat` came from the Activity, so a solo or code-joined table gets the desktop link too.
    return insertPair(room, userId, { kind: "desktop", deviceId: target.deviceId, desktopFrom: target.desktopFrom, allowDesktop: true });
  }).immediate();
  if (pair === "busy") return { state: "busy", slug };
  if (pair === "idle") return { state: "idle" };
  startCleanup(slug);
  return { state: "pair", slug, token: pair.token, expiresAt: pair.expiresAt, ...await replacedCamera(userId, slug) };
}
/**
 * The open companion tab follows its player to another table, also without "Remember this PC". Its only proof is the device
 * token of the camera it shows now (a live, unrevoked desktop pair), and the answer is at most one single-use desktop link for
 * the same player: no credential is made or stored. It never claims a website table (no Activity check-in), never replaces a
 * phone or another remembered PC, and never overrides phone, No camera or a stopped camera.
 */
export async function followCameraPair(liveToken: unknown): Promise<CameraClaim> {
  const { user_id } = livePair(liveToken);
  return warnClaim(user_id, await followSeatCamera(liveToken));
}
async function followSeatCamera(liveToken: unknown): Promise<CameraClaim> {
  const p = livePair(liveToken); const db = database(); const now = Date.now();
  if (p.kind !== "desktop" || !isRemoteDuelAccount(db, p.user_id, "discord_activity")) { invalid(); throw new Error("unreachable"); }
  const seat = activitySeat(db, p.user_id, p.guild_id, now);
  if (!seat) return { state: "idle" };
  if (seat.slug === p.slug || !seat.viewedAt) return { state: "connected", slug: p.slug };
  if (!wantsWebcam(db, seat.slug, p.user_id)) return { state: "busy", slug: seat.slug };
  // No join grace: this tab is live on another table, so a pair here counts only while its camera is in the room.
  return offerSeatCamera(db, { slug: seat.slug, userId: p.user_id, guildId: p.guild_id, now, deviceId: p.device_id ?? undefined, desktopFrom: p.id,
    taken: current => current.kind !== "desktop" || (!!current.device_id && current.device_id !== p.device_id), joinGraceMs: 0 });
}
/** The live camera pair behind a device token (the companion holds it after it connected). */
function livePair(deviceToken: unknown): Pair {
  const claims = typeof deviceToken === "string" ? verifyRemotePhoneToken("device", deviceToken, secret()) : null;
  const p = claims ? database().prepare("SELECT * FROM remote_phone_pairs WHERE id=? AND used_at IS NOT NULL AND revoked=0 AND device_expires_at>?").get(claims.id, Date.now()) as Pair | undefined : undefined;
  if (!p || JSON.stringify(claimsFor(p, p.device_expires_at)) !== JSON.stringify(claims)) { invalid(); throw new Error("unreachable"); }
  return p;
}
/**
 * Stop camera on the companion: the pair goes and the seat stores "off", so neither a reload nor a remembered PC starts it
 * again. Only the player starts it again (Use webcam in DuelCam, or Start camera on a remembered PC).
 */
export async function stopCameraPair(deviceToken: unknown) {
  const claims = typeof deviceToken === "string" ? verifyRemotePhoneToken("device", deviceToken, secret()) : null;
  const db = database();
  const p = claims ? db.prepare("SELECT * FROM remote_phone_pairs WHERE id=? AND used_at IS NOT NULL").get(claims.id) as Pair | undefined : undefined;
  if (!p || JSON.stringify(claimsFor(p, p.device_expires_at)) !== JSON.stringify(claims)) return invalid();
  remoteAssert(p.kind === "desktop", "Only the webcam companion stops this way.", 400, "CAMERA_STOP_DESKTOP_ONLY");
  // A repeat (the first answer was lost or was an error) changes no choice: it only asks for the confirmation again.
  db.transaction(() => {
    const revoked = db.prepare(`${revokePairs("SELECT id FROM remote_phone_pairs WHERE id=?")} RETURNING id`).pluck().all(p.id);
    if (!revoked.includes(p.id)) return;
    db.prepare("INSERT INTO remote_phone_modes VALUES(?,?,?,'off') ON CONFLICT(slug,user_id) DO UPDATE SET seat=excluded.seat,mode='off'").run(p.slug, p.user_id, p.seat);
  }).immediate();
  await finishRevoke(p.user_id, seatPairs(p.user_id, p.slug));
}
/** Start camera on a remembered PC after Stop: clears "off" on the player's Activity table, then claims as usual. */
export async function startCameraDevice(credential: unknown): Promise<CameraClaim> {
  const device = deviceFor(credential); const db = database();
  const seat = activitySeat(db, device.user_id, device.guild_id, Date.now());
  if (seat) db.prepare("DELETE FROM remote_phone_modes WHERE slug=? AND user_id=? AND mode='off'").run(seat.slug, device.user_id);
  return claimCameraDevice(credential);
}
/**
 * What a camera link opens, before it is used: the table code and the seat owner's name, so the person sees whose seat
 * they send video to. `trusted`: this browser's remembered credential belongs to the same player (no click needed).
 * `recorded`: this camera picture may be recorded. True when the server switches could record the table now or later; a
 * Discord check-in does not prove that the same player records nothing on the website.
 */
export function previewPair(slug: string, token: unknown, credential?: unknown, phonePage = false) {
  const link = typeof token === "string" ? linkClaims(token) : null;
  const claims = link?.claims;
  const db = database();
  const p = claims?.slug === slug ? db.prepare("SELECT * FROM remote_phone_pairs WHERE id=? AND slug=?").get(claims.id, slug) as Pair | undefined : undefined;
  if (!p || p.revoked || p.used_at || p.expires_at <= Date.now() || JSON.stringify(claimsFor(p, p.expires_at)) !== JSON.stringify(claims)
    || !!p.follow_of !== link!.follow || phoneRefused(db, p) || !phonePairMayPublish(db, p.id)) return invalid();
  const room = member(p); if (!room) throw new Error("unreachable");
  assertFollowPair(db, p);
  assertPageKind(p, phonePage);
  let trusted = false;
  if (credential !== undefined && cameraDevicesEnabled()) { try { trusted = deviceFor(credential).user_id === p.user_id; } catch { trusted = false; } }
  return { table: p.slug, seat: p.seat, name: room.seats.find(s => s.seat === p.seat)?.displayName ?? "A player", kind: p.kind ?? "phone", trusted, recorded: room.recordingEnabled === true || isRemoteRecordingPossible(), ...themeAccess(p.user_id) };
}
/** Per-IP ceiling for the credential endpoint: one open companion asks about 100 times in 5 minutes while it waits, 200 while its camera is live. */
export function limitCameraDeviceAttempts(request: Request) {
  const db = database(); const now = Date.now();
  const bucket = hash(`camera-device:${request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "direct"}`);
  db.prepare("DELETE FROM remote_phone_attempts WHERE started_at<?").run(now-REMOTE_PHONE_PAIR_TTL_MS);
  db.prepare("INSERT INTO remote_phone_attempts(bucket,started_at,count,slug) VALUES(?,?,1,NULL) ON CONFLICT(bucket) DO UPDATE SET count=count+1").run(bucket,now);
  const row = db.prepare("SELECT count FROM remote_phone_attempts WHERE bucket=?").get(bucket) as { count:number };
  remoteAssert(row.count <= 600, "Too many camera requests. Wait a few minutes.", 429, "CAMERA_DEVICE_RATE_LIMIT");
}
/** "Forget this PC" from the companion itself: the credential goes; the camera it shows now stays until its table ends. */
export async function forgetCameraDevice(credential: unknown) {
  const device = deviceFor(credential); const db = database();
  const earlier = "SELECT desktop_from FROM remote_phone_pairs WHERE device_id=? AND used_at IS NOT NULL AND desktop_from IS NOT NULL";
  const pending = db.transaction(() => {
    db.prepare("UPDATE remote_camera_devices SET revoked_at=? WHERE id=?").run(Date.now(), device.id);
    db.prepare(revokePairs(earlier)).run(device.id);
    const pairs = db.prepare(pendingPairs(earlier)).all(device.id) as Pair[];
    db.prepare("UPDATE remote_phone_pairs SET device_id=NULL WHERE device_id=?").run(device.id);
    return pairs;
  }).immediate();
  remoteAssert(await confirmRevoked(device.user_id, pending), "This PC is forgotten, but the earlier camera is not confirmed off yet.", 503, "PHONE_REVOKE_UNCONFIRMED");
}
/** The signed-in player's remembered PCs, for the revoke control. */
export function listCameraDevices(userId: number) {
  const now = Date.now();
  const rows = database().prepare("SELECT id,label,created_at,last_seen_at FROM remote_camera_devices WHERE user_id=? AND revoked_at IS NULL AND expires_at>? ORDER BY last_seen_at DESC").all(userId, now) as { id: string; label: string; created_at: number; last_seen_at: number }[];
  return rows.map(r => ({ id: r.id, label: r.label, createdAt: r.created_at, lastSeenAt: r.last_seen_at, open: now - r.last_seen_at < DEVICE_OPEN_MS }));
}
const checkedIn = (db: ReturnType<typeof database>, slug: string, userId: number) => hasTable(db, "remote_instance_members")
  && !!db.prepare("SELECT 1 FROM remote_instance_members m JOIN remote_tables t ON t.id=m.table_id WHERE t.slug=? AND m.user_id=? AND m.last_seen_at>?").get(slug, userId, Date.now() - REMOTE_SPECTATOR_SLOT_MS);
/** True when an open remembered PC will start the camera at this seat by itself (a DuelCam table or a recent Activity check-in, and the seat wants the webcam). */
export function cameraAutoStart(room: RemoteRoom, userId: number) {
  const db = database();
  return (isDiscordTable(room.slug) || checkedIn(db, room.slug, userId)) && wantsWebcam(db, room.slug, userId) && listCameraDevices(userId).some(d => d.open);
}
/** Forget one remembered PC (or all of them) for the signed-in player. Its camera links stop at once. */
export async function revokeCameraDevices(userId: number, id?: string) {
  const db = database(); const now = Date.now();
  const ids = (db.prepare(`SELECT id FROM remote_camera_devices WHERE user_id=? AND revoked_at IS NULL${id ? " AND id=?" : ""}`).all(...(id ? [userId, id] : [userId])) as { id: string }[]).map(r => r.id);
  if (ids.length) db.transaction(() => {
    db.prepare(`UPDATE remote_camera_devices SET revoked_at=? WHERE id IN (${ids.map(() => "?").join(",")})`).run(now, ...ids);
    revokeDevicePairs(db, ids);
  }).immediate();
  // Every pair of those PCs that is still on its way out, also on a repeat or after a link that was just replaced.
  await finishRevoke(userId, db.prepare(pendingPairs(`SELECT id FROM remote_phone_pairs WHERE device_id IN
    (SELECT id FROM remote_camera_devices WHERE user_id=?${id ? " AND id=?" : ""})`)).all(...(id ? [userId, id] : [userId])) as Pair[]);
  return ids.length;
}
