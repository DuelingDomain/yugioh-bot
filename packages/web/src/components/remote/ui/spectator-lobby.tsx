"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import useSWR from "swr";
import { Camera, CameraOff, Check, CheckCircle2, CircleDashed, Copy, Crown, Plus, UserPlus } from "lucide-react";
import { normalizeRemoteFormat, remoteConfiguredMatchMinutes, type RemoteRoom } from "@yugidraft/shared/remote";
import { duelFontClasses } from "@/components/duel/fonts";
import { cx, SheetButton, sheetButtonClass, sheetPage } from "@/components/duel/sheet-ui";
import ui from "@/components/duel/sheet-ui.module.css";
import { inActivity, remotePath } from "@/lib/activity/runtime";
import { useActivityTableSlot } from "@/lib/activity/table-slot";
import { remoteApi, tabId } from "./api";
import { createOwnTable, remoteFormatName, remoteMatchTimeLabel, remoteTableHref } from "./create";
import type { RoomController } from "./use-remote-room";
import v from "./spectator-lobby.module.css";

/** The leave links free the slot at once. A closed tab or a reload keeps it until the poll time ends, so a reload cannot lose it to the next person. */
export const stopWatching = (slug: string) => fetch(`/api/remote/${slug}/spectate?tab=${tabId}`, { method: "DELETE", keepalive: true }).catch(() => undefined);

/**
 * A watcher's page before the table starts: the table's settings, every seat, and what the person can do next.
 * It shows no video; the camera state of a seat comes from the lobby checklist (`/cameras`).
 */
export function SpectatorLobby({ ctl, room }: { ctl: RoomController; room: RemoteRoom }) {
  const router = useRouter();
  // DuelCam: the voice channel's table offers its open seats to the channel, private too (the channel is its invite).
  const activity = useActivityTableSlot();
  const voice = !!activity?.voiceTable;
  const closed = room.status === "ended";
  const open = closed ? 0 : room.seatCount - room.seats.length;
  const joinable = open > 0 && (room.visibility !== "private" || voice);
  const cameras = useSWR(closed ? null : `remote-cameras:${room.slug}`, () => remoteApi<{ on: number[]; manual: number[] }>(`/${room.slug}/cameras`), { refreshInterval: 5000 }).data;
  const [copied, setCopied] = useState<"" | "done" | "manual">("");
  const [creating, setCreating] = useState(false);
  const [problem, setProblem] = useState("");

  const copy = async () => { try { await navigator.clipboard.writeText(room.slug); setCopied("done"); } catch { setCopied("manual"); } };
  const startOwn = async () => {
    setCreating(true); setProblem("");
    try {
      const created = await createOwnTable();
      await stopWatching(room.slug);
      // The website table page needs a full document load (cross-origin isolation); the Activity stays in its frame.
      if (inActivity()) router.push(remoteTableHref(created.slug)); else window.location.assign(remoteTableHref(created.slug));
    } catch (error) { setProblem(error instanceof Error && error.message ? error.message : "Could not start a new table."); setCreating(false); }
  };

  const facts = [
    remoteFormatName((room.format ?? normalizeRemoteFormat()).id),
    room.seatCount === 2 ? "1v1" : `${room.seatCount}-way`,
    `Match timer · ${remoteMatchTimeLabel(remoteConfiguredMatchMinutes(room.state.match?.clock) ?? 0)}`,
    room.visibility === "private" ? "Private" : "Open",
    `${room.spectatorCount ?? 0} watching`,
  ];
  const problemText = problem || ctl.error;

  return <div className={`${duelFontClasses} ${sheetPage}`} data-testid="spectator-lobby"><main className={v.page}>
    <header className={v.head}>
      <h1 className={v.title}>Remote table</h1>
      {activity ? <activity.Actions variant="sheet" /> : null}
    </header>
    <ul className={v.facts} aria-label="Table settings" data-testid="spectator-facts">
      {facts.map(fact => <li key={fact} className={ui.chip}>{fact}</li>)}
    </ul>
    <div className={v.code}>
      <span className={v.codeText}>Table code <b data-testid="spectator-code">{room.slug}</b></span>
      <SheetButton size="sm" kind="quiet" onClick={() => void copy()} data-testid="spectator-copy-code">
        {copied === "done" ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}{copied === "done" ? "Copied" : "Copy code"}</SheetButton>
    </div>
    {copied === "manual" ? <p className={ui.hint}>Copy did not work. Select the code and copy it.</p> : null}
    <p role="status" className={v.status}><span className={v.badge} data-testid="spectator-badge">Spectator</span>{closed ? "The host closed this table." : "Waiting for the table to start."}</p>
    {closed ? null : <ol className={v.seats} aria-label="Seats">{Array.from({ length: room.seatCount }, (_, index) => {
      const seat = room.seats.find(item => item.seat === index);
      if (!seat) return <li key={index} className={cx(v.seat, v.empty)} data-testid={`spectator-seat-${index}`}>
        <span className={v.who}><UserPlus size={16} strokeWidth={1.6} aria-hidden /><span className={v.name}>Open seat</span></span>
      </li>;
      const host = room.createdBy != null && seat.userId === room.createdBy;
      const manual = !!cameras?.manual?.includes(index);
      const cameraReady = !manual && (seat.ready || !!cameras?.on?.includes(index));
      const Camera_ = manual ? CameraOff : Camera;
      const Ready = seat.ready ? CheckCircle2 : CircleDashed;
      return <li key={index} className={v.seat} data-testid={`spectator-seat-${index}`}>
        <span className={v.who}><span className={v.name}>{seat.displayName}</span>
          {host ? <Crown size={14} strokeWidth={1.9} className={v.crown} aria-label="Host" data-testid="spectator-host-crown" /> : null}</span>
        <span className={v.states}>
          {seat.bot ? null : <span className={cx(v.state, cameraReady && v.on)}><Camera_ size={14} strokeWidth={1.7} aria-hidden />{manual ? "No camera" : cameraReady ? "Camera ready" : "Setting up"}</span>}
          <span className={cx(v.state, seat.ready && v.on)}><Ready size={14} strokeWidth={1.7} aria-hidden />{seat.ready ? "Ready" : "Not ready"}</span>
        </span>
      </li>;
    })}</ol>}
    {problemText ? <p role="alert" className={ui.alert}>{problemText}</p> : null}
    <div className={v.actions}>
      {/* A private table has no seat for an admin who watches it: only a public table offers one. */}
      {joinable ? <SheetButton kind="primary" size="lg" block disabled={ctl.busy || creating} data-testid="spectator-join-seat" onClick={() => void ctl.operation("seat")}>Take seat · {open} open</SheetButton> : null}
      <SheetButton kind={joinable ? "secondary" : "primary"} size="lg" block loading={creating} disabled={creating} data-testid="spectator-new-table" onClick={() => void startOwn()}><Plus size={16} strokeWidth={1.7} aria-hidden />Start a new table</SheetButton>
      <a href={remotePath("/duels")} className={sheetButtonClass("quiet", "sm")} data-testid="spectator-my-tables" onClick={() => void stopWatching(room.slug)}>My tables &amp; history</a>
    </div>
  </main></div>;
}
