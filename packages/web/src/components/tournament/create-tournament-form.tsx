"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { CircleAlert } from "lucide-react";
import { DUEL_BANLIST_OPTIONS } from "@yugidraft/shared/duels";
import { REMOTE_DETECTION_DEFAULT, type RemoteDetectionDefault } from "@yugidraft/shared/remote";
import { FieldOutline, StatusLine, SvButton, Zone } from "@/components/sheet";
import { VisibilityChoice } from "@/components/draft/visibility/visibility-choice";
import { VISIBILITY_LABEL, type Visibility } from "@/lib/invite-link";
import { DuelRulesFields } from "./duel-rules-fields";
import { DeadlinePicker } from "./deadline-picker";
import { buildRulesPayload, defaultDuelRulesValue, duelRulesProblem } from "./duel-rules";
import { genesysCapShort, genesysModeName } from "../duel/genesys";
import { formatClosesAt, formatName, sizeTable, type TournamentFormat } from "./create-tournament-model";
import { remoteErrorText } from "./remote-copy";
import { TournamentDetectionField } from "./tournament-detection-form";
import type { TournamentDuelType } from "./types";
import styles from "./create-tournament-form.module.css";

const DUEL_TYPE_CHOICES: ReadonlyArray<{ value: TournamentDuelType; title: string; body: string }> = [
  { value: "online", title: "Online", body: "Players duel on the site. Each registers a deck." },
  { value: "remote", title: "Remote", body: "Players duel with their own cards on camera. No decks to register." },
];

const FORMAT_CHOICES: ReadonlyArray<{ value: TournamentFormat; title: string; body: string }> = [
  {
    value: "round_robin",
    title: "Round robin",
    body: "Everyone plays everyone once. Matches can be played in any order.",
  },
  {
    value: "single_elim",
    title: "Single elimination",
    body: "Lose once and you're out. Each round is paired when the last one ends.",
  },
];

/**
 * The new tournament form. Render it inside a `SheetRoot`; the page supplies the bar and the
 * steps, this supplies the ruled sections and the summary.
 */
