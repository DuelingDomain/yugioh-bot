"use client";

import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, ArrowRight, Camera, Check, Grid3x3, RotateCw, Sparkles, Swords } from "lucide-react";
import {
  markDuelcamSetupCompleted,
  readCameraRotation,
  saveCameraRotation,
  useDuelcamSetup,
  type SetupUser,
} from "@/lib/remote/duelcam-setup";
import s from "./guided-setup.module.css";

export type GuidedStep = 1 | 2 | 3 | 4;

export interface GuidedQuery {
  guided: boolean;
  returnTo: string | null;
}

/**
 * Parses `?guided=1&returnTo=...` consistently for PracticeLobby and RemoteTableScreen.
 * Sanitizes `returnTo` to same-origin relative `/discord` or `/duels/remote` paths only.
 */
export function readGuidedQuery(search: string): GuidedQuery {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const flag = params.get("guided");
  const guided = flag === "1" || flag === "true";
  const raw = params.get("returnTo")?.trim() ?? "";
  let returnTo: string | null = null;
  if (raw.startsWith("/") && !raw.startsWith("//") && !raw.includes("\\")) {
    try {
      const url = new URL(raw, "https://duelingdomain.invalid");
      const allowed =
        url.origin === "https://duelingdomain.invalid" &&
        (url.pathname === "/discord" ||
          url.pathname.startsWith("/discord/") ||
          url.pathname === "/duels/remote" ||
          url.pathname.startsWith("/duels/remote/"));
      if (allowed) returnTo = `${url.pathname}${url.search}${url.hash}`;
    } catch {
      returnTo = null;
    }
  }
  return { guided, returnTo };
}

export interface GuidedSetupCoachProps {
  userId: SetupUser;
  cameraLive: boolean;
  cameraKey?: string;
  cameraLabel?: string;
  onTurnCameraOn?: () => void;
  onOpenCameraSettings?: () => void;
  rotated180: boolean;
  onToggleRotate180: () => void;
  zonesReady: boolean;
  onOpenZonesSetup: () => void;
  onAutoFitZones?: () => void;
  testedCardName?: string | null;
  returnTo?: string | null;
  onReturnToChannel: () => void;
  onStayInPractice: () => void;
}

const STEP_META: readonly { step: GuidedStep; label: string }[] = [
  { step: 1, label: "1. Camera" },
  { step: 2, label: "2. Zones" },
  { step: 3, label: "3. Test Card" },
  { step: 4, label: "4. Ready" },
];

/**
 * Floating 4-step live Guided Setup Coach for 1-seat Solo Practice Mode.
 * Guides new DuelCam players through Camera & 180° orientation, Playmat Zones (with Tap-mode escape hatch),
 * Tap-to-Identify card verification, and per-user completion persistence.
 */
