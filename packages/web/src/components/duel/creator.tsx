"use client";

import { DEFAULT_REMOTE_MATCH_MINUTES, REMOTE_DEFAULT_VISIBILITY, type RemoteMatchMinutes } from "@yugidraft/shared/remote";
import { useEffect, useRef, useState, type FormEvent } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, ArrowLeft, Camera, Check, Copy, Globe, Info, Lock, Swords } from "lucide-react";
import {
  defaultDuelSettings,
  defaultFirstTurnDrawFor,
  rankedDuelSettings,
  supportsFirstTurnDrawSetting,
  type DuelBestOf,
  DUEL_BANLIST_OPTIONS,
  duelClockRulesText,
  isCustomDomain,
  DUEL_FORMATS,
  MULTI_CORE_UNAVAILABLE_MESSAGE,
  multiDomainBlockReason,
  NO_BANLIST_ID,
  type DuelFormat,
  type DuelMasterRule,
  type DuelMode,
  type DuelSettings,
} from "@yugidraft/shared/duels";
import { remoteRetentionNotice } from "@/components/remote/ui/retention-notice";
import { createRemoteRoom, remoteFormatId, remoteFormatName, remoteMatchTimeLabel, remoteTableHref, useSavedDecks } from "@/components/remote/ui/create";
import { createDuel, DuelRequestError, type DuelPlayerOption } from "./api";
import { OpponentPicker } from "./opponent-picker";
import { HostedTableNotice } from "./hosted-table-notice";
import { TURN_TIMER_CHOICES } from "./turn-timer";
import { cx, sheetButtonClass, SheetButton, SheetSegmented, SheetSelect, sheetPage, type Choice } from "./sheet-ui";
import ui from "./sheet-ui.module.css";
import styles from "./creator.module.css";
import { FORMAT_LABELS, FORMAT_RULES, formatSeatCount, formatStartingLp } from "./table-format";
import { DEFAULT_GENESYS_POINT_CAP, genesysCapShort, genesysModeName, MAX_GENESYS_POINT_CAP, parseGenesysCap } from "./genesys";

const MASTER_RULES: readonly Choice<DuelMasterRule>[] = [
  { value: 5, label: "Master Rules 5 (2020)" },
  { value: 4, label: "Master Rules 4 (2017)" },
  { value: 3, label: "Master Rules 3 (2014)" },
  { value: 2, label: "Master Rules 2 (2011)" },
  { value: 1, label: "Master Rules 1 (2008)" },
];
const VISIBILITY: readonly Choice<DuelSettings["visibility"]>[] = [
  { value: "public", label: "Public", icon: <Globe size={15} strokeWidth={1.6} aria-hidden /> },
  { value: "private", label: "Private", icon: <Lock size={15} strokeWidth={1.6} aria-hidden /> },
];
const PLAY_MODES: readonly Choice<"online" | "remote">[] = [
  { value: "online", label: "Online", icon: <Swords size={15} strokeWidth={1.6} aria-hidden /> },
  { value: "remote", label: "Remote Duel", icon: <Camera size={15} strokeWidth={1.6} aria-hidden /> },
];
const TABLE_FORMATS: readonly Choice<DuelFormat>[] = DUEL_FORMATS.map((value) => ({ value, label: FORMAT_LABELS[value] }));
const FORMATS: readonly Choice<DuelMode>[] = [
  { value: "normal", label: "Standard duel" },
  { value: "domain", label: "Domain" },
];
const CARD_POOLS: readonly Choice<DuelSettings["cardPool"]>[] = [
  { value: "both", label: "TCG + OCG" },
  { value: "tcg", label: "TCG only" },
  { value: "ocg", label: "OCG only" },
];
const LIFE_POINTS = [1000, 2000, 4000, 8000, 16000, 32000].map((value) => ({ value, label: `${value} Life Points` }));
const OPENING_HANDS = Array.from({ length: 11 }, (_, value) => ({ value, label: `${value} ${value === 1 ? "card" : "cards"} in Starting Hand` }));
const DRAWS = Array.from({ length: 6 }, (_, value) => ({ value, label: `${value} ${value === 1 ? "card" : "cards"} per Draw Phase` }));
const TIMEOUTS: readonly Choice<DuelSettings["timeout"]>[] = [
  { value: "loss", label: "Lose the duel" },
  { value: "continue", label: "Play on" },
];
const VALIDATION: readonly Choice<boolean>[] = [{ value: true, label: "Forbid invalid decks" }, { value: false, label: "Allow invalid decks" }];
const SHUFFLE: readonly Choice<boolean>[] = [{ value: true, label: "Shuffled" }, { value: false, label: "Not shuffled" }];
const FIRST_TURN_DRAW: readonly Choice<boolean>[] = [{ value: true, label: "On" }, { value: false, label: "Off" }];
const SERIES_LENGTHS: readonly Choice<DuelBestOf>[] = [
  { value: 1, label: "Best of 1" },
  { value: 3, label: "Best of 3" },
];
/**
 * The setting set for a new table format: the format sets the default for the window stops, and the first-turn draw
 * exists only for Domain free-for-all tables (it keeps its value while the table stays one, else it is dropped).
 */
