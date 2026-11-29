"use client";

import { cardTypeLine } from "@/lib/remote/field-legality";
import type { CardInfo } from "./catalog";
import { Icon, type IconName } from "./icons";
import type { TwinCard } from "./model";
import s from "./card-marks.module.css";

/** One small status mark on a card: what the card is doing on the field, at a glance. */
export type CardMark = { id: "inf" | "active" | "def" | "set" | "mats" | "equip"; text?: string; icon?: IconName; title: string };

const ZONES_ST = new Set(["spell-trap", "field"]);
const ZONES_MON = new Set(["monster", "extra-monster"]);

/**
 * The marks of a card on the field. The infinity mark is a face-up Continuous Spell or Trap only (it stays until it is removed); an Equip Spell
 * has its link mark instead, and a Field Spell has none. The bolt is a face-up Quick-Play Spell (it is active); DEF is Defense Position; SET is a
 * face-down card. `equipTo` is the name of the monster an Equip Spell is linked to, `materials` the Xyz materials under it (the virtual board
 * draws its own material badge).
 */
export function cardMarks(card: TwinCard, info: CardInfo | undefined, opts: { equipTo?: string; materials?: boolean } = {}): CardMark[] {
  const marks: CardMark[] = [];
  if (card.token) return marks;
  const line = card.faceUp ? cardTypeLine(info) : "";
  if (card.faceUp && card.zone === "spell-trap" && /continuous/i.test(line) && /spell|trap/i.test(line))
    marks.push({ id: "inf", text: "∞", title: `${line}: stays on the field until it leaves` });
  if (card.faceUp && card.zone === "spell-trap" && /quick-play/i.test(line)) marks.push({ id: "active", icon: "bolt", title: "Quick-Play Spell, active" });
  if (card.faceUp && card.equippedTo) marks.push({ id: "equip", icon: "swap", text: opts.equipTo ? `→ ${opts.equipTo}` : undefined, title: `Equipped to ${opts.equipTo ?? "a monster"}` });
  if (card.faceUp && card.position === "defense" && ZONES_MON.has(card.zone)) marks.push({ id: "def", text: "DEF", title: "Defense Position" });
  if (!card.faceUp && (ZONES_ST.has(card.zone) || ZONES_MON.has(card.zone))) marks.push({ id: "set", icon: "cardback", text: "SET", title: "Set (face down)" });
  if (opts.materials && card.materials?.length) marks.push({ id: "mats", icon: "layers", text: String(card.materials.length), title: `${card.materials.length} Xyz material${card.materials.length === 1 ? "" : "s"}` });
  return marks;
}

/** The marks as small pills. They keep clear of the ATK / DEF plate and never hide it. */
export function MarkList({ marks, className, big }: { marks: CardMark[]; className?: string; /** A little larger, for the webcam overlay (the labels sit over a video). */ big?: boolean }) {
  if (!marks.length) return null;
  return <span className={`${s.marks} ${big ? s.big : ""} ${className ?? ""}`} data-testid="card-marks" role="group" aria-label="Card status">
    {marks.map(mark => <span key={mark.id} className={`${s.mark} ${mark.id === "equip" ? s.link : ""}`} data-testid="card-mark" data-mark={mark.id} title={mark.title} role="img" aria-label={mark.title}>
      {mark.icon ? <Icon name={mark.icon} /> : null}{mark.text ? <b>{mark.text}</b> : null}
    </span>)}
  </span>;
}
