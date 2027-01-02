"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { Events, type DiscordSDK } from "@discord/embedded-app-sdk";
import { isTypingTarget } from "@/lib/typing-target";
import { COMPACT_VIEWPORT_QUERY, fallbackAllowsCompact, isActivityTablePath, isCompactLayout, selectPipTiles } from "@/lib/activity/layout-mode";

const PIP_ATTR = "data-activity-pip";
/** Set on every ancestor of a shown tile (the CSS removes what would make it a containing block or clip it). */
const ANC_ATTR = "data-pip-anc";
/** A tile the popout shows. Every other tile stays mounted and hidden. */
const SHOW_ATTR = "data-pip-show";
/** The one shown tile that fills the whole frame (see selectPipTiles). */
const MAIN_ATTR = "data-pip-main";
/** A shown tile's place in the grid, in seat order from 0. */
const SLOT_ATTR = "data-pip-slot";
/** On <html>: how many tiles are shown. The grid comes from this, not from the table's own layout attributes. */
const COUNT_ATTR = "data-pip-count";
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
  const [frameWidth, setFrameWidth] = useState(0);
  const reportedPip = useRef(false);

  useEffect(() => {
    const listener = (event: { layout_mode: number }) => setMode(event.layout_mode);
    // An older client that refuses the event keeps the viewport fallback.
    sdk.subscribe(Events.ACTIVITY_LAYOUT_MODE_UPDATE, listener).catch(() => undefined);
    return () => { sdk.unsubscribe(Events.ACTIVITY_LAYOUT_MODE_UPDATE, listener).catch(() => undefined); };
  }, [sdk]);

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const query = window.matchMedia(COMPACT_VIEWPORT_QUERY);
    const touch = window.matchMedia("(pointer: coarse)");
    // Only a focused text field on a touch screen can mean an open on-screen keyboard.
    const update = () => {
      const typing = touch.matches && document.hasFocus() && isTypingTarget(document.activeElement);
      setSmall(fallbackAllowsCompact({ matches: query.matches, typing, touch: touch.matches, innerWidth: window.innerWidth, screenWidth: window.screen.width }));
      setFrameWidth(window.innerWidth);
    };
    // Focus moving from one field to the next gives focusout then focusin: wait for the new focus before deciding.
    const left = (event: FocusEvent) => { if (!isTypingTarget(event.relatedTarget)) update(); };
    update();
    query.addEventListener("change", update); window.addEventListener("resize", update);
    window.addEventListener("focus", update); window.addEventListener("blur", update);
    document.addEventListener("focusin", update); document.addEventListener("focusout", left);
    return () => {
      query.removeEventListener("change", update); window.removeEventListener("resize", update);
      window.removeEventListener("focus", update); window.removeEventListener("blur", update);
      document.removeEventListener("focusin", update); document.removeEventListener("focusout", left);
    };
  }, []);

  const compact = isActivityTablePath(path) && isCompactLayout(mode, small, frameWidth);
  useEffect(() => {
    if (!compact || reportedPip.current) return;
    reportedPip.current = true;
    void fetch("/api/remote/telemetry", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ feature: "pip_mode" }) }).catch(() => undefined);
  }, [compact]);
  useEffect(() => {
    if (!compact) return;
    const root = document.documentElement;
    root.setAttribute(PIP_ATTR, "");
    // Table hotkeys (Space, T, G, ...) do nothing while only the cameras show. Key-up still passes, so a held key
    // (push-to-talk V) is released.
    const block = (event: KeyboardEvent) => event.stopImmediatePropagation();
    window.addEventListener("keydown", block, true);
    // Mark the shown tiles and their ancestors from JS (no CSS :has()), again when the page changes.
    let frame = 0;
    const mark = () => {
      frame = 0;
      const tiles = Array.from(document.querySelectorAll<HTMLElement>("[data-pip-cam]"),
        node => ({ node, cam: node.dataset.pipCam ?? "", own: node.dataset.pipOwn === "true" }));
      const { shown, main } = selectPipTiles(tiles);
      const slots = new Map<Element, string>(shown.map((tile, slot) => [tile.node, String(slot)]));
      const ancestors = new Set<Element>();
      for (const { node: tile } of shown) for (let node = tile.parentElement; node; node = node.parentElement) ancestors.add(node);
      for (const node of document.querySelectorAll(`[${ANC_ATTR}]`)) if (!ancestors.has(node)) node.removeAttribute(ANC_ATTR);
      for (const node of ancestors) if (!node.hasAttribute(ANC_ATTR)) node.setAttribute(ANC_ATTR, "");
      for (const node of document.querySelectorAll(`[${SHOW_ATTR}]`)) if (!slots.has(node)) { node.removeAttribute(SHOW_ATTR); node.removeAttribute(SLOT_ATTR); }
      for (const [node, slot] of slots) { node.setAttribute(SHOW_ATTR, ""); node.setAttribute(SLOT_ATTR, slot); }
      for (const node of document.querySelectorAll(`[${MAIN_ATTR}]`)) if (node !== main?.node) node.removeAttribute(MAIN_ATTR);
      main?.node.setAttribute(MAIN_ATTR, "");
      root.setAttribute(COUNT_ATTR, String(shown.length));
      if (shown.length) root.removeAttribute(EMPTY_ATTR); else root.setAttribute(EMPTY_ATTR, "");
    };
    mark();
    const observer = new MutationObserver(() => { if (!frame) frame = requestAnimationFrame(mark); });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-pip-cam", "data-pip-own"] });
    return () => {
      observer.disconnect(); cancelAnimationFrame(frame);
      window.removeEventListener("keydown", block, true);
      for (const attr of [ANC_ATTR, SHOW_ATTR, SLOT_ATTR, MAIN_ATTR]) for (const node of document.querySelectorAll(`[${attr}]`)) node.removeAttribute(attr);
      root.removeAttribute(COUNT_ATTR); root.removeAttribute(EMPTY_ATTR); root.removeAttribute(PIP_ATTR);
    };
  }, [compact]);
  return null;
}
