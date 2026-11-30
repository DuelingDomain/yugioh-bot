"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { DoneRow, HeardFromSelect, SigningRow, TextField, type HeardFromValue } from "../fields";
import { SignInBanner } from "../sign-in-error";
import { SignInFootLinks, SignInStep } from "../sign-in-step";
import shell from "../sign-in-shell.module.css";
import { isCorrectEmail, suggestEmail } from "@/lib/email-typo";
import { WAITLIST_WATCH_EMAIL } from "@/lib/waitlist-views";

export interface NotInvitedStepProps {
  identifier: string;
  /** Field error from the sign-in check (shown under the email field). */
  error?: string;
  /** Banner from the sign-in check, e.g. the service is unreachable. */
  banner?: { tone: "bad" | "info"; body: string; code?: string } | null;
  /** The sign-in check is running. */
  pending?: boolean;
  /** Back to the first sign-in card. */
  onRetry(): void;
  /** Runs the sign-in check again with the edited email. The page moves on if it passes, or stays here if it does not. */
  onCheck?(email: string): void | Promise<void>;
  /** True while the card is joining or has joined, false on the form: the page drops the error tone while it is true. */
  onSettled?(settled: boolean): void;
  /** Put a refused email on the waitlist as soon as the card opens, with no button press. Off in the review page. */
  autoJoin?: boolean;
  /** Review page only: start on a state that is otherwise reached by a click and a response. */
  previewPhase?: WaitlistPhase;
}

export type WaitlistPhase = "idle" | "pending" | "joined" | "limited" | "failed";

const isEmail = isCorrectEmail;
// A long address is cut with an ellipsis inside the fixed-height button.
const LONG_EMAIL = { minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } as const;
const BAD_EMAIL = "This is not a correct email. Enter a correct email.";

const ERROR_COPY: Record<"limited" | "failed", string> = {
  limited: "Too many tries. Try again in a few minutes.",
  failed: "Couldn’t add you just now. Try again.",
};

