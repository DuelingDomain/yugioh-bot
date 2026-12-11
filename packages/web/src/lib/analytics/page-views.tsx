"use client";

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import type { CaptureResult } from "posthog-js";

function pageRoute(pathname: string): string | null {
  if (["/access", "/dashboard", "/drafts", "/tournaments", "/tournaments/new", "/cubes", "/discord", "/remote"].includes(pathname)) return pathname;
  if (/^\/sign-up(?:\/.*)?$/.test(pathname)) return "/sign-up";
  if (/^\/draft\/[^/]+$/.test(pathname)) return "/draft/[slug]";
  if (/^\/duels\/(?!new$|dev-presets$)[^/]+$/.test(pathname)) return "/duels/[slug]";
  if (/^\/discord\/remote\/[^/]+$/.test(pathname)) return "/discord/remote/[slug]";
  if (/^\/remote\/[^/]+$/.test(pathname)) return "/remote/[slug]";
  if (/^\/tournament\/[^/]+(?:\/standings)?$/.test(pathname)) return pathname.endsWith("/standings") ? "/tournament/[slug]/standings" : "/tournament/[slug]";
  if (/^\/cubes\/[^/]+$/.test(pathname)) return "/cubes/[id]";
  return null;
}

function pageViewOnly(event: CaptureResult): CaptureResult | null {
  const route = pageRoute(window.location.pathname);
  if (event.event !== "$pageview" || !route) return null;
  // Rebuild properties so SDK defaults cannot add titles, referrers or URL text.
  return {
    event: event.event,
    uuid: event.uuid,
    timestamp: event.timestamp,
    properties: {
      token: event.properties.token,
      distinct_id: event.properties.distinct_id,
      $cookieless_mode: event.properties.$cookieless_mode,
      $raw_user_agent: event.properties.$raw_user_agent,
      $lib: event.properties.$lib,
      $lib_version: event.properties.$lib_version,
      $process_person_profile: false,
      $current_url: window.location.origin + route,
      $host: window.location.host,
      $pathname: route,
    },
  };
}

export function PageViews() {
  // Page-view tracking and its navigation subscription only run in the browser.
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);
  return mounted ? <PageViewTracker /> : null;
}

function PageViewTracker() {
  const pathname = usePathname();
  useEffect(() => {
    const key = process.env.NEXT_PUBLIC_POSTHOG_KEY?.trim();
    if (!key || !pageRoute(pathname)) return;
    void import("posthog-js").then(({ default: posthog }) => {
      if (posthog.__loaded || !pageRoute(window.location.pathname)) return;
      posthog.init(key, {
        api_host: "/ingest",
        cookieless_mode: "always",
        capture_pageview: "history_change",
        autocapture: false,
        disable_session_recording: true,
        capture_pageleave: false,
        person_profiles: "never",
        advanced_disable_flags: true,
        disable_external_dependency_loading: true,
        save_referrer: false,
        save_campaign_params: false,
        before_send: pageViewOnly,
      });
    }).catch(() => {});
  }, [pathname]);
  return null;
}
