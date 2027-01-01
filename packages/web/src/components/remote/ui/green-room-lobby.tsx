"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { RemoteRoom, RemoteSeat, RemoteVisibility } from "@yugidraft/shared/remote";
import { AlertTriangle, Bot, CheckCircle2, ChevronDown, ChevronRight, CircleDashed, Crown, FlaskConical, Layers, ShieldCheck, SlidersHorizontal, UserPlus, X } from "lucide-react";
import { cx, SheetButton, sheetButtonClass, SheetSegmented } from "@/components/duel/sheet-ui";
import { ThemedSelect as SheetSelect } from "@/components/ui/themed-select";
import ui from "@/components/duel/sheet-ui.module.css";
import room_ from "@/components/duel/room-lobby.module.css";
import type { ActivityTableSlot } from "@/lib/activity/table-slot";
import { ACTIVITY_DISCLAIMER, PRIVACY_URL, TERMS_URL } from "@/components/auth/legal-links";
import type { RemoteTournamentLink } from "@/lib/remote-tournament-link";
import { COLORS } from "./model";
import type { RoomController } from "./use-remote-room";
import { remoteFormatName, remoteMatchTimeLabel } from "./create";
import { LobbyDeckList } from "./lobby-deck-list";
import type { LobbySetup } from "./lobby-setup";
import { SetupHelpProvider } from "./setup-help/setup-help";
import { SetupCoach } from "./setup-help/setup-coach";
import { SeatCameraOff, SeatSetupStatus } from "./setup-help/seat-status";
import { LobbyRulesForm, type LobbyRules } from "./lobby-rules";
import { CameraStep, LobbyActions } from "./lobby-parts";
import r from "./lobby-room.module.css";
import g from "./activity-greenroom.module.css";
import { deckSheetPage } from "./deck-sheet";

const SEAT_NAMES = ["Seat 1", "Seat 2", "Seat 3", "Seat 4"];
const SEAT_CHOICES = [{ value: 2, label: "1v1" }, { value: 3, label: "3-way" }, { value: 4, label: "4-way" }] as const;
const WATCH_CHOICES: { value: RemoteVisibility; label: string }[] = [{ value: "public", label: "Public" }, { value: "private", label: "Private" }];
const tableSize = (seats: number) => seats === 2 ? "1v1" : `${seats}-way`;

type SavedDeck = { id: number; name: string };

/** A voice-table change applies at once. It keeps its own busy state and plain error message. */
function useVoiceChange() {
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState("");
  const apply = (work: () => Promise<void>) => { setSaving(true); setProblem(""); void work().catch((e: unknown) => setProblem(e instanceof Error ? e.message : "Could not change the table.")).finally(() => setSaving(false)); };
  return { saving, problem, apply };
}

/** The voice channel's table: the host picks 1v1, 3-way or 4-way at the top of the match panel. Guests see it disabled. */
function VoiceSeatSwitch({ activity, room, host, busy }: { activity: ActivityTableSlot; room: RemoteRoom; host: boolean; busy: boolean }) {
  const { saving, problem, apply } = useVoiceChange();
  return <div className={g.seatSwitch} data-testid="voice-table-settings">
    <SheetSegmented label="Players" hideLabel value={room.seatCount} choices={SEAT_CHOICES.map(choice => ({ ...choice, disabled: choice.value < room.seats.length }))} disabled={busy || saving || !host} full
      onChange={value => apply(() => activity.setSeatCount(value))} />
    {problem ? <p className={ui.alert} role="alert">{problem}</p> : null}
  </div>;
}

/** Who may watch the voice channel's table. It sits in Match rules and applies at once (not with Apply rules). */
function VoiceWatchSetting({ activity, room, host, busy }: { activity: ActivityTableSlot; room: RemoteRoom; host: boolean; busy: boolean }) {
  const { saving, problem, apply } = useVoiceChange();
  return <div className={r.fieldset} data-testid="voice-watch-setting">
    <div><SheetSegmented<RemoteVisibility> label="Who may watch" value={room.visibility ?? "private"} choices={WATCH_CHOICES} disabled={busy || saving || !host} full onChange={value => apply(() => activity.setVisibility(value))} />
      <p className={cx(ui.hint, r.below)}>{room.visibility === "private" ? "Only this voice channel and people with the table code." : "This voice channel, and website players with the link."}</p></div>
    {problem ? <p className={ui.alert} role="alert">{problem}</p> : null}
  </div>;
}