export function CreateTournamentForm({ remoteDuels = false }: { /** Remote Duels are on for this creator. Without it the form is the online one. */ remoteDuels?: boolean }) {
  const router = useRouter();
  const [name, setName] = React.useState("");
  const [format, setFormat] = React.useState<TournamentFormat>("round_robin");
  // Private is the default: only people with the host's invite link can see and join.
  const [visibility, setVisibility] = React.useState<Visibility>("private");
  const [deadline, setDeadline] = React.useState<Date | null>(null);
  const [confirmHours, setConfirmHours] = React.useState("");
  const [duelType, setDuelType] = React.useState<TournamentDuelType>("online");
  const [remoteDetectionDefault, setRemoteDetectionDefault] = React.useState<RemoteDetectionDefault>(REMOTE_DETECTION_DEFAULT);
  const [rules, setRules] = React.useState(defaultDuelRulesValue);
  const [submitting, setSubmitting] = React.useState(false);
  const [nameError, setNameError] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const nameRef = React.useRef<HTMLInputElement>(null);

  const remote = remoteDuels && duelType === "remote";

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!name.trim()) {
      setNameError("Give the tournament a name.");
      nameRef.current?.focus();
      return;
    }
    setNameError(null);
    if (!remote && duelRulesProblem(rules)) return;

    setSubmitting(true);
    try {
      const res = await fetch("/api/tournaments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          format,
          visibility,
          deadlineAt: deadline ? deadline.toISOString() : null,
          reportConfirmWindowHours: confirmHours.trim() ? Number(confirmHours) : null,
          ...(remote
            ? { duelType: "remote", remoteDetectionDefault, bestOf: rules.bestOf, duelRules: { mode: "normal", masterRule: 5 } }
            : buildRulesPayload(rules)),
        }),
      });

      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(remoteErrorText(data.code, data.error ?? "Failed to create tournament"));
      }

      const tournament = await res.json();
      if (tournament.webSlug) {
        router.push(`/tournament/${tournament.webSlug}`);
      } else {
        router.push("/tournaments");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "An error occurred");
    } finally {
      setSubmitting(false);
    }
  };

  const table = sizeTable(format);
  const banlistLabel = rules.genesys ? "No banlist" : DUEL_BANLIST_OPTIONS.find((o) => o.id === rules.banlist)?.label ?? rules.banlist;
  const modeLabel = genesysModeName(rules.mode, rules.genesys) ?? (rules.mode === "domain" ? "Domain" : "Normal");
  const turnLabel = rules.turnSeconds === 0 ? "Unlimited" : rules.turnSeconds % 60 === 0 ? `${rules.turnSeconds / 60} min` : `${rules.turnSeconds} sec`;
  const modeSummary = remote ? "Advanced" : modeLabel;
  const hoursLabel = confirmHours.trim() ? `${confirmHours.trim()} hours` : "24 hours";

  return (
    <>
      <form className="mk" onSubmit={handleSubmit} noValidate>
        <div className="mk-secs">
          <section className={`mk-sec ${styles.sec}`} aria-labelledby="mk-ev">
            <div className="mk-side">
              <h2 id="mk-ev">Event</h2>
              <p>Players see this name in the lobby and on the invite link.</p>
            </div>
            <div className="fields">
              <div className="wide">
                <label className="label" htmlFor="tournament-name">
                  Tournament name
                </label>
                <input
                  ref={nameRef}
                  className={`input${nameError ? " bad" : ""}`}
                  id="tournament-name"
                  type="text"
                  value={name}
                  placeholder="Friday Night Duels"
                  aria-invalid={nameError ? true : undefined}
                  aria-describedby={nameError ? "tournament-name-error" : undefined}
                  onChange={(e) => {
                    setName(e.target.value);
                    if (nameError) setNameError(null);
                  }}
                />
                {nameError && (
                  <p className="ferr" id="tournament-name-error">
                    <CircleAlert className="ic sm" aria-hidden="true" />
                    {nameError}
                  </p>
                )}
              </div>
              <fieldset className={`wide ${styles.fieldset}`}>
                <legend className="label">Format</legend>
                <div className="opts">
                  {FORMAT_CHOICES.map((choice) => (
                    <label className={`opt ${styles.opt}`} key={choice.value}>
                      <input
                        type="radio"
                        name="tournament-format"
                        value={choice.value}
                        checked={format === choice.value}
                        onChange={() => setFormat(choice.value)}
                      />
                      <b>{choice.title}</b>
                      <span>{choice.body}</span>
                      <span className={styles.draw} aria-hidden="true">
                        {Array.from({ length: choice.value === "round_robin" ? 5 : 3 }, (_, i) => (
                          <Zone key={i} state="empty" size="sm" />
                        ))}
                      </span>
                    </label>
                  ))}
                </div>
                <table className="size-ladder">
                  <caption>{table.caption}</caption>
                  <thead>
                    <tr>
                      <th scope="row">Players</th>
                      {table.players.map((n) => (
                        <td key={n}>{n}</td>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <th scope="row">Matches</th>
                      {table.matches.map((n, i) => (
                        <td key={i}>{n}</td>
                      ))}
                    </tr>
                    {table.rounds && (
                      <tr>
                        <th scope="row">Rounds</th>
                        {table.rounds.map((n, i) => (
                          <td key={i}>{n}</td>
                        ))}
                      </tr>
                    )}
                  </tbody>
                </table>
                {format === "single_elim" && (
                  <p className="hint" style={{ marginTop: 8 }}>
                    Join order sets round 1: first joined plays last joined.
                  </p>
                )}
              </fieldset>
              {remoteDuels && (
                <fieldset className={`wide ${styles.fieldset}`}>
                  <legend className="label">Duel type</legend>
                  <div className="opts">
                    {DUEL_TYPE_CHOICES.map((choice) => (
                      <label className={`opt ${styles.opt}`} key={choice.value}>
                        <input
                          type="radio"
                          name="tournament-duel-type"
                          value={choice.value}
                          checked={duelType === choice.value}
                          onChange={() => setDuelType(choice.value)}
                        />
                        <b>{choice.title}</b>
                        <span>{choice.body}</span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}
              {remote && <TournamentDetectionField value={remoteDetectionDefault} onChange={setRemoteDetectionDefault} />}
              <VisibilityChoice className="wide" value={visibility} onChange={setVisibility} />
            </div>
          </section>

          <section className={`mk-sec ${styles.sec}`} aria-labelledby="mk-m">
            <div className="mk-side">
              <h2 id="mk-m">Match</h2>
              <p>{remote ? "Every Remote duel is Advanced. Pick how many games a match has. It locks when the tournament starts." : "Every online duel in this tournament uses these. They lock when the first duel opens."}</p>
            </div>
            <DuelRulesFields idPrefix="tournament-rules" value={rules} onChange={setRules} draft={remote} draftNote="Remote rules: Advanced format, played with your own cards." />
          </section>

          <section className={`mk-sec ${styles.sec}`} aria-labelledby="mk-t">
            <div className="mk-side">
              <h2 id="mk-t">Timing</h2>
              <p>Both can be changed later from the tournament page.</p>
            </div>
            <div className="fields">
              <div className="wide">
                <DeadlinePicker idPrefix="tournament-deadline" value={deadline} onChange={setDeadline} />
              </div>
              <div className="wide">
                <label className="label" htmlFor="tournament-confirm-hours">
                  Confirm window
                </label>
                <div className={styles.hours}>
                  <input
                    className="input"
                    style={{ maxWidth: 110 }}
                    id="tournament-confirm-hours"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={720}
                    value={confirmHours}
                    placeholder="24"
                    onChange={(e) => setConfirmHours(e.target.value)}
                  />
                  <span>hours</span>
                </div>
                <p className="hint">
                  A reported result counts if the opponent doesn&apos;t answer in time. 1 to 720 hours; 24 if left empty.
                </p>
              </div>
            </div>
          </section>
        </div>

        <aside className="sum" aria-label="Tournament summary">
          <FieldOutline className={styles.field}>
           <div className={styles.sumBody}>
            <p className="card-kind">
              {formatName(format)}, best of {rules.bestOf}
            </p>
            <p className={`sum-name${name.trim() ? "" : ` ${styles.unnamed}`}`}>{name.trim() || "Untitled tournament"}</p>
            <dl className="rows">
              <div>
                <dt>Who can join</dt>
                <dd>{VISIBILITY_LABEL[visibility]}</dd>
              </div>
              <div>
                <dt>Duel type</dt>
                <dd>{remote ? "Remote" : "Online"}</dd>
              </div>
              <div>
                <dt>Duel mode</dt>
                <dd>{modeSummary}</dd>
              </div>
              {!remote && rules.genesys ? (
                <div>
                  <dt>Point cap</dt>
                  <dd>{genesysCapShort(rules.genesys)}</dd>
                </div>
              ) : null}
              {!remote && (
                <>
                  <div>
                    <dt>Banlist</dt>
                    <dd>{banlistLabel}</dd>
                  </div>
                  <div>
                    <dt>Turn time</dt>
                    <dd>{turnLabel}</dd>
                  </div>
                </>
              )}
              <div>
                <dt>Closes</dt>
                <dd>{deadline ? formatClosesAt(deadline) : "No deadline"}</dd>
              </div>
              <div>
                <dt>Confirm window</dt>
                <dd>{hoursLabel}</dd>
              </div>
            </dl>
            <ol className="next" aria-label="What happens next">
              <li>You get a lobby with an invite link. You&apos;re in it as a player, and can leave.</li>
              <li>{remote ? "Players join. They play with their own cards on camera." : "Players join and register their decks."}</li>
              <li>You press Start. Pairings are made then, and nobody else can join.</li>
            </ol>
            {error && (
              <div role="alert">
                <StatusLine tone="block">
                  Couldn&apos;t create the tournament. The server said: {error}
                </StatusLine>
              </div>
            )}
            <SvButton type="submit" variant="primary" big wide disabled={submitting || (!remote && duelRulesProblem(rules) != null)} aria-busy={submitting || undefined}>
              Create tournament
            </SvButton>
           </div>
          </FieldOutline>
        </aside>
      </form>
    </>
  );
}
