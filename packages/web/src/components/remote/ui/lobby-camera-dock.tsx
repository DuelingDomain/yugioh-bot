"use client";

import { DuelcamThemesButton } from "./duelcam-themes-button";
import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Camera, Lightbulb, LayoutGrid, ScanEye, SlidersHorizontal, Sun, X } from "lucide-react";
import { cx } from "@/components/duel/sheet-ui";
import ui from "@/components/duel/sheet-ui.module.css";
import { isThemedListOpen } from "@/components/ui/themed-select";
import g from "./activity-greenroom.module.css";
import { DuelcamThemePicker } from "./duelcam-theme";

/**
 * DuelCam green room: the camera panels (webcam companion, phone, desktop webcam) draw their picture on the big stage and
 * send their small controls to the dock under it. Each slot is a DOM node in the dock; null on the website and while a
 * popover is closed, so the panels render those controls nowhere.
 */
export type GreenroomSlots = { live: HTMLElement | null; status: HTMLElement | null; advanced: HTMLElement | null; device: HTMLElement | null };
export const GreenroomContext = createContext<GreenroomSlots | null>(null);
/** True inside the DuelCam green room camera stage. */
export const useGreenroom = () => useContext(GreenroomContext);

/** Renders `children` into one dock slot of the green room. Nothing when the slot is not on screen. */
export function DockSlot({ name, children }: { name: keyof GreenroomSlots; children: ReactNode }) {
  const slots = useGreenroom();
  const target = slots?.[name];
  return target ? createPortal(children, target) : null;
}

const MAT_TIPS = [
  { icon: <Camera size={16} strokeWidth={1.6} aria-hidden />, text: "Camera above the mat, looking down" },
  { icon: <Sun size={16} strokeWidth={1.6} aria-hidden />, text: "Even light, no strong glare" },
  { icon: <LayoutGrid size={16} strokeWidth={1.6} aria-hidden />, text: "Whole field in view" },
  { icon: <ScanEye size={16} strokeWidth={1.6} aria-hidden />, text: "Point at your play mat, not your face" },
];

/** A dock button with a small popover above it. Escape, the close button or a click outside closes it. */
function DockPopover({ label, icon, testId, open, onOpen, onClose, children }: { label: string; icon: ReactNode; testId: string; open: boolean; onOpen: () => void; onClose: () => void; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } };
    // A themed select inside the popover portals its list to the body; a pick there is not an outside click.
    const outside = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target || box.current?.contains(target) || target.closest("[data-themed-select-layer]") || isThemedListOpen()) return;
      onClose();
    };
    window.addEventListener("keydown", key); window.addEventListener("pointerdown", outside);
    return () => { window.removeEventListener("keydown", key); window.removeEventListener("pointerdown", outside); };
  }, [open, onClose]);
  return <div className={g.popWrap} ref={box}>
    <button type="button" className={g.dockButton} aria-expanded={open} aria-controls={open ? id : undefined} onClick={open ? onClose : onOpen} data-testid={testId}>{icon}{label}</button>
    {open ? <div className={g.pop} id={id} role="dialog" aria-label={label} data-testid={`${testId}-pop`}>
      <div className={g.popHead}><h3 className={g.popTitle}>{label}</h3>
        <button type="button" className={g.popClose} aria-label={`Close ${label}`} onClick={onClose}><X size={15} strokeWidth={1.8} aria-hidden /></button></div>
      {children}
    </div> : null}
  </div>;
}

/**
 * The dock under the camera stage: the camera source switch, the live controls of the active panel, Mat tips and Settings.
 * Settings reads top to bottom: `detection` (the Auto-detect switch), then the panel's own `advanced` slot (Playmat zones),
 * then "Reader & device settings", closed: `device` (the card reader) and the panel's `device` slot (camera window, remembered PCs).
 */
export function CameraDock({ modes, call, detection, device, onSlots }: { modes: ReactNode; /** One action next to the camera source switch. */ call?: ReactNode; detection?: ReactNode; device?: ReactNode; onSlots: (slots: GreenroomSlots) => void }) {
  const [pop, setPop] = useState<"" | "tips" | "advanced">("");
  const [live, setLive] = useState<HTMLElement | null>(null);
  const [status, setStatus] = useState<HTMLElement | null>(null);
  const [adv, setAdv] = useState<HTMLElement | null>(null);
  const [dev, setDev] = useState<HTMLElement | null>(null);
  const report = useRef(onSlots); report.current = onSlots;
  useEffect(() => { report.current({ live, status, advanced: adv, device: dev }); }, [live, status, adv, dev]);
  const close = useRef(() => setPop("")).current;
  return <div className={g.dock} data-dc="box" data-testid="activity-camera-dock">
    {modes ? <div className={g.dockModes}>{modes}</div> : null}
    {call}
    <div className={g.dockLive} ref={setLive} />
    <div className={g.dockStatus} ref={setStatus} />
    <span className={g.dockGrow} />
    <DockPopover label="Mat tips" icon={<Lightbulb size={16} strokeWidth={1.6} aria-hidden />} testId="activity-mat-tips" open={pop === "tips"} onOpen={() => setPop("tips")} onClose={close}>
      <ul className={g.tips}>{MAT_TIPS.map(tip => <li key={tip.text}>{tip.icon}<span>{tip.text}</span></li>)}</ul>
    </DockPopover>
    <DuelcamThemesButton className={g.dockButton} />
    <DockPopover label="Settings" icon={<SlidersHorizontal size={16} strokeWidth={1.6} aria-hidden />} testId="activity-advanced" open={pop === "advanced"} onOpen={() => setPop("advanced")} onClose={close}>
      <div className={g.advanced}>
        {detection}
        <div className={g.advancedSlot} ref={setAdv} />
        <DuelcamThemePicker />
        <details className={g.more} data-testid="activity-device-settings">
          <summary>Reader &amp; device settings</summary>
          <div className={g.moreBody}>
            {device}
            <div className={g.advancedSlot} ref={setDev} />
          </div>
        </details>
      </div>
    </DockPopover>
  </div>;
}

/** The centred view on an empty stage: an icon, a title, one line, and the actions. */
export function StageHero({ icon, title, children, actions, testId, state }: { icon: ReactNode; title: string; children?: ReactNode; actions?: ReactNode; testId?: string; state?: string }) {
  return <div className={g.hero} data-testid={testId} data-state={state}>
    <div className={g.ghostMat} aria-hidden><b /><b /><b /><b /></div>
    <div className={g.heroCore}>
      <span className={g.heroIcon} aria-hidden>{icon}</span>
      <h3 className={g.heroTitle}>{title}</h3>
      {children ? <div className={cx(ui.hint, g.heroText)}>{children}</div> : null}
      {actions ? <div className={g.heroActions}>{actions}</div> : null}
    </div>
  </div>;
}

