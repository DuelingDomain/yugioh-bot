"use client";

import { useState, type ReactNode } from "react";
import { DUEL_BANLIST_OPTIONS } from "@yugidraft/shared/duels";
import { REMOTE_FORMATS, REMOTE_OPEN_FORMATS, normalizeRemoteFormat, remoteConfiguredMatchMinutes, type RemoteFirstPlayerMode, type RemoteMatchMinutes, type RemoteRoom } from "@yugidraft/shared/remote";
import { cx, SheetButton } from "@/components/duel/sheet-ui";
import { ThemedSelect as SheetSelect } from "@/components/ui/themed-select";
import ui from "@/components/duel/sheet-ui.module.css";
import room_ from "@/components/duel/room-lobby.module.css";
import { isTournamentTable } from "@/lib/remote/tournament-detection";
import type { RoomController } from "./use-remote-room";
import { remoteFormatName, remoteMatchTimeLabel, REMOTE_MATCH_TIME_CHOICES } from "./create";
import { matchTimeRule } from "./match-model";
import r from "./lobby-room.module.css";

/** The host's rule drafts. They wait for Apply rules; everyone else sees the table's saved rules, which follow live changes. */
export function useLobbyRules(room: RemoteRoom) {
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
  const [publicityDraft, setPublicityDraft] = useState<boolean | null>(null);
  const showCardsSetFromDeck = publicityDraft ?? room.showCardsSetFromDeck ?? true;
  const [firstPlayerDraft, setFirstPlayerDraft] = useState<RemoteFirstPlayerMode | null>(null);
  const firstPlayer = firstPlayerDraft ?? room.firstPlayer ?? "dice";
  const [matchTimeDraft, setMatchTimeDraft] = useState<RemoteMatchMinutes | null>(null);
  const savedMatchTime = remoteConfiguredMatchMinutes(room.state.match?.clock) ?? 0;
  const matchTime = matchTimeDraft ?? savedMatchTime;
  return {
    current, formatChoices, format, setFormat, bestOf, setBestOf, banlist, setBanlist, points, setPoints, lp, setLp,
    showCardsSetFromDeck, setPublicityDraft, firstPlayer, setFirstPlayerDraft, matchTime, setMatchTimeDraft, savedMatchTime,
    /** Sends the drafts. Resolves true when the table saved them. */
    apply: (operation: RoomController["operation"]) => operation("format", { format, bestOf: Number(bestOf), showCardsSetFromDeck, firstPlayer, matchTimeMinutes: matchTime, rules: { banlist, startingLP: lp, ...(format.includes("genesys") ? { genesys: { pointCap: points } } : {}) } }).then(saved => {
      setPublicityDraft(null); setFirstPlayerDraft(null);
      if (saved) setMatchTimeDraft(null);
      return !!saved;
    }),
  };
}
export type LobbyRules = ReturnType<typeof useLobbyRules>;

/** The rules form. The website lobby and the DuelCam Match rules dialog show the same fields. */
export function LobbyRulesForm({ ctl, room, rules, host, tournament, className, heading = true, before, onApplied }: {
  ctl: RoomController; room: RemoteRoom; rules: LobbyRules; host: boolean; tournament: boolean; className?: string;
  /** The website shows the "Rules" title; the Activity dialog has its own. */ heading?: boolean;
  /** Extra settings above the rule fields (the voice table's Who may watch). */ before?: ReactNode;
  onApplied?: () => void;
}) {
  const { busy, operation } = ctl;
  const rulesLocked = isTournamentTable(room);
  const { formatChoices, format, setFormat, bestOf, setBestOf, banlist, setBanlist, points, setPoints, lp, setLp,
    showCardsSetFromDeck, setPublicityDraft, firstPlayer, setFirstPlayerDraft, matchTime, setMatchTimeDraft, savedMatchTime } = rules;
  return <form className={cx(room_.panel, r.rulesPanel, className)} aria-label="Rules" onSubmit={e => { e.preventDefault();
    void rules.apply(operation).then(saved => { if (saved) onApplied?.(); }); }}>
    {heading ? <h2 className={ui.sectionTitle}>Rules</h2> : null}
    {before}
    <fieldset disabled={busy || !host || rulesLocked} className={r.fieldset}>
      <SheetSelect label="Match length" value={bestOf} testId="room-best-of"
        choices={[{ value: "1", label: "Best of 1 (one game)" }, { value: "3", label: "Best of 3 (side decking between games)" }]}
        onChange={setBestOf} />
      {host && !rulesLocked
        ? <div><SheetSelect label="Match time" value={String(matchTime)} choices={REMOTE_MATCH_TIME_CHOICES} onChange={value => setMatchTimeDraft(Number(value) as RemoteMatchMinutes)} testId="room-match-time" />
          <p className={cx(ui.hint, r.below)} data-testid="room-match-time-hint">{matchTime > 0 ? matchTimeRule(tournament) : "No match timer. The table plays as long as it needs."}</p></div>
        : <div data-testid="room-match-time-readonly"><span className={ui.label}>Match time</span>
          <p className={r.readValue}>{remoteMatchTimeLabel(savedMatchTime)}</p>
          <p className={cx(ui.hint, r.below)}>{savedMatchTime > 0 ? matchTimeRule(tournament) : "No match timer."}</p></div>}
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
  </form>;
}
