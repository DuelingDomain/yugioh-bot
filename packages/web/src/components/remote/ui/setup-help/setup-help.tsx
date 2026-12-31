"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import useSWR from "swr";
import type { RemoteRoom } from "@yugidraft/shared/remote";
import { cameraFailed, inOrder, isHardProblem, lobbySetup, resolveSetup, type CamState, type LobbyInput, type SetupNow, type SetupView } from "@/lib/remote/setup-help";
import { workerInterval } from "@/lib/remote/keep-alive";
import { rosterAge } from "../roster-age";
import type { LobbySetup } from "../lobby-checklist";
import { companionCameraMode } from "../companion-camera";
import { useVideoHub } from "../video-hub";
import c from "./setup-help.module.css";

/**
 * DuelCam first-time setup status in the lobby. This provider works out my own step from real state, sends it to the
 * table, and reads everybody's steps from the lobby's phone-roster poll, so it adds no poll of its own.
 * Mount points: `<SetupHelpProvider>` around the lobby, `<SeatSetupStatus />` on each other seat, and in the Activity
 * `<SetupCoach />` above the camera.
 */
export type SetupHelp = {
  room: RemoteRoom;
  /** Null until the camera step has reported, or when this person is not a seated player. */
  mine: { now: SetupNow; view: SetupView | undefined; ready: boolean; manual: boolean; live: boolean; /** The camera is in this page, not on a webcam page. */ local: boolean } | null;
  views: SetupView[];
  /** This player finished the setup before (on this device): show the small version. */
  returning: boolean;
  skip(step: "aim" | "deck"): void;
};

const Context = createContext<SetupHelp | null>(null);
export const useSetupHelp = () => useContext(Context);

const HEARTBEAT_MS = 45_000;
/** What the roster said about the webcam page counts this long after it was read. */
const CAM_REPORT_MAX_AGE_MS = 10_000;
const doneKey = (userId: number) => `dd-setup-help:v1:${userId}`;
const skipKey = (slug: string, step: string) => `dd-setup-skip:${slug}:${step}`;
const stored = (storage: () => Storage, name: string) => { try { return storage().getItem(name) === "1"; } catch { return false; } };
const store = (storage: () => Storage, name: string) => { try { storage().setItem(name, "1"); } catch { /* not remembered */ } };
/** True when the key press belongs to a form field or an open dialog, not to a hotkey. */
const busyTarget = (target: EventTarget | null) => (target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || !!target.closest("[role=listbox]")))
  || !!document.querySelector('[role="alertdialog"],[role="dialog"]');

export function SetupHelpProvider({ room, setup, coached = false, onCameraFault, children }: {
  room: RemoteRoom; /** What the camera step reported; null before that. */ setup: LobbySetup | null;
  /** The lobby shows my own steps with `<SetupCoach />` (the Activity). The website keeps its checklist. */ coached?: boolean;
  /** My status says the camera cannot be used. The lobby then reports no camera, so the gate and the status agree. */ onCameraFault?: (fault: boolean) => void;
  children: ReactNode;
}) {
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
  const byPhone = setup?.kind === "phone";
  const phonePaired = hub.phones.some(item => item.seat === mySeat && item.kind !== "desktop" && item.paired);
  const live = !!setup?.camera && !manual;
  const label = mySeat >= 0 ? hub.health(mySeat).label : "";
  const input: LobbyInput = {
    manual, companion: companion || byPhone, local: setup?.local, live,
    health: label === "Frozen" || label === "Lost" ? "frozen" : label === "Weak" || label === "Reconnecting" ? "slow" : "ok",
    pair: byPhone ? (phonePaired ? "paired" : "none") : pair?.paired ? "paired" : expired ? "expired" : pair ? "waiting" : "none",
    stopped: !!roster.data?.modes?.some(item => item.seat === mySeat && item.mode === "off"),
    aimed: !!setup?.cardCheck || skips.aim,
    deckDone: !!me?.deck || skips.deck,
  };
  const facts = lobbySetup(input);
  const view = views.find(item => item.seat === mySeat);
  // The webcam page's report is a cached read. It does not count when it is old, and a fault does not count against a
  // picture that arrived after it: otherwise a fixed camera stays "blocked" here and the camera gate is told so.
  const failed = cameraFailed(view?.cam) ? view!.cam : null;
  const order = useRef({ last: 0, picture: 0, fault: 0, cam: null as CamState | null });
  const seen = order.current;
  if (!live || input.health === "frozen") seen.picture = 0;
  else if (!seen.picture) seen.picture = ++seen.last;
  if (seen.cam !== failed) { seen.cam = failed; seen.fault = failed ? ++seen.last : 0; }
  const outdated = rosterAge(slug) > CAM_REPORT_MAX_AGE_MS || (!!failed && seen.picture > seen.fault);
  // A hidden page renders only when something changes, so a kept fault gets its own clock to grow old by.
  const [, setAged] = useState(0);
  useEffect(() => { if (failed) return workerInterval(() => setAged(value => value + 1), 2000); }, [failed]);
  const now = manual ? facts : resolveSetup(facts, outdated ? null : view?.cam);
  // Not before the camera step and the saved camera choice have loaded, so no wrong first step is shown or sent.
  const known = enabled && setup !== null && hub.rosterReady;

  const fault = known && !manual && isHardProblem(now.problem);
  useEffect(() => { onCameraFault?.(fault); }, [fault, onCameraFault]);

  // My own step goes out when it changes, and again every 45 s so the table knows I am still here.
  const [queue] = useState(inOrder);
  const latest = useRef(facts); latest.current = facts;
  useEffect(() => {
    if (!known || ready) return;
    const post = () => queue(signal => fetch(`/api/remote/${slug}/setup`, { method: "POST", headers: { "content-type": "application/json" }, signal,
      body: JSON.stringify({ at: latest.current.step, problem: latest.current.problem }) }));
    post();
    const timer = window.setInterval(post, HEARTBEAT_MS);
    return () => window.clearInterval(timer);
  }, [slug, known, ready, facts.step, facts.problem, queue]);

  // "Finished once": Ready with a picture (or with No camera on purpose).
  const userId = me?.userId ?? null;
  const [returning, setReturning] = useState(false);
  useEffect(() => { if (userId !== null) setReturning(stored(() => localStorage, doneKey(userId))); }, [userId]);
  useEffect(() => { if (userId !== null && ready && (live || manual)) store(() => localStorage, doneKey(userId)); }, [userId, ready, live, manual]);

  // Hotkey of the coach: N is the next or skip button.
  const keys = useRef({ now, active: false, skip });
  keys.current = { now, active: coached && known && !ready, skip };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const at = keys.current;
      if (!at.active || event.key.toLowerCase() !== "n" || event.ctrlKey || event.metaKey || event.altKey || event.repeat || busyTarget(event.target)) return;
      if (at.now.step === "aim" || at.now.step === "deck") { event.preventDefault(); at.skip(at.now.step); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const value: SetupHelp = { room, views: enabled ? views : [], returning, skip, mine: known ? { now, view, ready, manual, live, local: !!setup?.local } : null };
  // The real button of the present step gets a ring (see the CSS): it is the one clear next action.
  return <Context.Provider value={value}>
    <div className={c.host} data-setup-next={coached && known && !ready && (now.step === "open" || now.step === "ready") ? now.step : undefined}>{children}</div>
  </Context.Provider>;
}
