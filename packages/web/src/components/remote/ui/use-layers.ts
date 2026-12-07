"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/** Drawers, popovers and the tray. One is open at a time. */
export type LayerId = "log" | "insp" | "health" | "hist" | "tray" | "card" | "flag" | "effect" | "pile" | "surrender" | "deck" | "token" | "control" | "zone";

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';
const FIRST = 'li[role=option],input[type=text]';

/** A sticky layer (the table drawer) does not trap Tab or close on an outside press when the page is wide enough to push the table. */
const pushed = (root: HTMLElement | null) => !!root && root.dataset.sticky === "true" && window.matchMedia("(min-width: 1100px)").matches;

/** True while the open layer is a sticky drawer that pushes the table. It does not block the table keys. */
export const isPushedLayer = (id: LayerId | null) => !!id && pushed(document.querySelector<HTMLElement>(`[data-layer="${id}"]`));

/**
 * Focus goes into the layer when it opens, Tab stays inside, Esc closes, a press outside closes
 * (a press on a camera feed keeps a card popup open, because that click starts the next read), and focus returns to whatever opened it.
 * `keepEscape` says a pick or a prompt on the table owns Escape while a pushed drawer is open.
 * `dismissCardOnFeed` (Activity): a press on a camera feed also closes a card popup, so the player can click away anywhere.
 */
export function useLayers(keepEscape?: () => boolean, options?: { dismissCardOnFeed?: boolean }) {
  const dismissCardOnFeed = !!options?.dismissCardOnFeed;
  const [layer, setLayer] = useState<LayerId | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const layerRef = useRef<LayerId | null>(null); layerRef.current = layer;

  const open = useCallback((id: LayerId, from?: HTMLElement | null) => {
    const active = document.activeElement as HTMLElement | null;
    // Keep the first opener when one layer replaces another, so focus returns to the real origin.
    if (!layerRef.current || from) opener.current = from ?? (active && active !== document.body ? active : null);
    setLayer(id);
  }, []);
  const close = useCallback((id?: LayerId) => {
    if (id && layerRef.current !== id) return;
    const inside = document.activeElement?.closest("[data-layer]");
    setLayer(null);
    const target = opener.current; opener.current = null;
    if (target && (inside || document.activeElement === document.body)) requestAnimationFrame(() => { if (target.isConnected) target.focus({ preventScroll: true }); });
  }, []);
  const toggle = useCallback((id: LayerId, from?: HTMLElement | null) => { if (layerRef.current === id) close(id); else open(id, from); }, [open, close]);

  useEffect(() => {
    if (!layer) return;
    const frame = requestAnimationFrame(() => {
      const root = document.querySelector<HTMLElement>(`[data-layer="${layer}"]`); if (!root) return;
      // A layer that opens by itself (a finished card read) does not take the keyboard from a field the person is typing in.
      const active = document.activeElement;
      if (active?.matches('input,textarea,select,[contenteditable="true"]') && !active.closest("[data-layer]")) return;
      const target = root.querySelector<HTMLElement>("[data-autofocus]:not(:disabled)")
        ?? root.querySelector<HTMLElement>(FIRST)
        ?? root.querySelector<HTMLElement>(FOCUSABLE)
        ?? root;
      target.focus({ preventScroll: true });
    });
    function key(event: KeyboardEvent) {
      const root = document.querySelector<HTMLElement>(`[data-layer="${layerRef.current}"]`); if (!root) return;
      // A pushed drawer leaves Escape to a pick or a prompt that is active on the table.
      if (event.key === "Escape" && pushed(root) && keepEscape?.()) return;
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); if (root.dataset.modal !== "true") close(); return; }
      if (event.key !== "Tab") return;
      if (pushed(root)) return;
      const items = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(el => el.offsetParent !== null || el === document.activeElement);
      if (!items.length) { event.preventDefault(); return; }
      const first = items[0]; const last = items[items.length - 1]; const active = document.activeElement as HTMLElement | null;
      if (!root.contains(active)) { event.preventDefault(); first.focus(); }
      else if (event.shiftKey && active === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
    }
    function down(event: PointerEvent) {
      const target = event.target as HTMLElement | null; if (!target) return;
      const id = layerRef.current;
      // A press on a camera feed starts a new read, which replaces the popup. Anywhere else outside closes it.
      if ((id === "tray" || (id === "card" && !dismissCardOnFeed)) && target.closest("[data-remote-seat]")) return;
      // A drawer that pushes the table stays open while the player works on the table.
      if (id && pushed(document.querySelector<HTMLElement>(`[data-layer="${id}"]`))) return;
      // A modal layer closes only through its own button.
      if (document.querySelector(`[data-layer="${id}"][data-modal="true"]`)) return;
      const dismissCard = id === "card" && dismissCardOnFeed && !!target.closest("[data-remote-seat]");
      if (target.closest(`[data-layer="${id}"]`) || (!dismissCard && opener.current && opener.current.contains(target)) || target.closest("[data-layer-opener]")) return;
      setLayer(null); opener.current = null;
    }
    document.addEventListener("keydown", key, true); document.addEventListener("pointerdown", down, true);
    return () => { cancelAnimationFrame(frame); document.removeEventListener("keydown", key, true); document.removeEventListener("pointerdown", down, true); };
  }, [layer, close, dismissCardOnFeed]);

  return { layer, open, close, toggle };
}
