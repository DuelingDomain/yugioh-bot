"use client";

import { useId, type CSSProperties } from "react";
import { Lock } from "lucide-react";
import {
  MAT_OVERLAY_SKINS,
  MAT_OVERLAY_OPACITY_MIN,
  MAT_OVERLAY_OPACITY_MAX,
  useMatOverlaySkin,
  setMatOverlaySkin,
  useMatOverlayOpacity,
  setMatOverlayOpacity,
  useMatCornerGlyphs,
  setMatCornerGlyphs,
  type MatOverlaySkinId,
} from "@/lib/remote/mat-overlay-skins";
import css from "./mat-overlay-controls.module.css";

const MIN = Math.round(MAT_OVERLAY_OPACITY_MIN * 100), MAX = Math.round(MAT_OVERLAY_OPACITY_MAX * 100);

/** A small picture of each skin: one corner reticle and a zone edge in the skin's own colours. */
function SkinSwatch({ id }: { id: MatOverlaySkinId }) {
  return <svg className={css.swatch} viewBox="0 0 28 28" aria-hidden="true" data-skin={id}>
    <rect x="1" y="1" width="26" height="26" rx="5" className={css.swatchBg} />
    {id === "solid-vision" ? <>
      <path d="M7,15V7H15" fill="none" stroke="#f6e9c6" strokeWidth="1.4" />
      <path d="M10,12V10H12" fill="none" stroke="#53e2ff" strokeWidth="1.1" />
      <path d="M21,13V21H13" fill="none" stroke="#53e2ff" strokeWidth="1.4" />
    </> : id === "shadow-tablet" ? <>
      <rect x="6" y="6" width="16" height="16" rx="2" fill="rgb(28 20 66 / .9)" stroke="#d6b46a" strokeWidth="1" />
      <path d="M6,3L9,6L6,9L3,6Z M22,19L25,22L22,25L19,22Z" fill="#8f7aff" />
    </> : <>
      <path d="M6,16V10H8V8H10V6H16" fill="none" stroke="#f3d68a" strokeWidth="1.2" />
      <path d="M22,12V18H20V20H18V22H12" fill="none" stroke="#f3d68a" strokeWidth="1.2" />
      <circle cx="14" cy="14" r="3" fill="none" stroke="#64a8ff" strokeWidth="1" />
    </>}
  </svg>;
}

/**
 * DuelCam playmat overlay settings: opacity, corner alignment glyphs and the overlay style.
 * Browser-local presentation only. Future styles show as Locked with "Coming soon".
 */
export function MatOverlayControls({ compact = false }: { compact?: boolean }) {
  const skin = useMatOverlaySkin(), opacity = useMatOverlayOpacity(), glyphs = useMatCornerGlyphs();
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
    <div className={css.toggleRow}>
      <span className={css.text}><span className={css.label}>Corner alignment glyphs</span>
        {compact ? null : <small className={css.note}>Shows 4 corner marks to help align your mat.</small>}</span>
      <button type="button" role="switch" aria-checked={glyphs} aria-label="Corner alignment glyphs" className={css.switch} data-testid="mat-corner-glyphs"
        title="Shows 4 corner marks to help align your mat." onClick={() => setMatCornerGlyphs(!glyphs)} />
    </div>
    <div className={css.field}>
      <span className={css.label} id={styleId}>Overlay style</span>
      <div className={css.skins} role="group" aria-labelledby={styleId} data-testid="mat-overlay-skins">
        {MAT_OVERLAY_SKINS.map(item => {
          const locked = item.state === "locked", active = !locked && skin === item.id;
          return <button key={item.id} type="button" className={css.skin} disabled={locked} aria-pressed={active}
            data-locked={locked || undefined} data-active={active || undefined} data-testid={`mat-overlay-skin-${item.id}`}
            title={locked ? `${item.label} · Locked · Coming soon` : item.label} onClick={() => { if (!locked) setMatOverlaySkin(item.id); }}>
            <SkinSwatch id={item.id} />
            <span className={css.skinName}>{item.label}</span>
            {locked ? <span className={css.lockTag}><Lock size={11} strokeWidth={2.2} aria-hidden="true" /><span className={css.srOnly}>Locked · </span>Coming soon</span>
              : active ? <span className={css.activeTag}>Active</span> : null}
          </button>;
        })}
      </div>
    </div>
  </div>;
}
