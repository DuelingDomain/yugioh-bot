import { flushSync } from "react-dom";
import { prefersReducedMotion } from "@/lib/motion";
import "./mat-transition.css";

/** What changes: the virtual board opens or closes (Auto-detect), or only the zone overlay on my camera shows or hides. */
export type MatChange = "board" | "overlay";

type ViewTransitionDocument = Document & { startViewTransition?: (update: () => void) => { finished: Promise<void>; ready?: Promise<void>; updateCallbackDone?: Promise<void> } };

let current = 0;

const overlayKey = (playerId?: number) => `dd-remote-overlay-before-auto:v1:${playerId ?? "local"}`;
/**
 * Auto-detect turns on: remember whether my zone overlay was on, so Auto-detect off can put it back. Kept over a reload.
 * A value already stored stays (a second tab, a second change to on); `replace` is a manual Overlay change while Auto-detect is on.
 */
export function rememberOverlayBeforeAuto(on: boolean, playerId?: number, replace = false) {
  try { if (replace || localStorage.getItem(overlayKey(playerId)) === null) localStorage.setItem(overlayKey(playerId), on ? "1" : "0"); }
  catch { /* storage blocked: Auto-detect off turns the overlay off */ }
}
/** Auto-detect is off when the table opens: no session is running, so forget a value left by an old one. */
export function forgetOverlayBeforeAuto(playerId?: number) {
  try { localStorage.removeItem(overlayKey(playerId)); } catch { /* storage blocked */ }
}
/** Auto-detect turns off: the overlay state from before Auto-detect, or off when it is not known. Forgets it. */
export function takeOverlayBeforeAuto(playerId?: number): boolean {
  try { const stored = localStorage.getItem(overlayKey(playerId)); localStorage.removeItem(overlayKey(playerId)); return stored === "1"; } catch { return false; }
}

/**
 * Runs a change of the seat layout as one short view transition: the camera boxes, the ledge and the board move and
 * resize smoothly, the board slides and fades, the overlay fades. The live video element stays mounted (the browser
 * animates a picture of the old and new layout for about 0.2 s). Instant when the browser has no view transitions or
 * the player asks for reduced motion. The transition names (data-mat parts) are set only while `html[data-mat-vt]` is there.
 */
export function runMatChange(kind: MatChange, update: () => void) {
  const doc = typeof document === "undefined" ? null : document as ViewTransitionDocument;
  // An open layer (Settings drawer, popup) stays on top: the transition parts would paint above it, so the change is instant then.
  if (!doc?.startViewTransition || prefersReducedMotion() || doc.querySelector("[data-open-layer]")) { update(); return; }
  const root = doc.documentElement, id = ++current;
  root.dataset.matVt = kind;
  const done = () => { if (id === current) delete root.dataset.matVt; };
  try {
    const transition = doc.startViewTransition(() => { flushSync(update); });
    void transition.ready?.catch(() => undefined);
    void transition.updateCallbackDone?.catch(() => undefined);
    void transition.finished.catch(() => undefined).finally(done);
  } catch { done(); update(); }
}
