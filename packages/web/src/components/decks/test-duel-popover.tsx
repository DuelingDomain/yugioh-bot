"use client";

import { useMemo } from "react";
import { Swords, X } from "lucide-react";
import { SvButton, SvCheck } from "@/components/sheet";
import { Popover } from "./import-popover";
import styles from "./editor.module.css";
import type { TestDuelPrefs } from "./test-duel";

/** The "Test duel" button of the deck editor. Supports random hand or YGO Omega-style custom opening hand (up to 5 cards). */
export function TestDuelPopover({ open, onOpenChange, disabled, busy, error, prefs, onPrefsChange, mainCodes = [], cardName, customHand = [], onCustomHandChange, onStart }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled: boolean;
  busy: boolean;
  error: string | null;
  prefs: TestDuelPrefs;
  onPrefsChange: (prefs: TestDuelPrefs) => void;
  mainCodes?: readonly number[];
  cardName?: (code: number) => string;
  customHand?: readonly number[];
  onCustomHandChange?: (codes: number[]) => void;
  onStart: () => void;
}) {
  const poolCounts = useMemo(() => {
    const counts = new Map<number, number>();
    for (const code of mainCodes) counts.set(code, (counts.get(code) ?? 0) + 1);
    return [...counts.entries()].map(([code, total]) => ({ code, total, name: cardName?.(code) ?? `Card ${code}` }));
  }, [mainCodes, cardName]);

  const pickedCounts = useMemo(() => {
    const counts = new Map<number, number>();
    for (const code of customHand) counts.set(code, (counts.get(code) ?? 0) + 1);
    return counts;
  }, [customHand]);

  return (
    <Popover
      label="Test duel"
      dialogLabel="Test duel against a bot"
      icon={<Swords className="ic sm" aria-hidden />}
      open={open}
      onOpenChange={onOpenChange}
      disabled={disabled}
      align="start"
    >
      <p className={styles["de-pop-h"]}>Test duel</p>
      <p className="small">Play this deck against a bot immediately. Unranked, no stats saved.</p>
      <SvCheck
        label="Random opening hand"
        hint={prefs.shuffle ? "Draws 5 random cards from your Main Deck." : "Pick up to 5 opening hand cards below (unfilled slots draw randomly)."}
        checked={prefs.shuffle}
        disabled={busy}
        onChange={(event) => onPrefsChange({ ...prefs, shuffle: event.target.checked })}
      />
      {!prefs.shuffle && onCustomHandChange ? (
        <div className={styles["de-hand-pick"]} data-testid="test-duel-custom-hand">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span className="small">Opening hand ({customHand.length}/5)</span>
            {customHand.length > 0 ? (
              <SvButton variant="quiet" disabled={busy} onClick={() => onCustomHandChange([])}>Clear</SvButton>
            ) : null}
          </div>
          {customHand.length > 0 ? (
            <div className={styles["de-hand-slots"]}>
              {customHand.map((code, index) => (
                <button
                  key={`${code}-${index}`}
                  type="button"
                  className={styles["de-hand-chip"]}
                  disabled={busy}
                  title="Remove from opening hand"
                  onClick={() => onCustomHandChange(customHand.filter((_, i) => i !== index))}
                >
                  <span>{cardName?.(code) ?? code}</span>
                  <X size={11} aria-hidden />
                </button>
              ))}
            </div>
          ) : null}
          <div className={styles["de-hand-pool"]} role="group" aria-label="Choose opening hand cards">
            {poolCounts.map(({ code, total, name }) => {
              const used = pickedCounts.get(code) ?? 0;
              const left = total - used;
              return (
                <button
                  key={code}
                  type="button"
                  className={styles["de-hand-opt"]}
                  disabled={busy || customHand.length >= 5 || left <= 0}
                  onClick={() => onCustomHandChange([...customHand, code])}
                >
                  <span>{name}</span>
                  <span className="num">{left}/{total}</span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
      <SvCheck
        label="Go first"
        hint={prefs.goFirst ? "You take the first turn." : "The bot takes the first turn."}
        checked={prefs.goFirst}
        disabled={busy}
        onChange={(event) => onPrefsChange({ ...prefs, goFirst: event.target.checked })}
      />
      {error ? <p role="alert" className={styles.errorText}>{error}</p> : null}
      <div className={styles["de-pop-a"]}>
        <SvButton variant="quiet" disabled={busy} onClick={() => onOpenChange(false)}>Cancel</SvButton>
        <SvButton variant="primary" data-autofocus aria-busy={busy || undefined} disabled={busy} onClick={onStart}>Start duel</SvButton>
      </div>
    </Popover>
  );
}
