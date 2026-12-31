import { cx, sheetPage, sheetRoot } from "@/components/duel/sheet-ui";
import theme from "./theme.module.css";

/** The shared match-sheet chrome in the DuelCam colours (the players' Command Deck). */
export const deckSheetRoot = cx(sheetRoot, theme.sheet);
export const deckSheetPage = cx(sheetPage, theme.sheet, theme.page);
export const deckSheetClass = theme.sheet;
