"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import useSWR from "swr";
import { Camera, Eye, KeyRound, List, Users } from "lucide-react";
import { DEFAULT_REMOTE_MATCH_MINUTES, type RemoteMatchMinutes, type RemoteRoom, type RemoteVisibility } from "@yugidraft/shared/remote";
import type { ActivityInstanceTable } from "@/lib/activity/instance-types";
import { cx, SheetButton, SheetSegmented, type Choice } from "@/components/duel/sheet-ui";
import ui from "@/components/duel/sheet-ui.module.css";
import styles from "@/components/duel/creator.module.css";
import { RemoteSetupSection } from "@/components/remote/ui/setup-section";
import { createRemoteRoom, deckFailedKey, remoteFormatName, useSavedDecks } from "@/components/remote/ui/create";
import { remoteApi } from "@/components/remote/ui/api";
import { ActivityFooter, useActivitySession } from "./activity-shell";

const VISIBILITY: readonly Choice<RemoteVisibility>[] = [{ value: "public", label: "Public" }, { value: "private", label: "Private" }];
/** Plain sentences for the error codes of POST /api/discord/instance. A table rule message (already a sentence) is shown as is. */
const INSTANCE_ERRORS: Record<string, string> = {
  not_in_instance: "Discord does not list you in this Activity. Close DuelCam and open it again from the voice channel.",
  instance_not_found: "Discord does not know this Activity any more. Close DuelCam and open it again from the voice channel.",
  discord_unavailable: "Discord did not answer. Try again in a minute.",
  rate_limited: "Too many requests. Wait a minute, then try again.",
  unauthorized: "Your DuelCam sign-in ended. Close DuelCam and open it again.",
};
function instanceError(code: unknown, fallback: string): string {
  if (typeof code !== "string" || !code) return fallback;
  return INSTANCE_ERRORS[code] ?? (/^[a-z_]+$/.test(code) ? fallback : code);
}
const tablePath = (slug: string) => `/discord/remote/${encodeURIComponent(slug)}`;

/**
 * The first screen of DuelCam (plan §5.2). It asks which table belongs to this voice-channel Activity:
 * - a seat of mine, or a running or full table → straight to the table (the table page watches when I have no seat);
 * - a lobby with open seats → Take a seat or Watch;
 * - none → Start table (bound to this voice channel), Join by code, Solo demo (a private test table with bots).
 */