function settingsForFormat(current: DuelSettings, mode: DuelMode, format: DuelFormat): DuelSettings {
  const { firstTurnDraw, ...rest } = current;
  return {
    ...rest,
    stopAtEveryWindow: defaultDuelSettings(mode, format).stopAtEveryWindow,
    ...(supportsFirstTurnDrawSetting(mode, format) ? { firstTurnDraw: firstTurnDraw ?? defaultFirstTurnDrawFor(mode, format) } : {}),
  };
}

/**
 * The preset of a duel type: its defaults, with the organizer's visibility and the Genesys choice kept. Genesys has no
 * Forbidden & Limited list (the server forces `none`), so a Genesys table always shows it that way.
 */
function presetFor(current: DuelSettings, mode: DuelMode, format: DuelFormat): DuelSettings {
  const preset = { ...defaultDuelSettings(mode, format), visibility: current.visibility };
  return current.genesys ? { ...preset, banlist: NO_BANLIST_ID, genesys: current.genesys } : preset;
}

/** Loaded only when Remote Duel is chosen, so the Online screen does not carry it. */
const RemoteSetupSection = dynamic(() => import("@/components/remote/ui/setup-section").then((module) => module.RemoteSetupSection));

const BANLISTS = DUEL_BANLIST_OPTIONS.map(({ id, label }) => ({ value: id, label: `Banlist: ${label}` }));

/**
 * `focusOpponent` focuses the opponent search for the challenge entry.
 * Server capabilities control the available table formats and Domain mode.
 */
