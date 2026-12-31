"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type CSSProperties } from "react";
import { CommandDeckTopHud, type CommandDeckTopHudProps } from "./CommandDeckTopHud";
import { CommandDeckStage, type CommandDeckStageProps } from "./CommandDeckStage";
import { DEFAULT_PIP_PREFS, readPipPrefs, writePipPrefs, type PipLayout, type PipPrefs } from "./pip-state";
import s from "../remote-ui.module.css";
import cd from "./command-deck.module.css";

/** Bottom-left notice stack: inset from the edges, its width (remote-ui.module.css) and the space to keep from the dock. */
const NOTICE_LEFT = 16;
const NOTICE_WIDTH = 280;
const NOTICE_GAP = 8;

export type CommandDeckShellProps = {
  topHud: Omit<CommandDeckTopHudProps, "layout1v1">;
  stage: Omit<CommandDeckStageProps, "pipPrefs" | "onPipPrefsChange" | "onSplit">;
  bottomBar: ReactNode;
  departureSlot?: ReactNode;
  classicTop?: ReactNode;
};

export function CommandDeckShell({
  topHud,
  stage,
  bottomBar,
  departureSlot,
  classicTop,
}: CommandDeckShellProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = rootRef.current;
    const hud = root?.querySelector<HTMLElement>('[data-testid="cd-top-hud"]');
    if (!root || !hud) return;
    const measure = () => root.style.setProperty("--cd-top-safe", `${Math.max(60, hud.offsetTop + hud.offsetHeight + 10)}px`);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(hud);
    return () => observer.disconnect();
  }, [stage.fieldOpen]);
  // Card notices sit bottom-left. When the centred dock reaches under them, they rise above it.
  const hasDock = !!bottomBar;
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const dock = stage.fieldOpen ? null : root.querySelector<HTMLElement>('[data-testid="cd-dock-wrap"]');
    const measure = () => {
      const box = dock?.getBoundingClientRect();
      const frame = root.getBoundingClientRect();
      const meets = !!box?.width && box.left - frame.left < NOTICE_LEFT + NOTICE_WIDTH + NOTICE_GAP;
      root.style.setProperty("--cd-notice-bottom", `${meets ? Math.ceil(frame.bottom - box!.top) + NOTICE_GAP : NOTICE_LEFT}px`);
      // The dock lies over the bottom of a full camera: that camera's own controls stay above it.
      root.style.setProperty("--cd-dock-inset", `${box?.height ? Math.ceil(frame.bottom - box.top) : 0}px`);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    if (dock) observer.observe(dock);
    return () => observer.disconnect();
  }, [stage.fieldOpen, hasDock]);
  const [pipPrefs, setPipPrefs] = useState<PipPrefs>(DEFAULT_PIP_PREFS);

  useEffect(() => {
    setPipPrefs(readPipPrefs());
  }, []);

  const updatePipPrefs = useCallback((next: PipPrefs) => {
    setPipPrefs(next);
    writePipPrefs(next);
  }, []);

  const setLayout = useCallback((layout: PipLayout) => {
    // Field temporarily displays Split without overwriting the prior camera layout.
    if (topHud.field?.open) {
      if (layout === "split") return;
      topHud.field.onToggle();
    }
    setPipPrefs(prev => {
      const next = { ...prev, layout };
      writePipPrefs(next);
      return next;
    });
  }, [topHud.field]);

  const toggleSplit = useCallback(() => {
    setPipPrefs(prev => {
      const next: PipPrefs = { ...prev, layout: prev.layout === "pip" ? "split" : "pip" };
      writePipPrefs(next);
      return next;
    });
  }, []);

  const is1v1 = stage.seatIds.length === 2 && !stage.practice;

  return (
    <div ref={rootRef} className={stage.fieldOpen ? s.shell : cd.cdRoot} data-command-deck={stage.fieldOpen ? undefined : ""} data-pip-corner={stage.fieldOpen ? undefined : pipPrefs.corner} style={{ "--cd-pip-width": `${pipPrefs.widthPx}px` } as CSSProperties} data-testid={stage.fieldOpen ? "classic-field-shell" : "command-deck-shell"}>
      {departureSlot}
      {stage.fieldOpen ? classicTop : <CommandDeckTopHud
        {...topHud}
        layout1v1={is1v1 ? { value: stage.fieldOpen ? "split" : pipPrefs.layout, onChange: setLayout } : undefined}
      />}
      <CommandDeckStage
        {...stage}
        pipPrefs={pipPrefs}
        onPipPrefsChange={updatePipPrefs}
        onSplit={toggleSplit}
      />
      {stage.fieldOpen ? bottomBar : bottomBar ? (
        <div className={cd.dockWrap} data-command-deck="" data-testid="cd-dock-wrap">
          {bottomBar}
        </div>
      ) : null}
      {stage.fieldOpen ? null : <div className={cd.notices} data-cd-notices="" data-testid="cd-notices" />}
    </div>
  );
}