/** One seat card of the match panel. An editable seat has one Deck row that opens the deck picker and the deck list step. */
function SeatCard({ room, seat, mine, host, editable, decks, busy, cameraOff, operation, reseat, note }: {
  room: RemoteRoom; seat: RemoteSeat; mine: boolean; host: boolean; editable: boolean; decks: SavedDeck[]; busy: boolean; cameraOff: boolean;
  operation: RoomController["operation"]; reseat: (seat: number, savedDeckId: number) => Promise<unknown>; /** A line under my deck. */ note?: string;
}) {
  const issues = seat.deck?.validation.issues.length ?? 0;
  const [open, setOpen] = useState(issues > 0);
  // A deck with problems opens the picker, so the player sees what to fix.
  useEffect(() => { if (issues > 0) setOpen(true); }, [issues]);
  const panel = useId();
  const Icon = seat.ready ? CheckCircle2 : CircleDashed;
  const choices = decks.some(deck => deck.id === seat.deck?.savedDeckId) || !seat.deck || seat.deck.savedDeckId === null ? decks : [...decks, { id: seat.deck.savedDeckId, name: seat.deck.name }];
  const cards = seat.deck ? seat.deck.deck.main.length + seat.deck.deck.extra.length : 0;
  const format = room.format?.id ?? "normal";
  const isHost = room.createdBy != null && seat.userId === room.createdBy;
  return <li className={g.seat} data-dc="card" data-testid={`lobby-seat-${seat.seat}`} data-ready={seat.ready ? "true" : "false"} data-mine={mine ? "true" : undefined}>
    <div className={g.seatRow}>
      <span className={cx(room_.avatar, g.avatar)} aria-hidden>{seat.bot ? <Bot size={16} strokeWidth={1.5} /> : (seat.displayName.trim()[0] ?? "?").toUpperCase()}</span>
      <span className={g.seatText}>
        <span className={g.seatName} style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
          {seat.displayName}
          {isHost ? <Crown size={14} strokeWidth={1.9} style={{ color: "var(--accent-hi)", flexShrink: 0 }} aria-label="Host" data-testid="host-crown" /> : null}
        </span>
        <span className={g.seatMeta}><i className={r.dot} style={{ background: `rgb(${COLORS[seat.seat]})` }} aria-hidden />{SEAT_NAMES[seat.seat]}{mine ? " · You" : seat.bot ? " · Test opponent" : ""}
          {!editable && seat.deckRegistered ? " · Deck registered" : ""}</span>
      </span>
      <span className={g.seatState}>
        <span className={cx(room_.status, seat.ready && room_.statusReady, g.status)}><Icon size={14} strokeWidth={1.7} aria-hidden />{seat.ready ? "Ready" : "Not ready"}</span>
        {cameraOff && !mine ? <SeatCameraOff seat={seat.seat} ready={!!seat.ready} /> : null}
        {host && !mine && !seat.bot ? (
          <SheetButton size="sm" kind="quiet" disabled={busy} title="Transfer host to this player" data-testid={`transfer-host-${seat.seat}`}
            onClick={() => void operation("transfer-host", { seat: seat.seat })}>
            <Crown size={13} strokeWidth={1.8} aria-hidden />Make host
          </SheetButton>
        ) : null}
      </span>
    </div>
    {!seat.ready && !mine && !seat.bot ? <SeatSetupStatus seat={seat.seat} /> : null}
    {editable ? <>
      <button type="button" className={g.deckToggle} aria-expanded={open} aria-controls={panel} onClick={() => setOpen(value => !value)}
        data-testid={mine ? "activity-deck-toggle" : `activity-deck-toggle-${seat.seat}`} data-issues={issues ? "true" : undefined}>
        <Layers size={15} strokeWidth={1.6} aria-hidden />
        <span className={g.deckLabel}>Deck: {seat.deck ? <><b>{seat.deck.name}</b> · {cards} cards</> : "No deck"}</span>
        {issues ? <AlertTriangle size={14} strokeWidth={1.7} className={g.deckWarn} aria-label="Deck problems" /> : null}
        <span className={g.deckAction}>{seat.deck ? "Edit" : "Add"}{open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}</span>
      </button>
      {open ? <div className={g.deckBody} id={panel}>
        <SheetSelect label="Saved deck" ariaLabel={`Deck for ${seat.displayName}`} value={seat.deck?.savedDeckId ?? ""} disabled={busy} testId={`deck-${seat.seat}`}
          choices={[{ value: "", label: "No deck" }, ...choices.map(deck => ({ value: deck.id, label: deck.name }))]}
          onChange={value => void operation("deck", { savedDeckId: value === "" ? null : Number(value), seat: seat.seat })} />
        {mine ? <LobbyDeckList disabled={busy} mode={format === "normal" ? "standard" : (format as "domain" | "genesys" | "genesys-domain")} seated={!!seat.deck} onSeat={id => reseat(seat.seat, id)} /> : null}
        {seat.deck ? <p className={r.listOn} data-testid={`deck-list-on-${seat.seat}`}>Deck list: on · {cards} cards</p> : null}
        {issues ? <ul className={r.issues} role="alert">{seat.deck!.validation.issues.map((issue, i) => <li key={i}>{issue.message}</li>)}</ul>
          : seat.deck ? <p className={r.valid}><CheckCircle2 size={14} strokeWidth={1.7} aria-hidden />Valid for this table.</p>
          : <p className={ui.hint}>Optional. A deck list helps the camera read your cards.</p>}
        {note ? <p className={ui.hint}>{note}</p> : null}
      </div> : null}
    </> : null}
  </li>;
}

