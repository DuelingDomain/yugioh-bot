"use client";

import { useState } from "react";
import { waitlistHref } from "@/components/auth/marketing-links";
import { AccountUnavailableStep } from "@/components/auth/steps/account-unavailable-step";
import { CodeStep } from "@/components/auth/steps/code-step";
import { CreateAccountStep } from "@/components/auth/steps/create-account-step";
import { IdentifierStep } from "@/components/auth/steps/identifier-step";
import { NewPasswordStep } from "@/components/auth/steps/new-password-step";
import { NotInvitedStep } from "@/components/auth/steps/not-invited-step";
import { PasswordStep } from "@/components/auth/steps/password-step";
import { RecoveringStep } from "@/components/auth/steps/recovering-step";
import { SignupClosedStep } from "@/components/auth/steps/signup-closed-step";
import { SigningStep } from "@/components/auth/steps/signing-step";
import { SuccessStep } from "@/components/auth/steps/success-step";
import type { PreviewStep } from "./steps";

const EMAIL = "sam@example.com";
const WAITLIST = waitlistHref(undefined);
const noop = () => {};

/** "Check this email" on the not-invited card, answered the way the real flow would: refused, a network banner, or never. */
function CheckPreview({ outcome }: { outcome: "refused" | "trouble" | "pending" }) {
  const [identifier, setIdentifier] = useState(EMAIL);
  const [state, setState] = useState<{ pending: boolean; banner: { tone: "bad"; body: string } | null }>({ pending: false, banner: null });
  const onCheck = async (email: string) => {
    setState({ pending: true, banner: null });
    if (outcome === "pending") return new Promise<void>(() => {});
    await new Promise((resolve) => setTimeout(resolve, 600));
    if (outcome === "refused") { setIdentifier(email); setState({ pending: false, banner: null }); }
    else setState({ pending: false, banner: { tone: "bad", body: "Sign-in is having trouble. Try again in a moment." } });
  };
  return <NotInvitedStep identifier={identifier} pending={state.pending} banner={state.banner} onRetry={noop} onCheck={onCheck} />;
}

/** One step card with static props and no-op handlers. Handlers cannot cross the server boundary, so this is a client file. */
export function PreviewScreen({ step, resendAvailableAt }: { step: PreviewStep; resendAvailableAt: number }) {
  switch (step) {
    case "signin":
      return <IdentifierStep pending={false} onSubmit={noop} onDiscord={noop} marketingUrl="https://duelingdomain.com" />;
    case "err-service":
      return (
        <IdentifierStep
          pending={false}
          banner={{ tone: "bad", body: "Sign-in is having trouble. Try again in a minute." }}
          onSubmit={noop}
          onDiscord={noop}
          marketingUrl="https://duelingdomain.com"
        />
      );
    case "password":
      return <PasswordStep identifier={EMAIL} pending={false} onSubmit={noop} onForgot={noop} onBack={noop} />;
    case "err-password":
      return <PasswordStep identifier={EMAIL} error="That password isn’t right. Check it and try again." pending={false} onSubmit={noop} onForgot={noop} onBack={noop} />;
    case "code":
      return <CodeStep purpose="reset" identifier={EMAIL} pending={false} resendAvailableAt={resendAvailableAt} defaultCode="4829" onSubmit={noop} onResend={noop} onBack={noop} />;
    case "newpw":
      return <NewPasswordStep identifier={EMAIL} errors={{}} pending={false} onSubmit={noop} />;
    case "invite":
      return <CreateAccountStep lockedEmail={EMAIL} errors={{}} pending={false} onSubmit={noop} onDiscord={noop} captchaPlaceholder />;
    case "invite-sso":
      return <CreateAccountStep lockedEmail={EMAIL} errors={{}} pending={false} onSubmit={noop} onDiscord={noop} passwordOptional hideHeardFrom captchaPlaceholder />;
    case "err-username":
      return (
        <CreateAccountStep
          lockedEmail={EMAIL}
          errors={{ username: "That username is taken. Try another." }}
          defaultUsername="cardshark"
          pending={false}
          onSubmit={noop}
          onDiscord={noop}
          captchaPlaceholder
        />
      );
    case "err-invite":
      return <NotInvitedStep identifier={EMAIL} onRetry={noop} onCheck={noop} />;
    case "err-invite-pending":
      return <NotInvitedStep identifier={EMAIL} onRetry={noop} onCheck={noop} previewPhase="pending" />;
    case "err-invite-joined":
      return <NotInvitedStep identifier={EMAIL} onRetry={noop} onCheck={noop} previewPhase="joined" />;
    case "err-invite-joining":
      return <NotInvitedStep identifier={EMAIL} onRetry={noop} onCheck={noop} autoJoin previewPhase="pending" />;
    case "err-invite-typo":
      // The real card with a typo email and autoJoin: it asks instead of posting.
      return <NotInvitedStep identifier="sam@gmial.com" onRetry={noop} onCheck={noop} autoJoin />;
    case "err-invite-bad-email":
      return <NotInvitedStep identifier="sam@gmail" onRetry={noop} onCheck={noop} autoJoin />;
    case "err-invite-limited":
      return <NotInvitedStep identifier={EMAIL} onRetry={noop} onCheck={noop} previewPhase="limited" />;
    case "err-invite-failed":
      return <NotInvitedStep identifier={EMAIL} onRetry={noop} onCheck={noop} previewPhase="failed" />;
    case "err-invite-check-refused":
      return <CheckPreview outcome="refused" />;
    case "err-invite-check-trouble":
      return <CheckPreview outcome="trouble" />;
    case "err-invite-check-pending":
      return <CheckPreview outcome="pending" />;
    case "err-invite-username":
      return <NotInvitedStep identifier="cardshark" onRetry={noop} />;
    case "err-signup":
      return <SignupClosedStep waitlistUrl={WAITLIST} onRetry={noop} />;
    case "err-banned":
      return <AccountUnavailableStep onBack={noop} />;
    case "signing":
      return <SigningStep />;
    case "recovering":
      return <RecoveringStep />;
    case "success":
      return <SuccessStep />;
  }
}
