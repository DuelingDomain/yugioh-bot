"use client";
import { useEffect, useState, type ReactNode } from "react";
import { DesktopCameraPage } from "./desktop-camera-page";
import { rememberCameraTheme } from "@/lib/remote/duelcam-theme";
import "@/components/remote/ui/duelcam-themes.css";

/**
 * `/duels/remote/<slug>/cam` serves two pages. `#…&mode=desktop` (the DuelCam webcam companion link; the fragment never
 * reaches a server) or a desktop session of this tab opens the companion; everything else is the phone page, unchanged.
 */
export function CamSwitch({ slug, phone }: { slug: string; phone: ReactNode }) {
  const [mode, setMode] = useState<"phone" | "desktop" | null>(null);
  useEffect(() => {
    rememberCameraTheme();
    const hash = new URLSearchParams(location.hash.slice(1));
    let desktop = hash.get("mode") === "desktop";
    // A phone link (#pair=, or the older ?pair=) always opens the phone page, also in a tab that showed the desktop page before.
    const phoneLink = hash.has("pair") || new URLSearchParams(location.search).has("pair");
    try { if (!phoneLink) desktop ||= sessionStorage.getItem(`dd-cam-mode:${slug}`) === "desktop"; } catch { /* no storage: the link decides */ }
    setMode(desktop ? "desktop" : "phone");
  }, [slug]);
  if (mode === null) return null;
  return mode === "desktop" ? <DesktopCameraPage slug={slug} /> : <>{phone}</>;
}
