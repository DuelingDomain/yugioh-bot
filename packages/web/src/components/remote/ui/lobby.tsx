"use client";

import { useEffect, useRef, useState } from "react";
import { DUEL_BANLIST_OPTIONS } from "@yugidraft/shared/duels";
import { REMOTE_FORMATS, REMOTE_OPEN_FORMATS, normalizeRemoteFormat, remoteConfiguredMatchMinutes, type RemoteFirstPlayerMode, type RemoteMatchMinutes, type RemoteRoom, type RemoteVisibility } from "@yugidraft/shared/remote";
import { AlertTriangle, Bot, Check, CheckCircle2, CircleDashed, Link2, Swords, UserPlus } from "lucide-react";
import { cx, SheetButton, sheetButtonClass, sheetPage, SheetSegmented } from "@/components/duel/sheet-ui";
import { ThemedSelect as SheetSelect } from "@/components/ui/themed-select";
import ui from "@/components/duel/sheet-ui.module.css";
import room_ from "@/components/duel/room-lobby.module.css";
import { COLORS } from "./model";
import { isTournamentTable } from "@/lib/remote/tournament-detection";
import type { RemoteTournamentLink } from "@/lib/remote-tournament-link";
import type { RoomController } from "./use-remote-room";
import { deckFailedKey, remoteFormatName, remoteMatchTimeLabel, REMOTE_MATCH_TIME_CHOICES, useSavedDecks } from "./create";
import { matchTimeRule } from "./match-model";
import { LobbyDeckList } from "./lobby-deck-list";
import LobbyCameraPreview, { type CameraMode } from "./lobby-camera-preview";
import { useVideoHub } from "./video-hub";
import { remoteRetentionNotice } from "./retention-notice";
import { EMPTY_SETUP, LobbyChecklist, SetupBadge, setupStepOf, useSetupSteps, type LobbySetup } from "./lobby-checklist";
import r from "./lobby-room.module.css";
import { publicOrigin, remotePath } from "@/lib/activity/runtime";
import { useActivityTableSlot, type ActivityTableSlot } from "@/lib/activity/table-slot";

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

/** The camera step. It mounts only after the room's saved camera choice has loaded, so no camera starts by mistake. */
function CameraStep({ room, voiceRecognition, onSetup }: { room: RemoteRoom; voiceRecognition: boolean; onSetup: (setup: LobbySetup) => void }) {
  const hub = useVideoHub();
  if (!hub.rosterReady) return <p className={ui.hint} role="status" data-testid="lobby-camera-loading">Loading camera choice…</p>;
  return <ReadyCameraStep room={room} voiceRecognition={voiceRecognition} onSetup={onSetup} />;
}

function ReadyCameraStep({ room, voiceRecognition, onSetup }: { room: RemoteRoom; voiceRecognition: boolean; onSetup: (setup: LobbySetup) => void }) {
  const hub = useVideoHub();
  const [mode, setMode] = useState<CameraMode>(() => hub.manual(room.mySeat) ? "manual" : hub.phones.some(item => item.seat === room.mySeat && item.kind !== "desktop") ? "phone" : "webcam");
  return <LobbyCameraPreview room={room} mode={mode} onModeChange={setMode} voiceRecognition={voiceRecognition} onSetup={onSetup} />;
}

