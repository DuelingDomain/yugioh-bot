import { createVisionFeedbackService } from "./vision-feedback.js";
import { createCameraReportService } from "./remote-camera-reports.js";
import { suppressDeletedAccountEmail } from "../email/storage.js";
import { recordProductEvent } from "../analytics/index.js";
import type Database from "better-sqlite3";
import { isReplayForkSetup } from "../duels/replay-fork.js";
import { userHistory } from "./user-history.js";
import { clearDiscordSubject } from "../discord-admin/privacy.js";
import { deleteCreatorGrantsForUser } from "./creator-access.js";
import { deleteUserRemoteData } from "./remote-cleanup.js";
import { createRemoteDuelService } from "./remote-duels.js";

/** What every kept row of a deleted account says in place of the person's name. */
export const DELETED_PLAYER_NAME = "Deleted player";

export type AccountDeletionMode = "removed" | "anonymised";

/** No personal data: IDs, mode, counts and changed room references. Zero counts are left out. */
export interface AccountDeletionSummary {
  userId: number;
  mode: AccountDeletionMode;
  counts: Record<string, number>;
  /** Committed Remote changes, including collected rooms, for transport invalidation. */
  remoteTables?: {slug: string; guildId: string}[];
}

export interface AccountDeletionPreview {
  userId: number;
  exists: boolean;
  mode: AccountDeletionMode;
  /** The row still has a Clerk user ID, so the Clerk user may still exist. */
  hasClerkUser: boolean;
}

const SAVED_DECK_OWNER = "saved_decks.owner_user_id";

/** The username an anonymised row keeps. It stays unique per user and carries nothing personal. */
export const deletedUsername = (userId: number): string => `deleted-${userId}`;

/** Identity the caller read before deleting the Clerk user, in case a webhook cleared it from the row meanwhile. */
export interface KnownIdentity { clerkUserId?: string | null; email?: string | null; discordUserId?: string | null }

type UserRow = { id: number; clerk_user_id: string | null; email: string | null };
type PlayerRow = { id: number; display_name: string };

/**
 * What a deletion would do, without writing. Saved decks are deleted first by the real run, so they do not
 * count as history here either: a user whose only data is saved decks is removed, not anonymised.
 */
export function previewUserDeletion(db: Database.Database, userId: number): AccountDeletionPreview {
  const user = db.prepare<[number], UserRow>("select id, clerk_user_id, email from users where id = ?").get(userId);
  if (!user) return { userId, exists: false, mode: "removed", hasClerkUser: false };
  const shared = Object.keys(userHistory(db, userId)).filter(key => key !== SAVED_DECK_OWNER && !key.startsWith("remote_"));
  return { userId, exists: true, mode: shared.length === 0 ? "removed" : "anonymised", hasClerkUser: user.clerk_user_id !== null };
}

/** "<name> vs <other>" and "<other> vs <name>" are the names a challenge gets by default. */
function scrubDuelName(name: string, personNames: readonly string[]): string {
  let next = name;
  for (const person of personNames) {
    if (next.startsWith(`${person} vs `)) next = `${DELETED_PLAYER_NAME}${next.slice(person.length)}`;
    if (next.endsWith(` vs ${person}`)) next = `${next.slice(0, next.length - person.length)}${DELETED_PLAYER_NAME}`;
  }
  return next;
}

/**
 * Deletes a person's account while other players' history survives. One `BEGIN IMMEDIATE` transaction;
 * safe to run again (a second run changes nothing) and safe to run after a half-finished attempt.
 *
 * Order matters: the email and the old names are read first, saved decks and the waitlist row go next, and
 * only then is the user checked for history. With none left, the user and their players are removed.
 * Otherwise the user and players stay (every FK and every match, pick, seat and standing keeps its ID) and
 * lose their name, email, Discord and Clerk identity.
 *
 * Copied personal data that is scrubbed in the anonymised case: `players.display_name`,
 * `players.discord_user_id`, the default "<name> vs <name>" `duels.name` of duels they played or organised,
 * `setup_json.replayFork.origin.sourceSeats[].displayName`, and `bug_reports.context_json.userAgent`. Everything else that mentions a person is a join at read time.
 */
