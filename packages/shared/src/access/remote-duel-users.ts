/**
 * Per-user rollout list for Remote Duels, read at authorization time. REMOTE_DUELS_USERS is a comma list of
 * application users.id values, or `*` for everybody. Unset means everybody, so local setups do not change;
 * empty means nobody. Production must set it. REMOTE_DUELS still closes everything on its own.
 *
 * `source` is the sign-in source of the current session, when the caller has one. A Discord Activity session
 * (`discord_activity`) is admitted without the list while DISCORD_ACTIVITY_ENABLED=1: Discord sign-in has no waitlist
 * and no manual allow list. Callers without a session (ws, SFU sweeps) still read the list only.
 */
export function isRemoteDuelUser(userId: number, source?: string): boolean {
  if (source === "discord_activity" && process.env.DISCORD_ACTIVITY_ENABLED === "1" && Number.isSafeInteger(userId) && userId > 0) return true;
  const list = process.env.REMOTE_DUELS_USERS;
  if (list === undefined) return true;
  const parts = list.split(",").map(part => part.trim());
  return parts.includes("*") || (Number.isSafeInteger(userId) && userId > 0 && parts.includes(String(userId)));
}