export function NotInvitedStep({ identifier, error, banner, pending: checking = false, onRetry, onCheck, onSettled, autoJoin = false, previewPhase = "idle" }: NotInvitedStepProps) {
  const checked = identifier.trim();
  // The field is editable: `email` is what is typed now, `checked` is what the sign-in check last refused.
  const [email, setEmail] = useState(checked);
  const [localError, setLocalError] = useState<string>();
  const [stillClosed, setStillClosed] = useState<string | null>(null);
  const [phase, setPhase] = useState<WaitlistPhase>(previewPhase);
  // A ref, not state: two clicks in one tick both see the same render, so state alone would let both through.
  const inFlight = useRef(false);
  // The join has its own guard: the automatic join starts while a recheck still holds `inFlight`.
  const joining = useRef(false);
  const confirmation = useRef<HTMLDivElement>(null);
  const heard = useRef<HeardFromValue>({});
  const formRef = useRef<HTMLFormElement>(null);
  // The last email put on the list without a click. State, not a ref, so the first paint already shows the joining card.
  const [autoTried, setAutoTried] = useState<string | null>(null);
  // An email whose domain looks like a typo of a common provider waits here for the person to pick one.
  const [suggest, setSuggest] = useState<{ typed: string; fixed: string } | null>(null);
  // The email being added, and the one that was added: they can differ from the refused one after a pick.
  const [sending, setSending] = useState<string | null>(null);
  const [sent, setSent] = useState(checked);
  // What the email field shows. It changes only when a picked address has to come back after a failed join.
  const [shown, setShown] = useState(identifier);
  // Bumped with every restore, so the field remounts even when the restored address equals the last one.
  const [fieldKey, setFieldKey] = useState(0);
  const joined = phase === "joined";
  const edited = email.trim() !== checked;
  // The automatic join is about to start or under way: say so, instead of flashing the form first.
  const adding = autoJoin && !joined && isEmail(checked) && !edited && !banner && (phase === "pending" || (phase === "idle" && autoTried !== checked));
  const asking = !joined && !adding && suggest !== null && phase !== "pending";
  const onForm = !joined && !adding && !asking;

  // Joining or joined is not an error: tell the page so it drops the red tone. The form (a failed join, a username) keeps it.
  const notify = useRef(onSettled);
  notify.current = onSettled;
  // A layout effect, so the first paint of the joining card is already neutral.
  useLayoutEffect(() => { notify.current?.(joined || adding || asking); }, [joined, adding, asking]);

  // Read the new heading when the card changes under the person: the form after a refused check or a failed join, or the
  // confirmation (the focused button is gone by then).
  const lastFocus = useRef<"form" | "joined" | "asking" | null>(null);
  useEffect(() => {
    const now = joined ? "joined" : asking ? "asking" : onForm ? "form" : null;
    if (lastFocus.current === now) return;
    lastFocus.current = now;
    const heading = (joined || asking ? confirmation.current : formRef.current)?.closest("section")?.querySelector("h1");
    if (heading) { heading.tabIndex = -1; heading.focus(); }
  }, [joined, asking, onForm]);

  // Not admitted means on the waitlist: join the refused email when the card opens, and again for an edited email the
  // recheck refuses. A username cannot be joined, so that card keeps the form. A failed join stays on the form to retry.
  useEffect(() => {
    // A preview phase freezes the card on that state: the review page never posts.
    if (!autoJoin || previewPhase !== "idle" || checking || !isEmail(checked) || autoTried === checked) return;
    setAutoTried(checked);
    setSuggest(null);
    setEmail(checked);
    setShown(checked);
    void join(checked, true);
  // join only reads refs and the setters, so it is not a dependency.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoJoin, previewPhase, checking, checked, autoTried]);

  const typed = (value: string) => { setEmail(value.trim()); setLocalError(undefined); };
  // An address that is not an email is never put on the list: the field says so and the form stays.
  const badShape = !edited && checked.includes("@") && !isEmail(checked);
  const valid = () => {
    if (isEmail(email)) return true;
    setLocalError(BAD_EMAIL);
    return false;
  };

  async function check() {
    if (inFlight.current || joining.current || checking || !onCheck || !valid()) return;
    inFlight.current = true;
    try {
      await onCheck(email);
      setStillClosed(email);
      // Still here, so the check did not move on. The pressed button was disabled meanwhile; put focus back in the field.
      formRef.current?.querySelector<HTMLInputElement>("#f-email-wl")?.focus();
    } finally {
      inFlight.current = false;
    }
  }

  // Enter after an edit asks the question the person just changed (is this email in?); otherwise it joins.
  // Handled on the keydown, not as a form submit: the Join button's own click would otherwise look like an Enter.
  function enter(event: KeyboardEvent<HTMLFormElement>) {
    // An Enter that picks an IME candidate (keyCode 229) is not a submit.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key !== "Enter" || !(event.target instanceof HTMLInputElement)) return;
    event.preventDefault();
    if (edited && onCheck) void check();
    else void join();
  }

  // `automatic`: the card joins the refused email itself, once the sign-in check has finished.
  // `confirmed`: the person already chose between the typed email and the suggested one.
  async function join(target = email, automatic = false, confirmed = false) {
    if (joining.current || (!automatic && checking)) return;
    if (!automatic && !valid()) return;
    if (!confirmed) {
      const fixed = suggestEmail(target);
      if (fixed) { setSuggest({ typed: target, fixed }); setPhase("idle"); return; }
    }
    joining.current = true;
    setSuggest(null);
    setSending(target);
    setPhase("pending");
    // A failed join goes back to the form: it must show the address that was tried (the picked one, not the typo).
    const fail = (to: WaitlistPhase) => {
      if (target !== email) { setEmail(target); setShown(target); setFieldKey((count) => count + 1); }
      setPhase(to);
    };
    try {
      const response = await fetch("/api/waitlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        // A hung request ends in the retry form instead of a spinner for ever.
        signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ email: target, source: "app-not-invited", ...heard.current }),
      });
      if (response.status === 429) return fail("limited");
      const body: unknown = await response.json().catch(() => null);
      const field = body && typeof body === "object" ? (body as { error?: unknown; status?: unknown }) : undefined;
      // The server is the authority on the shape: a refused email gets the same field error as the client check.
      if (response.status === 400 && field?.error === "invalid_email") { setLocalError(BAD_EMAIL); return fail("idle"); }
      if (!response.ok) return fail("failed");
      const status = field?.status;
      // The route answers "joined" for every email it accepts (it never says who is invited or has an account).
      if (status === "joined") setSent(target);
      if (status === "joined") setPhase("joined");
      else fail("failed");
    } catch {
      fail("failed");
    } finally {
      joining.current = false;
    }
  }

  if (joined) {
    return (
      <SignInStep
        eyebrow="Closed alpha"
        title={<>You’re on the <em>waitlist</em></>}
        lede={<>We have <span data-email="">{sent}</span>. It isn’t admitted yet.</>}
        screen="waitlist-joined"
        foot={<SignInFootLinks waitlist={false} />}
      >
        <div ref={confirmation} className={shell.form} data-clerk="waitlist-joined" data-status={phase}>
          <DoneRow title="On the waitlist" subtitle={WAITLIST_WATCH_EMAIL} />
          <p className={shell.fine}>Played before? <button type="button" className={shell.link} style={{ fontSize: "inherit", minHeight: 40 }} onClick={onRetry}>Sign in with Discord.</button></p>
          <button type="button" className={`${shell.btn} ${shell["btn-alt"]}`} onClick={onRetry}>Use a different email</button>
        </div>
      </SignInStep>
    );
  }

  if (adding) {
    return (
      <SignInStep eyebrow="Closed alpha" title={<>Adding you to the <em>waitlist</em></>} lede="This email isn’t admitted yet." screen="waitlist-joining" foot={<SignInFootLinks waitlist={false} />}>
        <div className={shell.form} data-clerk="waitlist-joining" aria-busy="true">
          <SigningRow>Adding {sending ?? checked}…</SigningRow>
        </div>
      </SignInStep>
    );
  }

  if (asking && suggest) {
    return (
      <SignInStep eyebrow="Closed alpha" title={<>Check your <em>email</em></>} lede={<>Did you mean <span data-email="" style={{ overflowWrap: "anywhere" }}>{suggest.fixed}</span>?</>} screen="waitlist-typo" foot={<SignInFootLinks waitlist={false} />}>
        <div ref={confirmation} className={shell.form} data-clerk="waitlist-typo">
          <button type="button" className={`${shell.btn} ${shell["btn-primary"]}`} onClick={() => void join(suggest.fixed, true, true)}>
            <span style={LONG_EMAIL}>Use {suggest.fixed}</span>
          </button>
          <button type="button" className={`${shell.btn} ${shell["btn-alt"]}`} onClick={() => void join(suggest.typed, true, true)}>
            <span style={LONG_EMAIL}>Keep {suggest.typed}</span>
          </button>
          <button type="button" className={`${shell.btn} ${shell["btn-alt"]}`} onClick={() => setSuggest(null)}>
            <span>Edit email</span>
          </button>
        </div>
      </SignInStep>
    );
  }

  const pending = phase === "pending" || checking;
  const shownBanner = banner && <SignInBanner tone={banner.tone} code={banner.code}>{banner.body}</SignInBanner>;
  return (
    <SignInStep
      eyebrow="Closed alpha"
      title={<>This email isn’t in the <em>alpha</em> yet</>}
      lede="Access opens in waves. Join the waitlist and we’ll email you when it’s your turn."
      screen="err-invite"
      foot={<SignInFootLinks waitlist={false} />}
    >
      <form ref={formRef} className={shell.form} data-clerk="identifier-not-found" noValidate aria-busy={pending} onSubmit={(event) => event.preventDefault()} onKeyDown={enter}>
        {shownBanner}
        {(phase === "limited" || phase === "failed") && <SignInBanner tone="bad" code={phase}>{ERROR_COPY[phase]}</SignInBanner>}
        <TextField
          id="f-email-wl"
          name="email"
          type="email"
          label="Email"
          autoComplete="email"
          inputMode="email"
          placeholder="you@email.com"
          key={fieldKey}
          defaultValue={shown}
          error={localError ?? (badShape ? BAD_EMAIL : edited ? undefined : error)}
          onChange={typed}
        />
        {!edited && !pending && stillClosed === checked && !banner && !error && <SignInBanner tone="info" code="still-closed">Still not in the alpha. You can join the waitlist with this email.</SignInBanner>}
        <HeardFromSelect id="f-heard-wl" onChange={(value) => { heard.current = value; }} />
        <button type="button" className={`${shell.btn} ${shell["btn-primary"]}`} disabled={pending} onClick={() => void join()}>
          {phase === "pending" && <span className={shell.spinner} aria-hidden="true" />}
          <span>Join the waitlist</span>
        </button>
        {edited && onCheck ? (
          <button type="button" className={`${shell.btn} ${shell["btn-alt"]}`} onClick={check} disabled={pending}>
            {checking && <span className={shell.spinner} aria-hidden="true" />}
            <span>Check this email</span>
          </button>
        ) : (
          <button type="button" className={`${shell.btn} ${shell["btn-alt"]}`} onClick={onRetry} disabled={pending}>Try a different email</button>
        )}
      </form>
    </SignInStep>
  );
}