/** A player alone at the table opens solo practice in one click (the same action as More → Solo practice). */
function SoloDemoButton({ start }: { start: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const open = () => { setBusy(true); setProblem(""); void start().catch((e: unknown) => setProblem(e instanceof Error ? e.message : "Could not start solo practice.")).finally(() => setBusy(false)); };
  return <div className={g.soloDemo}>
    <SheetButton kind="quiet" size="sm" block disabled={busy} onClick={open} data-testid="lobby-solo-demo" title="Only you and your camera, no opponent"><FlaskConical size={14} strokeWidth={1.6} aria-hidden />Solo practice</SheetButton>
    {problem ? <p className={ui.alert} role="alert">{problem}</p> : null}
  </div>;
}

/** The Match rules dialog: the rules form (and Who may watch on a voice table). Escape or Close shuts it. */
function RulesDialog({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const title = useId();
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    box.current?.querySelector<HTMLElement>("button, select, input")?.focus();
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } };
    window.addEventListener("keydown", key);
    return () => { window.removeEventListener("keydown", key); back?.focus?.(); };
  }, [onClose]);
  return <div className={g.scrim} onPointerDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div className={g.sheet} ref={box} role="dialog" aria-modal="true" aria-labelledby={title} data-testid="activity-rules-dialog">
      <div className={g.sheetHead}><h2 id={title} className={ui.sectionTitle}>Match rules</h2>
        <SheetButton size="sm" kind="quiet" onClick={onClose} aria-label="Close match rules" data-testid="activity-rules-close"><X size={15} aria-hidden />Close</SheetButton></div>
      <div className={g.sheetBody}>{children}</div>
    </div>
  </div>;
}

/**
 * The lobby of a table (website and DuelCam), the "green room": a compact header, the camera tiles with their dock on the left,
 * and a slim match panel on the right (seats, the Deck row, the Match rules bar, Ready and Start). One column on small frames.
 */
