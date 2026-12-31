"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import useSWR from "swr";
import { ConnectionState, type RemoteVideoTrack } from "livekit-client";
import { Bot, Camera, CameraOff, Check, CheckCircle2, CircleDashed, Copy, Crown, LoaderCircle, Plus, ShieldCheck, UserPlus } from "lucide-react";
import { normalizeRemoteFormat, remoteConfiguredMatchMinutes, type RemoteRoom, type RemoteSeat } from "@yugidraft/shared/remote";
import { duelFontClasses } from "@/components/duel/fonts";
import { cx, SheetButton, sheetButtonClass, sheetPage } from "@/components/duel/sheet-ui";
import ui from "@/components/duel/sheet-ui.module.css";
import room_ from "@/components/duel/room-lobby.module.css";
import { inActivity, remotePath } from "@/lib/activity/runtime";
import { useActivityTableSlot } from "@/lib/activity/table-slot";
import { SpectatorVideo, type SpectatorVideoSnapshot } from "@/lib/remote/spectator-video";
import { stopWatching } from "@/lib/remote/spectator-slot";
import { useNoPicture } from "./no-picture";
import { remoteApi } from "./api";
import { CameraSafetyControls, CameraSafetyProvider, HiddenFeed, SAFETY_SEAT_ATTR, useCameraSafety } from "./camera-safety";
import { createOwnTable, remoteFormatName, remoteMatchTimeLabel, remoteTableHref } from "./create";
import { COLORS } from "./model";
import type { RoomController } from "./use-remote-room";
import { SetupStatusCard } from "./setup-help/seat-status";
import type { SetupStatus } from "@/lib/remote/setup-help";
import r from "./lobby-room.module.css";
import g from "./activity-greenroom.module.css";
import v from "./spectator-lobby.module.css";

const SEAT_NAMES = ["Seat 1", "Seat 2", "Seat 3", "Seat 4"];
const EMPTY_VIDEO: SpectatorVideoSnapshot = { connection: ConnectionState.Disconnected, feeds: [], error: "" };
const noopSub = () => () => undefined;

export { stopWatching };

