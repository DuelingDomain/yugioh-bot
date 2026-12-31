/**
 * The lobby's setup steps. The player's own checklist and coach, and what everybody else at the table reads, all use
 * this one list, so they name the same step with the same number. Safe for the client and the server.
 */
export const LOBBY_STEPS = ["Camera", "Camera check", "Deck and Ready"] as const;