export function GreenRoomLobby({ ctl, room, activity, website, tournament, voiceRecognition, rules, decks, reseat, alert, host, blocked, cameraMissing = false, waitingFor, canStart, cameraOff, canClose, guests, confirmClose, setConfirmClose, setup, onSetup, onCameraFault }: {
  ctl: RoomController; room: RemoteRoom; /** Null on the website. */ activity: ActivityTableSlot | null;
  /** Website only: the links in the header, the recording notice and the line on what is kept. */ website: { links: React.ReactNode; notice: React.ReactNode; footnote: React.ReactNode } | null; tournament: RemoteTournamentLink | null; voiceRecognition: boolean; rules: LobbyRules;
  decks: SavedDeck[]; reseat: (seat: number, savedDeckId: number) => Promise<unknown>; alert: string | null;
  host: boolean; blocked: boolean; cameraMissing?: boolean; canStart: boolean; waitingFor?: string[]; /** Seats whose camera stopped. */ cameraOff?: number[]; canClose: boolean; guests: number; confirmClose: boolean; setConfirmClose: (on: boolean) => void;
  setup: LobbySetup | null; onSetup: (setup: LobbySetup) => void; onCameraFault: (fault: boolean) => void;
}) {
  const { busy, operation } = ctl;
  const voice = !!activity?.voiceTable;
  const [rulesOpen, setRulesOpen] = useState(false);
  const closeRules = useRef(() => setRulesOpen(false)).current;
  const { current, savedMatchTime } = rules;
  const bestOf = room.bestOf ?? room.state.match?.bestOf ?? 1;
  const summary = [room.solo ? null : room.visibility === "private" ? "Private" : "Public", `Bo${bestOf}`,
    savedMatchTime > 0 ? remoteMatchTimeLabel(savedMatchTime) : "No timer", `${current.settings.startingLP} LP`].filter(Boolean).join(" · ");
  return <SetupHelpProvider room={room} setup={setup} onCameraFault={onCameraFault}><div className={cx(deckSheetPage, g.page)} data-testid="remote-lobby-room" data-greenroom="">
    <header className={g.head}>
      <h1 className={g.title}>{room.solo ? activity ? "Solo demo" : "Solo test" : "Remote table"}</h1>
      <p className={g.chips}>
        {tournament ? <a className={cx(ui.chip, r.tourneyChip)} href={`/tournament/${encodeURIComponent(tournament.tournamentSlug)}`} data-testid="lobby-tournament" title="Back to the tournament">Tournament · {tournament.tournamentName}</a> : null}
        <span className={cx(ui.chip, ui.chipAccent)}>{remoteFormatName(current.id)}</span>
        <span className={ui.chip}>{tableSize(room.seatCount)}</span>
        <span className={ui.chip} data-testid="room-match-time-chip">Match time · {remoteMatchTimeLabel(savedMatchTime)}</span>
        {room.firstPlayer === "own" ? <span className={ui.chip} data-testid="room-first-player-chip">Own dice</span> : null}
        <span className={ui.chip}>Code <b className={r.code}>{room.slug}</b></span>
        {room.solo ? null : <span className={ui.chip} data-testid="room-visibility">{room.visibility === "private" ? "Private" : "Public"}</span>}
        {room.spectatorCount ? <span className={ui.chip} data-testid="room-watching">{room.spectatorCount} watching</span> : null}
        <span className={room_.presence} data-present={ctl.realtime === "Connected"} role="status"><i aria-hidden />{ctl.realtime}</span>
      </p>
      {activity ? <span className={g.note} data-testid="activity-video-note"><ShieldCheck size={14} strokeWidth={2} aria-hidden />{room.recordingEnabled ? "Your Discord camera is not recorded." : "Video is not recorded or saved."}</span> : null}
      <div className={g.headActions}>
        {activity ? <activity.Actions variant="sheet" /> : website?.links}
        {canClose && !confirmClose ? <button type="button" className={cx(sheetButtonClass("quiet", "sm"), r.closeText)} disabled={busy} data-testid="close-table" onClick={() => setConfirmClose(true)}>Close table</button> : null}
      </div>
    </header>

    {website?.notice}

    {alert ? <div className={cx(ui.banner, ui.bannerBad, g.alert)} role="alert"><AlertTriangle size={16} strokeWidth={1.7} aria-hidden /><div className={ui.bannerBody}>{alert}</div></div> : null}

    <div className={g.grid}>
      <section className={g.room} aria-label="Field camera">
        <SetupCoach />
        <CameraStep room={room} voiceRecognition={voiceRecognition} onSetup={onSetup} />
      </section>

      <aside className={g.panel} data-dc="box" aria-label="Match">
        <div className={g.panelBody}>
          {voice && activity ? <VoiceSeatSwitch activity={activity} room={room} host={host} busy={busy} /> : null}
          <ul className={g.seats} aria-label="Players">{Array.from({ length: room.seatCount }, (_, index) => {
            const seat = room.seats.find(item => item.seat === index);
            if (!seat) return <li key={index} className={cx(g.seat, g.seatOpen)} data-dc="card" data-testid={`lobby-open-seat-${index}`}>
              <div className={g.seatRow}>
                <span className={cx(room_.avatar, g.avatar)} aria-hidden><UserPlus size={16} strokeWidth={1.5} /></span>
                <span className={g.seatText}><span className={g.seatName}>Open seat</span><span className={g.seatMeta}>{SEAT_NAMES[index]}</span></span>
                <span className={g.seatState}>{activity?.openInvite
                  ? <SheetButton size="sm" kind="quiet" onClick={() => void activity?.openInvite?.()} data-testid={`activity-seat-invite-${index}`}><UserPlus size={14} strokeWidth={1.7} aria-hidden />Invite</SheetButton>
                  : <span className={cx(room_.status, g.status)}><CircleDashed size={14} strokeWidth={1.6} aria-hidden />Waiting</span>}</span>
              </div>
            </li>;
            const mine = seat.seat === room.mySeat;
            return <SeatCard key={index} room={room} seat={seat} mine={mine} host={host} editable={room.solo || mine} decks={decks} busy={busy} cameraOff={!!cameraOff?.includes(seat.seat)} operation={operation} reseat={reseat}
              note={website && mine ? "The table keeps a copy of the deck you pick. Your saved deck stays unchanged." : undefined} />;
          })}</ul>
          <button type="button" className={g.rulesBar} aria-haspopup="dialog" aria-expanded={rulesOpen} onClick={() => setRulesOpen(true)} data-testid="activity-rules-toggle">
            <SlidersHorizontal size={15} strokeWidth={1.6} aria-hidden />
            <span className={g.rulesText}><b>Match rules</b> · {summary}</span>
            <ChevronRight size={15} aria-hidden />
          </button>
          {website?.footnote}
        </div>
        <LobbyActions className={g.cta} ctl={ctl} room={room} host={host} voice={voice} blocked={blocked} cameraMissing={cameraMissing} waitingFor={waitingFor} canStart={canStart} canClose={canClose} guests={guests} confirmClose={confirmClose} setConfirmClose={setConfirmClose}
          after={!room.solo && room.seats.length <= 1 && activity?.startSoloDemo ? <SoloDemoButton start={activity.startSoloDemo} /> : null} />
      </aside>
    </div>

    {rulesOpen ? <RulesDialog onClose={closeRules}>
      <LobbyRulesForm ctl={ctl} room={room} rules={rules} host={host} tournament={!!tournament} className={g.rulesForm}
        before={voice && activity ? <VoiceWatchSetting activity={activity} room={room} host={host} busy={busy} /> : null} onApplied={closeRules} />
    </RulesDialog> : null}

    {activity ? <footer className={g.footer} data-testid="activity-lobby-footer">
      {ACTIVITY_DISCLAIMER}
      {" "}<a href={PRIVACY_URL}>Privacy</a>{" · "}<a href={TERMS_URL}>Terms</a>
    </footer> : null}
  </div></SetupHelpProvider>;
}
