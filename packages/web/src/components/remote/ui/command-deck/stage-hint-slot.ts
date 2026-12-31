import { createContext } from "react";

/**
 * Set for a camera whose own hints would be hidden or would cover the picture (the small self-view, and the full-stage
 * camera under the top HUD): first-run hint and setup prompts render in this stage slot. Null in Split and outside the Command Deck.
 */
export const StageHintSlot = createContext<HTMLElement | null>(null);
