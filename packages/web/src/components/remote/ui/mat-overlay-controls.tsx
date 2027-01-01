"use client";

import { useId, type CSSProperties } from "react";
import { Lock } from "lucide-react";
import {
  MAT_OVERLAY_SKINS,
  MAT_OVERLAY_OPACITY_MIN,
  MAT_OVERLAY_OPACITY_MAX,
  useMatOverlaySkin,
  useMatOverlayOwner,
  isMatOverlaySkinAvailable,
  setMatOverlaySkin,
  useMatOverlayOpacity,
  setMatOverlayOpacity,
  type MatOverlaySkinId,
} from "@/lib/remote/mat-overlay-skins";
import { isRewardSkin, RewardSkinThumb } from "./pharaoh-overlay";
import css from "./mat-overlay-controls.module.css";

const MIN = Math.round(MAT_OVERLAY_OPACITY_MIN * 100), MAX = Math.round(MAT_OVERLAY_OPACITY_MAX * 100);

/** A small picture of each skin: one corner reticle and a zone edge in the skin's own colours. */
function SkinSwatch({ id }: { id: MatOverlaySkinId }) {
  if (isRewardSkin(id)) return <RewardSkinThumb skin={id} className={css.swatch} />;
  return <svg className={css.swatch} viewBox="0 0 28 28" aria-hidden="true" data-skin={id}>
    <rect x="1" y="1" width="26" height="26" rx="5" className={css.swatchBg} />
    {id === "solid-vision" ? <>
      <path d="M7,15V7H15" fill="none" stroke="var(--ink)" strokeWidth="1.4" />
      <path d="M10,12V10H12" fill="none" stroke="#53e2ff" strokeWidth="1.1" />
      <path d="M21,13V21H13" fill="none" stroke="#53e2ff" strokeWidth="1.4" />
    </> : id === "shadow-tablet" ? <>
      <rect x="6" y="6" width="16" height="16" rx="2" fill="rgb(28 20 66 / .9)" stroke="var(--accent-hi)" strokeWidth="1" />
      <path d="M6,3L9,6L6,9L3,6Z M22,19L25,22L22,25L19,22Z" fill="#8f7aff" />
    </> : <>
      <path d="M6,16V10H8V8H10V6H16" fill="none" stroke="var(--pen-ink)" strokeWidth="1.2" />
      <path d="M22,12V18H20V20H18V22H12" fill="none" stroke="var(--pen-ink)" strokeWidth="1.2" />
      <circle cx="14" cy="14" r="3" fill="none" stroke="#64a8ff" strokeWidth="1" />
    </>}
  </svg>;
}

/**
 * DuelCam playmat overlay settings: opacity and the overlay style.
 * Browser-local presentation only. A style this viewer may not use shows a lock; one line under the tiles says "Coming soon".
 */
export function MatOverlayControls({ compact = false }: { compact?: boolean }) {
  const skin = useMatOverlaySkin(), opacity = useMatOverlayOpacity(), owner = useMatOverlayOwner();
  const pct = Math.round(opacity * 100);
  const id = useId(), opacityId = `${id}-opacity`, styleId = `${id}-style`;
  const fill = { "--fill": `${((pct - MIN) / (MAX - MIN)) * 100}%` } as CSSProperties;
  return <div className={css.root} data-compact={compact || undefined} data-testid="mat-overlay-controls">
    <div className={css.field}>
      <div className={css.head}>
        <label className={css.label} htmlFor={opacityId}>Overlay opacity</label>
        <output className={css.value} htmlFor={opacityId} data-testid="mat-overlay-opacity-value">{pct}%</output>
      </div>
      <input id={opacityId} type="range" className={css.slider} style={fill}
        min={MIN} max={MAX} step={5} value={pct} aria-valuetext={`${pct}%`} data-testid="mat-overlay-opacity"
        onChange={event => setMatOverlayOpacity(Number(event.currentTarget.value) / 100)} />
    </div>
    <div className={css.field}>
      <span className={css.label} id={styleId}>Overlay style</span>
      <div className={css.skins} role="group" aria-labelledby={styleId} data-testid="mat-overlay-skins">
        {MAT_OVERLAY_SKINS.map(item => {
          const locked = !isMatOverlaySkinAvailable(item.id, owner), active = !locked && skin === item.id;
          return <button key={item.id} type="button" className={css.skin} disabled={locked} aria-pressed={active}
            data-locked={locked || undefined} data-testid={`mat-overlay-skin-${item.id}`}
            title={locked ? `${item.label} · Locked · Coming soon` : item.label} onClick={() => { if (!locked) setMatOverlaySkin(item.id); }}>
            <SkinSwatch id={item.id} />
            <span className={css.skinName}>{item.label}</span>
            {locked ? <span className={css.lockTag}><Lock size={10} strokeWidth={2.4} aria-hidden="true" /><span className={css.srOnly}>Locked · Coming soon</span></span> : null}
          </button>;
        })}
      </div>
      {MAT_OVERLAY_SKINS.some(item => !isMatOverlaySkinAvailable(item.id, owner))
        ? <p className={css.soon}><Lock size={11} strokeWidth={2.2} aria-hidden="true" /> Locked styles: Coming soon</p> : null}
    </div>
  </div>;
}
