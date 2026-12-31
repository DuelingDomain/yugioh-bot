"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { type RemoteRoom } from "@yugidraft/shared/remote";
import { Check, Link2 } from "lucide-react";
import { cx, SheetButton, sheetButtonClass } from "@/components/duel/sheet-ui";
import ui from "@/components/duel/sheet-ui.module.css";
import type { RemoteTournamentLink } from "@/lib/remote-tournament-link";
import type { RoomController } from "./use-remote-room";
import { deckFailedKey, useSavedDecks } from "./create";
import { remoteRetentionNotice } from "./retention-notice";
import { EMPTY_SETUP, type LobbySetup } from "./lobby-setup";
import r from "./lobby-room.module.css";
import { useCameraHeartbeat } from "./camera-heartbeat";
import { NO_CAMERA_ENABLED } from "./hidden-controls";
import { publicOrigin, remotePath } from "@/lib/activity/runtime";
import { useActivityTableSlot } from "@/lib/activity/table-slot";
import { useLobbyRules } from "./lobby-rules";
import { GreenRoomLobby } from "./green-room-lobby";
import { PracticeLobby } from "./practice-lobby";
import { isPracticeRoom } from "./practice";

/** Copies the link of this table. Same control as the online lobby's Copy invite. */
function CopyInvite({ slug }: { slug: string }) {
  const [copied, setCopied] = useState(false);
  const [manual, setManual] = useState<string | null>(null);
  const timer = useRef(0);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return <div className={r.invite}>
    <SheetButton size="sm" data-testid="copy-invite" onClick={async () => {
      // The website link: a friend outside Discord opens it in a browser (in the Activity the frame origin is discordsays.com).
      const href = new URL(`/duels/remote/${slug}`, publicOrigin()).href;
      try { await navigator.clipboard.writeText(href); setCopied(true); setManual(null); window.clearTimeout(timer.current); timer.current = window.setTimeout(() => setCopied(false), 2000); }
      catch { setCopied(false); setManual(href); }
    }}>
      {copied ? <Check size={15} strokeWidth={1.7} aria-hidden /> : <Link2 size={15} strokeWidth={1.7} aria-hidden />}
      {copied ? "Invite copied" : "Copy invite"}
    </SheetButton>
    {manual ? <label className={r.manual}>Clipboard unavailable. Copy this invite:
      <input className={ui.input} readOnly value={manual} onFocus={event => event.currentTarget.select()} /></label> : null}
  </div>;
}

type LobbyRoomProps = { ctl: RoomController; room: RemoteRoom; voiceRecognition?: boolean; /** Set for a paired player of a tournament match on this table. */ tournament?: RemoteTournamentLink | null };
/** The setup room of a table that has not started. A solo practice table has its own short start screen. */
export function RemoteLobbyRoom(props: LobbyRoomProps) {
  return isPracticeRoom(props.room) ? <PracticeLobby {...props} /> : <DuelLobbyRoom {...props} />;
}