export function GuidedSetupCoach({
  userId,
  cameraLive,
  cameraKey,
  cameraLabel,
  onTurnCameraOn,
  onOpenCameraSettings,
  rotated180,
  onToggleRotate180,
  zonesReady,
  onOpenZonesSetup,
  onAutoFitZones,
  testedCardName,
  returnTo,
  onReturnToChannel,
  onStayInPractice,
}: GuidedSetupCoachProps) {
  const { setup } = useDuelcamSetup(userId);
  const [step, setCurrentStep] = useState<GuidedStep>(1);
  const [furthestStep, setFurthestStep] = useState<GuidedStep>(1);
  const setStep = useCallback((next: GuidedStep) => {
    setCurrentStep(next);
    setFurthestStep(previous => Math.max(previous, next) as GuidedStep);
  }, []);
  const [withoutZones, setWithoutZones] = useState(false);
  const [skippedCard, setSkippedCard] = useState(false);

  // When the user aligns zones after previously choosing Tap-mode fallback, clear the fallback flag.
  useEffect(() => {
    if (zonesReady && withoutZones) setWithoutZones(false);
  }, [zonesReady, withoutZones]);

  // Persist completion as soon as the player reaches Step 4.
  useEffect(() => {
    if (step === 4) {
      markDuelcamSetupCompleted(userId, { withoutZones: !zonesReady && withoutZones });
    }
  }, [step, userId, zonesReady, withoutZones]);

  const handleRotate180 = useCallback(() => {
    const next = !rotated180;
    onToggleRotate180();
    if (cameraKey && readCameraRotation(userId, cameraKey, cameraLabel) !== next) {
      saveCameraRotation(userId, cameraKey, next, cameraLabel);
    }
  }, [rotated180, onToggleRotate180, cameraKey, userId, cameraLabel]);

  const handleSkipZones = useCallback(() => {
    setWithoutZones(true);
    setStep(3);
  }, []);

  const handleSkipCard = useCallback(() => {
    setSkippedCard(true);
    setStep(4);
  }, []);

  const persistCompletion = useCallback(() => {
    markDuelcamSetupCompleted(userId, { withoutZones: !zonesReady && withoutZones });
  }, [userId, zonesReady, withoutZones]);

  const handleFinishDuel = useCallback(() => {
    persistCompletion();
    onReturnToChannel();
  }, [persistCompletion, onReturnToChannel]);

  const handleStayPractice = useCallback(() => {
    persistCompletion();
    onStayInPractice();
  }, [persistCompletion, onStayInPractice]);

  const stepDone = (n: GuidedStep): boolean => {
    if (n === 1) return cameraLive;
    if (n === 2) return zonesReady || withoutZones;
    if (n === 3) return Boolean(testedCardName) || skippedCard;
    return setup.duelcamSetupCompleted;
  };

  const zonesSummary = zonesReady
    ? "Aligned & saved"
    : withoutZones
      ? "Tap mode (no zones)"
      : "Not aligned";

  return (
    <aside
      className={s.coach}
      role="region"
      aria-label="Guided DuelCam setup"
      data-testid="guided-setup-coach"
      data-step={step}
    >
      <div className={s.top}>
        <p className={s.eyebrow}>
          <Sparkles size={13} strokeWidth={2} aria-hidden />
          DuelCam Guided Setup
        </p>
        <span className={s.stepCount}>Step {step} of 4</span>
      </div>

      <nav className={s.steps} aria-label="Setup steps">
        {STEP_META.map(({ step: n, label }) => {
          const active = step === n;
          const done = !active && stepDone(n);
          return (
            <button
              key={n}
              type="button"
              className={s.stepPill}
              data-testid={`guided-step-${n}`}
              data-state={active ? "active" : done ? "done" : "todo"}
              aria-current={active ? "step" : undefined}
              disabled={n > furthestStep && !(n === 2 && cameraLive)}
              onClick={() => setStep(n)}
            >
              {done ? <Check size={12} strokeWidth={2.4} className={s.stepIcon} aria-hidden /> : null}
              <span>{label}</span>
            </button>
          );
        })}
      </nav>

      {step === 1 ? (
        <div className={s.body}>
          <div className={s.headingRow}>
            <h2 className={s.title}>Camera &amp; Orientation</h2>
          </div>
          <p className={s.copy}>
            Confirm your live mat feed and flip it 180° if your playmat appears upside down.
          </p>
          <div className={s.statusRow}>
            <span className={`${s.badge} ${cameraLive ? s.badgeOk : s.badgeWarn}`}>
              <i className={`${s.dot} ${cameraLive ? s.dotLive : ""}`} aria-hidden />
              {cameraLive ? (cameraLabel ? `Live · ${cameraLabel}` : "Camera live") : "Camera off"}
            </span>
            {rotated180 ? <span className={s.badge}>Rotated 180°</span> : null}
          </div>
          <div className={s.actions}>
            {!cameraLive && onTurnCameraOn ? (
              <button
                type="button"
                className={`${s.btn} ${s.btnPrimary}`}
                data-testid="guided-camera-on"
                onClick={onTurnCameraOn}
              >
                <Camera size={14} strokeWidth={1.9} aria-hidden />
                Turn camera on
              </button>
            ) : null}
            <button
              type="button"
              className={`${s.btn} ${rotated180 ? s.btnActive : ""}`}
              aria-pressed={rotated180}
              data-testid="guided-rotate-180"
              onClick={handleRotate180}
            >
              <RotateCw size={14} strokeWidth={1.9} aria-hidden />
              Rotate 180°
            </button>
            {onOpenCameraSettings ? (
              <button
                type="button"
                className={`${s.btn} ${s.btnQuiet}`}
                data-testid="guided-camera-settings"
                onClick={onOpenCameraSettings}
              >
                Camera settings
              </button>
            ) : null}
            <span className={s.spacer} />
            <button
              type="button"
              className={`${s.btn} ${cameraLive ? s.btnPrimary : ""}`}
              data-testid="guided-next"
              onClick={() => setStep(2)}
            >
              {cameraLive ? "Next: Zones" : "Continue without camera"}
              <ArrowRight size={14} strokeWidth={1.9} aria-hidden />
            </button>
          </div>
        </div>
      ) : null}

      {step === 2 ? (
        <div className={s.body}>
          <div className={s.headingRow}>
            <h2 className={s.title}>Align Playmat Zones</h2>
          </div>
          <p className={s.copy}>
            Fit the zone grid to your live playmat, or continue in Tap mode if you use a blank mat.
          </p>
          <div className={s.statusRow}>
            <span className={`${s.badge} ${zonesReady ? s.badgeOk : ""}`}>
              {zonesReady ? "Zones aligned & saved" : withoutZones ? "Tap mode selected (no zones)" : "Zones not aligned yet"}
            </span>
          </div>
          <div className={s.actions}>
            <button
              type="button"
              className={`${s.btn} ${s.btnPrimary}`}
              data-testid="guided-align-zones"
              onClick={() => (onAutoFitZones ? onAutoFitZones() : onOpenZonesSetup())}
            >
              <Grid3x3 size={14} strokeWidth={1.9} aria-hidden />
              Auto-Fit / Align Zones
            </button>
            {onAutoFitZones ? (
              <button
                type="button"
                className={s.btn}
                data-testid="guided-manual-zones"
                onClick={onOpenZonesSetup}
              >
                Manual adjust
              </button>
            ) : null}
            <button
              type="button"
              className={`${s.btn} ${s.btnQuiet}`}
              data-testid="guided-skip-zones"
              onClick={handleSkipZones}
            >
              No printed zones — play with Tap mode
            </button>
            <span className={s.spacer} />
            <button
              type="button"
              className={`${s.btn} ${s.btnQuiet}`}
              data-testid="guided-back"
              onClick={() => setStep(1)}
            >
              <ArrowLeft size={14} strokeWidth={1.9} aria-hidden />
              Back
            </button>
            {zonesReady ? (
              <button
                type="button"
                className={`${s.btn} ${s.btnPrimary}`}
                data-testid="guided-next"
                onClick={() => setStep(3)}
              >
                Next: Test Card
                <ArrowRight size={14} strokeWidth={1.9} aria-hidden />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {step === 3 ? (
        <div className={s.body}>
          <div className={s.headingRow}>
            <h2 className={s.title}>Test Tap-to-Identify</h2>
          </div>
          <p className={s.copy}>
            Drop 1 card on your mat and click it to test recognition.
          </p>
          <div className={s.statusRow}>
            {testedCardName ? (
              <span className={`${s.badge} ${s.badgeOk}`} data-testid="guided-card-verified">
                <Check size={13} strokeWidth={2.3} aria-hidden />
                Identified: {testedCardName}
              </span>
            ) : (
              <span className={s.badge}>Waiting for a card tap on your mat…</span>
            )}
          </div>
          <div className={s.actions}>
            <button
              type="button"
              className={`${s.btn} ${s.btnQuiet}`}
              data-testid="guided-back"
              onClick={() => setStep(2)}
            >
              <ArrowLeft size={14} strokeWidth={1.9} aria-hidden />
              Back
            </button>
            <span className={s.spacer} />
            {testedCardName ? (
              <button
                type="button"
                className={`${s.btn} ${s.btnPrimary}`}
                data-testid="guided-next"
                onClick={() => setStep(4)}
              >
                Continue to Ready
                <ArrowRight size={14} strokeWidth={1.9} aria-hidden />
              </button>
            ) : (
              <button
                type="button"
                className={`${s.btn} ${s.btnQuiet}`}
                data-testid="guided-skip-card"
                onClick={handleSkipCard}
              >
                Skip card test
              </button>
            )}
          </div>
        </div>
      ) : null}

      {step === 4 ? (
        <div className={s.body}>
          <div className={s.headingRow}>
            <h2 className={s.title}>Setup Saved — Ready to Duel</h2>
          </div>
          <p className={s.copy}>
            Your DuelCam settings are remembered for this account. Next time you launch, you&apos;ll go straight to your channel table.
          </p>
          <div className={s.summaryGrid} data-testid="guided-summary">
            <div className={s.summaryItem}>
              <span className={s.summaryLabel}>Camera</span>
              <span className={s.summaryValue}>
                {cameraLabel || (cameraLive ? "Connected" : "Set up at table")}
              </span>
            </div>
            <div className={s.summaryItem}>
              <span className={s.summaryLabel}>Orientation</span>
              <span className={s.summaryValue}>{rotated180 ? "Rotated 180°" : "Standard (0°)"}</span>
            </div>
            <div className={s.summaryItem}>
              <span className={s.summaryLabel}>Playmat Zones</span>
              <span className={s.summaryValue}>{zonesSummary}</span>
            </div>
            <div className={s.summaryItem}>
              <span className={s.summaryLabel}>Detection</span>
              <span className={s.summaryValue}>
                {setup.autoDetect ? "Auto-detect" : "Tap to identify"}
              </span>
            </div>
          </div>
          {testedCardName ? (
            <div className={s.statusRow}>
              <span className={`${s.badge} ${s.badgeOk}`}>
                <Check size={13} strokeWidth={2.3} aria-hidden />
                Tested card: {testedCardName}
              </span>
            </div>
          ) : null}
          <div className={s.actions}>
            <button
              type="button"
              className={`${s.btn} ${s.btnPrimary}`}
              data-testid="guided-finish-duel"
              onClick={handleFinishDuel}
            >
              <Swords size={14} strokeWidth={1.9} aria-hidden />
              {returnTo ? "Return to Channel" : "Enter Duel"}
            </button>
            <button
              type="button"
              className={`${s.btn} ${s.btnQuiet}`}
              data-testid="guided-stay-practice"
              onClick={handleStayPractice}
            >
              Stay in Practice Sandbox
            </button>
          </div>
        </div>
      ) : null}
    </aside>
  );
}
