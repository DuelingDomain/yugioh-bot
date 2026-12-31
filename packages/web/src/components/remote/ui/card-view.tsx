"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { cardCode, type TwinCard, type ZoneKey } from "./model";
import { cardArt, hasBattleStats, isLinkInfo, isMonsterInfo, useCardStatus, type CardInfo } from "./catalog";
import { Icon, type IconName } from "./icons";
import { markTapStage, useTapTiming, type TapTiming } from "./tap-timing";
import { BigArt, CardText, cardFacts, PopupFrame, TierChip, type PopAt, type Tier } from "./popup";
import notice from "../field-watcher-ui.module.css";
import s from "./remote-ui.module.css";
import z from "./zone-rules.module.css";
import { cardTypeLine } from "@/lib/remote/field-legality";
import type { QuickMove } from "./quick-moves";
import { DoubtName, identityDoubt, subjectDoubt } from "./card-identity";
import { CounterTile, Slot, Tile, TileBlock, useTileKeys } from "./card-pop";
import pop from "./card-pop.module.css";
import rd from "./card-reader.module.css";

/** Where the person opened this card. A camera click offers webcam actions, and the board, a pile and the hand have their own controls. */
export type CardSource = "camera" | "board" | "pile" | "hand";

/** One card the table is looking at: from a feed click, the field, or the tray. */
export type Subject = {
  from: CardSource;
  cardId: number; seat: number; ref?: string; name?: string; handEntryId?: string;
  tapStarted?: TapTiming; savingTap?: boolean;
  /** null = no decklist to compare with. */
  notInDecklist: boolean | null; addErrors: string[]; via: string;
  /** How sure the reader was when it named this card (feed reads only). */
  tier?: Tier; covered?: boolean; bestMatch?:boolean; revealed?:boolean;
  /** Why the name on the board is not certain (`identityDoubt`), kept current by `liveCardSubject`. */ doubt?: string;
  /** From this browser's Tap to identify memory: only this player sees it, and it offers only "Wrong card?". */
  remembered?: boolean; rememberedAt?: number;
};

export function liveCardSubject(subject: Subject | null, card: TwinCard | undefined): Subject | null {
  if (!subject?.ref) return subject;
  if (!card) return null;
  if (!cardCode(card) && !card.token && !card.faceUp && subject.cardId) return { ...subject, revealed: false };
  const cardId = cardCode(card) ?? card.token?.artId ?? 0;
  const changed = cardId !== subject.cardId;
  return { ...subject, cardId, name: cardId ? card.name ?? (changed ? undefined : subject.name) : card.faceUp ? "Unidentified card" : "Face-down card",
    bestMatch: card.bestMatch, doubt: identityDoubt(card), revealed: !!card.publicIdentity && !card.faceUp,
    ...(changed ? { tier: undefined, covered: undefined, notInDecklist: null, addErrors: [] } : {}) };
}

/** Global kill-switch to hide card artwork and show text-only cards (e.g. if requested by a rights holder). */
export function cardImagesDisabled(): boolean {
  return process.env.NEXT_PUBLIC_CARD_IMAGES_DISABLED === "1";
}

function Art({ id }: { id: number }) {
  // The failure belongs to one card: a new card starts with a clean state, and one failed load is tried again once.
  const [state, setState] = useState<{ id: number; tries: number; broken: boolean }>({ id, tries: 0, broken: false });
  if (cardImagesDisabled()) return null;
  const now = state.id === id ? state : { id, tries: 0, broken: false };
  const fail = () => setState(now.tries < 1 ? { id, tries: now.tries + 1, broken: false } : { id, tries: now.tries, broken: true });
  return <div className={s.dart}>
    {now.broken ? <div className={`${s.cd} ${s.tEffect}`} style={{ "--h": (id * 47) % 360 } as CSSProperties}><div className={s.art} /></div>
      : <img key={`${id}-${now.tries}`} className={s.artImg} style={{ width: "100%", height: "100%", borderRadius: 6, objectFit: "cover" }} src={`${cardArt(id, "full")}${now.tries ? "&retry=1" : ""}`} alt="" onError={fail} />}
  </div>;
}

function Stats({ info }: { info: CardInfo | undefined }) {
  if (!hasBattleStats(info)) return null;
  return <div className={`${s.dstat} ${s.num}`}><span><small>ATK</small>{info?.atk ?? "?"}</span>{isLinkInfo(info) ? null : <span><small>DEF</small>{info?.def ?? "?"}</span>}</div>;
}
/** Full type from the shared card-facts resolver ("Field Spell", "Link-2 Monster"); Level only for non-Link monsters. */
const meta = (info: CardInfo | undefined) => info ? [cardTypeLine(info), info.attribute, info.level && !/spell|trap/i.test(info.type) && info.frameType !== "link" && !/link/i.test(info.type) ? `Level ${info.level}` : ""].filter(Boolean).join(" · ") : "Loading card…";

