"use client";

import { useEffect, useState } from "react";
import useSWR from "swr";
import { Check, ChevronDown, ChevronUp } from "lucide-react";
import type { RemoteRoom } from "@yugidraft/shared/remote";
import type { LocalCamera } from "@/lib/remote/setup-help";
import { LOBBY_STEPS } from "@/lib/remote/setup-steps";
import { cx, SheetButton } from "@/components/duel/sheet-ui";
import c from "./lobby-checklist.module.css";

/** What the camera step knows about this player's camera. The lobby keeps it and the checklist reads it. */
export type LobbySetup = { kind: "webcam" | "phone" | "manual"; camera: boolean; cardCheck: boolean; /** The card check cannot run on this device, so it counts as passed. */ cardSkipped?: boolean; /** What the webcam preview in this lobby is doing or why it failed; the setup status tells the table. */ local?: LocalCamera | null };
export const EMPTY_SETUP: LobbySetup = { kind: "webcam", camera: false, cardCheck: false };

/** The step a player is on: 1 camera, 2 camera check, 3 deck and Ready. 4 means every step is done. */
export function setupStepOf(setup: LobbySetup, ready: boolean) {
  return !setup.camera ? 1 : !setup.cardCheck ? 2 : !ready ? 3 : 4;
}
/** A step is done once its own condition holds. Ready does not need the first two, so they show their own state. */
const doneOf = (setup: LobbySetup, ready: boolean) => [setup.camera, setup.camera && setup.cardCheck, ready];

/**
 * Sends this player's step to the table and reads the others'. Display only: nothing here changes the game.
 * `send` stays false until the camera step has reported, so a step 1 is never sent before the camera choice has loaded.
 * The others' steps come in the lobby's phone-roster poll (the hub's SWR key), so this adds no poll of its own.
 */
export function useSetupSteps(room: RemoteRoom, step: number, send = true) {
  const slug = room.slug, enabled = !room.solo && room.mySeat >= 0;
  useEffect(() => {
    if (!enabled || !send || step > LOBBY_STEPS.length) return;
    const post = () => { void fetch(`/api/remote/${slug}/setup`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ step }) }).catch(() => undefined); };
    post();
    const timer = window.setInterval(post, 45_000);
    return () => window.clearInterval(timer);
  }, [slug, enabled, send, step]);
  const { data } = useSWR<{ setup?: { seat: number; step: number }[] }>(enabled ? `remote-phones:${slug}` : null);
  return (seat: number) => data?.setup?.find(item => item.seat === seat)?.step;
}

/** "2/3" beside a seat that is not ready: the step that player is on. */
export function SetupBadge({ seat, step }: { seat: number; step?: number }) {
  if (!step || step > LOBBY_STEPS.length) return null;
  return <span className={c.badge} data-testid={`lobby-setup-${seat}`} title={`This player is on step ${step} of ${LOBBY_STEPS.length}`}>Setup {step}/{LOBBY_STEPS.length}</span>;
}

const storageKey = (userId: number | null) => `dd-lobby-checklist:v1:${userId ?? "guest"}`;
/** The player's choice to hide the steps, kept on this device. A returning player hides them once. */
function useHidden(userId: number | null) {
  const [hidden, setHiddenState] = useState(false);
  useEffect(() => { try { setHiddenState(localStorage.getItem(storageKey(userId)) === "hidden"); } catch { /* storage may be blocked */ } }, [userId]);
  const setHidden = (value: boolean) => { setHiddenState(value); try { localStorage.setItem(storageKey(userId), value ? "hidden" : "shown"); } catch { /* not remembered */ } };
  return [hidden, setHidden] as const;
}

/** Scrolls to a lobby control and, when asked, opens its closed section or moves focus there. */
function reveal(selector: string, how: { open?: boolean; focus?: boolean } = {}) {
  const element = document.querySelector<HTMLElement>(selector);
  if (!element) return false;
  if (how.open) element.setAttribute("open", "");
  const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  element.scrollIntoView({ block: "center", behavior: calm ? "auto" : "smooth" });
  if (how.focus) element.focus({ preventScroll: true });
  return true;
}

const TIPS = ["Camera above the mat, looking down", "Good, even light", "Your whole field in view", "No glare on the cards"];

