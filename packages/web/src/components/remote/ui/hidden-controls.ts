/**
 * Remote table controls that are hidden for now (owner, 2026-12-08). Players move a hand trap from hand to the Graveyard themselves,
 * so these controls only confused them. The code and the room/engine logic stay. Set a flag to true to bring its controls back.
 */

/** The top-bar Card button. The card inspector drawer stays: a card click or hover on a feed, and the F key flow, still open it. */
export const CARD_BUTTON_UI = false;

/** The bottom-bar Hand effect button, the H key, the hand effect row, the Respond chip and the "Activate from hand…" card tiles. */
export const HAND_EFFECT_UI = false;

/**
 * Whether players can pick or pair a phone as their field camera in Remote Duels & DuelCam.
 * Disabled for the webcam-only Alpha; set to true to re-enable the lobby, greenroom, and drawer options.
 */
export const PHONE_CAMERA_ENABLED = false;

/**
 * Whether the current virtual field (virtual board twin) is shown or toggleable in Remote Duels & DuelCam.
 * Disabled so players stay focused on the webcam feeds; set to true to bring back the Field toggle, W hotkey,
 * Settings board switch, and spectator virtual field view.
 */
export const VIRTUAL_FIELD_ENABLED = false;

/**
 * "No camera" (play by tapping and typing). Off: a duel needs a camera from every seated player, the choice is not offered,
 * and a saved one falls back to the webcam. On: the choice shows again and passes the lobby camera gate (lib/remote/camera-gate.ts).
 */
export const NO_CAMERA_ENABLED: boolean = false;