export type CardEdit = {
  faceUp: boolean; zone: string; extraZones?: boolean;
  /** The slot in its zone and a move to another cell of the same row, for when the board is hidden. */ slot?: number; onCell: (key: ZoneKey) => void;
  onMove: (zone: string) => void; onFlip: () => void; onRemove: () => void; onNotACard?: () => void;
  /** Battle position of a face-up card in a Monster Zone (any card there, a Trap Monster too). Absent elsewhere. */
  position?: { defense: boolean; onTurn: () => void };
  /** "Equipped to": link a face-up Spell/Trap Zone card to the monster it equips. Keys are `seat:ref`. */
  equip?: { current?: string; options: { key: string; label: string }[]; onEquip: (key: string | null) => void };
};

/** One Xyz material under the open card. `onDetach` is set for the owner only. */
export type CardMaterial = { ref: string; cardId?: number; name: string; onDetach?: () => void };

export type CardActions = {
  /** Counters on a card on the field (your own cards, or any card in a solo room). */
  counters?: { count: number; onChange(delta: 1 | -1): void };
  attach?: { label: string; options: { ref: string; label: string }[]; onPick(ref: string): void };
  /** Xyz materials under this card, bottom first. */
  materials?: CardMaterial[];
  canAdd: boolean; adding: boolean; onAdd: () => void;
  canAttack: boolean; /** Solo practice: no opponent, so no attack button. */ noAttack?: boolean; attackHint: string; onAttack: () => void;
  /** A spectator's view: no action buttons at all. */ readOnly?: boolean;
  onActivate?: () => void; onReveal?: () => void;
  /** Voice commands are on for this player: the card menu tip may mention saying "effect <card>". */ voice?: boolean;
  /** Take control of an opponent's card, or return a taken card to its owner. */
  control?: { label: string; onClick: () => void };
  /** Give my card on the field to an opponent: it shows there as a proxy that I keep owning. */
  give?: { label: string; onClick: () => void };
  /** The same card moves as the board zone menu. */
  quick?: QuickMove[];
  /** Opens the zone menu of this card (a card on top, a token, materials). */
  onMore?: () => void;
  /** A face-down card with a known origin (a Set from a trap): pick which card it is. */
  onChooseSet?: () => void;
  onWrong?: () => void; onPin?: () => void;
  onForgetHand?: () => void;
  /** A remembered card: read the camera again. On a webcam card it is a row of the card menu. */
  onReadAgain?: () => void;
  /** Webcam card menu: read a face-down or unnamed card (a Set card of mine privately). A named face-up card has Pin to inspector (`onPin`) instead. */
  onPeek?: () => void;
  /** Webcam card menu: the zone the card is in, for the line under its name ("Webcam card · M3"). */
  where?: string;
  replacement?: { name: string; onReplace(): void; onKeep(): void };
  /** Opens the card search; the chosen card goes to the hand (hand.add). */
  onAddToHand?: () => void;
  onActivateFromHand?: () => void;
  /** Opens the deck warning layer. Set only when this card's seat has a live warning. */
  onFlag?: (button: HTMLElement) => void;
  /** Twin edits for a card that is on a field the person may change. */
  edit?: CardEdit;
  /** Why the board marks this card "Check zone?" (docs/remote-duels/zone-rules.md). The card is never moved for it. */
  zoneCheck?: string;
  /**
   * "Undo last change to this card": a targeted undo of the newest own action on this card. `reason` is why the server
   * would refuse it now (shown under the button).
   */
  undo?: { label: string; reason?: string; onUndo: () => void };
};

function MaterialList({ items }: { items: CardMaterial[] }) {
  return <div className={s.mats} role="group" aria-label="Xyz materials" data-testid="card-materials">
    <p data-testid="card-material-count">{items.length} MATERIAL{items.length === 1 ? "" : "S"}</p>
    {items.map(item => <div key={item.ref} className={s.mat} data-testid="card-material">
      {item.cardId ? <img src={cardArt(item.cardId, "small")} alt="" loading="lazy" draggable={false} /> : <i className={s.matBack} />}
      <span title={item.name}>{item.name}</span>
      {item.onDetach ? <button type="button" className={pop.detach} onClick={item.onDetach} data-testid="detach-material" title="Send this material to the Graveyard">Detach</button> : null}
    </div>)}
  </div>;
}

const BTN = `${s.btn} ${s.sm} ${s.q}`;
const readAge = (at = Date.now()) => { const minutes = Math.floor((Date.now() - at) / 60_000); return minutes < 1 ? "just now" : minutes < 60 ? `${minutes} min ago` : `${Math.floor(minutes / 60)} h ago`; };

function ZoneCheck({ reason }: { reason: string }) {
  return <p className={z.reason} data-testid="zone-check-reason"><b>Check zone?</b> {reason} The card stays here; move it if the zone is wrong.</p>;
}

const MOVES: { zone: string; label: string; icon: IconName; mr5?: boolean }[] = [{ zone: "monster", label: "Monster", icon: "sword" }, { zone: "extra-monster", label: "Extra Monster", icon: "sword", mr5: true },
  { zone: "spell-trap", label: "Spell/Trap", icon: "layers" }, { zone: "pendulum", label: "Pendulum", icon: "layers", mr5: true }, { zone: "field", label: "Field", icon: "grid" },
  { zone: "hand", label: "Hand", icon: "palm" }, { zone: "deck", label: "Deck", icon: "cardback" }, { zone: "extra", label: "Extra Deck", icon: "cardback" },
  { zone: "graveyard", label: "Graveyard", icon: "grave" }, { zone: "banished", label: "Banish", icon: "ban" }];
