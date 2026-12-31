"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { type RemoteRoom } from "@yugidraft/shared/remote";
import { AlertTriangle, Bot, Check, CheckCircle2, CircleDashed, Crown, Link2, UserPlus } from "lucide-react";
import { cx, SheetButton, sheetButtonClass } from "@/components/duel/sheet-ui";
import { ThemedSelect as SheetSelect } from "@/components/ui/themed-select";
import ui from "@/components/duel/sheet-ui.module.css";
import room_ from "@/components/duel/room-lobby.module.css";
import { COLORS } from "./model";
import type { RemoteTournamentLink } from "@/lib/remote-tournament-link";
import type { RoomController } from "./use-remote-room";
import { deckFailedKey, remoteFormatName, remoteMatchTimeLabel, useSavedDecks } from "./create";
import { LobbyDeckList } from "./lobby-deck-list";
import { remoteRetentionNotice } from "./retention-notice";
import { EMPTY_SETUP, LobbyChecklist, type LobbySetup } from "./lobby-checklist";
import { SetupHelpProvider } from "./setup-help/setup-help";
import { SeatCameraOff, SeatSetupStatus } from "./setup-help/seat-status";
import r from "./lobby-room.module.css";
import { useCameraHeartbeat } from "./camera-heartbeat";
import { NO_CAMERA_ENABLED } from "./hidden-controls";
import { publicOrigin, remotePath } from "@/lib/activity/runtime";
import { useActivityTableSlot } from "@/lib/activity/table-slot";
import { LobbyRulesForm, useLobbyRules } from "./lobby-rules";
import { ActivityLobby } from "./activity-lobby";
import { PracticeLobby } from "./practice-lobby";
import { isPracticeRoom } from "./practice";
import { CameraStep, LobbyActions } from "./lobby-parts";
import { deckSheetPage } from "./deck-sheet";

