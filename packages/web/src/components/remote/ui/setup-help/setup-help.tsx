"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import useSWR from "swr";
import type { RemoteRoom } from "@yugidraft/shared/remote";
import { lobbySetup, resolveSetup, stuckAfterMs, type LobbyInput, type SetupNow, type SetupView, type TipId, type TipReply } from "@/lib/remote/setup-help";
import type { LobbySetup } from "../lobby-checklist";
import { companionCameraMode } from "../companion-camera";
import { useVideoHub } from "../video-hub";
import c from "./setup-help.module.css";

/**
 * DuelCam first-time setup help in the Activity lobby. This provider works out my own step from real state, sends it to
 * the table, and reads everybody's steps from the lobby's phone-roster poll, so it adds no poll of its own.
 * Mount points: `<SetupHelpProvider>` around the lobby, `<SetupCoach />` above the camera, `<SeatSetupHelp />` on each seat.
 */
export type SetupAction = { ask: boolean } | { tip: TipId; to: number } | { reply: TipReply; of: number } | { mute: number | null };
export type SetupHelp = {
  room: RemoteRoom;
  /** Null until the camera step has reported, or when this person is not a seated player. */
  mine: { now: SetupNow; view: SetupView | undefined; ready: boolean; manual: boolean; live: boolean; stuck: boolean } | null;
  views: SetupView[];
  /** Another person sits here, so there is somebody to ask. */
  others: boolean;
  /** This player finished the setup before (on this device): show the small version. */
  returning: boolean;
  skip(step: "aim" | "deck"): void;
  /** Resolves to a plain error message, or "" when the table took it. */
  send(action: SetupAction): Promise<string>;
  /** The seat whose helper panel is open. */
  helping: number | null;
  setHelping(seat: number | null): void;
};

const Context = createContext<SetupHelp | null>(null);
export const useSetupHelp = () => useContext(Context);

const HEARTBEAT_MS = 45_000;
const doneKey = (userId: number) => `dd-setup-help:v1:${userId}`;
const skipKey = (slug: string, step: string) => `dd-setup-skip:${slug}:${step}`;
const stored = (storage: () => Storage, name: string) => { try { return storage().getItem(name) === "1"; } catch { return false; } };
const store = (storage: () => Storage, name: string) => { try { storage().setItem(name, "1"); } catch { /* not remembered */ } };
/** True when the key press belongs to a form field or an open dialog, not to a hotkey. */
const busyTarget = (target: EventTarget | null) => (target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || !!target.closest("[role=listbox]")))
  || !!document.querySelector('[role="alertdialog"],[role="dialog"]');

