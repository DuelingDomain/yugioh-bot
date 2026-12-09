"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { Events, type DiscordSDK } from "@discord/embedded-app-sdk";
import { COMPACT_VIEWPORT_QUERY, isActivityTablePath, isCompactLayout } from "@/lib/activity/layout-mode";

const PIP_ATTR = "data-activity-pip";

/**
 * Sets `html[data-activity-pip]` while Discord shows the table page in its small popout (see layout-mode.ts). Only an
 * attribute changes: no component re-mounts, so the videos keep playing and nothing reconnects. The shell mounts this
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
    const update = () => setSmall(query.matches);
    update(); query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);

  const compact = isActivityTablePath(path) && isCompactLayout(mode, small);
  useEffect(() => {
    const root = document.documentElement;
    if (compact) root.setAttribute(PIP_ATTR, ""); else root.removeAttribute(PIP_ATTR);
    return () => root.removeAttribute(PIP_ATTR);
  }, [compact]);
  return null;
}
