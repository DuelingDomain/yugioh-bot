"use client";

import { useEffect, useState } from "react";
import { Check, LifeBuoy } from "lucide-react";
import { cx, SheetButton } from "@/components/duel/sheet-ui";
import ui from "@/components/duel/sheet-ui.module.css";
import { OPTIONAL_STEPS, ownText, SETUP_STEPS, statusText, stepIndex, STEP_SHORT, STEP_TITLE, tipText } from "@/lib/remote/setup-help";
import { useSetupHelp, type SetupHelp } from "./setup-help";
import { useTipFocus } from "./use-tip-focus";
import c from "./setup-help.module.css";

const STEPS = SETUP_STEPS.length;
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

/** A short prompt for each player who asked for help. It sits above the camera and blocks nothing. */
function Requests({ help }: { help: SetupHelp }) {
  const asking = help.views.filter(view => view.seat !== help.room.mySeat && view.asked !== null && help.helping !== view.seat);
  return <>{asking.map(view => {
    const name = help.room.seats.find(seat => seat.seat === view.seat)?.displayName ?? "A player";
    return <div key={view.seat} className={c.request} role="status" data-testid={`setup-request-${view.seat}`}>
      <LifeBuoy size={20} strokeWidth={1.7} aria-hidden />
      <p><b>{name} asks for setup help</b><span>{statusText(view)}</span></p>
      <SheetButton kind="primary" onClick={() => help.setHelping(view.seat)} data-testid={`setup-request-open-${view.seat}`}>Help {name}</SheetButton>
    </div>;
  })}</>;
}

/** The tip on my present step, and my answer to it. */
function Tip({ help }: { help: SetupHelp }) {
  const tip = help.mine?.view?.tip;
  const [problem, setProblem] = useState("");
  // The sender is the seat and the user together: a new person in that seat is not the sender.
  const name = help.room.seats.find(seat => seat.seat === tip?.fromSeat && seat.userId === tip.fromUserId)?.displayName;
  const shown = tip && !tip.reply && name ? tip.ref : null;
  const box = useTipFocus(shown, () => document.querySelector<HTMLElement>('[data-testid="setup-help"]'));
  useEffect(() => setProblem(""), [shown]);
  if (!tip || tip.reply || !name) return null;
  const run = (action: Parameters<SetupHelp["send"]>[0]) => void help.send(action).then(setProblem);
  return <div className={c.tip} ref={box} tabIndex={-1} role="group" aria-label={`Tip from ${name}`} data-testid="setup-tip">
    <p role="status"><b>Tip from {name}</b>{tipText(tip.id, help.mine?.view?.browser ?? null)}</p>
    <div key={tip.ref} className={c.row}>
      <SheetButton kind="primary" onClick={() => run({ reply: "fixed", of: tip.ref })} data-testid="setup-tip-fixed">Fixed <Key>1</Key></SheetButton>
      <SheetButton onClick={() => run({ reply: "stuck", of: tip.ref })} data-testid="setup-tip-stuck">Still stuck <Key>2</Key></SheetButton>
      <SheetButton kind="quiet" className={c.end} onClick={() => run({ mute: tip.fromSeat })} data-testid="setup-tip-mute">Stop tips from {name}</SheetButton>
    </div>
    {problem ? <p className={ui.alert} role="alert">{problem}</p> : null}
  </div>;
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
  if (!help) return null;
  if (!mine) return <Requests help={help} />;

  const { now, view, ready, manual, stuck } = mine;
  const full = open ?? !help.returning;
  const index = stepIndex(now.step);
  if (ready) return <>
    <Requests help={help} />
    {walked && !help.returning ? <section className={cx(c.coach, c.done)} aria-label="Camera setup" data-testid="setup-coach" data-step="done">
      <span className={c.doneMark} aria-hidden><Check size={16} strokeWidth={2.4} /></span>
      <p role="status"><b>Setup done. You are ready.</b><span>The table starts when every seat is ready.</span></p>
    </section> : null}
  </>;

  const asked = !!view?.asked;
  const next = now.step === "aim" ? <SheetButton kind="primary" onClick={() => help.skip("aim")} data-testid="setup-next">Looks good <Key>N</Key></SheetButton>
    : now.step === "deck" ? <>
      <SheetButton kind="primary" onClick={() => chooseDeck(help.room.mySeat)} data-testid="setup-next">Choose a deck</SheetButton>
      <SheetButton onClick={() => help.skip("deck")} data-testid="setup-skip-deck">No deck <Key>N</Key></SheetButton>
    </> : null;
  const helpButton = help.others ? <SheetButton kind={asked ? "quiet" : stuck && !next && now.step !== "open" && now.step !== "ready" ? "primary" : "secondary"} aria-pressed={asked}
    onClick={() => void help.send({ ask: !asked })} data-testid="setup-help">
    <LifeBuoy size={16} strokeWidth={1.7} aria-hidden />{asked ? "Cancel help" : "I need help"} <Key>H</Key>
  </SheetButton> : null;

  return <>
    <Requests help={help} />
    <section className={c.coach} aria-label="Camera setup" data-testid="setup-coach" data-step={now.step} data-problem={now.problem ?? undefined} data-full={full} data-tipped={(view?.tip && !view.tip.reply) || undefined}>
      <div className={c.main}>
        <div className={c.text} role="status">
          <p className={c.eyebrow}>{manual ? "Setup" : "Camera setup"} · Step {index + 1} of {STEPS}{OPTIONAL_STEPS.has(now.step) ? " · Optional" : ""}</p>
          <h2 className={c.title}>{STEP_TITLE[now.step]}</h2>
          <p className={c.lead} data-testid="setup-instruction">{ownText(now, view?.browser ?? null)}</p>
        </div>
        <div className={c.actions}>
          {next}
          {helpButton}
          <SheetButton kind="quiet" aria-expanded={full} onClick={() => setOpen(!full)} data-testid="setup-toggle">{full ? "Hide steps" : "Show steps"}</SheetButton>
        </div>
      </div>
      {asked ? <p className={c.note} role="status" data-testid="setup-asked">The others can see your setup. Talk to them in voice chat.</p>
        : stuck && help.others ? <p className={c.note} role="status" data-testid="setup-stuck">Stuck? Press I need help. The others can see your step.</p> : null}
      <Tip help={help} />
      {view?.hasMutes ? <p className={c.note}>Tips from a player are off. <button type="button" className={c.link} onClick={() => void help.send({ mute: null })}>Allow tips again</button></p> : null}
      {full ? <ol className={c.track} aria-label="Setup steps">{SETUP_STEPS.map((step, i) => {
        const state = i < index ? "done" : i === index ? "current" : "todo";
        return <li key={step} data-state={state} aria-current={state === "current" ? "step" : undefined}>
          <span className={c.bar} aria-hidden />
          <span className={c.stepName}>{state === "done" ? <Check size={12} strokeWidth={2.6} aria-hidden /> : null}{STEP_SHORT[step]}<span className={c.srOnly}>{state === "done" ? " (done)" : ""}</span></span>
        </li>;
      })}</ol> : null}
    </section>
  </>;
}