/** Corrections to the virtual field as tiles: the camera is the truth, this only fixes what the table believes. The four pile moves are the Send tiles above; a card with none (a token) keeps them here. */
function MoveTiles({ edit, tiles }: { edit: CardEdit; tiles: boolean }) {
  const sent = tiles ? new Set(["hand", "deck", "graveyard", "banished"]) : null;
  const cells = edit.zone === "monster" || edit.zone === "spell-trap" ? [1, 2, 3, 4, 5].map(n => `${edit.zone === "monster" ? "M" : "S"}${n}`) : [];
  return <TileBlock label="Move to" testid="card-edit">
    {MOVES.filter(move => move.zone !== edit.zone && !sent?.has(move.zone) && (!move.mr5 || edit.extraZones)).map(move =>
      <Tile key={move.zone} icon={move.icon} label={move.label} onClick={() => edit.onMove(move.zone)} testid={`card-move-${move.zone}`} />)}
    {cells.map(label => <Tile key={label} icon="grid" label={label} disabled={edit.slot === Number(label.slice(1))} aria-label={`Move to ${label}`}
      onClick={() => edit.onCell(`${edit.zone === "monster" ? "m" : "s"}${label.slice(1)}` as ZoneKey)} testid={`card-cell-${label}`} />)}
  </TileBlock>;
}

/** The labels, icons and keys of the "Send to" tiles: the four paper zones. Keys avoid G (zone grid), H (hand row) and R (read the board). */
const SEND_TILES: { id: QuickMove["id"]; label: string; icon: IconName; key: string; zone: string }[] = [
  { id: "grave", label: "Graveyard", icon: "grave", key: "Y", zone: "graveyard" }, { id: "banish", label: "Banish", icon: "ban", key: "B", zone: "banished" },
  { id: "hand", label: "Hand", icon: "palm", key: "N", zone: "hand" }, { id: "deck", label: "Deck", icon: "cardback", key: "D", zone: "deck" },
];
const FROM_LABEL: Record<CardSource, string> = { camera: "Webcam card", board: "Board card", pile: "Pile card", hand: "Revealed hand card" };

/**
 * What needs a look under the name. A webcam card shows only that; a card from the board, a pile or the hand always shows its decklist state,
 * how sure the reader was and a covered mark.
 */
function IdentChips({ subject, actions, warning, drawer }: { subject: Subject; actions: CardActions; warning?: string; /** The drawer stays mounted next to the popup, so its chips carry no test ids. */ drawer?: boolean }) {
  const full = subject.from !== "camera";
  if (!(full || subject.revealed || subject.bestMatch || subject.notInDecklist === true || warning || subject.remembered)) return null;
  return <div className={s.cbadges} data-testid={drawer ? undefined : "card-menu-notes"}>
    {full ? <TierChip tier={subject.tier} /> : null}
    {full && subject.covered ? <span className={`${s.tier} ${s.tierLow}`}>Covered</span> : null}
    {subject.bestMatch ? <span className={`${s.cb} ${s.w}`} data-testid={drawer ? undefined : "card-best-match"}>Best match</span> : null}
    {subject.remembered ? <span className={s.cb} data-testid={drawer ? undefined : "card-last-read"}>Last read here, may have changed {"·"} {readAge(subject.rememberedAt)}</span> : null}
    {subject.revealed ? <span className={s.cb}>Revealed</span> : null}
    {subject.notInDecklist === true ? <span className={`${s.cb} ${s.w}`}><Icon name="warn" />Not in decklist{actions.canAdd ? <button type="button" className={`${BTN} ${s.cbadd}`} disabled={actions.adding} onClick={actions.onAdd}>Add to decklist</button> : null}</span> : null}
    {full && subject.notInDecklist === false ? <span className={`${s.cb} ${s.ok}`}><Icon name="check" />IN DECKLIST</span> : null}
    {full && subject.notInDecklist === null ? <span className={s.cb}>NO DECKLIST</span> : null}
    {warning ? <span className={`${s.cb} ${s.w}`}><Icon name="warn" />{warning}</span> : null}
  </div>;
}

/**
 * The tiles of one card, shared by the card popup (camera, board, pile) and the inspector drawer (board, pile, hand). Activate and Counters (wide), a row of four
 * zones to send the card to, and a row to fix the table (give control, read again, wrong card, remove). Anything else the card can do sits under "This card".
 * The keys work only while `enabled` (the popup is open, the drawer is open).
 */
