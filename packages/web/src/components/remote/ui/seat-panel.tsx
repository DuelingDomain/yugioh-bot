"use client";

import { useCallback, useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { CircleHelp, Hand, Pencil, ScanLine } from "lucide-react";
import { remoteProxyOnField } from "@yugidraft/shared/remote";
import { useFieldScan, useMissingPiles } from "@/lib/remote/zone-grid";
import { useScanAdvice } from "@/lib/remote/scan-advice";
import { CameraToolsMenu, type CameraMenuSetup } from "./camera-tools-menu";
import { CameraSafetyControls } from "./camera-safety";
import { Feed, type BoardReading, type FeedHit, type FeedMark, type FeedPoint, type FeedReticle, type FeedStart } from "./feed";
import { HoloField, type FieldDrag } from "./holo-field";
import { Icon } from "./icons";
import { cardCode, cardName, cellsFor, isPile, sg, ZN, type TwinCard, type ZoneKey } from "./model";
import { cardArt, type CardInfo } from "./catalog";
import type { Health } from "./video-hub";
import { PILE_LABEL, pileCards, type PublicPile } from "./pile-viewer";
import { SeatPiles } from "./seat-piles";
import { NotifyDock } from "./notify-dock";
import { HandStrip, quietGive, type HandProps } from "./hand-ui";
import { TapBoardNote } from "./tap-mode-banner";
import { SeatSplitter, clampSplit, readSplit, writeSplit, type SplitBox } from "./seat-splitter";
import { modeLabel, modeShort, type TournamentMode } from "@/lib/remote/tournament-detection";
import { ThinkingChip } from "./think";
import { LifePoints } from "@/components/duel/life-points";
import { LpPopover, type LpUndo, type OnLp } from "./lp-popover";
import { usePrefersReducedMotion } from "@/lib/motion";
import s from "./remote-ui.module.css";
import { createPortal } from "react-dom";
import type { SeatFocus } from "./seat-focus";

/** DuelCam default webcam share of a seat with the virtual field on (the field takes the rest). */
export const ACTIVITY_SPLIT = 0.64;

/** Tournament table: the mode a player announced, shown on the nameplate. */
export function DetectionBadge({ seat, name, mode }: { seat: number; name: string; mode?: TournamentMode }) {
  const Glyph = mode === "tap" ? Hand : mode === "auto" ? ScanLine : mode === "manual" ? Pencil : CircleHelp;
  return <span className={`${s.tag} ${s.dmode} ${mode === "auto" ? "" : s.tap}`} data-testid={`detection-mode-${seat}`} role="img" aria-label={`${name} detection: ${modeLabel(mode)}`} title={`${name} detection: ${modeLabel(mode)}`}>
    <Glyph size={11} strokeWidth={2} aria-hidden />{modeShort(mode)}</span>;
}

export type SeatPanelProps = {
  minimal?: boolean;
  /** Called with this seat's notification slot (a portal target) when it mounts and unmounts. Not rendered in webcam only. */
  onDock?: (seat: number, node: HTMLElement | null) => void;
  index: number; seat: number; name: string; color: string; you: boolean; turn: boolean; next: boolean; speaking: boolean; frozen: boolean; eliminated: boolean;
  lp: number; startingLp: number; health: Health; healthOpen: boolean; onHealth: (button: HTMLElement) => void;
  marks: FeedMark[]; reticles: FeedReticle[]; onBegin: (seat: number, start: FeedStart) => number; onMiss: (seat: number) => void; onSearch: (seat: number, start: FeedStart) => void; onPoint: (seat: number, x: number, y: number, extra: FeedPoint) => void; onSelect: (seat: number, hit: FeedHit) => void; holdSelection: boolean; onAdd: (mark: FeedMark) => void; onReset: (seat: number) => void; onReadBoard?: (seat: number, reading: BoardReading) => Promise<string>;
  twin: TwinCard[]; info: (id: number | undefined) => CardInfo | undefined; extraZones?: boolean; facing?: { name: string; twin: readonly TwinCard[] } | null; boardSeats?: readonly { seat: number; twin: readonly TwinCard[] }[]; owners?: readonly { seat: number; name: string; color: string }[]; rv: ZoneKey; onRv: (key: ZoneKey) => void; picking: boolean;
  selectedRef?: string; targetRef?: string; freshRef?: string; warnRefs: ReadonlySet<string>; pickPlate: boolean; plateRef?: (el: HTMLButtonElement | null) => void;
  onActivate: (key: ZoneKey, card: TwinCard | undefined) => void; onAttack: (key: ZoneKey, card: TwinCard) => void; onInspect: (card: TwinCard) => void;
  /** The table is live (not in a match break): only then is my own Deck and Extra shown as mine. */ live?: boolean;
  prereadScope?: string;
  prereadMemoryScope?: string;
  tapMiss?: { x: number; y: number } | null;
  /** Another person's seat on a shared table: the Hide and Report row under the camera. */ safetyControls?: boolean;
  onPile?: (zone: "graveyard" | "banished" | "deck" | "extra", opener: HTMLElement | null) => void;
  /** My own Deck pile on the virtual field was clicked. */ onDeck?: (opener: HTMLElement) => void;
  drag?: FieldDrag;
  /** A token is being placed: free Main Monster Zones glow and take the click. */ tokenSlots?: readonly ZoneKey[];
  /** Cards with a same-identity twin on this field (ref to count). */
  twinCounts?: ReadonlyMap<string, number>; deckListSizes?:{deck:number;extra:number}; deckRegistered?:boolean;
  onPlate: () => void;
  /** My Battle Phase, this seat is an opponent: its webcam gets a red outline and a hint, and a click on it or on its LP attacks directly. `atk` fills the LP box when an attacker is selected. */ direct?: { atk?: number };
  onLp: OnLp; canLp: boolean; /** The Undo LP button of this seat's LP popover. */ lpUndo?: LpUndo;
  /** Server time this player started Thinking (the T key). Shown in the status area under the field. */ thinkingSince?: number;
  /** Names the table shape (2, 3 or 4 seats) so the remembered view is per viewer, seat and shape. */ viewScope?: string;
  playerId?: number;
  /** This player's phase boxes (`PhaseTrack`). They sit between the camera and the virtual field, in every view. */ track?: ReactNode;
  /** False: this table has no virtual board (DuelCam). The field is not mounted at all, and the piles are buttons under the life points. */ virtualBoard?: boolean;
  /** The virtual field is hidden (the default). The camera feed takes its space. */ webcamOnly?: boolean;
  /** This player is in Tap mode, so the board is off for everyone: the seat shows its camera like Webcam only, plus a note. My own seat shows no note: the strip under my camera says it and has the Turn on button. */ boardOff?: Record<string, never>;
  /** A camera click on a card the table knows (both views). Webcam only also uses the camera for hover info and piles. Right click or long press opens the card actions (always). Same shapes as on the feed. */
  onHoverEnd?: ComponentProps<typeof Feed>["onHoverEnd"];
  onZoneCard?: ComponentProps<typeof Feed>["onZoneCard"]; onTapPile?: ComponentProps<typeof Feed>["onTapPile"]; onCamPick?: ComponentProps<typeof Feed>["onPick"]; hoverTip?: ComponentProps<typeof Feed>["hoverTip"]; onCardMenu?: ComponentProps<typeof Feed>["onCardMenu"];
  /** Revealed in hand: cards added by effects or returned from the field, the hand count and (own seat) the add chip. */
  hand?: HandProps;
  /** The mode this player announced. Tournament tables show it to the opponent. */ detectionMode?: TournamentMode | "unknown";
  /** Opponent seats only: asks that player's Auto-detect to Scan field again. Absent for my seat, bots and spectators. */ onRescan?: () => Promise<string>;
  /** A tournament table. */ tournamentTable?: boolean;
  /** Multi-seat tables: this seat is the large one (3-way desktop) or a tile (phone focus view), and how a click makes it the large one. */ focus?: SeatFocus;
  /** DuelCam, my own seat: Auto-detect, Board, Zones, GPU / CPU and Settings, in the seat header right above my camera. */ controls?: ReactNode;
  /** This camera picture is shown rotated 180 degrees locally (sent stream and saved zones stay in raw camera space). */ rotated?: boolean;
  /** DuelCam duel screen: no Tap mode notes (board off is the normal default there), and no "Revealed in hand: None" while nothing is revealed. */ activity?: boolean;
  deckWarning?: string; onDeckFlag?: (button: HTMLElement) => void; /** My camera menu: the camera on/off action (my own seat only). */ cameraSetup?: CameraMenuSetup; /** The camera menu's Settings button: opens the Settings drawer (at the Camera section for my own seat). */ onSettings?: (section: string) => void; /** Opens the token dialog for this seat's field (the camera "..." menu). */ onToken?: () => void; /** Solo practice: "Add proxy card" in the same menu. */ onProxy?: () => void; emptyFeedText: string; emptyFeedAction?: ReactNode; turnIn: boolean;
};

/** Camera first (default) or enlarged field, per viewer and seat. Remembered in this browser only. */
function useFieldView(key: string) {
  const [field, setField] = useState(false); const [swapping, setSwapping] = useState(false);
  useEffect(() => { try { setField(localStorage.getItem(key) === "field"); } catch { /* storage blocked: stay camera first */ } }, [key]);
  useEffect(() => { if (!swapping) return; const timer = setTimeout(() => setSwapping(false), 420); return () => clearTimeout(timer); }, [swapping]);
  const set = useCallback((next: boolean, animate = true) => {
    setField(next); setSwapping(animate);
    try { if (next) localStorage.setItem(key, "field"); else localStorage.removeItem(key); } catch { /* storage blocked: not remembered */ }
  }, [key]);
  return [field, set, swapping] as const;
}

/** The webcam / board ratio of one seat, per viewer and seat. Null is the default layout. Remembered in this browser only. */
function useSplit(key: string) {
  const [split, setSplit] = useState<number | null>(null);
  useEffect(() => { setSplit(readSplit(key)); }, [key]);
  const set = useCallback((next: number | null) => { setSplit(next); writeSplit(key, next); }, [key]);
  return [split, set] as const;
}

export function SeatPanel(p: SeatPanelProps) {
  const [actionsRoot, setActionsRoot] = useState<Element | null>(null);
  useEffect(() => { setActionsRoot(p.minimal ? document.querySelector("[data-cd-seat-actions]") : null); }, [p.minimal]);
  // Command Deck: card notices leave the camera frame for the shared bottom-left stack.
  const [noticesRoot, setNoticesRoot] = useState<Element | null>(null);
  useEffect(() => { setNoticesRoot(p.minimal ? document.querySelector("[data-cd-notices]") : null); }, [p.minimal]);
  const [fieldViewPref, setFieldView, swapping] = useFieldView(`dd-remote-view:${p.playerId ?? "local"}:${p.viewScope ?? "x"}:${p.seat}`);
  const [split, setSplit] = useSplit(`dd-remote-split:${p.viewScope ?? "x"}:${p.seat}`);
  const [splitBox, setSplitBox] = useState<SplitBox | null>(null);
  const seatRef = useRef<HTMLElement | null>(null);
  // Board off (Tap mode) lays the seat out like Webcam only; the public-cards list stays.
  const compact = !!p.webcamOnly || !!p.boardOff;
  const fieldView = fieldViewPref && !compact;
  // The webcam / board seam: only where a webcam sits over a board (not Webcam only, not a focus seat of a 3-way or 4-way table).
  const splitOn = !compact && !p.focus;
  // DuelCam: with the virtual field on, the webcam is the main view (64 % of the seat) and the field sits compact under it, until the player drags the seam.
  const splitShown = splitOn && split !== null ? clampSplit(split, splitBox ?? undefined)
    : splitOn && p.activity && !fieldView ? clampSplit(ACTIVITY_SPLIT, splitBox ?? undefined) : null;
  const scan = useFieldScan(p.seat), missingPiles = useMissingPiles(p.seat), advice = useScanAdvice(p.seat);
  // The Scan button goes in Tap to identify; its space stays, so the camera does not move.
  // Webcam only, while this seat can be attacked: the list of its monsters is on the feed, because a feed without a camera or outlines cannot be clicked.
  const targeting = compact && p.picking && !p.eliminated;
  // Free zones that take the next click (token or give): on a camera feed they are marked on its zone grid.
  const openZones = (p.tokenSlots ?? []).map(key => key === "f" ? "FIELD" : key.toUpperCase()).filter(zone => /^([MS][1-5]|FIELD)$/.test(zone));
  const listing = !!p.webcamOnly || !!p.boardOff || targeting;
  const listed = listing ? (Object.entries(cellsFor(p.twin, !!p.extraZones)) as [ZoneKey, { card?: TwinCard } | undefined][]).flatMap(([key, cell]) =>
    cell?.card && !isPile(key) && (!targeting || cell.card.zone === "monster" || cell.card.zone === "extra-monster") ? [{ key, card: cell.card }] : []) : [];
  // In Tap mode / Webcam-only (virtual field hidden), given proxies and tokens have no physical card on the mat,
  // so surface them as compact clickable chips over the camera feed for both players.
  const virtualOverlays = compact ? listed.filter(({ card }) => card.token || remoteProxyOnField(card, p.seat)) : [];
  const cardList = listing ? <ul className={`${s.wclist} ${targeting ? s.wctargets : ""}`} aria-label={targeting ? `Attack targets on ${p.name}'s field` : `${p.name}'s cards on the field`} data-testid={`wc-cards-${p.seat}`} data-targets={targeting || undefined}>
    {targeting ? <li className={s.wclab}>{listed.length ? "Attack target:" : "No monsters on this field"}</li> : null}
    {listed.map(({ key, card }) => <li key={card.ref}><button type="button" onClick={() => { if (targeting) p.onActivate(key, card); else p.onInspect(card); }}>{`${ZN[key]}: ${cardName(card, p.info(cardCode(card)))}`}</button></li>)}
  </ul> : null;
  // The field never zooms by itself: only the Enlarge field button (and the small camera) changes the view.
  // Scan field (S) lives in the camera "..." menu only. The main area has no scan row.
  const previous = useRef(p.lp); const [delta, setDelta] = useState(0);
  // The LP total opens the LP popover. The text is what its box starts with; null is closed.
  const reduced = usePrefersReducedMotion(); const [lpText, setLpText] = useState<string | null>(null); const lpButton = useRef<HTMLButtonElement>(null); const hintButton = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (!p.canLp) setLpText(null); }, [p.canLp]);
  // A click on the opponent's LP or on the hint: with an attacker picked it declares the direct attack, else the LP popover opens with the attacker's ATK.
  const onDirect = () => { if (p.pickPlate) p.onPlate(); else if (p.canLp) setLpText(p.direct?.atk ? `-${p.direct.atk}` : ""); };
  // An attacker is picked (any table, also a solo one or outside the Battle Phase), or it is my Battle Phase: the field says how to attack directly.
  const directive = !!p.direct || p.pickPlate;
  useEffect(() => {
    if (previous.current === p.lp) return;
    setDelta(p.lp - previous.current); previous.current = p.lp;
    const timer = setTimeout(() => setDelta(0), 2400); return () => clearTimeout(timer);
  }, [p.lp]);
  const deckHeld = p.twin.filter(card => card.zone === "deck").length, extraHeld = p.twin.filter(card => card.zone === "extra").length;
  const pileButton = (zone: PublicPile, label: string) => {
    const [top, ...under] = pileCards(p.twin, zone);
    const count = top ? under.length + 1 : 0;
    const code = top?.faceUp ? cardCode(top) : undefined;
    const title = top ? `Top: ${top.faceUp ? cardName(top, p.info(code)) : 'Face-down card'}` : undefined;
    return <button type="button" onClick={event => p.onPile?.(zone, event.currentTarget)}
      aria-label={`${p.name} ${PILE_LABEL[zone]}: ${count} cards. Open`} title={title}>
      {top ? code ? <img className={s.pileChipArt} alt="" src={cardArt(code, "small")} /> : <span className={s.pileChipBack} aria-hidden="true" /> : null}
      {label} <b className={s.num}>{count}</b>
    </button>;
  };
  // The small pile chips of the website's Webcam only view. A table with no virtual board has the larger pile buttons (`SeatPiles`) instead.
  const noBoard = p.virtualBoard === false;
  const piles = compact && p.onPile && !noBoard ? <span className={s.wcpiles} role="group" aria-label="Piles" data-testid={`wc-piles-${p.seat}`}>
        {pileButton("graveyard", "GY")}
        {pileButton("banished", "BAN")}
        {p.you && p.live ? <>
          <button type="button" onClick={event => p.onPile?.("deck", event.currentTarget)} aria-label={`${p.name} Deck: ${deckHeld} cards the table holds. Open`} title={p.deckListSizes ? `Registered deck: ${p.deckListSizes.deck} cards` : undefined}>DECK <b className={s.num}>{deckHeld}</b></button>
          <button type="button" onClick={event => p.onPile?.("extra", event.currentTarget)} aria-label={`${p.name} Extra Deck: ${extraHeld} cards the table holds. Open`} title={p.deckListSizes ? `Registered Extra Deck: ${p.deckListSizes.extra} cards` : undefined}>EX <b className={s.num}>{extraHeld}</b></button>
        </> : null}
  </span> : null;
  // DuelCam 1v1: Hide and Report go in the opponent's header. A 3-way or 4-way seat (big seat or tile) keeps them under the camera, where a tile still shows them.
  const headerSafety = !!p.activity && !p.you && !!p.safetyControls && !p.focus;
  const low = p.lp < 2500; const width = Math.min(100, Math.max(0, (p.lp / Math.max(1, p.startingLp)) * 100));
  const classes = [s.seat, s[`s${p.index}`], p.turn ? s.turn : "", p.you ? s.mine : "", p.turn && p.turnIn ? s.turnIn : "", p.next ? s.next : "", p.speaking ? s.speak : "", p.frozen ? s.frozen : "", p.eliminated ? s.out : ""].filter(Boolean).join(" ");
  const cameraTools = <CameraToolsMenu seat={p.seat} name={p.name} you={p.you} onSettings={p.onSettings} scan={scan} advice={advice} warn={p.health.q === "bad"} onToken={p.onToken} onProxy={p.onProxy} onRescan={p.you ? undefined : p.onRescan} setup={p.you ? p.cameraSetup : undefined} />;
  const side = <div className={s.fside}>
        {splitOn ? <SeatSplitter seat={p.seat} name={p.name} seatRef={seatRef} box={splitBox} split={splitShown} onMeasure={setSplitBox} onSplit={setSplit} onGrab={() => { if (!fieldView) return; setFieldView(false, false); return () => setFieldView(true, false); }} /> : null}
        {p.track}
        {p.boardOff && !p.you && !p.activity ? <TapBoardNote underLp /> : null}
        {targeting ? null : cardList}
        {noBoard ? p.onPile ? <SeatPiles seat={p.seat} name={p.name} twin={p.twin} info={p.info} own={!!p.onDeck || p.you && !!p.live} onPile={p.onPile} onDeck={p.onDeck} deckListSizes={p.deckListSizes} /> : null : <div className={s.fboard}>
        <div className={s.fwrap} data-testid={`fwrap-${p.seat}`} data-mat={`board-${p.seat}`}>
          <div className={s.holo}>
            <i className={`${s.corner} ${s.a}`} /><i className={`${s.corner} ${s.b}`} /><i className={`${s.corner} ${s.c}`} /><i className={`${s.corner} ${s.d}`} />
            <button type="button" ref={p.plateRef} className={`${s.fplate} ${p.pickPlate ? s.pick : ""}`} tabIndex={p.pickPlate ? 0 : -1} data-plate={p.seat} onClick={p.onPlate}
              aria-label={p.pickPlate ? `Attack ${p.name} directly` : `${p.name}, ${p.lp} life points`}><span className={s.pip} />{p.name} <span className={s.num}>{p.lp}</span></button>
            <HoloField seat={p.seat} name={p.name} twin={p.twin} info={p.info} extraZones={p.extraZones} facing={p.facing} rv={p.rv} onRv={p.onRv} picking={p.picking} selectedRef={p.selectedRef} targetRef={p.targetRef}
              freshRef={p.freshRef} warnRefs={p.warnRefs} onActivate={p.onActivate} onAttack={p.onAttack} onInspect={p.onInspect} onPile={p.onPile} onDeck={p.onDeck} drag={p.drag} tokenSlots={p.tokenSlots} rotated={!p.you} twinCounts={p.twinCounts} deckListSizes={p.deckListSizes} deckRegistered={p.deckRegistered} boardSeats={p.boardSeats} owners={p.owners} />
          </div>
          <div className={s.projector} />
        </div>
        </div>}
        {p.hand ? <HandStrip seat={p.seat} name={p.name} hand={compact ? { ...p.hand, tray: true, trail: piles, quietEmpty: p.activity } : p.activity ? { ...p.hand, quietEmpty: true } : p.hand} /> : null}
        {p.minimal ? null : <div className={s.lp} data-testid={`lp-${p.seat}`} data-mat={`lp-${p.seat}`}>
          {p.thinkingSince !== undefined ? <div className={s.thinkrow}><ThinkingChip since={p.thinkingSince} seat={p.seat} who={p.name} /></div> : null}
          <div className={s.lpmain}>
            <span className={s.lpl}>LP</span>
            <button type="button" ref={lpButton} className={`${s.lpn} ${low ? s.low : ""} ${delta < 0 ? s.loss : delta > 0 ? s.gain : ""}`} data-lp-seat={p.seat} disabled={!p.canLp} title={directive ? "Attack directly" : `Change ${p.you ? "your" : `${p.name}'s`} LP`}
              aria-label={`${p.name}, ${p.lp} life points. ${p.pickPlate ? "Attack directly" : "Change LP"}`} aria-haspopup={p.pickPlate ? undefined : "dialog"} aria-expanded={p.pickPlate ? undefined : lpText !== null} onClick={() => { if (lpText !== null) setLpText(null); else onDirect(); }}>
              <LifePoints value={p.lp} reducedMotion={reduced} showChange={false} />
              <span className={s.lpt} aria-hidden="true" data-testid={`lp-value-${p.seat}`}>{p.lp}</span>
            </button>
            {lpText !== null && p.canLp ? <LpPopover anchor={lpButton} seat={p.seat} name={p.name} you={p.you} lp={p.lp} prefill={lpText} onLp={p.onLp} undo={p.lpUndo} onClose={() => setLpText(null)} /> : null}
            <span className={`${s.lpd} ${s.num} ${delta ? s.show : ""} ${delta > 0 ? s.gain : ""}`} aria-hidden="true">{delta ? sg(delta) : ""}</span>
          </div>
          <div className={`${s.lpbar} ${low ? s.low : ""}`}><i style={{ width: `${width}%` }} /></div>
          {/* DuelCam with no hand row: Give card ends the LP row, so no extra row and both LP bars line up. */}
          {p.activity && p.hand?.give && quietGive(p.hand, compact) ? <div className={s.lpbtn}><button type="button" className={s.lpgive} aria-pressed={p.hand.give.active} data-testid={`give-open-${p.seat}`} onClick={p.hand.give.onGive}
            title="Give a card to this player: a monster, Spell or Trap (for example a Kaiju, or a card that an effect places on their field)">Give card</button></div> : null}
        </div>}
      </div>;
  return <section ref={seatRef} className={classes} aria-label={`${p.name}'s seat`} style={{ "--c": p.color, ...(splitShown !== null ? { "--split": splitShown.toFixed(4) } : {}) } as React.CSSProperties} data-testid={`seat-${p.seat}`} data-mine={p.you || undefined} data-turn={p.turn || undefined} data-split={splitShown !== null ? "" : undefined} data-view={fieldView ? "field" : "camera"} data-wc={compact || undefined} data-nocam={(!compact && !!p.focus) || undefined} data-big={p.focus?.big || undefined} data-tile={p.focus?.tile || undefined} data-swapping={swapping || undefined}>
    {p.minimal ? null : <header className={s.sh}>
      <span className={s.pip} /><h2 className={s.nm} style={{ margin: 0 }} data-pick={p.focus && !p.focus.big ? "" : undefined} onClick={p.focus && !p.focus.big ? p.focus.onPick : undefined}>{p.name}</h2>
      {p.you ? <span className={`${s.tag} ${s.you}`}>YOU</span> : null}
      {p.hand ? null : piles}
      {p.tournamentTable && p.detectionMode ? <DetectionBadge seat={p.seat} name={p.name} mode={p.detectionMode === "unknown" ? undefined : p.detectionMode} /> : null}
      <span className={`${s.tag} ${s.turnt}`}>TURN</span><span className={`${s.tag} ${s.nextt}`}>NEXT</span>
      {p.eliminated ? <span className={s.tag}>OUT</span> : null}
      <span className={s.micI}><Icon name="mic" /></span>
      {/* DuelCam: Hide and Report sit in the opponent's header, so both seats have the same rows and the LP bars line up. */}
      {headerSafety ? <CameraSafetyControls seat={p.seat} name={p.name} compact /> : null}
      <span className={s.sp} />
      {p.activity && p.you ? p.controls : null}
      {compact || p.focus || p.activity ? null : <button type="button" className={s.vtog} data-testid={`view-toggle-${p.seat}`} onClick={() => setFieldView(!fieldView)}
        title={fieldView ? "Show the camera large again" : "Show the virtual field large and the camera small"}>{fieldView ? "Camera view" : "Enlarge field"}</button>}
      <button type="button" className={`${s.hl} ${s[p.health.q] ?? ""}`} aria-haspopup="dialog" aria-expanded={p.healthOpen} data-hl={p.seat} title={`${p.health.label}${p.health.detail ? `, ${p.health.detail}` : ""}`}
        aria-label={`${p.name} feed: ${p.health.label}${p.health.detail ? `, ${p.health.detail}` : ""}. Open feed health`} onClick={event => p.onHealth(event.currentTarget)}>
        <span className={s.sig}><i /><i /><i /><i /></span><i className={s.hlt}>{p.health.label}</i>
      </button>
    </header>}
    {p.focus?.tile ? <button type="button" className={s.tileTap} aria-label={`Show ${p.name}`} onClick={p.focus.onPick} /> : null}
    {p.onDock ? (dock => noticesRoot ? createPortal(dock, noticesRoot) : dock)(<NotifyDock seat={p.seat} lp={p.lp} who={p.name} onSlot={p.onDock} view={`${compact ? "webcam" : "both"}:${fieldView ? "field" : "camera"}`} />) : null}
    <div className={s.sbody}>
      <Feed minimal={p.minimal} tapMiss={p.tapMiss} tapBanner={!p.activity && !p.minimal} safetyControls={p.safetyControls} safetyRow={!headerSafety && !p.minimal} seat={p.seat} name={p.name} you={p.you} rotated={p.rotated} health={p.health} marks={p.marks} reticles={p.reticles} onBegin={p.onBegin} onMiss={p.onMiss} onSearch={p.onSearch} onPoint={p.onPoint} onSelect={p.onSelect} holdSelection={p.holdSelection} onAdd={p.onAdd} onReset={p.onReset} onReadBoard={p.onReadBoard} onZoneCard={p.onZoneCard} onTapPile={p.onTapPile} onPick={compact ? p.onCamPick : undefined} openZones={compact ? openZones : undefined} hoverTip={p.hoverTip} onHoverEnd={p.onHoverEnd} silentHover={!p.webcamOnly} onCardMenu={p.onCardMenu} emptyText={p.emptyFeedText} emptyAction={p.emptyFeedAction} playerId={p.playerId} prereadScope={p.live ? p.prereadScope : undefined} prereadMemoryScope={p.prereadMemoryScope} twin={p.twin} announcedMode={p.detectionMode === "unknown" ? undefined : p.detectionMode}
        extra={<>
          {p.minimal ? null : cameraTools}
          {fieldView ? <button type="button" className={s.swapcam} tabIndex={-1} aria-label="Camera view: show the camera large again" data-testid={`swap-cam-${p.seat}`} onClick={() => setFieldView(false)} /> : null}
          {targeting ? cardList : null}
          {compact && missingPiles.length ? <div className={s.wcoffmat} role="status" data-testid={`wc-off-mat-${p.seat}`}>{`${missingPiles.map(zone => zone === "DECK" ? "Deck" : "Extra Deck").join(" and ")} not on the mat`}</div> : null}
          {/* One row at the bottom of the camera: the virtual cards on the left, the attack hint on the right. They wrap and never lie on each other. */}
          {directive || virtualOverlays.length > 0 && !targeting ? <div className={s.feedGutter} data-testid={`feed-gutter-${p.seat}`}>
          {virtualOverlays.length > 0 && !targeting ? <div className={s.wcproxies} role="group" aria-label={`Virtual cards on ${p.name}'s field`} data-testid={`wc-proxies-${p.seat}`}>
            {virtualOverlays.map(({ key, card }) => {
              const visible = card.faceUp || card.publicIdentity || card.ownerSeat === p.seat || p.you;
              const code = visible ? cardCode(card) : undefined;
              const labelText = visible ? cardName(card, p.info(code)) : "Face-down card";
              const tag = card.token ? "Token" : "Proxy";
              return <button key={card.ref} type="button" className={s.wcproxy} data-testid={`wc-proxy-${key}`}
                title={`${ZN[key]} · ${labelText} (${tag}) — click to inspect or manage`}
                onClick={event => { event.stopPropagation(); p.onInspect(card); }}>
                {code ? <img className={s.wcproxyArt} alt="" src={cardArt(code, "small")} /> : <span className={s.pileChipBack} aria-hidden="true" />}
                <span className={s.wcproxyZone}>{key.toUpperCase()}</span>
                <span className={s.wcproxyName}>{labelText}</span>
                <span className={s.wcproxyTag}>{tag}</span>
              </button>;
            })}
          </div> : null}
          {directive ? <button type="button" ref={hintButton} className={s.directHint} onClick={onDirect} data-testid={`direct-hint-${p.seat}`} aria-label={`Attack ${p.name} directly`}><Icon name="bolt" />{p.pickPlate ? "Attack directly" : "Click webcam or LP to attack directly"}</button> : null}
          </div> : null}
          {/* The Command Deck has no LP row under the camera: the damage entry of the direct attack hint opens at the hint. */}
          {p.minimal && lpText !== null && p.canLp ? <LpPopover anchor={hintButton} seat={p.seat} name={p.name} you={p.you} lp={p.lp} prefill={lpText} onLp={p.onLp} undo={p.lpUndo} onClose={() => setLpText(null)} /> : null}
          {compact && p.hand ? <HandStrip seat={p.seat} name={p.name} hand={{ ...p.hand, overlay: true }} /> : null}
          <div className={s.fz} aria-live="off">FEED FROZEN<small>Last good frame shown</small></div>
          <div className={`${s.dwarn} ${p.deckWarning ? s.on : ""}`} data-testid="deck-warning" role={p.deckWarning ? "status" : undefined}>
            {p.deckWarning ? <><Icon name="warn" /><span><b>Deck no longer valid:</b> {p.deckWarning}</span>
              {p.onDeckFlag ? <button type="button" className={s.dwbtn} data-layer-opener data-testid="deck-warning-open" onClick={event => p.onDeckFlag?.(event.currentTarget)}>Review</button> : null}</> : null}
          </div>
        </>} />
      {p.minimal ? actionsRoot ? createPortal(<section className={s.seatActions}><h3>{p.name}</h3>{p.controls}{cameraTools}{p.safetyControls ? <CameraSafetyControls seat={p.seat} name={p.name} compact /> : null}{side}</section>, actionsRoot) : null : side}
    </div>
  </section>;
}