export function ActivityLaunchPad({ remoteFormats }: { remoteFormats: readonly string[] }) {
  const session = useActivitySession()!;
  const router = useRouter();
  const ids = { instanceId: session.instanceId, channelId: session.channelId ?? undefined, guildId: session.guildId ?? undefined };
  const instance = useSWR("activity:instance", async () => {
    const response = await fetch("/api/discord/instance", { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify(ids) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(instanceError(data.error, "Could not load the table of this voice channel. Try again in a minute."));
    return data as { table: ActivityInstanceTable | null };
  }, { refreshInterval: 5000 });
  const table = instance.data?.table ?? null;
  const goStraight = !!table && (table.mySeat !== null || table.status === "active" || table.seatsTaken >= table.seatCount);
  useEffect(() => { if (goStraight && table) router.replace(tablePath(table.slug)); }, [goStraight, table, router]);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const run = async (work: () => Promise<string>) => {
    setBusy(true); setError("");
    try { router.push(tablePath(await work())); }
    catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); setBusy(false); }
  };

  return <main className="mx-auto flex min-h-screen w-full max-w-3xl flex-col gap-6 px-4 py-6">
    <header className="flex flex-wrap items-end justify-between gap-3">
      <div className="flex flex-col gap-1">
        <p className="text-xs uppercase tracking-widest text-text-secondary">Dueling Domain · DuelCam</p>
        <h1 className="font-display text-2xl">Remote Duels</h1>
        <p className="text-sm text-text-secondary">Signed in as {session.user.displayName}.</p>
      </div>
      <SheetButton size="sm" kind="quiet" onClick={() => router.push("/discord/remote")} data-testid="activity-my-tables"><List size={15} strokeWidth={1.7} aria-hidden />My tables and history</SheetButton>
    </header>
    {instance.error ? <p className={ui.alert} role="alert">{instance.error.message}</p> : null}
    {error ? <p className={ui.alert} role="alert">{error}</p> : null}
    {!instance.data && !instance.error ? <p role="status" className="text-sm text-text-secondary">Looking for the table of this voice channel…</p>
      : goStraight ? <p role="status" className="text-sm text-text-secondary">Opening the table…</p>
      : table ? <ChannelTable table={table} busy={busy} onSeat={() => void run(async () => { await remoteApi(`/${table.slug}/seat`, {}); return table.slug; })} onWatch={() => router.push(tablePath(table.slug))} />
      : <>
        <StartTable remoteFormats={remoteFormats} busy={busy} onStart={settings => void run(async () => {
          if (settings.solo) return (await createRemoteRoom({ seatCount: settings.seatCount, solo: true, format: settings.format, savedDeckId: settings.savedDeckId, showCardsSetFromDeck: settings.showSet, matchTimeMinutes: settings.matchTime })).slug;
          const response = await fetch("/api/discord/instance", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...ids, create: {
            seatCount: settings.seatCount, format: settings.format, visibility: settings.visibility, matchTimeMinutes: settings.matchTime, showCardsSetFromDeck: settings.showSet } }) });
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(instanceError(data.error, "Could not start the table. Try again in a minute."));
          const created = data as { table: ActivityInstanceTable; created: boolean };
          // Someone in the channel was first: go to their table, my settings are not used.
          if (created.created && settings.savedDeckId) await remoteApi<RemoteRoom>(`/${created.table.slug}/deck`, { savedDeckId: settings.savedDeckId }).catch((e: unknown) => {
            try { sessionStorage.setItem(deckFailedKey(created.table.slug), e instanceof Error ? e.message : "The deck was not seated."); } catch { /* storage may be blocked */ }
          });
          return created.table.slug;
        })} />
        <section className="grid gap-4 sm:grid-cols-2">
          <JoinByCode busy={busy} onJoin={code => router.push(tablePath(code))} />
          <div className="flex flex-col gap-2 rounded-lg border border-border bg-bg-surface p-4">
            <h2 className={ui.sectionTitle}>Solo demo</h2>
            <p className={ui.hint}>A private test table: you play every seat. No second player and no camera needed.</p>
            <SheetButton kind="secondary" disabled={busy} data-testid="activity-solo"
              onClick={() => void run(async () => (await createRemoteRoom({ seatCount: 2, solo: true, format: "normal" })).slug)}>Start solo demo</SheetButton>
          </div>
        </section>
      </>}
    <ActivityFooter />
  </main>;
}

/** The lobby of this voice channel, with open seats: sit down or watch. */
function ChannelTable({ table, busy, onSeat, onWatch }: { table: ActivityInstanceTable; busy: boolean; onSeat: () => void; onWatch: () => void }) {
  const open = table.seatCount - table.seatsTaken;
  return <section className="flex flex-col gap-3 rounded-lg border border-border bg-bg-surface p-4" data-testid="activity-channel-table">
    <h2 className={ui.sectionTitle}>Table in this voice channel</h2>
    <p className="flex flex-wrap items-center gap-2 text-sm">
      <span className={ui.chip}><Camera size={13} strokeWidth={1.6} aria-hidden />{remoteFormatName(table.formatId ?? undefined)} · {table.seatCount === 2 ? "1v1" : `${table.seatCount}-way`}</span>
      <span className={ui.chip}><Users size={13} strokeWidth={1.6} aria-hidden />{table.seatsTaken}/{table.seatCount}</span>
      {table.visibility === "private" ? <span className={ui.chip}>Private</span> : null}
    </p>
    <p className={ui.hint}>{open} open seat{open === 1 ? "" : "s"}. Take one to play, or watch the table.</p>
    <div className="flex flex-wrap gap-2">
      <SheetButton kind="primary" loading={busy} disabled={busy} onClick={onSeat} data-testid="activity-take-seat">Take a seat</SheetButton>
      {table.visibility === "public" ? <SheetButton kind="secondary" disabled={busy} onClick={onWatch} data-testid="activity-watch"><Eye size={15} strokeWidth={1.7} aria-hidden />Watch</SheetButton> : null}
    </div>
  </section>;
}