function CardTiles({ subject, info, actions, onClose, enabled = true, focusFirst = true, drawer = false }: {
  subject: Subject; info: CardInfo | undefined; actions: CardActions; onClose: () => void; enabled?: boolean; focusFirst?: boolean; /** The inspector drawer: it stays open beside the table, so only E (Activate) is a key here. */ drawer?: boolean;
}) {
  const from = subject.from, board = from === "board", full = from !== "camera", known = subject.cardId > 0, edit = actions.edit;
  const name = info?.name ?? subject.name ?? `Card ${subject.cardId}`;
  const quick = actions.quick ?? [];
  const find = (id: QuickMove["id"]) => quick.find(m => m.id === id);
  const go = (m: { run: () => void }) => { onClose(); m.run(); };
  const readOnly = !!actions.readOnly;
  const activateQ = find("activate");
  const activate = readOnly ? undefined : activateQ ? () => go(activateQ) : actions.onActivate;
  const giveQ = find("give") ?? find("return");
  const give = readOnly ? undefined : actions.control ? { run: actions.control.onClick, label: actions.control.label, id: "card-control" }
    : giveQ ? { run: () => go(giveQ), label: giveQ.label, id: board ? "card-give" : `quick-${giveQ.id}` }
    : actions.give ? { run: actions.give.onClick, label: actions.give.label, id: "card-give" } : undefined;
  const quickSends = readOnly ? [] : SEND_TILES.flatMap(tile => { const m = find(tile.id); return m ? [{ ...tile, run: () => go(m) }] : []; });
  // A pile card or a revealed hand card has no zone menu: the same four sends are plain moves to the pile, except the one it is in.
  const moveSends = readOnly || quickSends.length || !edit || !(from === "pile" || from === "hand") ? [] : SEND_TILES.filter(tile => tile.zone !== edit.zone).map(tile => ({ ...tile, run: () => { onClose(); edit.onMove(tile.zone); } }));
  const sends = quickSends.length ? quickSends : moveSends;
  const removeQ = find("remove");
  const remove = readOnly ? undefined : removeQ ? { run: () => go(removeQ), label: removeQ.label, id: "quick-remove" } : edit ? { run: edit.onRemove, label: "Remove", id: "card-remove" } : undefined;
  const forget = readOnly ? undefined : actions.onForgetHand;
  const wrong = readOnly || !actions.onWrong || !(known || full || edit) ? undefined : actions.onWrong;
  const readAgain = readOnly ? undefined : actions.onReadAgain;
  // A pile card has no zone menu on the table, so its zones (Summon from the Graveyard) show at once in the popup.
  const [moveOpen, setMoveOpen] = useState(from === "pile" && !drawer);
  useTileKeys(drawer ? { e: activate } : { e: activate, y: sends.find(t => t.id === "grave")?.run, b: sends.find(t => t.id === "banish")?.run, n: sends.find(t => t.id === "hand")?.run, d: sends.find(t => t.id === "deck")?.run,
    c: give?.run, z: readAgain, Delete: remove?.run ?? forget }, enabled);
  const primary = !readOnly && (activate || actions.counters || (!known && actions.onPeek));
  // "This card": what is left after the fixed tiles. Position, Set, attack and moves belong to the virtual board; the camera shows how a card lies.
  const own: ReactNode[] = readOnly ? [] : [
    known && actions.onPeek ? <Tile key="peek" icon="eye" label="Look at this card" onClick={actions.onPeek} testid="card-peek" /> : null,
    full && actions.onReveal ? <Tile key="reveal" icon="eye" label="Reveal card" onClick={actions.onReveal} testid="card-reveal" /> : null,
    full && edit ? <Tile key="flip" icon="flip" label={edit.faceUp ? "Turn face down" : "Turn face up"} onClick={edit.onFlip} testid="card-flip" /> : null,
    full && edit?.position ? <Tile key="pos" icon="turn" label={edit.position.defense ? "Change to Attack" : "Change to Defense"} onClick={edit.position.onTurn} testid="card-position" /> : null,
    !actions.noAttack && (board || (from === "pile" && actions.canAttack)) ? <Tile key="atk" icon="sword" label="Attack from here" onClick={actions.onAttack} disabled={!actions.canAttack} title={actions.attackHint} testid="card-attack" /> : null,
    full && actions.undo ? <Tile key="undo" icon="undo" label="Undo last change" onClick={actions.undo.onUndo} testid="card-undo" title={actions.undo.label} aria-disabled={actions.undo.reason ? "true" : undefined} aria-describedby={actions.undo.reason ? "card-undo-reason" : undefined} /> : null,
    actions.onChooseSet ? <Tile key="set" icon="cardback" label="Choose Set card" onClick={actions.onChooseSet} testid="card-choose-set" /> : null,
    full && edit ? <Tile key="move" icon="grid" label="Move to a zone" onClick={() => setMoveOpen(open => !open)} testid="card-move" aria-expanded={moveOpen ? "true" : "false"} /> : null,
    full && actions.onMore ? <Tile key="more" icon="dots" label="More actions" onClick={actions.onMore} testid="card-more" /> : null,
    full && edit?.onNotACard ? <Tile key="nac" icon="x" label="Not a card" onClick={edit.onNotACard} testid="card-not-a-card" /> : null,
    actions.onFlag ? <Tile key="flag" icon="warn" label="Deck warning" onClick={event => actions.onFlag?.(event.currentTarget)} testid="review-flag" data-layer-opener="" /> : null,
  ].filter(Boolean);
  const handTiles = full && !readOnly && !!(actions.onAddToHand || actions.onActivateFromHand);
  const fixSlots = give || readAgain || wrong || remove || forget || handTiles;
  return <>
    {actions.replacement ? <div className={`${notice.theme} ${notice.notice} ${notice.docked}`} role="group" aria-label="Different card here?" data-testid="tap-different-field-card">
      Different card here? {actions.replacement.name}{" "}
      <button type="button" onClick={actions.replacement.onReplace}>Replace</button>{" "}
      <button type="button" onClick={actions.replacement.onKeep}>Keep</button>
    </div> : null}
    {full && subject.addErrors.length && subject.notInDecklist ? <p className={pop.note}>{subject.addErrors[0]}</p> : null}
    {actions.materials?.length ? <MaterialList items={actions.materials} /> : null}
    {actions.zoneCheck ? <ZoneCheck reason={actions.zoneCheck} /> : null}
    {primary ? <TileBlock testid="card-quick-moves">
      {activate ? <Tile icon="bolt" tone="primary" wide hotkey="E" label={activateQ?.label ?? "Activate effect"} onClick={activate} testid="quick-activate" autoFocus={focusFirst} /> :
        !known && actions.onPeek ? <Tile icon="eye" tone="primary" wide label="Read this card" title="Then search by name if the read is wrong" onClick={actions.onPeek} testid="card-peek" autoFocus={focusFirst} /> : null}
      {actions.counters ? <CounterTile count={actions.counters.count} onChange={actions.counters.onChange} /> : null}
    </TileBlock> : null}
    {sends.length ? <TileBlock label="Send to" testid="card-send-to">
      {SEND_TILES.map(tile => { const send = sends.find(t => t.id === tile.id); return send ? <Tile key={tile.id} icon={tile.icon} label={tile.label} hotkey={drawer ? undefined : tile.key} onClick={send.run} testid={`quick-${tile.id}`} /> : <Slot key={tile.id} />; })}
    </TileBlock> : null}
    {fixSlots ? <TileBlock label="Fix the table" testid="card-fix">
      {give ? <Tile icon="swap" label={give.label} hotkey={drawer ? undefined : "C"} onClick={give.run} testid={give.id} /> : null}
      {readAgain ? <Tile icon="refresh" label="Read again" hotkey={drawer ? undefined : "Z"} onClick={readAgain} testid="card-read-again" /> : null}
      {wrong ? <Tile icon="eye" label="Wrong card?" onClick={wrong} testid="card-menu-wrong" /> : null}
      {full && !readOnly && actions.onAddToHand ? <Tile icon="plus" label={"Add to hand…"} onClick={actions.onAddToHand} testid="add-to-hand" /> : null}
      {full && !readOnly && actions.onActivateFromHand ? <Tile icon="bolt" label={"Activate from hand…"} onClick={actions.onActivateFromHand} testid="activate-from-hand" /> : null}
      {forget ? <Tile icon="trash" tone="danger" wide label="Remove from revealed hand" hotkey={drawer ? undefined : "Del"} onClick={forget} testid="forget-hand" /> : null}
      {remove ? <Tile icon="trash" tone="danger" label={remove.label} hotkey={drawer ? undefined : "Del"} onClick={remove.run} testid={remove.id} /> : null}
    </TileBlock> : null}
    {own.length ? <TileBlock label="This card" testid="card-own">{own}</TileBlock> : null}
    {full && actions.undo?.reason ? <p className={pop.note} id="card-undo-reason" data-testid="card-undo-reason">{actions.undo.reason}</p> : null}
    {full && edit?.equip ? <label className={`${pop.pick}`}>Equipped to
      <select value={edit.equip.current ?? ""} onChange={event => edit.equip!.onEquip(event.target.value || null)} data-testid="card-equip">
        <option value="">No monster</option>
        {edit.equip.options.map(option => <option key={option.key} value={option.key}>{option.label}</option>)}
      </select></label> : null}
    {actions.attach?.options.length && !readOnly ? <label className={pop.pick}>{actions.attach.label}
      <select aria-label={actions.attach.label} value="" onChange={event => { if (event.target.value) actions.attach?.onPick(event.target.value); }}><option value="">Choose a card…</option>{actions.attach.options.map(o => <option key={o.ref} value={o.ref}>{o.label}</option>)}</select></label> : null}
    {full && edit && moveOpen ? <MoveTiles edit={edit} tiles={sends.length > 0} /> : null}
    {activate && enabled && !drawer ? <p className={`${pop.note} ${pop.tip}`} data-testid="card-menu-tip">Faster: hover + <kbd>E</kbd>{known && actions.voice ? <>, or say {"“"}effect {name}{"”"}</> : null}.</p> : null}
  </>;
}

