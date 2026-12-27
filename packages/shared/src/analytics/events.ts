import type { DuelFormat, DuelMode } from "../duels/index.js";
import type { TournamentFormat } from "../services/tournaments.js";

type EmptyProps = Record<string, never>;
type AccountSourceProps = { source?: "web" | "discord_activity" };
type DraftProps = { mode?: "theme" | "booster"; seatCount?: number };
type DuelProps = { mode?: DuelMode; format?: DuelFormat; seatCount?: number; engine?: "legacy" | "pinned" | "multi" };
type RemoteDuelProps = { source?: "web" | "discord_activity"; solo?: boolean; seatCount?: number; detection?: "tap" | "auto" | "player" };
type TournamentProps = { format?: TournamentFormat; participantCount?: number };

export interface ProductEventProps {
  waitlist_joined: EmptyProps;
  account_created: AccountSourceProps;
  first_sign_in: AccountSourceProps;
  activity_opened: { inServer?: boolean };
  draft_created: DraftProps;
  draft_started: DraftProps;
  draft_completed: DraftProps & { durationSeconds?: number };
  duel_started: DuelProps;
  duel_finished: DuelProps & { endedBy?: "completed" | "interrupted" | "cancelled"; turnCount?: number; durationSeconds?: number };
  remote_duel_started: RemoteDuelProps;
  remote_duel_finished: RemoteDuelProps & { endedBy?: "game" | "forfeit" | "idle" | "creator-left"; durationSeconds?: number };
  remote_feature_used: { source?: "web" | "discord_activity"; feature?: "autodetect_on" | "pip_mode" | "webcam_companion" | "phone_companion" };
  tournament_created: TournamentProps;
  tournament_joined: TournamentProps;
  tournament_finished: TournamentProps & { durationSeconds?: number };
  cube_created: EmptyProps;
  deck_saved: { mode?: DuelMode };
  bug_reported: EmptyProps;
  /** Fixed reason code and the reporter's role only; never the note or who was reported. */
  camera_reported: { reason?: "inappropriate" | "harassment" | "not_game" | "other"; spectator?: boolean };
  remote_bug_reported: { slug?: string; source?: "web" | "discord_activity" };
  $delete_person: EmptyProps;
}

export type ProductEventName = keyof ProductEventProps;

export const propertyKeys: { [N in ProductEventName]: readonly (keyof ProductEventProps[N])[] } = {
  waitlist_joined: [], account_created: ["source"], first_sign_in: ["source"], activity_opened: ["inServer"],
  draft_created: ["mode", "seatCount"], draft_started: ["mode", "seatCount"],
  draft_completed: ["mode", "seatCount", "durationSeconds"],
  duel_started: ["mode", "format", "seatCount", "engine"],
  duel_finished: ["mode", "format", "seatCount", "engine", "endedBy", "turnCount", "durationSeconds"],
  remote_duel_started: ["source", "solo", "seatCount", "detection"],
  remote_duel_finished: ["source", "solo", "seatCount", "detection", "endedBy", "durationSeconds"],
  remote_feature_used: ["source", "feature"],
  tournament_created: ["format", "participantCount"], tournament_joined: ["format", "participantCount"],
  tournament_finished: ["format", "participantCount", "durationSeconds"],
  cube_created: [], deck_saved: ["mode"], bug_reported: [], camera_reported: ["reason", "spectator"], remote_bug_reported: ["slug", "source"], $delete_person: [],
};