const formatName = remoteFormatName;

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
  const voice = !!activity?.voiceTable;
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
  const { current, savedMatchTime } = rules;
  const me = room.seats.find(seat => seat.seat === room.mySeat);
  const host = me?.userId === room.createdBy;
  const decks = saved.data?.decks ?? [];
  // Every table plays with physical cards on camera, so the deck is always optional (the server only checks a deck that is seated).
  const blocked = !me?.ready && !!me?.deck?.validation.issues.length;
  const alert = error ?? (deckNote ? `Your deck was not seated: ${deckNote} Pick a deck below.` : saved.error?.message ?? null);
  const allReady = host && room.seats.length === room.seatCount && room.seats.every(seat => seat.ready);
  const open = room.seatCount - room.seats.length;
  // The host ends the table for everyone, so it asks first. A tournament table keeps the plain Leave: the match is not the host's to close.
  const [confirmClose, setConfirmClose] = useState(false);
  const canClose = host && !tournament;
  const guests = room.seats.filter(seat => seat.userId !== room.createdBy && !seat.bot).length;
  const seatNames = ["Seat 1", "Seat 2", "Seat 3", "Seat 4"];
  // The setup checklist: what the camera step reports.
  // null until the camera step has reported, so a step 1 is never sent before the saved camera choice has loaded.
  const [reported, setReported] = useState<LobbySetup | null>(null);
  const setup = reported ?? EMPTY_SETUP;
  // One answer for the gate, the checklist and the setup status. "No camera" counts only while that choice is offered,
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
  // Until the player is past the camera, the camera panel sits right under the checklist. It stays put once the camera is on, so nothing jumps.
  const [cameraFirst, setCameraFirst] = useState(true);
  useEffect(() => { if (reported?.kind === "manual" || me?.ready) setCameraFirst(false); }, [reported?.kind, me?.ready]);
  // DuelCam: Discord refuses test recording for Activity sessions, so the Activity never says this camera is recorded.
  const recorded = !!room.recordingEnabled && !activity;
  // DuelCam Activity: the green room (big camera stage with its dock, and a slim match panel). The website keeps the layout below.
  if (activity) return <ActivityLobby ctl={gated} room={room} activity={activity} tournament={tournament} voiceRecognition={voiceRecognition} rules={rules} decks={decks}
    reseat={async (seat, id) => { await saved.mutate(); return operation("deck", { savedDeckId: id, seat }); }}
    alert={alert} host={host} blocked={blocked} cameraMissing={cameraMissing} canStart={canStart} waitingFor={waitingFor} cameraOff={cameras?.off} canClose={canClose} guests={guests} confirmClose={confirmClose} setConfirmClose={setConfirmClose}
    setup={reported} onSetup={setReported} onCameraFault={setFault} />;
  const checklist = me ? <LobbyChecklist setup={{ ...setup, camera: cameraOk }} ready={!!me.ready} blocked={blocked || (cameraMissing && !me.ready)} busy={busy} userId={me.userId ?? null} mySeat={room.mySeat} deckName={me.deck?.name ?? null}
    onReady={next => void gated.operation("ready", { ready: next })} /> : null;
  return <SetupHelpProvider room={room} setup={reported} onCameraFault={setFault}><div className={deckSheetPage} data-testid="remote-lobby-room">
    <div className={room_.wrap}>
      <header className={room_.head}>
        <div className={room_.titleBlock}>
          <h1 className={ui.title}>{room.solo ? "Solo test" : "Remote table"}</h1>
          <p className={room_.chips}>
            {tournament ? <a className={cx(ui.chip, r.tourneyChip)} href={`/tournament/${encodeURIComponent(tournament.tournamentSlug)}`} data-testid="lobby-tournament" title="Back to the tournament">Tournament · {tournament.tournamentName}</a> : null}
            <span className={cx(ui.chip, ui.chipAccent)}>{formatName(current.id)}</span>
            <span className={ui.chip}>{room.seatCount === 2 ? "1v1" : `${room.seatCount}-way`}</span>
            <span className={ui.chip} data-testid="room-match-time-chip">Match time · {remoteMatchTimeLabel(savedMatchTime)}</span>
            {room.firstPlayer === "own" ? <span className={ui.chip} data-testid="room-first-player-chip">Own dice</span> : null}
            <span className={ui.chip}>Code <b className={r.code}>{room.slug}</b></span>
            {room.solo ? null : <span className={ui.chip} data-testid="room-visibility">{room.visibility === "private" ? "Private" : "Public"}</span>}
            {room.spectatorCount ? <span className={ui.chip} data-testid="room-watching">{room.spectatorCount} watching</span> : null}
            <span className={room_.presence} data-present={ctl.realtime === "Connected"} role="status"><i aria-hidden />{ctl.realtime}</span>
          </p>
        </div>
        <div className={room_.headActions}>
          {room.solo ? null : <CopyInvite slug={room.slug} />}
          <a href={remotePath("/duels")} className={sheetButtonClass("quiet", "sm")}>All tables</a>
          {canClose && !confirmClose ? <button type="button" className={cx(sheetButtonClass("quiet", "sm"), r.closeText)} disabled={busy} data-testid="close-table" onClick={() => setConfirmClose(true)}>Close table</button> : null}
        </div>
      </header>

      <p className={cx(ui.hint, r.retention)} {...(recorded ? { role: "status", "data-testid": "lobby-recording-notice" } : {})}>{remoteRetentionNotice(recorded)}</p>

      {alert ? <div className={cx(ui.banner, ui.bannerBad, r.alert)} role="alert"><AlertTriangle size={16} strokeWidth={1.7} aria-hidden /><div className={ui.bannerBody}>{alert}</div></div> : null}

      {checklist}

      <div className={r.layout} data-camera-first={cameraFirst && !!me ? "" : undefined}>
        <section className={cx(room_.panel, r.seatsPanel)} aria-label="Seats and decks">
          <h2 className={ui.sectionTitle}>Seats and decks</h2>
          <ul className={room_.seats}>{Array.from({ length: room.seatCount }, (_, index) => {
            const seat = room.seats.find(item => item.seat === index);
            if (!seat) return <li key={index} className={cx(room_.seat, room_.seatOpen)}>
              <span className={room_.avatar} aria-hidden><UserPlus size={17} strokeWidth={1.5} /></span>
              <span className={room_.seatText}><span className={room_.seatName}>Open seat</span><span className={room_.seatMeta}>{seatNames[index]}</span></span>
              <span className={room_.seatActions}><span className={room_.status}><CircleDashed size={15} strokeWidth={1.6} aria-hidden />Waiting for a player</span></span>
            </li>;
            const mine = seat.seat === room.mySeat;
            const editable = room.solo || mine;
            const choices = decks.some(deck => deck.id === seat.deck?.savedDeckId) || !seat.deck || seat.deck.savedDeckId === null ? decks : [...decks, { id: seat.deck.savedDeckId, name: seat.deck.name }];
            const Icon = seat.ready ? CheckCircle2 : CircleDashed;
            const isHost = room.createdBy != null && seat.userId === room.createdBy;
            return <li key={index} className={room_.seat} data-testid={`lobby-seat-${seat.seat}`} data-ready={seat.ready ? "true" : "false"} data-mine={mine ? "true" : undefined}>
              <span className={room_.avatar} aria-hidden>{seat.bot ? <Bot size={18} strokeWidth={1.5} /> : (seat.displayName.trim()[0] ?? "?").toUpperCase()}</span>
              <span className={room_.seatText}>
                <span className={room_.seatName} style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                  {seat.displayName}
                  {isHost ? <Crown size={14} strokeWidth={1.9} style={{ color: "#e8c067", flexShrink: 0 }} aria-label="Host" data-testid="host-crown" /> : null}
                </span>
                <span className={room_.seatMeta}><i className={r.dot} style={{ background: `rgb(${COLORS[seat.seat]})` }} aria-hidden />{seatNames[index]}{mine ? " · You" : seat.bot ? " · Test opponent" : ""}</span>
              </span>
              <span className={room_.seatActions}>
                <span className={cx(room_.status, seat.ready && room_.statusReady)}><Icon size={15} strokeWidth={1.7} aria-hidden />{seat.ready ? "Ready" : "Not ready"}</span>
                {cameras?.off?.includes(seat.seat) && !mine ? <SeatCameraOff seat={seat.seat} ready={!!seat.ready} /> : null}
                {host && !mine && !seat.bot ? (
                  <SheetButton size="sm" kind="quiet" disabled={busy} title="Transfer host to this player" data-testid={`transfer-host-${seat.seat}`}
                    onClick={() => void operation("transfer-host", { seat: seat.seat })}>
                    <Crown size={13} strokeWidth={1.8} aria-hidden />Make host
                  </SheetButton>
                ) : null}
              </span>
              {!seat.ready && !mine && !seat.bot ? <SeatSetupStatus seat={seat.seat} /> : null}
              <div className={r.deck}>
                <SheetSelect label="Deck" ariaLabel={`Deck for ${seat.displayName}`} value={seat.deck?.savedDeckId ?? ""} disabled={busy || !editable} testId={`deck-${seat.seat}`}
                  choices={[{ value: "", label: !editable && seat.deckRegistered ? "Deck registered (private)" : "No deck" },
                    ...choices.map(deck => ({ value: deck.id, label: deck.name }))]}
                  onChange={value => void operation("deck", { savedDeckId: value === "" ? null : Number(value), seat: seat.seat })} />
                {mine && editable ? <p className={ui.hint}>A deck list helps the camera read your cards faster and more accurately. You can skip it and play without one.</p> : null}
                {mine && editable ? <LobbyDeckList disabled={busy} mode={current.id === "normal" ? "standard" : (current.id as "domain" | "genesys" | "genesys-domain")} seated={!!seat.deck} onSeat={async id => { await saved.mutate(); return operation("deck", { savedDeckId: id, seat: seat.seat }); }} /> : null}
                {seat.deck ? <p className={r.listOn} data-testid={`deck-list-on-${seat.seat}`}>Deck list: on · {seat.deck.deck.main.length + seat.deck.deck.extra.length} cards</p> : null}
                {seat.deck?.validation.issues.length ? <ul className={r.issues} role="alert">{seat.deck.validation.issues.map((issue, i) => <li key={i}>{issue.message}</li>)}</ul>
                  : seat.deck ? <p className={r.valid}><CheckCircle2 size={14} strokeWidth={1.7} aria-hidden />Valid for this table.</p> : null}
              </div>
            </li>;
          })}</ul>
          <p className={ui.hint}>{open > 0 ? `${open} open seat${open === 1 ? "" : "s"}. Share the invite link. ` : ""}The table keeps a copy of the deck you pick. Live additions are shared with the table. Your saved deck stays unchanged.</p>
        </section>

        <div className={r.mainCol}>
          <section className={cx(room_.panel, r.cameraPanel)} aria-label="Camera setup">
            <div className={r.camHead}><h2 className={ui.sectionTitle}>Field camera</h2></div>
            <CameraStep room={room} voiceRecognition={voiceRecognition} onSetup={setReported} />
          </section>
        </div>

        <div className={r.side}>
          <LobbyActions ctl={gated} room={room} host={host} voice={voice} blocked={blocked} cameraMissing={cameraMissing} waitingFor={waitingFor} canStart={canStart} canClose={canClose} guests={guests} confirmClose={confirmClose} setConfirmClose={setConfirmClose} />
          <LobbyRulesForm ctl={ctl} room={room} rules={rules} host={host} tournament={!!tournament} />
        </div>
      </div>
    </div>
  </div></SetupHelpProvider>;
}