/** One seat's live camera preview tile in the spectator lobby. */
function SpectatorLobbyCamTile({
  index,
  seat,
  host,
  track,
  cameraReady,
  manual,
  connecting,
  video,
  snapshot,
}: {
  index: number;
  seat: RemoteSeat | undefined;
  host: boolean;
  track: RemoteVideoTrack | undefined;
  cameraReady: boolean;
  manual: boolean;
  connecting: boolean;
  video: SpectatorVideo | null;
  snapshot: SpectatorVideoSnapshot;
}) {
  const safety = useCameraSafety();
  const reportable = !!seat && !seat.bot && seat.userId != null;
  const veiled = reportable && !!safety?.hidden(index);
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !track || veiled) return;
    track.attach(el);
    return () => { track.detach(el); };
  }, [track, veiled]);

  const live = !!track && !veiled;
  const name = seat?.displayName ?? "Open seat";
  const waiting = useNoPicture(video, snapshot, index, name, !track && !veiled && reportable && cameraReady && !snapshot.needsClick);
  const ReadyIcon = seat?.ready ? CheckCircle2 : CircleDashed;

  return (
    <div
      className={cx(v.camTile, !seat && v.camTileEmpty)}
      data-testid={`spectator-cam-${index}`}
      data-live={live ? "true" : undefined}
      {...(reportable ? { [SAFETY_SEAT_ATTR]: index } : {})}
    >
      <div className={v.camStage}>
        {live ? (
          <>
            <video ref={videoRef} className={v.camVideo} autoPlay playsInline muted aria-label={`${name}'s camera`} />
            <span className={g.liveBadge}><i aria-hidden />Live</span>
          </>
        ) : veiled ? (
          <HiddenFeed seat={index} name={name} />
        ) : (
          <div className={v.camEmpty}>
            <span className={v.camEmptyIcon} aria-hidden>
              {!seat ? <UserPlus size={22} strokeWidth={1.5} /> : seat.bot ? <Bot size={22} strokeWidth={1.5} /> : manual ? <CameraOff size={22} strokeWidth={1.5} /> : cameraReady && connecting && !waiting.problem ? <LoaderCircle size={22} strokeWidth={1.6} className={v.spin} /> : <Camera size={22} strokeWidth={1.5} />}
            </span>
            <p className={v.camEmptyTitle}>{!seat ? "Open seat" : seat.bot ? "Test opponent" : manual ? "No camera" : waiting.problem ? "No video yet" : cameraReady ? "Connecting to camera…" : "Setting up camera…"}</p>
            <p className={v.camEmptySub}>{!seat ? `${SEAT_NAMES[index]} is open.` : seat.bot ? "No camera for test opponent." : manual ? "Playing without a camera." : waiting.problem || (cameraReady ? "Camera is live — waiting for video." : `${name} hasn't turned on their camera yet.`)}</p>
            {waiting.problem ? <SheetButton size="sm" kind="secondary" data-testid={`spectator-picture-retry-${index}`} onClick={waiting.retry}>Try again</SheetButton> : null}
          </div>
        )}
      </div>
      <div className={v.camBar}>
        <span className={v.camWho}>
          <i className={r.dot} style={{ background: `rgb(${COLORS[index]})` }} aria-hidden />
          <span className={v.camName}>{name}</span>
          {host ? <Crown size={13} strokeWidth={1.9} className={v.crown} aria-label="Host" /> : null}
        </span>
        <span className={v.camMeta}>
          {reportable && live ? <CameraSafetyControls seat={index} name={name} compact /> : null}
          {seat ? (
            <span className={cx(room_.status, seat.ready && room_.statusReady, g.status)}>
              <ReadyIcon size={13} strokeWidth={1.7} aria-hidden />{seat.ready ? "Ready" : "Not ready"}
            </span>
          ) : (
            <span className={cx(room_.status, g.status)}>{SEAT_NAMES[index]}</span>
          )}
        </span>
      </div>
    </div>
  );
}

/**
 * A watcher's green room before the table starts: live camera previews of the players setting up on the left,
 * and the seats, table settings, and actions on the right — matching the players' lobby view.
 */
