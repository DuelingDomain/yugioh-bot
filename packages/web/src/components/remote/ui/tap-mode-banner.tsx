"use client";

import { useSyncExternalStore } from "react";
import { readTapReason } from "@/lib/remote/tap-offer";
import { useCardDetection } from "@/lib/remote/zone-grid";
import s from "./remote-ui.module.css";

/**
 * My own feed while Auto-detect is off: the board follows no card, so nothing is placed until I tap one.
 * It is a strip under the video box, never over it: a tap on the feed is the only way to read a card.
 * The Advanced setting is available in the camera controls.
 */
export function TapModeBanner({ playerId }: { playerId?: number }) {
  const detection = useCardDetection();
  const stored = useSyncExternalStore(() => () => undefined, () => readTapReason(playerId), () => null);
  if (!detection || detection.autoDetect) return null;
  const reason = stored === "slow" ? "Switched because this computer looked slow." : stored === "player" ? "You turned it off on this computer." : null;
  const main = "Auto-detect off — cards are read only when you tap";
  return <div className={s.tapBanner} role="status" data-testid="tap-off-banner" title={reason ? `${main}. ${reason}` : main}>
    <span className={s.tapBannerText}><b>{main}</b> Use the virtual field to move cards.{reason ? <span data-testid="tap-off-reason"> {reason}</span> : null}</span>
  </div>;
}

/**
 * Another player's feed, for me or a spectator: their Auto-detect is off, so their board may not follow their mat.
 * While they switch back to auto-detect the board is still catching up, and the chip says that instead.
 */
export function TapModeChip({ name, syncing = false }: { name: string; syncing?: boolean }) {
  return <span className={`${s.ctag} ${s.tapChip}`} title={syncing ? `${name} turned Auto-detect on and has not synced their board yet.` : `${name} has Auto-detect off: their cards are read only when someone taps them.`} tabIndex={0} data-testid="feed-tap-tag">{syncing ? "Waiting for owner to sync" : "Tap mode — auto-detect off"}</span>;
}

/**
 * Other seats see a list of the player's public cards while their camera is in Tap mode.
 * LP, hand, Graveyard and Banished stay. The player can change the mode under Advanced.
 */
export function TapBoardNote({ underLp = false }: { /** The note sits right under this seat's LP row, so it keeps its own spacing from the LP bar. */ underLp?: boolean }) {
  return <div className={underLp ? `${s.tapBoardOff} ${s.tapUnderLp}` : s.tapBoardOff} role="status" data-testid="tap-board-off">
    <span className={s.tapBoardText} title="Board off — Tap mode. Cards are read only when tapped."><b>Board off — Tap mode.</b><span className={s.tapBoardMore}> Cards are read only when tapped.</span></span>
  </div>;
}
