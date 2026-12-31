import { useLayoutEffect, useRef } from "react";

/**
 * Keeps the keyboard focus when the tip on screen (`tip`: its ref) is replaced or goes away. The focus goes to the tip
 * box, never to a new reply button, so a press meant for the old tip answers nothing. Give the reply buttons `key={ref}`
 * for the same reason. `gone`: where the focus goes when there is no tip any more.
 */
export function useTipFocus(tip: number | null, gone: () => HTMLElement | null) {
  const box = useRef<HTMLDivElement>(null);
  // Read while rendering: the old buttons are still in the page here, and not after React swaps them.
  const held = !!box.current?.contains(document.activeElement);
  useLayoutEffect(() => {
    if (held) (box.current ?? gone())?.focus({ preventScroll: true });
    // Only a change of tip moves the focus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tip]);
  return box;
}
