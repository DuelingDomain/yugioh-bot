"use client";

import type { ReactNode } from "react";
import type { RemoteMatchMinutes } from "@yugidraft/shared/remote";
import { cx, SheetSegmented } from "@/components/duel/sheet-ui";
import { ThemedSelect as SheetSelect } from "@/components/ui/themed-select";
import ui from "@/components/duel/sheet-ui.module.css";
import styles from "@/components/duel/creator.module.css";
import { MATCH_TIME_RULE } from "./match-model";
import { REMOTE_MATCH_TIME_CHOICES, REMOTE_SEAT_CHOICES } from "./create";

type SavedDecks = { data?: { decks: { id: number; name: string }[] }; error?: Error; isLoading: boolean };

/**
 * The Remote table section of the create screen. The duel type and the Genesys controls are the ones of the Online
 * form, so the creator passes them in; the rest (seats, deck, solo practice, Set from Deck) is only for Remote.
 * Solo practice has one seat, no opponent and no clock, so its seats, visibility and match time are not asked.
 */
export function RemoteSetupSection({ formatControls, seats, onSeats, solo, onSolo, deck, onDeck, showSet, onShowSet, decks, visibility, matchTime, onMatchTime }: {
  formatControls: ReactNode;
  seats: number; onSeats: (seats: number) => void;
  solo: boolean; onSolo: (solo: boolean) => void;
  deck: string; onDeck: (deck: string) => void;
  showSet: boolean; onShowSet: (show: boolean) => void;
  decks: SavedDecks;
  /** The Visibility control of the Online form: the same words and the same setting. */
  visibility: ReactNode;
  matchTime: RemoteMatchMinutes; onMatchTime: (value: RemoteMatchMinutes) => void;
}) {
  const list = decks.data?.decks ?? [];
  const empty = decks.isLoading ? { value: "", label: "Loading decks…", disabled: true }
    : { value: "", label: decks.error ? "Could not load decks · pick in the room" : "No deck (optional)" };
  return (
    <section className={styles.section} aria-labelledby="creator-remote" data-testid="remote-setup">
      <div className={styles.side}>
        <h2 id="creator-remote" className={ui.sectionTitle}>Remote table</h2>
        <p className={ui.hint}>Format, seats and your deck. The table keeps score.</p>
      </div>
      <div className={styles.fields}>
        {formatControls}
        <SheetSelect label="Your deck" value={deck} choices={[empty, ...list.map((item) => ({ value: String(item.id), label: item.name }))]} onChange={onDeck} />
        <div className={styles.wide}>
          <label className={styles.toggle}>
            <input type="checkbox" checked={solo} onChange={(event) => onSolo(event.target.checked)} data-testid="create-solo" />
            <span>
              Solo practice
              <small>One seat: only you and your camera. No opponent, no dice and no clock. Always private, and the camera stays on this device.</small>
            </span>
          </label>
        </div>
        {solo ? null : <><div className={styles.wide}>
          <SheetSegmented label="Seats" value={seats} choices={REMOTE_SEAT_CHOICES} onChange={onSeats} full />
          <p className={cx(ui.hint, styles.below)}>{seats === 2 ? "One against one." : "Free for all."} Others join with the link of the room.</p>
        </div>
        {visibility}
        <div className={styles.wide}>
          <SheetSelect label="Match time" value={String(matchTime)} choices={REMOTE_MATCH_TIME_CHOICES} onChange={value => onMatchTime(Number(value) as RemoteMatchMinutes)} testId="create-match-time" />
          <p className={cx(ui.hint, styles.below)}>{matchTime > 0 ? MATCH_TIME_RULE : "No match timer."}</p>
        </div></>}
        <div className={styles.wide}>
          <label className={styles.toggle}>
            <input type="checkbox" checked={showSet} onChange={(event) => onShowSet(event.target.checked)} data-testid="create-show-set" />
            <span>
              Cards Set from Deck are shown to all
              <small>Also applies to cards searched from Deck to hand. Candidate lists are visible only to the controller.</small>
            </span>
          </label>
        </div>
        {decks.error ? <p className={cx(ui.alert, styles.wide)} role="alert">{decks.error.message}</p> : null}
      </div>
    </section>
  );
}