/** The setup room of a table that has not started: seats, decks, rules, camera, ready, start. */
export function RemoteLobbyRoom({ ctl, room, voiceRecognition = false, tournament = null }: { ctl: RoomController; room: RemoteRoom; voiceRecognition?: boolean; /** Set for a paired player of a tournament match on this table. */ tournament?: RemoteTournamentLink | null }) {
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
  const current = room.format ?? normalizeRemoteFormat();
  const [formatDraft, setFormat] = useState<string>(current.id);
  // The open formats, and the format of an older room, which that room keeps until the host changes it.
  const formatChoices = REMOTE_FORMATS.filter(item => REMOTE_OPEN_FORMATS.includes(item.value) || item.value === current.id);
  // Another tab can change the room's format and take the draft off the list. The room's format then applies.
  const format = formatChoices.some(choice => choice.value === formatDraft) ? formatDraft : current.id;
  const [bestOf, setBestOf] = useState<string>(String(room.bestOf ?? room.state.match?.bestOf ?? 1));
  const [banlist, setBanlist] = useState(current.settings.banlist);
  const [points, setPoints] = useState(current.settings.genesys?.pointCap ?? 100);
  const [lp, setLp] = useState(current.settings.startingLP);
  const [publicityDraft,setPublicityDraft]=useState<boolean|null>(null);
  const showCardsSetFromDeck=publicityDraft ?? room.showCardsSetFromDeck ?? true;
  // The host's pick waits for Apply rules; everyone else (and the host after applying) sees the table's saved setting, which follows live changes.
  const [firstPlayerDraft, setFirstPlayerDraft] = useState<RemoteFirstPlayerMode | null>(null);
  const firstPlayer = firstPlayerDraft ?? room.firstPlayer ?? "dice";
  const [matchTimeDraft, setMatchTimeDraft] = useState<RemoteMatchMinutes | null>(null);
  const savedMatchTime = remoteConfiguredMatchMinutes(room.state.match?.clock) ?? 0;
  const matchTime = matchTimeDraft ?? savedMatchTime;
  const me = room.seats.find(seat => seat.seat === room.mySeat);
  const host = me?.userId === room.createdBy;
  const decks = saved.data?.decks ?? [];
  // Every table plays with physical cards on camera, so the deck is always optional (the server only checks a deck that is seated).
  const blocked = !me?.ready && !!me?.deck?.validation.issues.length;
  const alert = error ?? (deckNote ? `Your deck was not seated: ${deckNote} Pick a deck below.` : saved.error?.message ?? null);
  // The tournament sets the rules; the server refuses a change (TOURNAMENT_RULES_LOCKED), so they show read-only.
  const rulesLocked = isTournamentTable(room);
  const canStart = host && room.seats.length === room.seatCount && room.seats.every(seat => seat.ready);
  const open = room.seatCount - room.seats.length;
  // The host ends the table for everyone, so it asks first. A tournament table keeps the plain Leave: the match is not the host's to close.
  const [confirmClose, setConfirmClose] = useState(false);
  const canClose = host && !tournament;
  const guests = room.seats.filter(seat => seat.userId !== room.createdBy && !seat.bot).length;
  const seatNames = ["Seat 1", "Seat 2", "Seat 3", "Seat 4"];
  // The setup checklist: what the camera step reports, and the step each other player is on.
  // null until the camera step has reported, so a step 1 is never sent before the saved camera choice has loaded.
  const [reported, setReported] = useState<LobbySetup | null>(null);
  const setup = reported ?? EMPTY_SETUP;
  const setupStep = setupStepOf(setup, !!me?.ready);
  const stepOf = useSetupSteps(room, setupStep, reported !== null);
  // Until the player is past the camera, the camera panel sits right under the checklist. It stays put once the camera is on, so nothing jumps.
  const [cameraFirst, setCameraFirst] = useState(true);
  useEffect(() => { if (reported?.kind === "manual" || me?.ready) setCameraFirst(false); }, [reported?.kind, me?.ready]);
  // DuelCam: Discord refuses test recording for Activity sessions, so the Activity never says this camera is recorded.
  const recorded = !!room.recordingEnabled && !activity;
  // In the Activity the Get ready steps sit in the camera column, so camera, seats and Ready fit the Activity frame.
  const checklist = me ? <LobbyChecklist setup={setup} ready={!!me.ready} blocked={blocked} busy={busy} userId={me.userId ?? null} mySeat={room.mySeat} deckName={me.deck?.name ?? null}
    onReady={next => void operation("ready", { ready: next })} /> : null;
  return <div className={cx(sheetPage, activity && r.activityPage)} data-testid="remote-lobby-room">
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
          {activity ? <activity.Actions variant="sheet" /> : <>
            {room.solo ? null : <CopyInvite slug={room.slug} />}
            <a href={remotePath("/duels")} className={sheetButtonClass("quiet", "sm")}>All tables</a></>}
          {canClose && !voice && !confirmClose ? <button type="button" className={cx(sheetButtonClass("quiet", "sm"), r.closeText)} disabled={busy} data-testid="close-table" onClick={() => setConfirmClose(true)}>Close table</button> : null}
        </div>
      </header>

      <p className={cx(ui.hint, r.retention)} {...(recorded ? { role: "status", "data-testid": "lobby-recording-notice" } : {})}>{remoteRetentionNotice(recorded)}</p>

      {alert ? <div className={cx(ui.banner, ui.bannerBad, r.alert)} role="alert"><AlertTriangle size={16} strokeWidth={1.7} aria-hidden /><div className={ui.bannerBody}>{alert}</div></div> : null}

      {activity ? null : checklist}

      <div className={r.layout} data-camera-first={cameraFirst && !!me ? "" : undefined} data-activity={activity ? "" : undefined}>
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
            return <li key={index} className={room_.seat} data-testid={`lobby-seat-${seat.seat}`} data-ready={seat.ready ? "true" : "false"} data-mine={mine ? "true" : undefined}>
              <span className={room_.avatar} aria-hidden>{seat.bot ? <Bot size={18} strokeWidth={1.5} /> : (seat.displayName.trim()[0] ?? "?").toUpperCase()}</span>
              <span className={room_.seatText}>
                <span className={room_.seatName}>{seat.displayName}</span>
                <span className={room_.seatMeta}><i className={r.dot} style={{ background: `rgb(${COLORS[seat.seat]})` }} aria-hidden />{seatNames[index]}{mine ? " · You" : seat.bot ? " · Test opponent" : ""}</span>
              </span>
              <span className={room_.seatActions}><span className={cx(room_.status, seat.ready && room_.statusReady)}><Icon size={15} strokeWidth={1.7} aria-hidden />{seat.ready ? "Ready" : "Not ready"}</span>{!seat.ready && !mine && !seat.bot ? <SetupBadge seat={seat.seat} step={stepOf(seat.seat)} /> : null}</span>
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
          {activity ? checklist : null}
          <section className={cx(room_.panel, r.cameraPanel)} aria-label="Camera setup">
            <div className={r.camHead}><h2 className={ui.sectionTitle}>Field camera</h2></div>
            <CameraStep room={room} voiceRecognition={voiceRecognition} onSetup={setReported} />
          </section>
        </div>


        <div className={r.side}>
          <div className={r.actions}>
            <div className={r.primary}>
              <SheetButton kind={me?.ready ? "secondary" : "primary"} size="lg" disabled={busy || blocked} data-testid="ready" onClick={() => void operation("ready", { ready: !me?.ready })}>
                {me?.ready ? "Not ready" : <>Ready<CheckCircle2 size={17} strokeWidth={1.6} aria-hidden /></>}
              </SheetButton>
              {host ? <SheetButton kind={canStart ? "primary" : "secondary"} size="lg" disabled={busy || !canStart} data-testid="start" onClick={() => void operation("start")}>
                Start table<Swords size={17} strokeWidth={1.6} aria-hidden />
              </SheetButton> : null}
            </div>
            {blocked ? <p className={r.startHint}>Fix the deck problems, or choose No deck, to get ready.</p>
              : !host ? <p className={r.startHint}>Waiting for the host to start the table.</p>
              : !canStart ? <p className={r.startHint}>{room.seats.length < room.seatCount ? "Start unlocks when every seat is filled and ready." : "Start unlocks when every seat is ready."}</p> : null}
            <div className={r.leaveZone}>
              {voice
                // The voice channel's table: a player leaves the seat and keeps watching; a host with players hands the table on. A host alone has nothing to leave.
                ? (!host || guests > 0 ? <SheetButton kind="quiet" size="lg" block disabled={busy} data-testid="leave-seat" title={host ? "The next player becomes the host." : undefined} onClick={() => void operation("leave")}>Leave seat</SheetButton> : null)
                : canClose
                ? confirmClose
                  ? <div className={r.closeConfirm} role="alertdialog" aria-labelledby="close-table-title" data-testid="close-confirm">
                    <p id="close-table-title" className={r.closeTitle}>Close this table?</p>
                    <p className={ui.hint}>{guests > 0 ? `${guests === 1 ? "The player" : "The players"} seated here will be sent back to the tables list.` : "The table is removed from the tables list."} You can open a new one right after.</p>
                    <div className={r.closeRow}>
                      <SheetButton kind="danger" size="lg" block disabled={busy} data-testid="close-confirm-yes" onClick={() => void operation("leave")}>Close table</SheetButton>
                      <SheetButton kind="secondary" size="lg" block disabled={busy} onClick={() => setConfirmClose(false)}>Keep table</SheetButton>
                    </div>
                  </div>
                  : null
                : <SheetButton kind="quiet" size="lg" block disabled={busy} data-testid="leave-table" onClick={() => void operation("leave")}>Leave table</SheetButton>}
            </div>
          </div>
          <form className={cx(room_.panel, r.rulesPanel)} aria-label="Rules" onSubmit={e => { e.preventDefault();
            void operation("format", { format, bestOf: Number(bestOf), showCardsSetFromDeck, firstPlayer, matchTimeMinutes: matchTime, rules: { banlist, startingLP: lp, ...(format.includes("genesys") ? { genesys: { pointCap: points } } : {}) } }).then(saved => {
              setPublicityDraft(null); setFirstPlayerDraft(null);
              if (saved) setMatchTimeDraft(null);
            }); }}>
            <h2 className={ui.sectionTitle}>Rules</h2>
            {voice && activity ? <VoiceTableSettings activity={activity} room={room} host={host} busy={busy} /> : null}
            <fieldset disabled={busy || !host || rulesLocked} className={r.fieldset}>
              <SheetSelect label="Match length" value={bestOf} testId="room-best-of"
                choices={[{ value: "1", label: "Best of 1 (one game)" }, { value: "3", label: "Best of 3 (side decking between games)" }]}
                onChange={setBestOf} />
              {host && !rulesLocked
                ? <div><SheetSelect label="Match time" value={String(matchTime)} choices={REMOTE_MATCH_TIME_CHOICES} onChange={value => setMatchTimeDraft(Number(value) as RemoteMatchMinutes)} testId="room-match-time" />
                  <p className={cx(ui.hint, r.below)} data-testid="room-match-time-hint">{matchTime > 0 ? matchTimeRule(!!tournament) : "No match timer. The table plays as long as it needs."}</p></div>
                : <div data-testid="room-match-time-readonly"><span className={ui.label}>Match time</span>
                  <p className={r.readValue}>{remoteMatchTimeLabel(savedMatchTime)}</p>
                  <p className={cx(ui.hint, r.below)}>{savedMatchTime > 0 ? matchTimeRule(!!tournament) : "No match timer."}</p></div>}
              <SheetSelect label="Who goes first" value={firstPlayer} testId="room-first-player"
                choices={[{ value: "dice", label: "Digital dice (the table rolls)" }, { value: "own", label: "Roll your own dice (on camera)" }]}
                onChange={value => setFirstPlayerDraft(value as RemoteFirstPlayerMode)} />
              {formatChoices.length > 1 ? <SheetSelect label="Duel format" value={format} testId="room-format"
                choices={formatChoices.map(item => ({ value: item.value as string, label: remoteFormatName(item.value) }))}
                onChange={value => { setFormat(value); setBanlist(normalizeRemoteFormat(value).settings.banlist); }} /> : null}
              {format.includes("genesys")
                ? <label><span className={ui.label}>Genesys point cap</span><input className={ui.input} type="number" min={0} max={1000} value={points} onChange={e => setPoints(Number(e.target.value))} /></label>
                : <SheetSelect label="Banlist" value={banlist} choices={DUEL_BANLIST_OPTIONS.map(item => ({ value: item.id as string, label: item.label }))} onChange={setBanlist} />}
              <label><span className={ui.label}>Starting LP</span><input className={ui.input} type="number" min={1} max={100000} value={lp} onChange={e => setLp(Number(e.target.value))} /></label>
              <div className={r.toggleRow}>
                <label className={r.toggle}><input type="checkbox" checked={showCardsSetFromDeck} onChange={e => setPublicityDraft(e.target.checked)} /><span>Cards Set from Deck are shown to all</span></label>
                <p className={ui.hint}>Also applies to cards searched from Deck to hand. Candidate lists are visible only to the controller.</p>
              </div>
              {host && !rulesLocked ? <SheetButton type="submit" kind="secondary" block data-testid="apply-rules">Apply rules</SheetButton> : null}
            </fieldset>
            <p className={ui.hint}>{rulesLocked ? "The tournament sets these rules. They cannot change here." : host ? "Changing the rules clears every ready mark." : "Only the host changes the rules."}</p>
          </form>
        </div>
      </div>
    </div>
  </div>;
}