/**
 * The card popup of a webcam card, a card on the virtual board and a card of a pile (style C). Name on top, the big picture beside the card text, then the tiles
 * of `CardTiles`. The same keys work while the popup is open.
 */
function CardTilePopup({ subject, info, at, warning, actions, onClose }: {
  subject: Subject; info: CardInfo | undefined; at: PopAt; warning?: string; actions: CardActions; onClose: () => void;
}) {
  const full = subject.from !== "camera", known = subject.cardId > 0;
  const name = known ? info?.name ?? subject.name ?? `Card ${subject.cardId}` : full ? subject.name ?? "Face-down card" : "Unknown card";
  const where = actions.where ? `Webcam card · ${actions.where}` : FROM_LABEL[subject.from];
  const wherePara = <p className={pop.where}>{where}</p>;
  const ident = <IdentChips subject={subject} actions={actions} warning={warning} />;
  return <PopupFrame at={at} layer="card" timing={subject.tapStarted} label={`${name}, card menu`} testid="card-popover" className={s.cardPop}>
    <div className={pop.tools}>
      {actions.onPin ? <button type="button" className={pop.tool} onClick={actions.onPin} aria-label="Pin to inspector" title="Pin to inspector" data-testid="pin-inspector"><Icon name="pin" /></button> : null}
      <button type="button" className={pop.tool} onClick={onClose} aria-label="Close card menu" title="Close"><Icon name="x" /></button>
    </div>
    {known ? <CardText split id={subject.cardId} info={info} doubt={subjectDoubt(subject)} name={subject.name} fallbackName={`Card ${subject.cardId}`} art={cardImagesDisabled() ? undefined : <BigArt id={subject.cardId} label={name} timing={subject.tapStarted} />}>{wherePara}{ident}</CardText>
      : <div className={pop.unknown}>
        <div className={pop.head}><h2 className={s.bname} data-testid="popover-name">{name}</h2>{wherePara}{ident}</div>
        <p className={s.bdetails}>Not identified yet.</p>
      </div>}
    <CardTiles subject={subject} info={info} actions={actions} onClose={onClose} />
  </PopupFrame>;
}

