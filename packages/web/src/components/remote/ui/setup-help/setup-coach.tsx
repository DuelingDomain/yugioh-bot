"use client";

import { useState } from "react";
import { Check } from "lucide-react";
import { cx, SheetButton } from "@/components/duel/sheet-ui";
import { isHardProblem, OPTIONAL_STEPS, ownText, phaseOf, phaseText, phaseTitle } from "@/lib/remote/setup-help";
import { LOBBY_STEPS } from "@/lib/remote/setup-steps";
import { useSetupHelp } from "./setup-help";
import c from "./setup-help.module.css";

const Key = ({ children }: { children: string }) => <kbd className={c.kbd}>{children}</kbd>;

/**
 * My setup, above the camera stage: one step, one instruction, one next action. First-time players see the whole list of
 * steps; a player who finished it before sees one row. It never covers the camera or Ready.
 */
export function SetupCoach() {
  const help = useSetupHelp();
  const mine = help?.mine;
  const [open, setOpen] = useState<boolean | null>(null);
  if (!help || !mine) return null;

  const { now, view, ready, manual, local, phone } = mine;
  // Both steps done: the card goes and the cameras take its room. A camera problem brings it back; a Ready player only for a fault.
  if (ready ? !isHardProblem(now.problem) : now.step === "ready" && !now.problem) return null;
  const full = open ?? !help.returning;
  const index = phaseOf(now.step);

  const next = now.step === "aim" ? <SheetButton kind="primary" onClick={() => help.skip("aim")} data-testid="setup-next">Looks good <Key>N</Key></SheetButton> : null;
  const others = help.room.seats.some(seat => seat.seat !== help.room.mySeat && !seat.bot);

  return <section className={c.coach} data-dc="box" aria-label="Camera setup" data-testid="setup-coach" data-step={now.step} data-problem={now.problem ?? undefined}
    data-tone={isHardProblem(now.problem) ? "bad" : undefined}>
    <div className={c.main}>
      <div className={c.text} role="status">
        <p className={c.eyebrow}>{manual ? "Setup" : "Camera setup"} · {phaseText(now.step)}{OPTIONAL_STEPS.has(now.step) ? " · Optional" : ""}</p>
        <h2 className={c.title}>{phaseTitle(now.step)}</h2>
        <p className={c.lead} data-testid="setup-instruction">{ownText(now, view?.browser ?? null, local, phone)}</p>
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