const SEAT_CHOICES = [{ value: 2, label: "1v1" }, { value: 3, label: "3-way" }, { value: 4, label: "4-way" }] as const;
const WATCH_CHOICES: { value: RemoteVisibility; label: string }[] = [{ value: "public", label: "Public" }, { value: "private", label: "Private" }];

/** DuelCam voice-channel lobby: the host sets the seats (2 to 4) and who may watch; each change applies at once. */
function VoiceTableSettings({ activity, room, host, busy }: { activity: ActivityTableSlot; room: RemoteRoom; host: boolean; busy: boolean }) {
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState("");
  const apply = (work: () => Promise<void>) => { setSaving(true); setProblem(""); void work().catch((e: unknown) => setProblem(e instanceof Error ? e.message : "Could not change the table.")).finally(() => setSaving(false)); };
  const off = busy || saving || !host;
  return <div className={r.fieldset} data-testid="voice-table-settings">
    <SheetSegmented label="Players" value={room.seatCount} choices={SEAT_CHOICES.map(choice => ({ ...choice, disabled: choice.value < room.seats.length }))} disabled={off} full
      onChange={value => apply(() => activity.setSeatCount(value))} />
    <div><SheetSegmented<RemoteVisibility> label="Who may watch" value={room.visibility ?? "private"} choices={WATCH_CHOICES} disabled={off} full onChange={value => apply(() => activity.setVisibility(value))} />
      <p className={cx(ui.hint, r.below)}>{room.visibility === "private" ? "Only this voice channel and people with the table code." : "This voice channel, and website players with the link."}</p></div>
    {problem ? <p className={ui.alert} role="alert">{problem}</p> : null}
  </div>;
}
