/** Shown to every seated player while their table camera is recorded (the server decides: `room.recordingEnabled`). Recordings stay on the server and only admins can open them. */
export const REMOTE_RECORDING_NOTICE = "This duel is recorded for card-reader tests (video only, no audio).";
const REMOTE_HISTORY_NOTICE = "Remote match history and board-state replays are kept with no time limit by default.";
export const REMOTE_RETENTION_NOTICE = `${REMOTE_HISTORY_NOTICE} Video is not recorded.`;
/** Shown when the room could not load, so the server flag is not known: it makes no claim about video either way. */
export const REMOTE_LOAD_ERROR_NOTICE = REMOTE_HISTORY_NOTICE;
/** The retention line for a viewer: the server's recording flag decides whether it says video is recorded or not. */
export const remoteRetentionNotice = (recorded: boolean) => (recorded ? `${REMOTE_RECORDING_NOTICE} ${REMOTE_HISTORY_NOTICE}` : REMOTE_RETENTION_NOTICE);