type StartSettings = { seatCount: number; format: string; visibility: RemoteVisibility; matchTime: RemoteMatchMinutes; showSet: boolean; solo: boolean; savedDeckId: number | null };

/** The website's Remote table form (RemoteSetupSection) for a table of this voice channel. */
function StartTable({ remoteFormats, busy, onStart }: { remoteFormats: readonly string[]; busy: boolean; onStart: (settings: StartSettings) => void }) {
  const [seatCount, setSeats] = useState(2);
  const [format, setFormat] = useState(remoteFormats[0] ?? "normal");
  const [visibility, setVisibility] = useState<RemoteVisibility>("public");
  const [matchTime, setMatchTime] = useState<RemoteMatchMinutes>(DEFAULT_REMOTE_MATCH_MINUTES);
  const [showSet, setShowSet] = useState(true);
  const [solo, setSolo] = useState(false);
  const [deck, setDeck] = useState("");
  const decks = useSavedDecks();
  const formats = remoteFormats.map(id => ({ value: id, label: remoteFormatName(id) }));
  return <div className="flex flex-col gap-3">
    <RemoteSetupSection seats={seatCount} onSeats={setSeats} solo={solo} onSolo={setSolo} deck={deck} onDeck={setDeck} showSet={showSet} onShowSet={setShowSet}
      decks={decks} matchTime={matchTime} onMatchTime={setMatchTime}
      formatControls={formats.length > 1 ? <div className={styles.wide}><SheetSegmented label="Format" value={format} choices={formats} onChange={setFormat} full /></div>
        : <div className={styles.wide}><span className={ui.label}>Format</span> <span className={cx(ui.chip, ui.chipAccent)}>{remoteFormatName(format)}</span></div>}
      visibility={<div className={styles.wide}>
        <SheetSegmented label="Visibility" value={solo ? "private" : visibility} choices={VISIBILITY} onChange={setVisibility} disabled={solo} full />
        <p className={cx(ui.hint, styles.below)}>{solo ? "A solo test table is always private." : visibility === "private" ? "Only people with the table code can enter. No spectators." : "Everyone in this voice channel can watch."}</p>
      </div>} />
    <SheetButton kind="primary" size="lg" loading={busy} disabled={busy} data-testid="activity-start-table"
      onClick={() => onStart({ seatCount, format, visibility, matchTime, showSet, solo, savedDeckId: deck ? Number(deck) : null })}>
      {solo ? "Start solo test" : "Start table in this channel"}
    </SheetButton>
  </div>;
}

/** Join a table by its code (the website table slug), from the website or another channel. */
function JoinByCode({ busy, onJoin }: { busy: boolean; onJoin: (code: string) => void }) {
  const [code, setCode] = useState("");
  const valid = /^[A-Za-z0-9_-]{1,100}$/.test(code.trim());
  return <form className="flex flex-col gap-2 rounded-lg border border-border bg-bg-surface p-4" onSubmit={event => { event.preventDefault(); if (valid) onJoin(code.trim()); }}>
    <h2 className={ui.sectionTitle}>Join by code</h2>
    <p className={ui.hint}>The code is the last part of the table link, for example a table made on the website.</p>
    <div className="flex gap-2">
      <input className={cx(ui.input, "min-w-0 flex-1")} value={code} onChange={event => setCode(event.target.value)} placeholder="Table code" aria-label="Table code" data-testid="activity-join-code" />
      <SheetButton type="submit" kind="secondary" disabled={busy || !valid}><KeyRound size={15} strokeWidth={1.7} aria-hidden />Join</SheetButton>
    </div>
  </form>;
}
