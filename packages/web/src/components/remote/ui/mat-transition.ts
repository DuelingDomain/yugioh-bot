import { flushSync } from "react-dom";
import { prefersReducedMotion } from "@/lib/motion";
import "./mat-transition.css";

/** What changes: the virtual board opens or closes (Auto-detect), or only the zone overlay on my camera shows or hides. */
export type MatChange = "board" | "overlay";

type ViewTransitionDocument = Document & { startViewTransition?: (update: () => void) => { finished: Promise<void>; ready?: Promise<void>; updateCallbackDone?: Promise<void> } };

let current = 0;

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