/** One small icon button in the DuelCam card reader header. Uses a custom anchored tooltip (`data-tip`) instead of native `title` so Discord's iframe never floats it off-screen. */
function ReaderTool({ icon, label, onClick, testid, pressed, hotkey, controls }: { icon: IconName; label: string; onClick: () => void; testid?: string; pressed?: boolean; hotkey?: string; controls?: string }) {
  const tip = hotkey ? `${label} (${hotkey})` : label;
  return <button type="button" className={rd.tool} onClick={onClick} data-tip={tip} aria-label={label} data-testid={testid} aria-keyshortcuts={hotkey}
    aria-expanded={pressed === undefined ? undefined : pressed} aria-controls={controls}><Icon name={icon} /></button>;
}

/** One facts line: "Lv4 · WIND · Winged Beast / Effect · ATK 100 / DEF 600". The line can wrap, but never inside the ATK / DEF part. */
function readerMeta(info: CardInfo): ReactNode {
  const { facts, combat } = cardFacts(info);
  const typed = (isMonsterInfo(info) && info.race ? facts.replace(/[^·]+$/, part => ` ${info.race} / ${part.trim()}`) : facts).replace(/^Level (\d+)/, "Lv$1");
  return <>{typed}{typed && combat ? " · " : null}{combat ? <span className={rd.combat}>{combat}</span> : null}</>;
}

/** Compute a clamped viewport position so the DuelCam reader balloons up right next to / over the clicked card. */
function placeReaderNearAnchor(anchor: NonNullable<PopAt["anchor"]>, box: { width: number; height: number }): CSSProperties {
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 720;
  const pad = 12;
  const dock = 76;
  const gap = 14;
  const w = Math.min(box.width || 620, vw - pad * 2);
  const h = Math.min(box.height || 390, vh - dock - pad * 2);
  const cx = (anchor.left + anchor.right) / 2;
  const cy = (anchor.top + anchor.bottom) / 2;
  // Prefer placing right beside the card (to its right, else to its left, else centered over it) so the card stays visible when room allows.
  let left = anchor.right + gap;
  let originX = "0%";
  if (left + w > vw - pad) {
    if (anchor.left - gap - w >= pad) {
      left = anchor.left - gap - w;
      originX = "100%";
    } else {
      left = Math.max(pad, Math.min(vw - w - pad, cx - w / 2));
      originX = "50%";
    }
  }
  const top = Math.max(pad + 40, Math.min(vh - dock - h, cy - h / 2));
  const originY = `${Math.max(10, Math.min(90, Math.round(((cy - top) / Math.max(1, h)) * 100)))}%`;
  return { left: Math.round(left), top: Math.round(top), transformOrigin: `${originX} ${originY}` };
}

/**
 * DuelCam Activity card reader: balloons up right next to / over the clicked card, upright and easy to read.
 * Shows large full card art (232 px wide on desktop) with counters underneath, plus name, stats, anchored icon tools,
 * and full card text on the right (or text-only when NEXT_PUBLIC_CARD_IMAGES_DISABLED=1).
 * A press outside, a right click anywhere, or Esc closes it.
 */
