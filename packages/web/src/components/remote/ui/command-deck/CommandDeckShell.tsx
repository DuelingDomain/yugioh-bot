"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { CommandDeckTopHud, type CommandDeckTopHudProps } from "./CommandDeckTopHud";
import { CommandDeckStage, type CommandDeckStageProps } from "./CommandDeckStage";
import { readPipPrefs, writePipPrefs, type PipLayout, type PipPrefs } from "./pip-state";
import cd from "./command-deck.module.css";

export type CommandDeckShellProps = {
  topHud: Omit<CommandDeckTopHudProps, "layout1v1">;
  stage: Omit<CommandDeckStageProps, "pipPrefs" | "onPipPrefsChange" | "onSplit">;
  bottomBar: ReactNode;
  departureSlot?: ReactNode;
};

export function CommandDeckShell({
  topHud,
  stage,
  bottomBar,
  departureSlot,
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
  }, []);
  const [pipPrefs, setPipPrefs] = useState<PipPrefs>(() => readPipPrefs());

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
    <div ref={rootRef} className={cd.cdRoot} data-command-deck="" data-testid="command-deck-shell">
      {departureSlot}
      <CommandDeckTopHud
        {...topHud}
        layout1v1={is1v1 ? { value: stage.fieldOpen ? "split" : pipPrefs.layout, onChange: setLayout } : undefined}
      />
      <CommandDeckStage
        {...stage}
        pipPrefs={pipPrefs}
        onPipPrefsChange={updatePipPrefs}
        onSplit={toggleSplit}
      />
      {bottomBar ? (
        <div className={cd.dockWrap} data-command-deck="" data-testid="cd-dock-wrap">
          {bottomBar}
        </div>
      ) : null}
    </div>
  );
}