export function deleteUserAccount(db: Database.Database, userId: number, known?: KnownIdentity): AccountDeletionSummary {
  let remoteTables: NonNullable<AccountDeletionSummary["remoteTables"]> = [];
  const run = db.transaction((): AccountDeletionSummary => {
    const found = db.prepare<[number], UserRow & { display_name: string; discord_user_id: string | null }>("select id, clerk_user_id, email, display_name, discord_user_id from users where id = ?").get(userId);
    // A Clerk `user.deleted` webhook can land first and null these on the row; fall back to what the caller read earlier.
    const user = found && { ...found, clerk_user_id: found.clerk_user_id ?? known?.clerkUserId ?? null,
      email: found.email ?? known?.email ?? null, discord_user_id: found.discord_user_id ?? known?.discordUserId ?? null };
    const counts: Record<string, number> = {};
    const note = (key: string, changes: number) => { if (changes > 0) counts[key] = changes; };
    if (!user) return { userId, mode: "removed", counts };
    // Remote opponents keep the game and replay; detach identity and remove authored private text.
    const now = Date.now();
    createRemoteDuelService(db).sweepMatchTime(now, userId);
    const remote = deleteUserRemoteData(db, userId, DELETED_PLAYER_NAME, now);
    remoteTables = remote.tables;
    note("remote_tables", remote.deleted);
    // Camera reports hold the reporter's note and both identities: remove the rows the person made and the rows about them, and their Discord alerts.
    note("remote_camera_reports", createCameraReportService(db).deleteForUser(userId));
    note("vision_samples", db.prepare("delete from vision_samples where user_id=?").run(userId).changes);
    db.prepare("delete from vision_feedback_preferences where user_id=?").run(userId);
    suppressDeletedAccountEmail(db, user.email, user.clerk_user_id);

    const players = db.prepare<[number], PlayerRow>("select id, display_name from players where user_id = ?").all(userId);
    const personNames = [...new Set([user.display_name, ...players.map(player => player.display_name)])]
      .filter(name => name.trim() !== "" && name !== DELETED_PLAYER_NAME)
      .sort((a, b) => b.length - a.length);

    // Dedicated privacy write: normal host setup writes must keep the fork origin immutable.
    // Match source seats by identity, so a name change since the fork does not evade deletion.
    // Without a source seat, names cannot be attributed safely; use a seat label instead.
    const forks = db.prepare<[], { id: number; guild_id: string; setup_json: string | null }>(
      "select id, guild_id, setup_json from duels where kind = 'replay-fork'").all();
    const sourceSeats = db.prepare<[string, string], { seat: number; user_id: number | null }>(`
      select s.seat, p.user_id from duels d join duel_seats s on s.duel_id=d.id
      left join players p on p.id=s.player_id
      where d.web_slug=? and d.guild_id=?
    `);
    const writeFork = db.prepare("update duels set setup_json = ? where id = ?");
    let scrubbedForks = 0;
    for (const fork of forks) {
      let setup: unknown;
      try { setup = JSON.parse(fork.setup_json ?? "null"); } catch { continue; }
      if (!setup || typeof setup !== "object" || !("replayFork" in setup) || !isReplayForkSetup(setup.replayFork)) continue;
      const source = sourceSeats.all(setup.replayFork.origin.sourceSlug, fork.guild_id);
      let changed = false;
      for (const seat of setup.replayFork.origin.sourceSeats) {
        const identity = source.find(entry => entry.seat === seat.seat);
        const name = identity?.user_id === userId ? DELETED_PLAYER_NAME
          : !identity ? `Seat ${seat.seat + 1}` : seat.displayName;
        if (name !== seat.displayName) { seat.displayName = name; changed = true; }
      }
      if (changed) scrubbedForks += writeFork.run(JSON.stringify(setup), fork.id).changes;
    }
    note("replay_fork_names", scrubbedForks);

    note("saved_decks", db.prepare("delete from saved_decks where owner_user_id = ?").run(userId).changes);
    const discord = clearDiscordSubject(db, { email: user.email, subjectId: user.clerk_user_id,
      siteUserId: userId, discordUserId: user.discord_user_id });
    note("discord_waitlist_actions", discord.actions);
    note("discord_outbox", discord.outbox);
    note("mod_actions", discord.modActions);
    note("waitlist_signups", discord.signups + (user.email
      ? db.prepare("delete from waitlist_signups where email = ?").run(user.email).changes : 0));

    // Grants hold the email and the creator credit; the anonymised path keeps the users row, so clear the creator link too.
    note("creator_grants", deleteCreatorGrantsForUser(db, userId, user.email));
    note("creators", db.prepare("update creators set user_id = null where user_id = ?").run(userId).changes);

    const owned = "(select id from players where user_id = ?)";
    if (Object.keys(userHistory(db, userId)).length === 0) {
      note("players", db.prepare("delete from players where user_id = ?").run(userId).changes);
      note("users", db.prepare("delete from users where id = ?").run(userId).changes);
      db.prepare("delete from product_events where user_id=?").run(userId);
      recordProductEvent(db, "$delete_person", userId);
      return { userId, mode: "removed", counts };
    }

    // Default challenge names carry both players' display names; keep custom names as they are.
    const duels = db.prepare<[number, number, number, number, number], { id: number; name: string }>(`
      select id, name from duels
      where organizer_player_id in ${owned} or winner_player_id in ${owned}
         or id in (select duel_id from duel_seats where player_id in ${owned})
         or series_id in (select id from duel_series where player0_id in ${owned} or player1_id in ${owned})
    `).all(userId, userId, userId, userId, userId);
    const renameDuel = db.prepare("update duels set name = ? where id = ?");
    let renamed = 0;
    for (const duel of duels) {
      const name = scrubDuelName(duel.name, personNames);
      if (name !== duel.name) renamed += renameDuel.run(name, duel.id).changes;
    }
    note("duel_names", renamed);

    // The browser string is device data; the report's own text stays, as the owner decided.
    const reports = db.prepare<[number], { id: number; context_json: string }>(
      `select id, context_json from bug_reports where player_id in ${owned}`).all(userId);
    const writeContext = db.prepare("update bug_reports set context_json = ? where id = ?");
    let contexts = 0;
    for (const report of reports) {
      let context: unknown;
      try { context = JSON.parse(report.context_json); } catch { continue; }
      if (context === null || typeof context !== "object" || Array.isArray(context) || !("userAgent" in context)) continue;
      delete (context as Record<string, unknown>).userAgent;
      contexts += writeContext.run(JSON.stringify(context), report.id).changes;
    }
    note("bug_report_contexts", contexts);
    // The report's submitter snapshot must follow the same deletion policy as the account.
    // A null snapshot lets report reads use the anonymised users row after this transaction.
    note("bug_report_submitters", db.prepare(
      `update bug_reports set submitter_json = null where player_id in ${owned} and submitter_json is not null`,
    ).run(userId).changes);

    note("players", db.prepare(
      "update players set display_name = ?, discord_user_id = null where user_id = ? and (display_name <> ? or discord_user_id is not null)",
    ).run(DELETED_PLAYER_NAME, userId, DELETED_PLAYER_NAME).changes);
    note("users", db.prepare(`
      update users set clerk_user_id = null, email = null, email_verified = 0, discord_user_id = null,
        last_seen_at = null, last_route = null, online_since = null, image_url = null,
        heard_from = null, heard_from_detail = null, creator_id = null,
        username = ?, display_name = ?, synced_at = null, updated_at = current_timestamp
      where id = ? and (clerk_user_id is not null or email is not null or email_verified <> 0 or discord_user_id is not null
        or username <> ? or display_name <> ? or synced_at is not null or last_seen_at is not null or last_route is not null or online_since is not null or image_url is not null
        or heard_from is not null or heard_from_detail is not null or creator_id is not null)
    `).run(deletedUsername(userId), DELETED_PLAYER_NAME, userId, deletedUsername(userId), DELETED_PLAYER_NAME).changes);
    if (counts.users) {
      db.prepare("delete from product_events where user_id=?").run(userId);
      recordProductEvent(db, "$delete_person", userId);
    }
    return { userId, mode: "anonymised", counts };
  });
  const result=run.immediate();
  if (remoteTables.length) result.remoteTables = remoteTables;
  // Filesystem cleanup follows the successful account transaction, so a rolled
  // back deletion leaves both metadata and crop bytes intact.
  createVisionFeedbackService(db).prune();
  return result;
}
