import type { TwinCard } from "./model";
import s from "./card-identity.module.css";

type Identity = Pick<TwinCard, "ref" | "faceUp" | "cardId" | "passcode" | "name" | "token" | "bestMatch" | "nameCandidates" | "identityConfirmed" | "ownerSeat">;
const BEST = "Best match — click the card to check it";

/**
 * Why the name of a card on the table is not certain, as a short tooltip. Undefined: draw the card as a confirmed one.
 * The feed labels and the inspector both ask here, so they always agree.
 * A card the camera placed (its ref starts with "fw-") stays uncertain until a player confirms it. A card that a player placed or gave was named by that player.
 */
export function identityDoubt(card: Identity): string | undefined {
  if (card.token || card.ownerSeat !== undefined || !(card.cardId ?? card.passcode ?? card.name)) return undefined;
  if (card.nameCandidates?.length) return "Unsure name — click the card to choose";
  if (card.bestMatch) return BEST;
  if (card.faceUp && !card.identityConfirmed && card.ref.startsWith("fw-")) return "Read by the camera, not confirmed — click the card to check it";
  return undefined;
}

/** The same question for the open card. A camera read that is not on the board has only the reader's own certainty. */
export function subjectDoubt(subject: { cardId: number; doubt?: string; bestMatch?: boolean; remembered?: boolean; tier?: string }): string | undefined {
  if (!subject.cardId) return undefined;
  return subject.doubt ?? (subject.bestMatch ? BEST : subject.remembered ? "Last read here, may have changed — read it again to check" : subject.tier && subject.tier !== "sure" ? "The reader is not sure of this name" : undefined);
}

/** A card name in a header: plain when it is certain, quiet italic with the "?" when it is not. */
export const DoubtName = ({ name, doubt }: { name: string; doubt?: string }) => doubt ? <><span className={s.unsure}>{name}</span><DoubtMark reason={doubt} /></> : <>{name}</>;
/** The class of a name or a value that is not certain. */
export const unsureClass = s.unsure;
/** The small "?" beside an uncertain name. The sign is drawn by the CSS, so the text of the name stays the name. */
export const DoubtMark = ({ reason, corner }: { reason: string; /** On the corner of a feed label. */ corner?: boolean }) =>
  <i className={`${s.mark} ${corner ? s.corner : ""}`} role="img" aria-label={reason} title={reason} data-testid="identity-doubt" />;
