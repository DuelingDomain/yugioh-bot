"use client";

import { useEffect, useState } from "react";
import { Check } from "lucide-react";
import { cx, SheetButton } from "@/components/duel/sheet-ui";
import { isHardProblem, OPTIONAL_STEPS, ownText, phaseOf, phaseText, phaseTitle } from "@/lib/remote/setup-help";
import { LOBBY_STEPS } from "@/lib/remote/setup-steps";
import { useSetupHelp } from "./setup-help";
import c from "./setup-help.module.css";

const Key = ({ children }: { children: string }) => <kbd className={c.kbd}>{children}</kbd>;

/** Opens the deck row of my seat and moves focus to the deck list. */
function chooseDeck(seat: number) {
  const toggle = document.querySelector<HTMLElement>('[data-testid="activity-deck-toggle"]');
  if (toggle?.getAttribute("aria-expanded") === "false") toggle.click();
  window.setTimeout(() => {
    const list = document.querySelector<HTMLElement>(`[data-testid="deck-${seat}-trigger"]`) ?? toggle;
    const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    list?.scrollIntoView({ block: "center", behavior: calm ? "auto" : "smooth" });
    list?.focus({ preventScroll: true });
  }, 50);
}

/**
 * My setup, above the camera stage: one step, one instruction, one next action. First-time players see the whole list of
 * steps; a player who finished it before sees one row. It never covers the camera or Ready.
 */
export function SetupCoach() {
  const help = useSetupHelp();
  const mine = help?.mine;
  const [open, setOpen] = useState<boolean | null>(null);
  // A player who saw the steps before they became ready gets the "done" line; a returning player gets nothing.
  const [walked, setWalked] = useState(false);
  useEffect(() => { if (mine && !mine.ready) setWalked(true); }, [mine]);
  if (!help || !mine) return null;

  const { now, view, ready, manual, local } = mine;
  const full = open ?? !help.returning;
  const index = phaseOf(now.step);
  // A Ready player whose camera then fails reads the fault, not "done".
  if (ready && !isHardProblem(now.problem)) return walked && !help.returning ? <section className={cx(c.coach, c.done)} aria-label="Camera setup" data-testid="setup-coach" data-step="done">
    <span className={c.doneMark} aria-hidden><Check size={16} strokeWidth={2.4} /></span>
    <p role="status"><b>Setup done. You are ready.</b><span>The table starts when every seat is ready.</span></p>
  </section> : null;

  const next = now.step === "aim" ? <SheetButton kind="primary" onClick={() => help.skip("aim")} data-testid="setup-next">Looks good <Key>N</Key></SheetButton>
    : now.step === "deck" ? <>
      <SheetButton kind="primary" onClick={() => chooseDeck(help.room.mySeat)} data-testid="setup-next">Choose a deck</SheetButton>
      <SheetButton onClick={() => help.skip("deck")} data-testid="setup-skip-deck">No deck <Key>N</Key></SheetButton>
    </> : null;
  const others = help.room.seats.some(seat => seat.seat !== help.room.mySeat && !seat.bot);

  return <section className={c.coach} aria-label="Camera setup" data-testid="setup-coach" data-step={now.step} data-problem={now.problem ?? undefined}
    data-tone={isHardProblem(now.problem) ? "bad" : undefined}>
    <div className={c.main}>
      <div className={c.text} role="status">
        <p className={c.eyebrow}>{manual ? "Setup" : "Camera setup"} · {phaseText(now.step)}{OPTIONAL_STEPS.has(now.step) ? " · Optional" : ""}</p>
        <h2 className={c.title}>{phaseTitle(now.step)}</h2>
        <p className={c.lead} data-testid="setup-instruction">{ownText(now, view?.browser ?? null, local)}</p>
      </div>
      <div className={c.actions}>
        {next}
        <SheetButton kind="quiet" aria-expanded={full} onClick={() => setOpen(!full)} data-testid="setup-toggle">{full ? "Hide steps" : "Show steps"}</SheetButton>
      </div>
    </div>
    {now.problem && others ? <p className={c.note} data-testid="setup-shared">Your table can see this, so they can help in voice chat.</p> : null}
    {full ? <ol className={c.track} aria-label="Setup steps">{LOBBY_STEPS.map((label, i) => {
      const state = i < index ? "done" : i === index ? "current" : "todo";
      return <li key={label} data-state={state} aria-current={state === "current" ? "step" : undefined}>
        <span className={c.bar} aria-hidden />
        <span className={c.stepName}>{state === "done" ? <Check size={12} strokeWidth={2.6} aria-hidden /> : null}{label}<span className={c.srOnly}>{state === "done" ? " (done)" : ""}</span></span>
      </li>;
    })}</ol> : null}
  </section>;
}