export function SetupHelpProvider({ room, setup, children }: { room: RemoteRoom; /** What the camera step reported; null before that. */ setup: LobbySetup | null; children: ReactNode }) {
  const hub = useVideoHub();
  const slug = room.slug, mySeat = room.mySeat;
  const me = room.seats.find(seat => seat.seat === mySeat);
  const ready = !!me?.ready;
  const enabled = !room.solo && room.status === "lobby" && !!me;
  const roster = useSWR<{ help?: SetupView[]; modes?: { seat: number; mode: string }[] }>(`remote-phones:${slug}`);
  const views = useMemo(() => roster.data?.help ?? [], [roster.data]);
  const [companion] = useState(companionCameraMode);

  // Steps the player passed on purpose, for this table.
  const [skips, setSkips] = useState({ aim: false, deck: false });
  useEffect(() => { setSkips({ aim: stored(() => sessionStorage, skipKey(slug, "aim")), deck: stored(() => sessionStorage, skipKey(slug, "deck")) }); }, [slug]);
  const skip = useCallback((step: "aim" | "deck") => { store(() => sessionStorage, skipKey(slug, step)); setSkips(old => ({ ...old, [step]: true })); }, [slug]);

  // The webcam link of my seat. An unused link runs out after 2 minutes and then leaves the roster.
  const pair = hub.phones.find(item => item.seat === mySeat && item.kind === "desktop");
  const lastExpiry = useRef(0);
  if (pair) lastExpiry.current = pair.paired ? 0 : pair.expiresAt ?? 0;
  const [, setTick] = useState(0);
  const waitingUntil = pair && !pair.paired ? pair.expiresAt ?? 0 : 0;
  useEffect(() => {
    if (!waitingUntil) return;
    const timer = window.setTimeout(() => setTick(value => value + 1), Math.max(0, waitingUntil - Date.now()) + 250);
    return () => window.clearTimeout(timer);
  }, [waitingUntil]);
  const expired = !!lastExpiry.current && lastExpiry.current <= Date.now();

  const manual = setup?.kind === "manual" || (mySeat >= 0 && hub.manual(mySeat));
  const live = !!setup?.camera && !manual;
  const label = mySeat >= 0 ? hub.health(mySeat).label : "";
  const input: LobbyInput = {
    manual, companion, live,
    health: label === "Frozen" || label === "Lost" ? "frozen" : label === "Weak" || label === "Reconnecting" ? "slow" : "ok",
    pair: pair?.paired ? "paired" : expired ? "expired" : pair ? "waiting" : "none",
    stopped: !!roster.data?.modes?.some(item => item.seat === mySeat && item.mode === "off"),
    aimed: !!setup?.cardCheck || skips.aim,
    deckDone: !!me?.deck || skips.deck,
  };
  const facts = lobbySetup(input);
  const view = views.find(item => item.seat === mySeat);
  const now = manual ? facts : resolveSetup(facts, view?.cam);
  // Not before the camera step and the saved camera choice have loaded, so no wrong first step is shown or sent.
  const known = enabled && setup !== null && hub.rosterReady;

  const mutate = roster.mutate;
  const send = useCallback(async (action: SetupAction | { at: string; problem: string | null }) => {
    try {
      const response = await fetch(`/api/remote/${slug}/setup`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(action) });
      if (!response.ok) return (await response.json().catch(() => ({}))).error ?? "Could not reach the table. Try again.";
      if (!("at" in action)) await mutate();
      return "";
    } catch { return "Could not reach the table. Try again."; }
  }, [slug, mutate]);

  // My own step goes out when it changes, and again every 45 s so the table knows I am still here.
  useEffect(() => {
    if (!known || ready) return;
    const post = () => { void send({ at: facts.step, problem: facts.problem }); };
    post();
    const timer = window.setInterval(post, HEARTBEAT_MS);
    return () => window.clearInterval(timer);
  }, [known, ready, facts.step, facts.problem, send]);

  // "Finished once": Ready with a picture (or with No camera on purpose).
  const userId = me?.userId ?? null;
  const [returning, setReturning] = useState(false);
  useEffect(() => { if (userId !== null) setReturning(stored(() => localStorage, doneKey(userId))); }, [userId]);
  useEffect(() => { if (userId !== null && ready && (live || manual)) store(() => localStorage, doneKey(userId)); }, [userId, ready, live, manual]);

  // Stuck: the same step and problem for a while.
  const name = `${now.step}:${now.problem ?? ""}`;
  const [stuckOn, setStuckOn] = useState("");
  useEffect(() => {
    setStuckOn("");
    const after = stuckAfterMs(now);
    if (!known || ready || !Number.isFinite(after)) return;
    const timer = window.setTimeout(() => setStuckOn(name), after);
    return () => window.clearTimeout(timer);
    // `name` covers the step and problem.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, known, ready]);

  const others = room.seats.some(seat => seat.seat !== mySeat && !seat.bot && seat.userId !== null);
  const [helping, setHelping] = useState<number | null>(null);

  // Hotkeys: H asks for help (or cancels it), N is the next or skip button, 1 and 2 answer a tip.
  const keys = useRef({ view, now, known, ready, others, send, skip });
  keys.current = { view, now, known, ready, others, send, skip };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.repeat || busyTarget(event.target)) return;
      const at = keys.current; if (!at.known || at.ready) return;
      const key = event.key.toLowerCase();
      if (key === "h" && at.others) { event.preventDefault(); void at.send({ ask: !at.view?.asked }); }
      else if (key === "n" && (at.now.step === "aim" || at.now.step === "deck")) { event.preventDefault(); at.skip(at.now.step); }
      else if ((key === "1" || key === "2") && at.view?.tip && !at.view.tip.reply) { event.preventDefault(); void at.send({ reply: key === "1" ? "fixed" : "stuck", of: at.view.tip.ref }); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const value: SetupHelp = {
    room, views: enabled ? views : [], others, returning, skip, send, helping, setHelping,
    mine: known ? { now, view, ready, manual, live, stuck: stuckOn === name } : null,
  };
  // The real button of the present step gets a ring (see the CSS): it is the one clear next action.
  return <Context.Provider value={value}>
    <div className={c.host} data-setup-next={known && !ready && (now.step === "open" || now.step === "ready") ? now.step : undefined}>{children}</div>
  </Context.Provider>;
}

/** Re-renders every few seconds while `active`, for "how long" texts. */
export function useClock(active: boolean, every = 5000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), every);
    return () => window.clearInterval(timer);
  }, [active, every]);
  return now;
}
/** "40 s", "2 min"; nothing for the first half minute. */
export const sinceText = (since: number, now: number) => {
  const seconds = Math.floor((now - since) / 1000);
  return seconds < 30 ? "" : seconds < 60 ? `${seconds - (seconds % 10)} s` : `${Math.floor(seconds / 60)} min`;
};
