"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { mutate } from "swr";
import { FlaskConical, KeyRound, List, Lock, Plus, RotateCcw, Swords } from "lucide-react";
import type { ActivityElsewhere } from "@/lib/activity/instance-types";
import { cx, SheetButton, sheetRoot } from "@/components/duel/sheet-ui";
import ui from "@/components/duel/sheet-ui.module.css";
import { createOwnTable, createPracticeTable } from "@/components/remote/ui/create";
import { readDuelcamSetup } from "@/lib/remote/duelcam-setup";
import { ActivityFooter, useActivitySession } from "./activity-shell";
import { askInstance, wantsToWatch } from "./instance-client";
import a from "./activity.module.css";

const tablePath = (slug: string) => `/discord/remote/${encodeURIComponent(slug)}`;

/**
 * Where DuelCam opens (plan §5.2). No choice screen: it goes straight to the table of this voice channel (or DM). The first
 * person makes it with the website's defaults and hosts it; the next ones take an open seat, or watch a full or running table
 * (Take seat when one opens). A person who left their seat in this Activity comes back as a watcher.
 * Only three cases stop here: a running duel at another table ("Return to your table"), a private channel table this
 * person has no seat at (start their own table), and an error (try again). The small actions (join by code, solo practice,
 * my tables) show with each of them.
 */
export function ActivityLaunchPad() {
  const session = useActivitySession()!;
  const router = useRouter();
  const [elsewhere, setElsewhere] = useState<ActivityElsewhere | null>(null);
  const [error, setError] = useState("");
  const [privateTable, setPrivateTable] = useState(false);
  const [busy, setBusy] = useState(false);
  const started = useRef(false);

  const open = useCallback(async (stay = false) => {
    setBusy(true); setError("");
    try {
      const ids = { instanceId: session.instanceId, channelId: session.channelId ?? undefined, guildId: session.guildId ?? undefined };
      const answer = await askInstance(ids, { enter: !wantsToWatch(session.instanceId), ...(stay ? { stay: true } : {}) });
      // A running duel elsewhere comes first, even when this channel has a table (until the person chooses to stay).
      if (answer.elsewhere && !stay) { setElsewhere(answer.elsewhere); setBusy(false); return; }
      if (answer.privateTable) { setElsewhere(null); setPrivateTable(true); setBusy(false); return; }
      // The channel's table, or its finished table while a rematch may still come (result screen and Rematch).
      const slug = answer.table?.slug ?? answer.hold?.slug;
      // The table page reads the channel's table from the shared check-in cache: give it this answer now, so a table made or
      // joined just now (Open this channel's table, a normal open) gets the voice-channel controls at once, not after the next check-in.
      if (slug) {
        await mutate("activity:presence", answer, { revalidate: false });
        const channelTable = tablePath(slug);
        const bypass = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("skipSetup") === "1";
        if (!bypass && !readDuelcamSetup(session.user.id).duelcamSetupCompleted) {
          const practice = await createPracticeTable();
          router.replace(`${tablePath(practice.slug)}?guided=1&returnTo=${encodeURIComponent(channelTable)}`);
          return;
        }
        router.replace(channelTable);
        return;
      }
      setElsewhere(null);
      setError("Could not open the table of this voice channel. Try again in a minute.");
    } catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); }
    setBusy(false);
  }, [session, router]);
  useEffect(() => { if (started.current) return; started.current = true; void open(); }, [open]);

  const solo = async () => {
    setBusy(true); setError("");
    try { router.push(tablePath((await createPracticeTable()).slug)); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not start solo practice."); setBusy(false); }
  };

  const startOwn = async () => {
    setBusy(true); setError("");
    try { router.push(tablePath((await createOwnTable()).slug)); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not start a new table."); setBusy(false); }
  };

  // sheetRoot: the same tokens as the lobby, so the buttons and the code field look the same as on the table screens.
  return <main className={cx(sheetRoot, a.pad)}>
    <div className={a.padBody}>
    <p className={a.eyebrow}>Dueling Domain · DuelCam</p>
    {elsewhere ? <section className={a.card} data-testid="activity-elsewhere">
      <h1 className={a.padTitle}>Your duel is still running</h1>
      <p className={ui.hint}>You have a seat at a running duel at another table. Your seat and the board wait for you.</p>
      <div className={a.padActions}>
        <SheetButton kind="primary" disabled={busy} onClick={() => router.push(tablePath(elsewhere.slug))} data-testid="activity-return"><RotateCcw size={15} strokeWidth={1.7} aria-hidden />Return to your table</SheetButton>
        <SheetButton disabled={busy} onClick={() => void open(true)} data-testid="activity-stay"><Swords size={15} strokeWidth={1.7} aria-hidden />Open this channel&apos;s table</SheetButton>
      </div>
    </section>
      : privateTable ? <section className={a.card} data-testid="activity-private-table">
        <h1 className={a.padTitle}>This voice channel&apos;s table is private</h1>
        <p className={ui.hint}><Lock size={14} strokeWidth={1.7} aria-hidden className="mr-1.5 inline-block align-[-2px]" />Only its players can enter. Start your own table, or join a table with its code.</p>
        {error ? <p className={ui.alert} role="alert">{error}</p> : null}
        <div className={a.padActions}><SheetButton kind="primary" loading={busy} disabled={busy} onClick={() => void startOwn()} data-testid="activity-start-own"><Plus size={15} strokeWidth={1.7} aria-hidden />Start a new table</SheetButton></div>
      </section>
      : error ? <section className={a.card} data-testid="activity-open-error">
        <p className={ui.alert} role="alert">{error}</p>
        <div className={a.padActions}><SheetButton kind="primary" loading={busy} disabled={busy} onClick={() => void open()} data-testid="activity-retry">Try again</SheetButton></div>
      </section>
      : <p role="status" className={a.padStatus}>Opening the table of this voice channel…</p>}
    {elsewhere || error || privateTable ? <SmallActions busy={busy} onJoin={code => router.push(tablePath(code))} onSolo={() => void solo()} onList={() => router.push("/discord/remote")} /> : null}
    </div>
    <ActivityFooter />
  </main>;
}

/** Join by code, Solo practice, My tables: small and secondary, never in the way. */
function SmallActions({ busy, onJoin, onSolo, onList }: { busy: boolean; onJoin: (code: string) => void; onSolo: () => void; onList: () => void }) {
  const [code, setCode] = useState("");
  const valid = /^[A-Za-z0-9_-]{1,100}$/.test(code.trim());
  return <div className={a.small}>
    <form className={a.join} onSubmit={event => { event.preventDefault(); if (valid) onJoin(code.trim()); }}>
      <input className={cx(ui.input, "min-w-0 flex-1")} value={code} onChange={event => setCode(event.target.value)} placeholder="Table code" aria-label="Table code" data-testid="activity-join-code" />
      <SheetButton type="submit" size="sm" disabled={busy || !valid}><KeyRound size={15} strokeWidth={1.7} aria-hidden />Join</SheetButton>
    </form>
    <div className={a.smallLinks}>
      <SheetButton size="sm" kind="quiet" disabled={busy} onClick={onSolo} data-testid="activity-solo"><FlaskConical size={15} strokeWidth={1.7} aria-hidden />Solo practice</SheetButton>
      <SheetButton size="sm" kind="quiet" onClick={onList} data-testid="activity-my-tables"><List size={15} strokeWidth={1.7} aria-hidden />My tables and history</SheetButton>
    </div>
  </div>;
}