function CardReader({ subject, info: given, at, warning, actions, onClose }: {
  subject: Subject; info: CardInfo | undefined; at: PopAt; warning?: string; actions: CardActions; onClose: () => void;
}) {
  const status = useCardStatus(subject.cardId || undefined); const info = given ?? status.info;
  const full = subject.from !== "camera", known = subject.cardId > 0, readOnly = !!actions.readOnly;
  const name = known ? info?.name ?? subject.name ?? `Card ${subject.cardId}` : full ? subject.name ?? "Face-down card" : "Unknown card";
  const [open, setOpen] = useState(false);
  const readerRef = useRef<HTMLDivElement>(null);
  const [placed, setPlaced] = useState<CSSProperties | undefined>(() =>
    at.anchor && typeof window !== "undefined" ? placeReaderNearAnchor(at.anchor, { width: cardImagesDisabled() ? 440 : 620, height: 390 }) : undefined,
  );
  const stripId = useId(), countersId = useId();
  useLayoutEffect(() => {
    if (!at.anchor || !readerRef.current || typeof window === "undefined") { setPlaced(undefined); return; }
    const node = readerRef.current, anchor = at.anchor;
    // The layout size, not the drawn size: the opening animation draws the reader smaller, and a place for that size runs over the edge.
    const place = () => setPlaced(placeReaderNearAnchor(anchor, { width: node.offsetWidth || (cardImagesDisabled() ? 440 : 620), height: node.offsetHeight || 390 }));
    place();
    // The card text arrives later and the window can change: place it again, so it never leaves the view.
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place); observer?.observe(node);
    window.addEventListener("resize", place);
    return () => { observer?.disconnect(); window.removeEventListener("resize", place); };
  }, [at.anchor, open, subject.cardId]);
  const readAgain = readOnly ? undefined : actions.onReadAgain;
  const wrong = readOnly || !actions.onWrong || !(known || full || actions.edit) ? undefined : actions.onWrong;
  const peek = readOnly ? undefined : actions.onPeek;
  const counters = readOnly ? undefined : actions.counters;
  useTileKeys({ z: readAgain });
  useLayoutEffect(() => { markTapStage(subject.tapStarted, "frame"); }, [subject.tapStarted]);
  // A right click anywhere (the mat, a card, the reader itself) only closes the reader: no browser menu and no card menu behind it.
  // The right button's press is held back too, so it does not close the reader first and then open the card menu under the pointer.
  const close = useRef(onClose); close.current = onClose;
  useEffect(() => {
    const press = (event: PointerEvent) => { if (event.button === 2) { event.preventDefault(); event.stopPropagation(); } };
    const menu = (event: MouseEvent) => { event.preventDefault(); event.stopPropagation(); close.current(); };
    window.addEventListener("pointerdown", press, true); window.addEventListener("contextmenu", menu, true);
    return () => { window.removeEventListener("pointerdown", press, true); window.removeEventListener("contextmenu", menu, true); };
  }, []);
  // The header and the counters own these; the folded strip keeps the rest (and their keys).
  const folded: CardActions = { ...actions, counters: undefined, onReadAgain: undefined, onWrong: undefined, onPeek: undefined, onPin: undefined, replacement: undefined };
  const hasFolded = !readOnly && Boolean(
    folded.quick?.length || folded.onActivate || folded.control || folded.give || folded.edit
    || folded.onForgetHand || folded.onChooseSet || folded.onFlag || folded.onAddToHand
    || folded.onActivateFromHand || folded.onMore || folded.onReveal
    || folded.canAdd || (subject.from === "pile" && folded.canAttack)
    || folded.undo || folded.attach?.options.length || folded.materials?.length || folded.zoneCheck
    || (full && subject.addErrors?.length && subject.notInDecklist)
  );
  const zone = actions.where;
  const textOnly = cardImagesDisabled();
  const factsLine = known ? (info ? readerMeta(info) : status.failed ? "Could not load this card." : "Loading card…") : "Not identified yet.";
  const doubt = subjectDoubt(subject);
  const countersEl = counters ? <div className={rd.counterRow} role="group" aria-labelledby={countersId} data-testid="counters-row"><span id={countersId} className={rd.counterLabel}>Counters</span><div className={rd.counters}>
    <button type="button" disabled={counters.count <= 0} onClick={() => counters.onChange(-1)} aria-label="Remove one counter" data-tip="Remove counter" data-testid="counters-minus">{"−"}</button>
    <output aria-live="polite" data-testid="counters-count" aria-label="Counters on this card">{counters.count}</output>
    <button type="button" disabled={counters.count >= 99} onClick={() => counters.onChange(1)} aria-label="Add one counter" data-tip="Add counter" data-testid="counters-plus">+</button>
  </div></div> : null;
  return <div ref={readerRef} className={rd.reader} style={placed} data-anchored={placed ? "" : undefined} data-layer="card" data-reader="" data-text-only={textOnly ? "" : undefined} data-camera-click={subject.tapStarted ? "" : undefined} role="dialog" aria-label={`${name}, card reader`} data-testid="card-popover">
    {!textOnly ? <div className={rd.left}>
      <div className={rd.art}>{known ? <BigArt id={subject.cardId} label={name} timing={subject.tapStarted} /> : <i className={rd.back} aria-hidden="true" />}</div>
      {countersEl}
    </div> : null}
    <div className={rd.right}>
      <div className={rd.head}>
        <div className={rd.title}>
          <h2 className={rd.name} data-testid="popover-name"><DoubtName name={name} doubt={doubt} /></h2>
          <p className={rd.meta} data-testid="card-reader-meta">{factsLine}{zone ? <span className={rd.zone}>{zone}</span> : null}
            {known && !info && status.failed ? <> <button type="button" className={rd.retry} onClick={status.retry} data-testid="card-load-retry">Try again</button></> : null}</p>
        </div>
        <div className={rd.tools} role="toolbar" aria-label="Card tools">
          {readAgain ? <ReaderTool icon="refresh" label="Read again" hotkey="Z" onClick={readAgain} testid="card-read-again" /> : null}
          {peek ? <ReaderTool icon="scan" label={known ? "Look at this card" : "Read this card"} onClick={peek} testid="card-peek" /> : null}
          {wrong ? <ReaderTool icon="eye" label="Wrong card? Search for the right one" onClick={wrong} testid="card-menu-wrong" /> : null}
          {hasFolded ? <ReaderTool icon="dots" label={open ? "Hide card actions" : "Card actions"} onClick={() => setOpen(on => !on)} testid="card-reader-actions" pressed={open} controls={stripId} /> : null}
          {actions.onPin ? <ReaderTool icon="pin" label="Pin to inspector" onClick={actions.onPin} testid="pin-inspector" /> : null}
          <ReaderTool icon="x" label="Close card (Esc)" onClick={onClose} testid="card-reader-close" />
        </div>
      </div>
      {textOnly ? countersEl : null}
      <IdentChips subject={subject} actions={actions} warning={warning} />
      {actions.replacement ? <div className={`${notice.theme} ${notice.notice} ${notice.docked}`} role="group" aria-label="Different card here?" data-testid="tap-different-field-card">
        Different card here? {actions.replacement.name}{" "}
        <button type="button" onClick={actions.replacement.onReplace}>Replace</button>{" "}
        <button type="button" onClick={actions.replacement.onKeep}>Keep</button>
      </div> : null}
      {known && info?.effectText ? <p className={rd.text} tabIndex={0} aria-label="Card text" data-autofocus="" data-testid="card-reader-text">{info.effectText}</p> : null}
      {hasFolded ? <div id={stripId} className={`${pop.stack} ${rd.strip}`} hidden={!open} data-testid="card-reader-strip">
        <CardTiles subject={subject} info={info} actions={folded} onClose={onClose} focusFirst={false} />
      </div> : null}
    </div>
  </div>;
}

