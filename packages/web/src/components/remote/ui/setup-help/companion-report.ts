"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { browserFamily, inOrder, type CamState } from "@/lib/remote/setup-help";
import { workerInterval } from "@/lib/remote/keep-alive";

/**
 * The webcam page's side of the setup status. It tells the table where this player is (one closed-list value and the
 * browser family) when that changes, and again every 10 s, or every 20 s while it sends video, so live video always
 * takes over from an old fault. `tab` is a random number for this page load: the server uses it to tell a reloaded page
 * from the one before it. Its camera link or device token is its only proof. It shows nothing on the page.
 */
export function useCompanionReport(slug: string, /** Null: nothing to report. */ cam: CamState | null, token: () => string) {
  const [browser] = useState(() => typeof navigator === "undefined" ? "other" as const : browserFamily(navigator.userAgent));
  const [tab] = useState(() => Math.floor(Math.random() * 1e15) + 1);
  const latest = useRef({ slug, cam, token }); latest.current = { slug, cam, token };
  const [queue] = useState(inOrder);
  const report = useCallback((closing?: boolean) => {
    const send = (signal?: AbortSignal) => {
      const { slug, cam, token } = latest.current;
      // A page that had nothing to report (waiting, stopped, another window) does not report that it closes.
      const proof = cam ? token() : "";
      if (!proof) return undefined;
      return fetch(`/api/remote/${encodeURIComponent(slug)}/phone/connect`, { method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", keepalive: closing, signal,
        body: JSON.stringify({ report: proof, browser, tab, cam: closing ? "closed" : cam }) });
    };
    // A closing page cannot wait for its turn.
    if (closing) void send()?.catch(() => undefined); else queue(send);
  }, [browser, tab, queue]);

  useEffect(() => {
    if (!cam) return;
    report();
    return workerInterval(() => report(), cam === "sending" ? 20_000 : 10_000);
  }, [cam, slug, report]);
  useEffect(() => {
    const closed = () => report(true);
    window.addEventListener("pagehide", closed);
    return () => window.removeEventListener("pagehide", closed);
  }, [report]);
}