export function LobbyChecklist({ setup, ready, blocked, busy, userId, mySeat, deckName, onReady }: {
  setup: LobbySetup; ready: boolean; blocked: boolean; busy: boolean; userId: number | null; mySeat: number; deckName: string | null; onReady(next: boolean): void;
}) {
  const [hidden, setHidden] = useHidden(userId);
  // null: follow the current step. "none": the player closed the open step. A number: the player opened that step.
  const [picked, setPicked] = useState<1 | 2 | 3 | "none" | null>(null);
  const current = setupStepOf(setup, ready);
  // A new current step takes over: the player's earlier pick no longer applies.
  useEffect(() => setPicked(null), [current]);
  const done = doneOf(setup, ready);
  const count = done.filter(Boolean).length;
  const shown = picked === "none" ? null : picked ?? (current === 4 ? null : current);
  const phone = setup.kind === "phone", manual = setup.kind === "manual";
  const status = [
    setup.camera ? (manual ? "No camera: tap and type" : phone ? "Phone camera connected" : "Camera is on") : "Turn on your camera",
    done[1] ? (manual ? "Not needed" : setup.cardSkipped ? "Skipped on this device" : "Camera sees your cards") : "Hold a card up to the camera",
    ready ? "You are ready" : deckName ? `Deck: ${deckName}` : "Pick a deck, then press Ready",
  ];

  const total = LOBBY_STEPS.length;

  return <section className={c.card} aria-label="Setup steps" data-testid="lobby-checklist" data-hidden={hidden || undefined} data-complete={count === total || undefined}>
    <header className={c.head}>
      <h2 className={c.title}>Get ready</h2>
      <span className={c.count} data-testid="lobby-checklist-count" role="status">{count === total ? `All ${total} steps done` : `${count} of ${total} steps done`}</span>
      <span className={c.pips} aria-hidden>{done.map((ok, i) => <i key={i} data-ok={ok || undefined} />)}</span>
      <SheetButton size="sm" kind="quiet" className={c.toggle} aria-expanded={!hidden} data-testid="lobby-checklist-toggle" onClick={() => setHidden(!hidden)}>
        {hidden ? <>Show steps<ChevronDown size={14} strokeWidth={1.8} aria-hidden /></> : <>Hide steps<ChevronUp size={14} strokeWidth={1.8} aria-hidden /></>}
      </SheetButton>
    </header>
    {hidden ? null : <>
      <ol className={c.steps}>{LOBBY_STEPS.map((title, i) => {
        const n = (i + 1) as 1 | 2 | 3;
        return <li key={n}>
          <button type="button" className={c.step} data-state={done[i] ? "done" : n === current ? "current" : "todo"} data-selected={shown === n || undefined}
            aria-current={n === current ? "step" : undefined} aria-expanded={shown === n} data-testid={`lobby-step-${n}`} onClick={() => setPicked(shown === n ? "none" : n)}>
            <span className={c.mark} aria-hidden>{done[i] ? <Check size={14} strokeWidth={2.4} /> : n}</span>
            <span className={c.stepText}><b>{title}{done[i] ? <span className={c.srOnly}> (done)</span> : null}</b><small>{status[i]}</small></span>
          </button>
        </li>;
      })}</ol>
      {shown ? <div className={c.body} data-testid="lobby-checklist-body" data-step={shown}>
        {shown === 1 ? <>
          <p className={c.lead}>{manual ? "You chose no camera. You play by tapping and typing." : "Point a camera at your mat. A few quick tips:"}</p>
          {manual ? null : <ul className={c.tips}>{TIPS.map(tip => <li key={tip}>{tip}</li>)}</ul>}
          <div className={c.actions}><SheetButton size="sm" onClick={() => reveal('[data-testid="lobby-camera-preview"]')} data-testid="lobby-step-1-go">Go to the camera</SheetButton></div>
        </> : shown === 2 ? <>
          <p className={c.lead}>{manual ? "Nothing to check with no camera." : phone ? "Tap a face-up card in the phone picture. A card name shows up when it works." : "Hold one card face up where the camera can see it. A green outline around the card means it works."}</p>
          <p className={c.note}>At the table you tap cards on the video to play. No other setup is needed.</p>
          <div className={c.actions}><SheetButton size="sm" onClick={() => reveal('[data-testid="lobby-cam-check"], [data-testid="lobby-camera-preview"]')} data-testid="lobby-step-2-go">Go to the camera check</SheetButton></div>
        </> : <>
          <p className={c.lead}>{ready ? "You are ready. The host starts the table when every seat is ready." : "Choose a deck if you want one, then press Ready. A deck is optional."}</p>
          {blocked ? <p className={c.warn}>Fix the deck problems, or choose No deck, to get ready.</p> : null}
          <div className={c.actions}>
            <SheetButton size="sm" onClick={() => reveal(`[data-testid="deck-${mySeat}-trigger"]`, { focus: true })} data-testid="lobby-step-3-deck">Choose a deck</SheetButton>
            <SheetButton size="sm" kind={ready ? "secondary" : "primary"} disabled={busy || blocked} onClick={() => onReady(!ready)} data-testid="checklist-ready">{ready ? "Not ready" : "Ready"}</SheetButton>
          </div>
        </>}
      </div> : null}
      {manual ? null : <p className={c.advanced}><button type="button" className={c.link} data-testid="lobby-checklist-advanced" onClick={() => {
        if (!reveal('[data-testid="lobby-cam-advanced"]', { open: true })) reveal('[data-testid="lobby-detection-advanced"]', { open: true });
      }}>Optional: automatic card zones</button></p>}
    </>}
  </section>;
}