/** The card popup. Every card of the table (feed, board, pile) opens the same tile popup; the DuelCam Activity (`activity`) opens the corner card reader instead. */
export function CardPopover({ subject, info, at, warning, actions, onClose, activity }: {
  subject: Subject; info: CardInfo | undefined; at: PopAt; warning?: string; actions: CardActions; onClose: () => void; activity?: boolean;
}) {
  useTapTiming(subject.tapStarted, subject.cardId > 0 && !!(info?.name || subject.name), !!info);
  if (activity) return <CardReader key={`${subject.seat}:${subject.ref ?? subject.cardId}:${subject.from}`} subject={subject} info={info} at={at} warning={warning} actions={actions} onClose={onClose} />;
  return <CardTilePopup subject={subject} info={info} at={at} warning={warning} actions={actions} onClose={onClose} />;
}

/** The same card in the left inspector drawer, with bigger art. The actions are the tiles of the card popup, two to a row. The drawer stays open beside the table, so E (Activate) is its only key. */
export function InspectorBody({ subject, info, warning, actions, sourceLine, open = true }: {
  subject: Subject | null; info: CardInfo | undefined; warning?: string; actions: CardActions; sourceLine: string; open?: boolean;
}) {
  const status = useCardStatus(subject?.cardId || undefined);
  if (!subject) return <div className={s.dempty}>
    <p>No card selected.<br />Click a card on a camera feed, or press <kbd>F</kbd> over a feed to outline every card.</p>
    {actions.onActivateFromHand ? <TileBlock testid="card-fix"><Tile icon="bolt" wide label={"Activate from hand…"} onClick={actions.onActivateFromHand} testid="activate-from-hand" /></TileBlock> : null}
  </div>;
  const shown = { ...actions, onPin: undefined };
  // The closed drawer stays mounted but draws no tiles, so a test id or an id (card-undo-reason) is never twice in the page.
  const tiles = open ? <div className={pop.stack}><CardTiles subject={subject} info={info} actions={shown} onClose={() => undefined} enabled focusFirst={false} drawer /></div> : null;
  // cardId 0: your own card the table cannot name. Its actions (move, flip, Graveyard, Wrong card?) still work.
  if (!subject.cardId) return <div data-testid="inspector-body">
    <h3 className={s.dname} style={{ margin: 0 }}>{subject.name ?? "Face-down card"}</h3>
    <p className={s.dmeta}>Not identified.</p>
    <IdentChips subject={subject} actions={shown} warning={warning} drawer />
    {tiles}
  </div>;
  const name = info?.name ?? subject.name ?? `Card ${subject.cardId}`;
  return <div data-testid="inspector-body">
    <div className={s.dhead}>
      <Art id={subject.cardId} />
      <div>
        <h3 className={s.dname} style={{ margin: 0 }}><DoubtName name={name} doubt={subjectDoubt(subject)} /></h3>
        <p className={s.dmeta}>{info || !status.failed ? meta(info) : "Could not load this card."}{!info && status.failed ? <> <button type="button" className={`${s.btn} ${s.sm}`} onClick={status.retry}>Try again</button></> : null}</p>
        <Stats info={info} />
      </div>
    </div>
    {info?.effectText ? <p className={s.dtxt}>{info.effectText}</p> : null}
    <div className={s.dsrc}>{sourceLine}</div>
    <div className={pop.dident}><IdentChips subject={subject} actions={shown} warning={warning} drawer /></div>
    {tiles}
  </div>;
}
