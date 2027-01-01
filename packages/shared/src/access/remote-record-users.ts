/**
 * Allowlist for test recording of Remote Duels, read at request time. REMOTE_RECORD_USERS is a comma list of application
 * users.id values (the same ids as REMOTE_DUELS_USERS). Unset or empty means the list is off for everybody (REMOTE_RECORD_ALL aside). There is no `*`.
 * A table is recorded as a whole when any seated player is on the list, or when REMOTE_RECORD_ALL=1 (see isRemoteTableRecorded).
 */
export function isRemoteRecordUser(userId: number): boolean {
  if (!Number.isSafeInteger(userId) || userId <= 0) return false;
  return (process.env.REMOTE_RECORD_USERS ?? "").split(",").some(part => part.trim() === String(userId));
}

/**
 * REMOTE_RECORD_ALL=1 records every seated player at every table (the test phase). Any other value, or unset, is off, and then
 * REMOTE_RECORD_USERS decides. Read at request time.
 */
export function isRemoteRecordAll(): boolean {
  return (process.env.REMOTE_RECORD_ALL ?? "").trim() === "1";
}

/**
 * True when a table is recorded: REMOTE_RECORD_ALL=1, or at least one seated player (bot seats have no user id) is a record user.
 * Then the own table camera of EVERY seated player is recorded for the whole match, so the opponent of a listed user is covered too.
 * Spectators are never recorded (the routes also need a seat).
 */
export function isRemoteTableRecorded(seatUserIds: Iterable<number | null | undefined>): boolean {
  if (isRemoteRecordAll()) return true;
  for (const userId of seatUserIds) if (userId != null && isRemoteRecordUser(userId)) return true;
  return false;
}

/** True when the switches could record some table now or later (a listed player can still join it). For recording notices. */
export function isRemoteRecordingPossible(): boolean {
  return isRemoteRecordAll() || (process.env.REMOTE_RECORD_USERS ?? "").split(",").some(part => /^[1-9]\d*$/.test(part.trim()));
}
