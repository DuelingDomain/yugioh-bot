"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { Events, type DiscordSDK } from "@discord/embedded-app-sdk";
import { isTypingTarget } from "@/lib/typing-target";
import { COMPACT_VIEWPORT_QUERY, fallbackAllowsCompact, isActivityTablePath, isCompactLayout } from "@/lib/activity/layout-mode";

const PIP_ATTR = "data-activity-pip";
/** Set on every ancestor of a shown tile (the CSS removes what would make it a containing block or clip it). */
const ANC_ATTR = "data-pip-anc";
/** The one lobby preview that fills the frame when more than one is mounted. */
const MAIN_ATTR = "data-pip-main";
/** No tile at all: the CSS shows one line. */
const EMPTY_ATTR = "data-pip-empty";

/**
 * Sets `html[data-activity-pip]` while Discord shows the table page in its small popout (see layout-mode.ts). Only
 * attributes change: no component re-mounts, so the videos keep playing and nothing reconnects. The shell mounts this
 * once per document, so it subscribes once.
 */
export function ActivityPipMode({ sdk }: { sdk: DiscordSDK }) {
  const path = usePathname();
  const [mode, setMode] = useState<number | null>(null);
  const [small, setSmall] = useState(false);

  useEffect(() => {
    const listener = (event: { layout_mode: number }) => setMode(event.layout_mode);
    // An older client that refuses the event keeps the viewport fallback.
    sdk.subscribe(Events.ACTIVITY_LAYOUT_MODE_UPDATE, listener).catch(() => undefined);
    return () => { sdk.unsubscribe(Events.ACTIVITY_LAYOUT_MODE_UPDATE, listener).catch(() => undefined); };
  }, [sdk]);

  useEffect(() => {
    const query = window.matchMedia(COMPACT_VIEWPORT_QUERY);
    const touch = window.matchMedia("(pointer: coarse)");
    const update = () => setSmall(fallbackAllowsCompact({ matches: query.matches, typing: isTypingTarget(document.activeElement),
      touch: touch.matches, innerWidth: window.innerWidth, screenWidth: window.screen.width }));
    update();
    query.addEventListener("change", update); window.addEventListener("resize", update);
    document.addEventListener("focusin", update); document.addEventListener("focusout", update);
    return () => {
      query.removeEventListener("change", update); window.removeEventListener("resize", update);
      document.removeEventListener("focusin", update); document.removeEventListener("focusout", update);
    };
  }, []);

  const compact = isActivityTablePath(path) && isCompactLayout(mode, small);
  useEffect(() => {
    if (!compact) return;
    const root = document.documentElement;
    root.setAttribute(PIP_ATTR, "");
    // Table hotkeys (Space, T, G, ...) do nothing while only the cameras show.
    const block = (event: KeyboardEvent) => event.stopImmediatePropagation();
    window.addEventListener("keydown", block, true); window.addEventListener("keyup", block, true);
    // Mark the tiles' ancestors and the main lobby preview from JS (no CSS :has()), again when the page changes.
    let frame = 0;
    const mark = () => {
      frame = 0;
      const tiles = Array.from(document.querySelectorAll<HTMLElement>("[data-pip-cam]"));
      const lobby = tiles.find(tile => tile.dataset.pipCam === "lobby");
      const shown = tiles.filter(tile => tile.dataset.pipCam !== "lobby" || tile === lobby);
      const ancestors = new Set<Element>();
      for (const tile of shown) for (let node = tile.parentElement; node; node = node.parentElement) ancestors.add(node);
      for (const node of document.querySelectorAll(`[${ANC_ATTR}]`)) if (!ancestors.has(node)) node.removeAttribute(ANC_ATTR);
      for (const node of ancestors) if (!node.hasAttribute(ANC_ATTR)) node.setAttribute(ANC_ATTR, "");
      for (const node of document.querySelectorAll(`[${MAIN_ATTR}]`)) if (node !== lobby) node.removeAttribute(MAIN_ATTR);
      if (lobby && !lobby.hasAttribute(MAIN_ATTR)) lobby.setAttribute(MAIN_ATTR, "");
      if (shown.length) root.removeAttribute(EMPTY_ATTR); else root.setAttribute(EMPTY_ATTR, "");
    };
    mark();
    const observer = new MutationObserver(() => { if (!frame) frame = requestAnimationFrame(mark); });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-pip-cam"] });
    return () => {
      observer.disconnect(); cancelAnimationFrame(frame);
      window.removeEventListener("keydown", block, true); window.removeEventListener("keyup", block, true);
      for (const attr of [ANC_ATTR, MAIN_ATTR]) for (const node of document.querySelectorAll(`[${attr}]`)) node.removeAttribute(attr);
      root.removeAttribute(EMPTY_ATTR); root.removeAttribute(PIP_ATTR);
    };
  }, [compact]);
  return null;
}