export function DuelCreator({ focusOpponent = false, multiplayerTables = false, multiCoreReady = false, multiDomainCoreReady = false, remoteDuels = false, remoteFormats = [], initialRemote = false, remoteRecorded = false }: {
  /** The bot can post to Discord. The creator shows the same share-link flow either way, so it does not read this. */
  discordEnabled?: boolean;
  focusOpponent?: boolean;
  multiplayerTables?: boolean;
  multiCoreReady?: boolean;
  multiDomainCoreReady?: boolean;
  /** REMOTE_DUELS is on: offer Remote Duel next to the online table. Off leaves no trace. */
  remoteDuels?: boolean;
  /** The formats open to new Remote rooms. The server page passes them, so the Online screen does not carry the Remote code. */
  remoteFormats?: readonly string[];
  /** Open with Remote Duel chosen (the `?type=remote` link). */
  initialRemote?: boolean;
  /** The server records Remote table cameras for this viewer (REMOTE_RECORD_ALL, or the viewer is on REMOTE_RECORD_USERS). Changes the retention line. */
  remoteRecorded?: boolean;
} = {}) {
  const router = useRouter();
  const [noticeVersion, setNoticeVersion] = useState(0);
  const [name, setName] = useState("Table");
  const [mode, setMode] = useState<DuelMode>("normal");
  const [format, setFormat] = useState<DuelFormat>("1v1");
  const [masterRule, setMasterRule] = useState<DuelMasterRule>(5);
  const [casualSettings, setSettings] = useState(() => defaultDuelSettings("normal"));
  // The point cap field keeps what the organizer types; `settings.genesys` keeps the last valid number.
  const [capText, setCapText] = useState(String(DEFAULT_GENESYS_POINT_CAP));
  const [opponent, setOpponent] = useState<DuelPlayerOption | null>(null);
  const [bestOf, setBestOf] = useState<DuelBestOf>(1);
  const [ranked, setRanked] = useState(false);
  const settings = rankedDuelSettings(casualSettings, ranked);
  const [remote, setRemote] = useState(remoteDuels && initialRemote);
  const [remoteSeats, setRemoteSeats] = useState(2);
  const [remoteSolo, setRemoteSolo] = useState(false);
  const [remoteDeck, setRemoteDeck] = useState("");
  const [remoteShowSet, setRemoteShowSet] = useState(true);
  const [remoteMatchTime, setRemoteMatchTime] = useState<RemoteMatchMinutes>(DEFAULT_REMOTE_MATCH_MINUTES);
  const savedDecks = useSavedDecks(remote);
  const [sent, setSent] = useState<{ slug: string; opponent: string; shareUrl: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [creating, setCreating] = useState(false);
  // Narrow screens fold the three long option groups; wide screens ignore this state.
  const [openFolds, setOpenFolds] = useState<Record<string, boolean>>({});
  const foldProps = (id: string) => ({ "data-fold": "", "data-open": openFolds[id] ? "true" : "false" });
  const foldToggle = (id: string) => (
    <button
      type="button"
      className={styles.foldToggle}
      aria-expanded={openFolds[id] === true}
      aria-controls={`creator-${id}-fields`}
      onClick={() => setOpenFolds((prev) => ({ ...prev, [id]: !prev[id] }))}
    >
      {openFolds[id] ? "Hide options" : "Show options"}
    </button>
  );
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const creationRequest = useRef<{ fingerprint: string; key: string } | null>(null);
  const navigatedToRoom = useRef(false);
  useEffect(() => {
    const returned = () => {
      if (!navigatedToRoom.current || window.location.pathname !== "/duels/new") return;
      navigatedToRoom.current = false;
      creationRequest.current = null;
      inFlight.current = false;
      setCreating(false);
    };
    window.addEventListener("pageshow", returned);
    window.addEventListener("popstate", returned);
    return () => {
      window.removeEventListener("pageshow", returned);
      window.removeEventListener("popstate", returned);
    };
  }, []);
  // A challenge room is always private; the server forces it, so the form shows it that way.
  const challenge = opponent != null;
  // A challenge, Best of 3 and Ranked belong to 1v1 tables. Tag and free-for-all tables are open tables, one game.
  const matchLocked = format !== "1v1";
  const visibility = challenge ? "private" : settings.visibility;
  const [remoteVisibility, setRemoteVisibility] = useState<DuelSettings["visibility"]>(REMOTE_DEFAULT_VISIBILITY);
  const customDomain = mode === "domain" && isCustomDomain(masterRule, settings);
  const genesys = settings.genesys ?? null;
  const wantedRemoteFormat = remoteFormatId(mode === "domain", genesys != null);
  // The Online controls keep their values, so a duel type chosen there must not reach a Remote room that does not offer it.
  const remoteFormatKey = remoteFormats.includes(wantedRemoteFormat) ? wantedRemoteFormat : "normal";
  const remoteGenesys = remoteFormatKey.includes("genesys");
  const cap = parseGenesysCap(capText);
  const capInvalid = genesys != null && !cap.ok && (!remote || remoteGenesys);
  const firstTurnDrawOffered = supportsFirstTurnDrawSetting(mode, format);
  // One short line under a folded heading: the current values, and a warning when the table has an unusual rule.
  const foldSummary = (text: string, warn = false) => (
    <p className={cx(styles.foldSummary, warn && styles.foldWarn)} data-testid="fold-summary">
      {warn ? <AlertTriangle size={14} strokeWidth={1.6} aria-hidden /> : null}
      <span>{text}</span>
    </p>
  );
  const banlistName = DUEL_BANLIST_OPTIONS.find((option) => option.id === settings.banlist)?.label ?? settings.banlist;
  const rulesSummary = [genesys ? "No Forbidden & Limited list" : banlistName, CARD_POOLS.find((choice) => choice.value === settings.cardPool)?.label,
    `${settings.startingHand} in hand`, `${settings.drawPerTurn} per draw`].filter(Boolean).join(" · ");
  const clockSummary = [`${settings.startingLP.toLocaleString("en-US")} LP`,
    ranked ? "Ranked 3-minute bank" : settings.turnSeconds > 0
      ? `${TURN_TIMER_CHOICES.find((choice) => choice.value === settings.turnSeconds)?.label ?? `${settings.turnSeconds} s`}, ${settings.timeout === "loss" ? "lose on timeout" : "play on"}`
      : "No clock"].join(" · ");
  const deckWarn = !settings.validateDeck || (mode === "domain" && customDomain);
  const deckSummary = [settings.validateDeck ? "Invalid decks forbidden" : "Invalid decks allowed: format and copy-limit checks are off",
    genesys ? `Genesys, ${genesys.pointCap} point cap` : null,
    mode === "domain" && customDomain ? "Custom Domain overrides" : null].filter(Boolean).join(" · ");
  // Domain is offered only where its core exists (see multiDomainBlockReason).
  const domainBlocked = multiDomainBlockReason("domain", format, multiDomainCoreReady);
  const duelTypes = domainBlocked ? FORMATS.filter((choice) => choice.value !== "domain") : FORMATS;

  function update<K extends keyof DuelSettings>(key: K, value: DuelSettings[K]) {
    setSettings((current) => ({ ...current, [key]: value }));
  }

  function toggleGenesys(on: boolean) {
    setSettings((current) => on
      ? { ...current, banlist: NO_BANLIST_ID, genesys: { pointCap: cap.ok ? cap.value : DEFAULT_GENESYS_POINT_CAP } }
      : { ...current, banlist: defaultDuelSettings(mode, format).banlist, genesys: null });
  }

  function changeCap(text: string) {
    setCapText(text);
    const next = parseGenesysCap(text);
    if (next.ok) setSettings((current) => current.genesys ? { ...current, genesys: { pointCap: next.value } } : current);
  }

  async function onCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || capInvalid) return;
    inFlight.current = true;
    setCreating(true);
    setError(null);
    try {
      if (remote) {
        const room = await createRemoteRoom({
          seatCount: remoteSeats, solo: remoteSolo, format: remoteFormatKey, savedDeckId: remoteDeck ? Number(remoteDeck) : null, showCardsSetFromDeck: remoteShowSet, visibility: remoteVisibility, matchTimeMinutes: remoteMatchTime,
          rules: remoteGenesys && cap.ok ? { genesys: { pointCap: cap.value } } : undefined,
        });
        navigatedToRoom.current = true;
        // The table page is cross-origin isolated, so it needs a full document load.
        window.location.assign(remoteTableHref(room.slug));
        return;
      }
      const fingerprint = JSON.stringify([name.trim(), mode, masterRule, settings, visibility, format, opponent?.id ?? null, bestOf, ranked]);
      if (creationRequest.current?.fingerprint !== fingerprint) {
        creationRequest.current = { fingerprint, key: crypto.randomUUID() };
      }
      const { session, shareUrl } = await createDuel(name.trim(), mode, masterRule, { ...settings, visibility }, {
        requestKey: creationRequest.current.key,
        // A 1v1 request carries no format: the body stays the one the server has always read.
        ...(format !== "1v1" ? { format } : {}),
        opponentPlayerId: opponent?.id ?? null, bestOf, ranked,
      });
      if (opponent) {
        // Stay on this page so the challenge note and the link can be used; the room is one click away.
        setSent({ slug: session.slug, opponent: opponent.displayName, shareUrl });
        setNoticeVersion(version => version + 1);
        setCreating(false);
        return;
      }
      navigatedToRoom.current = true;
      router.push(`/duels/${session.slug}`);
    } catch (cause) {
      if (cause instanceof DuelRequestError && cause.status === 409) {
        setNoticeVersion(version => version + 1);
        creationRequest.current = null;
      }
      setError(cause instanceof Error ? cause.message : "Could not create the game.");
      inFlight.current = false;
      setCreating(false);
    }
  }

  function onTableCancelled(slug: string) {
    if (sent?.slug !== slug) return;
    setSent(null);
    setCopied(false);
    inFlight.current = false;
    creationRequest.current = null;
  }

  async function copyLink() {
    if (!sent) return;
    try {
      await navigator.clipboard.writeText(sent.shareUrl);
      setCopied(true);
    } catch {
      setError("Could not copy the link. Open the table and copy it from the address bar.");
    }
  }

  const timerShort = settings.turnSeconds === 0 ? "Unlimited" : `${settings.turnSeconds / 60} min`;
  const formatName = genesysModeName(mode, genesys, customDomain) ?? (mode === "domain" ? (customDomain ? "Custom Domain" : "Domain") : "Standard");
  const banlistLabel = DUEL_BANLIST_OPTIONS.find((option) => option.id === settings.banlist)?.label ?? settings.banlist;
  const summaryRows: [string, string][] = [
    ["Table", `${FORMAT_LABELS[format]} · ${formatSeatCount(format)} seats`],
    ["Match", `${bestOf === 3 ? "Best of 3" : "Best of 1"} · ${ranked ? "Ranked" : "Unranked"}`],
    ["Opponent", opponent ? opponent.displayName : "Open table"],
    ["Visibility", visibility === "private" ? "Invite only" : "Public"],
    ...(genesys ? [["Point cap", `${genesysCapShort(genesys)} per duelist`] as [string, string]] : []),
    ["Banlist", genesys ? "None (Genesys)" : banlistLabel],
    ["Card pool", settings.cardPool === "both" ? "TCG + OCG" : settings.cardPool.toUpperCase()],
    ["Turn clock", settings.turnSeconds === 0 ? "Unlimited" : settings.timeout === "loss" ? "Lose on timeout" : "Play on at zero"],
    ["Deck check", settings.validateDeck ? "Enforced" : "Off"],
    ["Opening order", settings.shuffleDeck ? "Shuffled" : "Not shuffled"],
    ...(firstTurnDrawOffered
      ? [["First player draws on turn 1", (settings.firstTurnDraw ?? defaultFirstTurnDrawFor(mode, format)) ? "On" : "Off"] as [string, string]]
      : []),
  ];

  /** The address follows the Play mode, so a reload or Back opens the mode the screen shows. */
  function changePlayMode(value: "online" | "remote") {
    const next = value === "remote";
    setRemote(next);
    // An error of one mode does not belong to the other.
    setError(null);
    // Online hides Domain when its core is missing; Remote has no such check, so go back to Standard.
    if (!next && domainBlocked && mode === "domain") { setMode("normal"); setSettings((current) => presetFor(current, "normal", format)); }
    const params = new URLSearchParams(window.location.search);
    if (next) params.set("type", "remote"); else params.delete("type");
    const query = params.toString();
    // Next syncs its router with this call, and it needs no server round trip: the page is dynamic, so router.replace would fetch it again.
    window.history.replaceState(window.history.state, "", `/duels/new${query ? `?${query}` : ""}`);
  }

  // The Duel type and Genesys controls are the same in Online and Remote. Only Online has the Domain core check.
  const formatControls = (online: boolean) => (
    <>
      {!online && !remoteFormats.includes("domain") ? (
        <div className={styles.wide} data-testid="remote-format">
          <span className={ui.label}>Format</span>
          <span className={cx(ui.chip, ui.chipAccent)}>{remoteFormatName(remoteFormatKey)}</span>
        </div>
      ) : <div className={styles.wide}>
        <SheetSegmented label="Duel type" value={mode} choices={online ? duelTypes : FORMATS} onChange={(value) => {
          setMode(value);
          setMasterRule(5);
          // Visibility and Genesys are the organizer's choices, not part of a format preset.
          setSettings((current) => presetFor(current, value, format));
        }} />
        {online && domainBlocked ? (
          <p className={cx(ui.hint, styles.below)} data-testid="domain-blocked">{domainBlocked}</p>
        ) : null}
      </div>}
      {!online && !remoteFormats.includes("genesys") ? null : <div className={styles.wide}>
        <label className={styles.toggle}>
          <input type="checkbox" checked={genesys != null} onChange={(event) => toggleGenesys(event.target.checked)} data-testid="genesys-toggle" />
          <span>
            Genesys
            <small>Every card has a point cost and each duelist&apos;s deck has a point cap. Works with Standard and Domain. No Link or Pendulum monsters, no Forbidden &amp; Limited list.</small>
          </span>
        </label>
      </div>}
      {genesys && (online || remoteGenesys) ? (
        <div className={styles.wide}>
          <label>
            <span className={ui.label}>Point cap per deck</span>
            <input className={ui.input} type="number" inputMode="numeric" min={0} max={MAX_GENESYS_POINT_CAP} step={1}
              value={capText} onChange={(event) => changeCap(event.target.value)} aria-invalid={capInvalid}
              aria-describedby="genesys-cap-hint" data-testid="genesys-cap" />
          </label>
          <p id="genesys-cap-hint" className={cx(ui.hint, styles.below)} role={capInvalid ? "alert" : undefined}>
            {cap.ok ? `Main, Extra and Side count, each copy once${mode === "domain" ? ", and the Deck Master too" : ""}. Each duelist is checked alone; Tag teams do not share a total. 0 allows only 0-point cards.` : cap.message}
          </p>
        </div>
      ) : null}
    </>
  );

  return (
    <form className={cx(sheetPage, styles.form)} onSubmit={onCreate} aria-busy={creating}>
      <div className={styles.wrap}>
        <header className={styles.head}>
          <Link href="/duels" className={cx(sheetButtonClass("quiet", "sm"), styles.crumb)}>
            <ArrowLeft size={15} strokeWidth={1.6} aria-hidden /> All tables
          </Link>
          <h1 className={ui.title}>Custom game creator</h1>
          <p className={ui.lede}>{remote
            ? "Pick the seats and your deck. The host can change the rules in the room until the duel starts."
            : "Set the rules once. They lock when the table opens and stay in match history."}</p>
          {remote ? <p className={ui.hint}>{remoteRetentionNotice(remoteRecorded)}</p> : null}
        </header>

        {remote ? null : <HostedTableNotice disabled={creating} refreshVersion={noticeVersion} onCancelled={onTableCancelled} />}

        <div className={styles.layout}>
          <fieldset disabled={creating || sent != null} className={styles.sections}>
            <legend className={ui.srOnly}>Game setup</legend>

            {remoteDuels ? (
              <section className={styles.section} aria-labelledby="creator-kind">
                <div className={styles.side}>
                  <h2 id="creator-kind" className={ui.sectionTitle}>Play</h2>
                  <p className={ui.hint}>Where the duel happens.</p>
                </div>
                <div className={styles.fields}>
                  <div className={styles.wide}>
                    <SheetSegmented label="Play mode" value={remote ? "remote" : "online"} choices={PLAY_MODES} onChange={changePlayMode} describedBy="play-mode-hint" full />
                    <p id="play-mode-hint" className={cx(ui.hint, styles.below)} data-testid="play-mode-hint">
                      {remote ? "Remote Duel: physical cards over webcam · card reading." : "Online: the rules engine runs the duel. Remote Duel: physical cards over webcam · card reading."}
                    </p>
                  </div>
                </div>
              </section>
            ) : null}

            {remote ? (
              <RemoteSetupSection formatControls={formatControls(false)} seats={remoteSeats} onSeats={setRemoteSeats} solo={remoteSolo} onSolo={setRemoteSolo}
                matchTime={remoteMatchTime} onMatchTime={setRemoteMatchTime}
                deck={remoteDeck} onDeck={setRemoteDeck} showSet={remoteShowSet} onShowSet={setRemoteShowSet} decks={savedDecks}
                visibility={<div className={styles.wide}>
                  <SheetSegmented label="Visibility" value={remoteSolo ? "private" : remoteVisibility} choices={VISIBILITY} onChange={setRemoteVisibility} disabled={remoteSolo} full />
                  <p className={cx(ui.hint, styles.below)} data-testid="remote-visibility-hint">{remoteSolo ? "A solo test table is always private." : remoteVisibility === "private" ? "Only people you invite can enter. No spectators." : "Everyone with Remote Duels access can watch: both cameras and the public table, no hand or Set cards."}</p>
                </div>} />
            ) : <>

            <section className={styles.section} aria-labelledby="creator-table">
              <div className={styles.side}>
                <h2 id="creator-table" className={ui.sectionTitle}>Table</h2>
                <p className={ui.hint}>Who can find and join the game.</p>
              </div>
              <div className={styles.fields}>
                <label>
                  <span className={ui.label}>Table name</span>
                  <input className={ui.input} value={name} onChange={(event) => setName(event.target.value)} required maxLength={100} disabled={creating} />
                </label>
                <SheetSegmented label="Visibility" value={visibility} choices={VISIBILITY} onChange={(value) => update("visibility", value)} disabled={challenge} full />
                <p className={cx(ui.hint, styles.wide)}>
                  {challenge ? "Challenge tables are always private. Only you and the player you challenge can enter." : visibility === "private" ? "Only people you invite can enter or watch. Your invite is available inside the room." : "Visible to everyone signed in to Dueling Domain. Players and spectators must sign in."}
                </p>
              </div>
            </section>

            <section className={styles.section} aria-labelledby="creator-match">
              <div className={styles.side}>
                <h2 id="creator-match" className={ui.sectionTitle}>Match</h2>
                <p className={ui.hint}>Challenge someone by name, or leave it open for anyone to join.</p>
              </div>
              <div className={styles.fields}>
                <div className={styles.wide}>
                  <OpponentPicker value={opponent} onChange={setOpponent} disabled={creating || sent != null || matchLocked} autoFocus={focusOpponent} />
                  {opponent ? <p className={cx(ui.hint, styles.below)}>After you create the table you get a link to send to {opponent.displayName}.</p> : null}
                </div>
                <div className={styles.wide}>
                  <SheetSegmented label="Series length" value={bestOf} choices={SERIES_LENGTHS} onChange={setBestOf} disabled={matchLocked} />
                </div>
                <div className={styles.wide}>
                  <label className={styles.toggle}>
                    <input type="checkbox" checked={ranked} onChange={(event) => setRanked(event.target.checked)} disabled={matchLocked} />
                    <span>
                      Ranked
                      <small>The result counts toward the player rankings. Off by default.</small>
                    </span>
                  </label>
                </div>
                {matchLocked ? (
                  <p className={cx(ui.hint, styles.wide)} data-testid="match-locked">
                    Challenges, Best of 3 and Ranked are for 1v1 tables. Tag and free-for-all tables are one open game.
                  </p>
                ) : null}
                {!matchLocked && !challenge && (bestOf === 3 || ranked) ? (
                  <p className={cx(ui.hint, styles.wide)} data-testid="practice-note">
                    {bestOf === 3
                      ? "Best of 3 works against the practice bot, with side decking between games. Best of 3 and Ranked only count when two players play each other."
                      : "Ranked only counts when two players play each other. A game against the practice bot never counts."}
                  </p>
                ) : null}
              </div>
            </section>

            <section className={styles.section} aria-labelledby="creator-format">
              <div className={styles.side}>
                <h2 id="creator-format" className={ui.sectionTitle}>Format</h2>
                <p className={ui.hint}>
                  {multiplayerTables ? "Table size and rules. Each duelist has a separate field and, in Domain, a separate Deck Master." : "Standard or Domain, one against one."}
                </p>
              </div>
              <div className={styles.fields}>
                {multiplayerTables ? (
                <div className={styles.wide}>
                  <SheetSelect label="Table type" value={format} choices={TABLE_FORMATS.map((choice) => ({ ...choice, disabled: choice.value !== "1v1" && !multiCoreReady }))} onChange={(value) => {
                    setFormat(value);
                    setSettings((current) => settingsForFormat(current, mode, value));
                    // A challenge, Best of 3 and Ranked need a 1v1 table.
                    if (value !== "1v1") {
                      setOpponent(null);
                      setBestOf(1);
                      setRanked(false);
                    }
                    // Use the host status when changing the table format.
                    if (mode === "domain" && multiDomainBlockReason("domain", value, multiDomainCoreReady)) {
                      setMode("normal");
                      setSettings((current) => presetFor(current, "normal", value));
                    }
                  }} />
                  {!multiCoreReady ? (
                    <p className={cx(ui.hint, styles.below)} data-testid="multi-core-blocked">{MULTI_CORE_UNAVAILABLE_MESSAGE}</p>
                  ) : null}
                  <p className={cx(ui.hint, styles.below)} data-testid="format-rule">
                    {formatSeatCount(format)} seats · {formatStartingLp(format, settings).toLocaleString("en-US")} LP{format === "tag" ? " per team" : " each"}. {FORMAT_RULES[format]}
                  </p>
                </div>
                ) : null}
                {formatControls(true)}
                <SheetSelect label="Master Rules" value={masterRule} choices={MASTER_RULES} onChange={setMasterRule} />
              </div>
            </section>

            <section className={styles.section} aria-labelledby="creator-rules" {...foldProps("rules")}>
              <div className={styles.side}>
                <h2 id="creator-rules" className={ui.sectionTitle}>Rules</h2>
                {foldToggle("rules")}
                {foldSummary(rulesSummary)}
                <p className={ui.hint}>Card legality and how the duel opens.</p>
              </div>
              <div className={styles.fields} id="creator-rules-fields">
                <SheetSelect label="Forbidden & Limited list" value={settings.banlist} choices={BANLISTS} onChange={(value) => {
                  const retro = value === "tcg-2005-04-goat" || value === "tcg-2010-03-edison";
                  setSettings((current) => ({ ...current, banlist: value, ...(retro ? { preErrata: true } : {}) }));
                }} disabled={genesys != null} />
                <div className={styles.wide}>
                  <SheetSegmented label="Pre-errata card effects & text (GOAT / retro)" value={settings.preErrata === true} choices={[{ value: false, label: "Modern" }, { value: true, label: "Pre-errata" }]} onChange={(value) => update("preErrata", value)} />
                </div>
                <SheetSegmented label="Card pool" value={settings.cardPool} choices={CARD_POOLS} onChange={(value) => update("cardPool", value)} full />
                <SheetSelect label="Starting hand" value={settings.startingHand} choices={OPENING_HANDS} onChange={(value) => update("startingHand", value)} />
                <SheetSelect label="Draw Phase" value={settings.drawPerTurn} choices={DRAWS} onChange={(value) => update("drawPerTurn", value)} />
                <div className={styles.wide}>
                  <SheetSegmented label="Opening deck order" value={settings.shuffleDeck} choices={SHUFFLE} onChange={(value) => update("shuffleDeck", value)} />
                </div>
                {firstTurnDrawOffered ? (
                  <div className={styles.wide}>
                    <SheetSegmented label="First player draws on turn 1" value={settings.firstTurnDraw ?? defaultFirstTurnDrawFor(mode, format)} choices={FIRST_TURN_DRAW} onChange={(value) => update("firstTurnDraw", value)} />
                  </div>
                ) : null}
              </div>
            </section>

            <section className={styles.section} aria-labelledby="creator-clock" {...foldProps("clock")}>
              <div className={styles.side}>
                <h2 id="creator-clock" className={ui.sectionTitle}>Clock &amp; life points</h2>
                {foldToggle("clock")}
                {foldSummary(clockSummary)}
                <p className={ui.hint}>Pace of the duel and where duelists start.{multiplayerTables ? " In Tag this is per duelist; a team shares double." : ""}</p>
              </div>
              <div className={styles.fields} id="creator-clock-fields">
                <SheetSelect label="Starting Life Points" value={settings.startingLP} choices={LIFE_POINTS} onChange={(value) => update("startingLP", value)} />
                {ranked ? (
                  <p className={ui.hint}>Ranked clock: fixed 3-minute bank. Lose on timeout.</p>
                ) : (
                  <SheetSelect label="Turn timer" value={settings.turnSeconds} choices={TURN_TIMER_CHOICES} onChange={(value) => update("turnSeconds", value)} />
                )}
                <div className={styles.wide}>
                  {ranked ? null : <SheetSegmented label="When the timer runs out" value={settings.timeout} choices={TIMEOUTS} onChange={(value) => update("timeout", value)} disabled={settings.turnSeconds === 0} />}
                  {settings.turnSeconds > 0 ? (
                    <p className={cx(ui.hint, styles.below)}>The clock is a time bank that runs while a player must answer, including during disconnects. {duelClockRulesText(settings.turnSeconds)}, up to the full bank.</p>
                  ) : (
                    <p className={cx(ui.hint, styles.below)}>No clock runs. Players take as long as they need and nobody loses on time.</p>
                  )}
                </div>
              </div>
            </section>

            <section className={styles.section} aria-labelledby="creator-deck" {...foldProps("deck")}>
              <div className={styles.side}>
                <h2 id="creator-deck" className={ui.sectionTitle}>Deck rules</h2>
                {foldToggle("deck")}
                {foldSummary(deckSummary, deckWarn)}
                <p className={ui.hint}>What players may bring to the table.</p>
              </div>
              <div className={styles.fields} id="creator-deck-fields">
                <div className={styles.wide}>
                  <SheetSegmented label="Deck validation" value={settings.validateDeck} choices={VALIDATION} onChange={(value) => update("validateDeck", value)} />
                </div>
                <div className={cx(styles.wide, styles.notes)}>
                  {mode === "domain" ? (
                    <p className={cx(styles.note, customDomain && styles.noteWarn)} role="status">
                      {customDomain ? <AlertTriangle size={16} strokeWidth={1.6} aria-hidden /> : <Info size={16} strokeWidth={1.6} aria-hidden />}
                      <span>
                        <strong>{customDomain ? "Custom Domain" : "Domain preset"}</strong>
                        {customDomain ? " — these overrides differ from official Domain rules." : " — 60 singleton Main Deck cards, a separate Deck Master, up to 15 Extra Deck cards, no Side Deck."}
                        {/* The host does not send its 1v1 engine choice to the creator. */}
                        {format !== "1v1"
                          ? ` ${firstTurnDrawOffered && settings.firstTurnDraw === false ? "At this table the first player skips the draw on turn 1; every other duelist draws on their first turn." : "In Domain, every duelist draws on their first turn."}`
                          : " In 1v1 Domain, the duelist who goes first skips the draw on their first turn at every Master Rule. The second duelist always draws."}
                      </span>
                    </p>
                  ) : (
                    <p className={styles.note}>
                      <Info size={16} strokeWidth={1.6} aria-hidden />
                      <span>
                        {format === "1v1"
                          ? "Master Rules use the current card catalog, not a historical card pool. First-turn draws follow the selected Master Rule."
                          : "Tag and free-for-all duels support Master Rules 1–5 and optional pre-errata card effects & text."}
                      </span>
                    </p>
                  )}
                  {genesys ? (
                    <p className={styles.note} role="status" data-testid="genesys-note">
                      <Info size={16} strokeWidth={1.6} aria-hidden />
                      <span>
                        <strong>{genesysModeName(mode, genesys, customDomain)}</strong>
                        {` — decks may total up to ${genesys.pointCap} points. Link and Pendulum monsters are not allowed${mode === "domain" ? ", also as the Deck Master" : ""}. The board has no Extra Monster Zones and no Pendulum Zones.`}
                      </span>
                    </p>
                  ) : null}
                  {!settings.validateDeck ? (
                    <p className={cx(styles.note, styles.noteWarn)}>
                      <AlertTriangle size={16} strokeWidth={1.6} aria-hidden />
                      <span>
                        Format and copy-limit checks are off. Card-pool restrictions and engine-safety checks still apply.
                        {genesys ? " The point cap and the Link and Pendulum ban still apply." : ""}
                      </span>
                    </p>
                  ) : null}
                  <p className={styles.note}>
                    <Info size={16} strokeWidth={1.6} aria-hidden />
                    <span>Changing duel type restores its preset. Settings are locked for the game and retained in match history.</span>
                  </p>
                </div>
              </div>
            </section>
            </>}
          </fieldset>

          <aside className={styles.summary} aria-label="Game summary">
            <div className={styles.card}>
              {remote ? <>
                <p className={styles.kind}>Remote Duel · {remoteFormatName(remoteFormatKey)} · {remoteSeats === 2 ? "1v1" : `${remoteSeats}-way`}</p>
                <dl className={styles.rows}>
                  {([["Play", "Physical cards over webcam"], ["Format", remoteFormatName(remoteFormatKey)], ...(genesys && remoteGenesys ? [["Point cap", `${genesysCapShort(genesys)} per duelist`] as [string, string]] : []), ["Seats", `${remoteSeats} · ${remoteSeats === 2 ? "1v1" : "free for all"}`],
                    ["Match time", remoteMatchTimeLabel(remoteMatchTime)], ["Set from Deck", remoteShowSet ? "Shown to all" : "Hidden"], ["Visibility", remoteSolo || remoteVisibility === "private" ? "Invite only" : "Public"],
                    ["Players", remoteSolo ? `Solo test, ${remoteSeats - 1} bot${remoteSeats === 2 ? "" : "s"}` : remoteVisibility === "private" ? "You and invited players" : "Open to others"],
                    ["Deck", savedDecks.data?.decks.find((deck) => String(deck.id) === remoteDeck)?.name ?? "No deck"]] as [string, string][]).map(([label, value]) => (
                    <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
                  ))}
                </dl>
              </> : <>
              <p className={styles.kind}>{FORMAT_LABELS[format]} · {formatName} · MR{masterRule} · {formatStartingLp(format, settings).toLocaleString("en-US")} LP · {timerShort}</p>
              <p className={styles.name} title={name.trim() || "Untitled table"}>{name.trim() || "Untitled table"}</p>
              <dl className={styles.tally}>
                <div><dd className={ui.num}>{formatStartingLp(format, settings).toLocaleString("en-US")}</dd><dt>{format === "tag" ? "Team LP" : "Life Points"}</dt></div>
                <div><dd className={ui.num}>{settings.startingHand}</dd><dt>Hand</dt></div>
                <div><dd className={ui.num}>{settings.drawPerTurn}</dd><dt>Draw</dt></div>
              </dl>
              <dl className={styles.rows}>
                {summaryRows.map(([label, value]) => (
                  <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
                ))}
              </dl>
              </>}
              {error ? <p className={cx(ui.alert, styles.error)} role="alert">{error}</p> : null}
              {sent ? (
                <div className={styles.sent}>
                  <p className={styles.sentTitle} role="status">
                    {`Challenge created. Send ${sent.opponent} this link to join the table.`}
                  </p>
                  <input className={cx(ui.input, styles.sentLink)} readOnly value={sent.shareUrl} aria-label="Challenge link" onFocus={(event) => event.currentTarget.select()} />
                  <div className={styles.sentRow}>
                    <SheetButton onClick={() => void copyLink()}>
                      {copied ? <Check size={15} strokeWidth={1.6} aria-hidden /> : <Copy size={15} strokeWidth={1.6} aria-hidden />}
                      {copied ? "Link copied" : "Copy the link"}
                    </SheetButton>
                  </div>
                  <Link href={`/duels/${sent.slug}`} className={sheetButtonClass("primary", "lg", true)}>
                    Open the table<Swords size={17} strokeWidth={1.6} aria-hidden />
                  </Link>
                </div>
              ) : (
                <div className={styles.actions}>
                  <SheetButton type="submit" kind="primary" size="lg" block loading={creating} disabled={creating || (!remote && !name.trim()) || capInvalid} data-testid={remote ? "create-room" : undefined}>
                    {creating ? (remote ? "Creating room…" : "Creating game…")
                      : remote ? <>Create room<Camera size={17} strokeWidth={1.6} aria-hidden /></>
                      : <>{opponent ? "Send challenge" : "Create game"}<Swords size={17} strokeWidth={1.6} aria-hidden /></>}
                  </SheetButton>
                  <Link href="/duels" className={sheetButtonClass("quiet", "md", true)}>Back</Link>
                </div>
              )}
            </div>
          </aside>
        </div>
      </div>
    </form>
  );
}
