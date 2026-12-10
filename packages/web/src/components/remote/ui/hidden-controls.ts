/**
 * Remote table controls that are hidden for now (owner, 2026-12-08). Players move a hand trap from hand to the Graveyard themselves,
 * so these controls only confused them. The code and the room/engine logic stay. Set a flag to true to bring its controls back.
 */

/** The top-bar Card button. The card inspector drawer stays: a card click or hover on a feed, and the F key flow, still open it. */
export const CARD_BUTTON_UI = false;

/** The bottom-bar Hand effect button, the H key, the hand effect row, the Respond chip and the "Activate from hand…" card tiles. */
export const HAND_EFFECT_UI = false;
