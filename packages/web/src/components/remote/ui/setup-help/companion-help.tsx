"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { browserFamily, isHardProblem, resolveSetup, stuckAfterMs, tipText, type CamState, type TipId, type TipReply } from "@/lib/remote/setup-help";
import { workerInterval } from "@/lib/remote/keep-alive";
import s from "../../desktop-camera/desktop-camera.module.css";
import c from "./setup-help.module.css";
import { useTipFocus } from "./use-tip-focus";

type Help = { asked: boolean; others: boolean; tip: { ref: number; id: TipId; from: string; at: number } | null };
const NONE: Help = { asked: false, others: false, tip: null };

/**
 * The webcam page's side of the setup help. It tells the table where this player is (one closed-list value and the
 * browser family) when that changes, and every 3 s while no picture is being sent, so the answer brings the tip to the
 * page the player is looking at. Its camera link or device token is its only proof.
 */
export function CompanionHelp({ slug, cam, token }: { slug: string; /** Null: nothing to report. */ cam: CamState | null; token: () => string }) {
  const [help, setHelp] = useState<Help>(NONE);
  const [browser] = useState(() => typeof navigator === "undefined" ? "other" as const : browserFamily(navigator.userAgent));
  const latest = useRef({ slug, cam, token }); latest.current = { slug, cam, token };
  const report = useCallback(async (extra: { ask?: boolean; reply?: TipReply; of?: number; cam?: CamState } = {}) => {
    const { slug, cam, token } = latest.current;
    const proof = token(), state = extra.cam ?? cam;
    if (!proof || !state) return;
    try {
      const response = await fetch(`/api/remote/${encodeURIComponent(slug)}/phone/connect`, { method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", keepalive: state === "closed",
        body: JSON.stringify({ report: proof, browser, ...extra, cam: state }) });
      if (response.ok) setHelp(await response.json() as Help);
    } catch { /* The next report carries the state. */ }
  }, [browser]);

  useEffect(() => {
    if (!cam) { setHelp(NONE); return; }
    void report();
    return cam === "sending" ? undefined : workerInterval(() => void report(), 3000);
  }, [cam, slug, report]);
  useEffect(() => {
    // A page that had nothing to report (waiting, stopped, another window) does not report that it closes.
    const closed = () => { if (latest.current.cam) void report({ cam: "closed" }); };
    window.addEventListener("pagehide", closed);
    return () => window.removeEventListener("pagehide", closed);
  }, [report]);

  const now = cam ? resolveSetup({ step: "open", problem: null }, cam) : null;
  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    setStuck(false);
    if (!cam || cam === "sending") return;
    const problem = resolveSetup({ step: "open", problem: null }, cam);
    // A problem is offered at once here: the player is on this page and reads it now.
    const timer = window.setTimeout(() => setStuck(true), isHardProblem(problem.problem) ? 0 : stuckAfterMs(problem));
    return () => window.clearTimeout(timer);
  }, [cam]);

  const offer = !!now && help.others && (help.asked || stuck);
  const tip = now && help.tip;
  const keys = useRef({ offer, tip, asked: help.asked }); keys.current = { offer, tip, asked: help.asked };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target;
      if (event.ctrlKey || event.metaKey || event.altKey || event.repeat || (target instanceof HTMLElement && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || !!target.closest("[role=listbox]")))) return;
      const at = keys.current, key = event.key.toLowerCase();
      if (key === "h" && at.offer) { event.preventDefault(); void report({ ask: !at.asked }); }
      else if ((key === "1" || key === "2") && at.tip) { event.preventDefault(); void report({ reply: key === "1" ? "fixed" : "stuck", of: at.tip.ref }); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [report]);

  const box = useTipFocus(tip ? tip.ref : null, () => document.querySelector<HTMLElement>('[data-testid="companion-ask"]'));
  if (!tip && !offer) return null;
  return <div className={c.companion} data-testid="companion-help">
    {tip ? <div className={c.companionBox} ref={box} tabIndex={-1} role="group" aria-label={`Tip from ${tip.from}`}>
      <p className={c.companionTip} role="status" data-testid="companion-tip"><b>Tip from {tip.from}</b>{tipText(tip.id, browser)}</p>
      <div key={tip.ref} className={c.companionRow}>
        <button type="button" className={s.secondary} onClick={() => void report({ reply: "fixed", of: tip.ref })} data-testid="companion-tip-fixed">Fixed <kbd>1</kbd></button>
        <button type="button" className={s.secondary} onClick={() => void report({ reply: "stuck", of: tip.ref })} data-testid="companion-tip-stuck">Still stuck <kbd>2</kbd></button>
      </div>
    </div> : null}
    {offer ? <>
      {help.asked && !tip ? <p className={c.companionNote} role="status">Your table can see where you are. Talk to them in Discord voice.</p> : null}
      <button type="button" className={s.secondary} aria-pressed={help.asked} onClick={() => void report({ ask: !help.asked })} data-testid="companion-ask">
        {help.asked ? "Cancel help" : "Ask your table for help"} <kbd>H</kbd></button>
    </> : null}
  </div>;
}