export function SpectatorLobby({ ctl, room }: { ctl: RoomController; room: RemoteRoom }) {
  const router = useRouter();
  // DuelCam: the voice channel's table offers its open seats to the channel, private too (the channel is its invite).
  const activity = useActivityTableSlot();
  const voice = !!activity?.voiceTable;
  const closed = room.status === "ended";
  const open = closed ? 0 : room.seatCount - room.seats.length;
  const joinable = open > 0 && (room.visibility !== "private" || voice);
  const cameras = useSWR(closed ? null : `remote-cameras:${room.slug}`, () => remoteApi<{ on: number[]; manual: number[]; setup?: SetupStatus[] }>(`/${room.slug}/cameras`), { refreshInterval: 2000, dedupingInterval: 1000 }).data;
  const [copied, setCopied] = useState<"" | "done" | "manual">("");
  const [creating, setCreating] = useState(false);
  const [problem, setProblem] = useState("");

  // Connect receive-only video so spectators see players' cameras live as they set up in the lobby.
  const membersKey = JSON.stringify(room.seats.map(({ seat, userId }) => ({ seat, userId })));
  const [video, setVideo] = useState<SpectatorVideo | null>(null);
  useEffect(() => {
    if (closed) { setVideo(null); return; }
    const instance = new SpectatorVideo({ slug: room.slug, guildId: room.guildId, members: JSON.parse(membersKey) });
    setVideo(instance);
    void instance.connect();
    return () => { instance.dispose(); setVideo(null); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room.slug, room.guildId, closed]);
  useEffect(() => { video?.setMembers(JSON.parse(membersKey)); }, [video, membersKey]);
  const snapshot = useSyncExternalStore(video?.subscribe ?? noopSub, video?.getSnapshot ?? (() => EMPTY_VIDEO), () => EMPTY_VIDEO);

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
  const connecting = snapshot.connection === ConnectionState.Connecting || snapshot.connection === ConnectionState.Reconnecting;

  return (
    <CameraSafetyProvider slug={room.slug}>
      <div className={cx(duelFontClasses, sheetPage, g.page, v.shell)} data-testid="spectator-lobby">
        <header className={g.head}>
          <h1 className={g.title}>Remote table</h1>
          <ul className={cx(g.chips, v.facts)} aria-label="Table settings" data-testid="spectator-facts">
            {facts.map((fact, idx) => <li key={fact} className={cx(ui.chip, idx === 0 && ui.chipAccent)}>{fact}</li>)}
          </ul>
          <span className={g.note}><ShieldCheck size={14} strokeWidth={2} aria-hidden />Video is not recorded or saved.</span>
          <div className={g.headActions}>
            <span className={v.badge} data-testid="spectator-badge">Spectator</span>
            {activity ? <activity.Actions variant="sheet" /> : null}
          </div>
        </header>

        <div className={g.grid}>
          <section className={cx(g.room, v.camSection)} aria-label="Player cameras">
            {closed ? (
              <div className={v.closedCard} role="status">
                <p className={v.closedTitle}>The host closed this table.</p>
                <p className={ui.hint}>Start a new table or return to your tables and history.</p>
              </div>
            ) : (
              <>
                {snapshot.needsClick ? (
                  <div className={v.retryBanner} role="status">
                    <span>{snapshot.error}</span>
                    <SheetButton size="sm" kind="secondary" onClick={() => video?.retry()}>Show video here</SheetButton>
                  </div>
                ) : null}
                <div className={v.camGrid} data-count={room.seatCount} data-testid="spectator-cam-grid">
                  {Array.from({ length: room.seatCount }, (_, index) => {
                    const seat = room.seats.find(item => item.seat === index);
                    const host = !!seat && room.createdBy != null && seat.userId === room.createdBy;
                    const manual = !!cameras?.manual?.includes(index);
                    const cameraReady = !manual && (!!seat?.ready || !!cameras?.on?.includes(index));
                    const track = snapshot.feeds.find(feed => feed.seat === index)?.video;
                    return (
                      <SpectatorLobbyCamTile
                        key={index}
                        index={index}
                        seat={seat}
                        host={host}
                        track={track}
                        cameraReady={cameraReady}
                        manual={manual}
                        connecting={connecting}
                        video={video}
                        snapshot={snapshot}
                      />
                    );
                  })}
                </div>
              </>
            )}
          </section>

          <aside className={g.panel} aria-label="Match">
            <div className={g.panelBody}>
              <div className={v.statusRow} role="status">
                <span className={v.statusText}>{closed ? "The host closed this table." : "Waiting for the table to start."}</span>
                {ctl.realtime ? <span className={room_.presence} data-present={ctl.realtime === "Connected"}><i aria-hidden />{ctl.realtime}</span> : null}
              </div>

              <div className={v.code}>
                <span className={v.codeText}>Table code <b data-testid="spectator-code">{room.slug}</b></span>
                <SheetButton size="sm" kind="quiet" onClick={() => void copy()} data-testid="spectator-copy-code">
                  {copied === "done" ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}{copied === "done" ? "Copied" : "Copy code"}
                </SheetButton>
              </div>
              {copied === "manual" ? <p className={ui.hint}>Copy did not work. Select the code and copy it.</p> : null}

              {closed ? null : (
                <ol className={g.seats} aria-label="Seats">
                  {Array.from({ length: room.seatCount }, (_, index) => {
                    const seat = room.seats.find(item => item.seat === index);
                    if (!seat) {
                      return (
                        <li key={index} className={cx(g.seat, g.seatOpen)} data-testid={`spectator-seat-${index}`}>
                          <div className={g.seatRow}>
                            <span className={cx(room_.avatar, g.avatar)} aria-hidden><UserPlus size={16} strokeWidth={1.5} /></span>
                            <span className={g.seatText}>
                              <span className={g.seatName}>Open seat</span>
                              <span className={g.seatMeta}>{SEAT_NAMES[index]}</span>
                            </span>
                            <span className={g.seatState}>
                              <span className={cx(room_.status, g.status)}><CircleDashed size={14} strokeWidth={1.6} aria-hidden />Waiting</span>
                            </span>
                          </div>
                        </li>
                      );
                    }
                    const host = room.createdBy != null && seat.userId === room.createdBy;
                    const manual = !!cameras?.manual?.includes(index);
                    const hasVideo = snapshot.feeds.some(feed => feed.seat === index);
                    const cameraReady = !manual && (hasVideo || seat.ready || !!cameras?.on?.includes(index));
                    const Camera_ = manual ? CameraOff : Camera;
                    const status = seat.ready ? undefined : cameras?.setup?.find(item => item.seat === index);
                    const Ready = seat.ready ? CheckCircle2 : CircleDashed;
                    return (
                      <li key={index} className={g.seat} data-testid={`spectator-seat-${index}`} data-ready={seat.ready ? "true" : "false"}>
                        <div className={g.seatRow}>
                          <span className={cx(room_.avatar, g.avatar)} aria-hidden>
                            {seat.bot ? <Bot size={16} strokeWidth={1.5} /> : (seat.displayName.trim()[0] ?? "?").toUpperCase()}
                          </span>
                          <span className={g.seatText}>
                            <span className={g.seatName} style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                              {seat.displayName}
                              {host ? <Crown size={14} strokeWidth={1.9} className={v.crown} aria-label="Host" data-testid="spectator-host-crown" /> : null}
                            </span>
                            <span className={g.seatMeta}>
                              <i className={r.dot} style={{ background: `rgb(${COLORS[index]})` }} aria-hidden />
                              {SEAT_NAMES[index]}
                              {seat.bot ? " · Test opponent" : ""}
                            </span>
                          </span>
                          <span className={g.seatState}>
                            {seat.bot ? null : (
                              <span className={cx(v.state, cameraReady && v.on)}>
                                <Camera_ size={13} strokeWidth={1.7} aria-hidden />
                                {manual ? "No camera" : cameraReady ? "Camera ready" : "Setting up"}
                              </span>
                            )}
                            <span className={cx(room_.status, seat.ready && room_.statusReady, g.status)}>
                              <Ready size={14} strokeWidth={1.7} aria-hidden />{seat.ready ? "Ready" : "Not ready"}
                            </span>
                          </span>
                        </div>
                        {status ? <SetupStatusCard item={status} /> : null}
                      </li>
                    );
                  })}
                </ol>
              )}

              {problemText ? <p role="alert" className={ui.alert}>{problemText}</p> : null}
            </div>

            <div className={cx(g.cta, v.actions)}>
              {/* A private table has no seat for an admin who watches it: only a public table offers one. */}
              {joinable ? <SheetButton kind="primary" size="lg" block disabled={ctl.busy || creating} data-testid="spectator-join-seat" onClick={() => void ctl.operation("seat")}>Take seat · {open} open</SheetButton> : null}
              <SheetButton kind={joinable ? "secondary" : "primary"} size="lg" block loading={creating} disabled={creating} data-testid="spectator-new-table" onClick={() => void startOwn()}><Plus size={16} strokeWidth={1.7} aria-hidden />Start a new table</SheetButton>
              <a href={remotePath("/duels")} className={sheetButtonClass("quiet", "sm")} data-testid="spectator-my-tables" onClick={() => void stopWatching(room.slug)}>My tables &amp; history</a>
            </div>
          </aside>
        </div>
      </div>
    </CameraSafetyProvider>
  );
}
