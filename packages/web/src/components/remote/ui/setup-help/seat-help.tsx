"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Check, LifeBuoy } from "lucide-react";
import { cx, SheetButton } from "@/components/duel/sheet-ui";
import ui from "@/components/duel/sheet-ui.module.css";
import { BROWSER_NAME, isHardProblem, mayTip, ownText, SETUP_STEPS, statusText, stepIndex, STEP_TITLE, tipsFor, tipText, type SetupNow, type SetupView } from "@/lib/remote/setup-help";
import { SetupBadge } from "../lobby-checklist";
import { useVideoHub } from "../video-hub";
import { sinceText, useClock, useSetupHelp, type SetupHelp } from "./setup-help";
import c from "./setup-help.module.css";

/** One other player's step list, what they see, plain advice and the ready-made tips. */
function HelperPanel({ help, view, now, name, id, close }: { help: SetupHelp; view: SetupView; now: SetupNow; name: string; id: string; close(): void }) {
  const [problem, setProblem] = useState("");
  const [sending, setSending] = useState(false);
  const [sentAt, setSentAt] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const clock = useClock(true, 2000);
  useEffect(() => {
    const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    box.current?.scrollIntoView({ block: "nearest", behavior: calm ? "auto" : "smooth" });
    box.current?.focus({ preventScroll: true });
  }, []);
  const index = stepIndex(now.step);
  const tip = view.tip;
  const from = tip ? help.room.seats.find(seat => seat.seat === tip.fromSeat && seat.userId === tip.fromUserId)?.displayName ?? "A player" : "";
  const mine = !!tip && tip.fromSeat === help.room.mySeat;
  const open = mayTip(now, view.asked !== null, clock - view.since);
  const cooling = clock - sentAt < 8000;
  const advice = ownText(now, view.browser);
  const canTip = open && !view.muted;
  return <div className={c.panel} id={id} ref={box} tabIndex={-1} role="group" aria-label={`Help ${name}`} data-testid={`setup-panel-${view.seat}`}
    onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); close(); } }}>
    <div className={c.sees}>
      <p className={c.label}>What {name} sees{view.browser ? ` · ${BROWSER_NAME[view.browser]}` : ""}</p>
      <p data-testid={`setup-panel-status-${view.seat}`}>{statusText(now)}</p>
      {/* The tip buttons below say the same thing for most problems: then the advice is not written twice. */}
      {advice !== tipText(tipsFor(now)[0]!, view.browser) || !canTip ? <>
        <p className={c.label}>What {name} needs to do</p>
        <p>{advice}</p>
      </> : null}
    </div>
    {view.muted ? <p className={c.note}>{name} turned your tips off. Talk in voice chat.</p>
      : !open ? <p className={c.note}>You can send a tip when {name} asks for help or stays on a step.</p>
      : <div className={c.tips}>
        <p className={c.label}>Send a tip in one click</p>
        {tipsFor(now).map(item => <SheetButton key={item} className={c.tipButton} disabled={sending || cooling} data-testid={`setup-send-${item}`}
          // The button turns off while it sends: the panel keeps the focus, so Escape still works.
          onClick={() => { box.current?.focus({ preventScroll: true }); setSending(true); void help.send({ tip: item, to: view.seat }).then(error => { setProblem(error); if (!error) setSentAt(Date.now()); }).finally(() => setSending(false)); }}>
          {tipText(item, view.browser)}
        </SheetButton>)}
      </div>}
    <p className={c.note} role="status" data-testid={`setup-panel-reply-${view.seat}`}>
      {tip?.reply ? `${name} says: ${tip.reply === "fixed" ? "Fixed." : "Still stuck."}`
        : tip ? mine ? `Tip sent. ${name} sees it now.` : `${from} sent a tip.` : ""}
    </p>
    {problem ? <p className={ui.alert} role="alert">{problem}</p> : null}
    <ol className={c.list} aria-label={`${name}'s steps`}>{SETUP_STEPS.map((step, i) => {
      const state = i < index ? "done" : i === index ? "current" : "todo";
      return <li key={step} data-state={state} aria-current={state === "current" ? "step" : undefined}>
        <span className={c.mark} aria-hidden>{state === "done" ? <Check size={12} strokeWidth={2.6} /> : i + 1}</span>
        {STEP_TITLE[step]}<span className={c.srOnly}>{state === "done" ? " (done)" : ""}</span>
      </li>;
    })}</ol>
    <SheetButton kind="quiet" onClick={close} data-testid="setup-panel-close">Close help</SheetButton>
  </div>;
}

/**
 * Another player's setup on their seat: the exact step, what is wrong and for how long, and Help. Falls back to the short
 * "Setup 2/3" badge for a player whose lobby sends only that.
 */
export function SeatSetupHelp({ seat, name, fallbackStep }: { seat: number; name: string; fallbackStep?: number }) {
  const help = useSetupHelp();
  const hub = useVideoHub();
  const id = useId();
  const view = help?.views.find(item => item.seat === seat);
  const clock = useClock(!!view);
  if (!help || !view) return <SetupBadge seat={seat} step={fallbackStep} />;
  // Their picture is on my screen: it arrived, even if their own lobby (perhaps behind the browser) has not said so yet.
  const now: SetupNow = view.problem === "no-picture" && hub.sourceFor(seat) ? { step: "aim", problem: null } : view;
  const helping = help.helping === seat;
  const asked = view.asked !== null;
  const since = sinceText(view.since, clock);
  const openId = `${id}-open`;
  // Escape and Close help give the focus back to the button that opened the panel.
  const close = () => { help.setHelping(null); document.getElementById(openId)?.focus(); };
  return <div className={c.seat} data-testid={`setup-seat-${seat}`} data-step={now.step} data-problem={now.problem ?? undefined} data-asked={asked || undefined}>
    <div className={c.seatRow}>
      <span className={c.dot} data-tone={isHardProblem(now.problem) ? "bad" : now.problem === "slow" || now.problem === "permission" ? "wait" : "ok"} aria-hidden />
      <p className={c.seatText}>
        {asked ? <b>Asks for help</b> : null}
        <span role="status" data-testid={`setup-status-${seat}`}>{statusText(now)}</span>
        <small>Step {stepIndex(now.step) + 1} of {SETUP_STEPS.length}{since ? <span aria-hidden> · {since}</span> : null}</small>
      </p>
      <SheetButton id={openId} className={c.seatHelp} aria-expanded={helping} aria-controls={helping ? id : undefined} aria-label={helping ? `Close help for ${name}` : `Help ${name}`}
        onClick={() => help.setHelping(helping ? null : seat)} data-testid={`setup-open-${seat}`}><LifeBuoy size={16} strokeWidth={1.7} aria-hidden />Help</SheetButton>
    </div>
    {helping ? <HelperPanel help={help} view={view} now={now} name={name} id={id} close={close} /> : null}
  </div>;
}

/** The read-only line for a spectator of the lobby. */
export function SpectatorSetupStatus({ item }: { item?: SetupNow & { seat: number } }) {
  if (!item) return null;
  return <p className={cx(c.watch)} data-testid={`setup-watch-${item.seat}`}>Setup: {statusText(item)}</p>;
}