/** The lobby of a duel: seats, decks, rules, camera, ready, start. */
function DuelLobbyRoom({ ctl, room, voiceRecognition = false, tournament = null }: LobbyRoomProps) {
  const { operation, busy, error } = ctl;
  // DuelCam: the voice channel's table (Invite, More, seats and visibility here; Leave seat keeps the person watching).
  const activity = useActivityTableSlot();
  const saved = useSavedDecks();
  // The create screen leaves a note here when it made the room but could not seat the chosen deck.
  const [deckNote, setDeckNote] = useState("");
  useEffect(() => {
    try {
      const key = deckFailedKey(room.slug); const note = sessionStorage.getItem(key);
      if (note) { setDeckNote(note); sessionStorage.removeItem(key); }
    } catch { /* storage may be blocked */ }
  }, [room.slug]);
  // Fetch and verify the reader's models while the players set up, so the first card read does not wait for the download.
  useEffect(() => { void import("@yugidraft/vision").then(vision => vision.warmModelCache(vision.yugioh)).catch(() => {}); }, []);
  // The host's picks wait for Apply rules; everyone else (and the host after applying) sees the table's saved setting, which follows live changes.
  const rules = useLobbyRules(room);
  const me = room.seats.find(seat => seat.seat === room.mySeat);
  const host = me?.userId === room.createdBy;
  const decks = saved.data?.decks ?? [];
  // Every table plays with physical cards on camera, so the deck is always optional (the server only checks a deck that is seated).
  const blocked = !me?.ready && !!me?.deck?.validation.issues.length;
  const alert = error ?? (deckNote ? `Your deck was not seated: ${deckNote} Pick a deck below.` : saved.error?.message ?? null);
  const allReady = host && room.seats.length === room.seatCount && room.seats.every(seat => seat.ready);
  // The host ends the table for everyone, so it asks first. A tournament table keeps the plain Leave: the match is not the host's to close.
  const [confirmClose, setConfirmClose] = useState(false);
  const canClose = host && !tournament;
  const guests = room.seats.filter(seat => seat.userId !== room.createdBy && !seat.bot).length;
  // What the camera step reports. null until it has reported, so a step 1 is never sent before the saved camera choice has loaded.
  const [reported, setReported] = useState<LobbySetup | null>(null);
  const setup = reported ?? EMPTY_SETUP;
  // One answer for the gate, the steps and the setup status. "No camera" counts only while that choice is offered,
  // and a camera that the status reads as blocked or stopped does not count.
  const [fault, setFault] = useState(false);
  const cameraOk = setup.camera && !fault && (setup.kind !== "manual" || NO_CAMERA_ENABLED);
  const cameraMissing = !room.solo && !cameraOk;
  const { cameras, beat } = useCameraHeartbeat(room, reported === null ? null : cameraOk);
  // Who Start still waits for. My own camera is what this browser shows; the others are what the server last heard.
  const waitingFor = !room.solo && cameras?.live ? room.seats.filter(seat => !seat.bot && (seat.seat === room.mySeat ? !cameraOk : !cameras.live.includes(seat.seat))).map(seat => seat.displayName) : [];
  // Ready and Start send the camera state first, so the server judges the newest one.
  const gated = useMemo<RoomController>(() => ({ ...ctl, operation: async (...args) => { if (args[0] === "ready" || args[0] === "start") await beat(); return ctl.operation(...args); } }), [ctl, beat]);
  const canStart = allReady && !waitingFor.length;
  // DuelCam: Discord refuses test recording for Activity sessions, so the Activity never says this camera is recorded.
  const recorded = !!room.recordingEnabled && !activity;
  // The website and the Activity show the same screen.
  return <GreenRoomLobby ctl={gated} room={room} activity={activity} tournament={tournament} voiceRecognition={voiceRecognition} rules={rules} decks={decks}
    website={activity ? null : {
      links: <>
        {room.solo ? null : <CopyInvite slug={room.slug} />}
        <a href={remotePath("/duels")} className={sheetButtonClass("quiet", "sm")}>All tables</a>
      </>,
      // A recording notice stands at the top. The plain line on what is kept goes under the rules, so the cameras keep their height.
      notice: recorded ? <p className={cx(ui.hint, r.retention)} role="status" data-testid="lobby-recording-notice">{remoteRetentionNotice(true)}</p> : null,
      footnote: recorded ? null : <p className={cx(ui.hint, r.retention)}>{remoteRetentionNotice(false)}</p>,
    }}
    reseat={async (seat, id) => { await saved.mutate(); return operation("deck", { savedDeckId: id, seat }); }}
    alert={alert} host={host} blocked={blocked} cameraMissing={cameraMissing} canStart={canStart} waitingFor={waitingFor} cameraOff={cameras?.off} canClose={canClose} guests={guests} confirmClose={confirmClose} setConfirmClose={setConfirmClose}
    setup={reported} onSetup={setReported} onCameraFault={setFault} />;
}
