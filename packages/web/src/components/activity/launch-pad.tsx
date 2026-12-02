"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { FlaskConical, KeyRound, List, RotateCcw, Swords } from "lucide-react";
import type { ActivityElsewhere } from "@/lib/activity/instance-types";
import { cx, SheetButton } from "@/components/duel/sheet-ui";
import ui from "@/components/duel/sheet-ui.module.css";
import { createRemoteRoom } from "@/components/remote/ui/create";
import { ActivityFooter, useActivitySession } from "./activity-shell";
import { askInstance, wantsToWatch } from "./instance-client";

const tablePath = (slug: string) => `/discord/remote/${encodeURIComponent(slug)}`;

/**
 * Where DuelCam opens (plan §5.2). No choice screen: it goes straight to the table of this voice channel (or DM). The first
 * person makes it with the website's defaults and hosts it; the next ones take an open seat, or watch a full or running table
 * (Take seat when one opens). A person who left their seat in this Activity comes back as a watcher.
 * Only two cases stop here: a running duel at another table ("Return to your table"), and an error (try again, or the
 * small actions: join by code, solo demo, my tables).
 */
export function ActivityLaunchPad() {
  const session = useActivitySession()!;
  const router = useRouter();
  const [elsewhere, setElsewhere] = useState<ActivityElsewhere | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const started = useRef(false);

  const open = useCallback(async (stay = false) => {
    setBusy(true); setError("");
    try {
      const ids = { instanceId: session.instanceId, channelId: session.channelId ?? undefined, guildId: session.guildId ?? undefined };
      const answer = await askInstance(ids, { enter: !wantsToWatch(session.instanceId), ...(stay ? { stay: true } : {}) });
      // A running duel elsewhere comes first, even when this channel has a table (until the person chooses to stay).
      if (answer.elsewhere && !stay) { setElsewhere(answer.elsewhere); setBusy(false); return; }
      // The channel's table, or its finished table while a rematch may still come (result screen and Rematch).
      const slug = answer.table?.slug ?? answer.hold?.slug;
      if (slug) { router.replace(tablePath(slug)); return; }
      setElsewhere(null);
      setError("Could not open the table of this voice channel. Try again in a minute.");
    } catch (e) { setError(e instanceof Error ? e.message : "Something went wrong"); }
    setBusy(false);
  }, [session, router]);
  useEffect(() => { if (started.current) return; started.current = true; void open(); }, [open]);

  const solo = async () => {
    setBusy(true); setError("");
    try { router.push(tablePath((await createRemoteRoom({ seatCount: 2, solo: true, format: "normal" })).slug)); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not start the solo demo."); setBusy(false); }
  };

  return <main className="mx-auto flex min-h-screen w-full max-w-xl flex-col justify-center gap-5 px-4 py-6">
    <p className="text-xs uppercase tracking-widest text-text-secondary">Dueling Domain · DuelCam</p>
    {elsewhere ? <section className="flex flex-col gap-3 rounded-lg border border-border bg-bg-surface p-4" data-testid="activity-elsewhere">
      <h1 className="font-display text-2xl">Your duel is still running</h1>
      <p className={ui.hint}>You have a seat at a running duel at another table. Your seat and the board wait for you.</p>
      <div className="flex flex-wrap gap-2">
        <SheetButton kind="primary" disabled={busy} onClick={() => router.push(tablePath(elsewhere.slug))} data-testid="activity-return"><RotateCcw size={15} strokeWidth={1.7} aria-hidden />Return to your table</SheetButton>
        <SheetButton disabled={busy} onClick={() => void open(true)} data-testid="activity-stay"><Swords size={15} strokeWidth={1.7} aria-hidden />Open this channel&apos;s table</SheetButton>
      </div>
    </section>
      : error ? <section className="flex flex-col gap-3" data-testid="activity-open-error">
        <p className={ui.alert} role="alert">{error}</p>
        <div><SheetButton kind="primary" loading={busy} disabled={busy} onClick={() => void open()} data-testid="activity-retry">Try again</SheetButton></div>
      </section>
      : <p role="status" className="text-sm text-text-secondary">Opening the table of this voice channel…</p>}
    {elsewhere || error ? <SmallActions busy={busy} onJoin={code => router.push(tablePath(code))} onSolo={() => void solo()} onList={() => router.push("/discord/remote")} /> : null}
    <ActivityFooter />
  </main>;
}

/** Join by code, Solo demo, My tables: small and secondary, never in the way. */
function SmallActions({ busy, onJoin, onSolo, onList }: { busy: boolean; onJoin: (code: string) => void; onSolo: () => void; onList: () => void }) {
  const [code, setCode] = useState("");
  const valid = /^[A-Za-z0-9_-]{1,100}$/.test(code.trim());
  return <div className="flex flex-col gap-2 border-t border-border pt-4">
    <form className="flex gap-2" onSubmit={event => { event.preventDefault(); if (valid) onJoin(code.trim()); }}>
      <input className={cx(ui.input, "min-w-0 flex-1")} value={code} onChange={event => setCode(event.target.value)} placeholder="Table code" aria-label="Table code" data-testid="activity-join-code" />
      <SheetButton type="submit" size="sm" disabled={busy || !valid}><KeyRound size={15} strokeWidth={1.7} aria-hidden />Join</SheetButton>
    </form>
    <div className="flex flex-wrap gap-2">
      <SheetButton size="sm" kind="quiet" disabled={busy} onClick={onSolo} data-testid="activity-solo"><FlaskConical size={15} strokeWidth={1.7} aria-hidden />Solo demo</SheetButton>
      <SheetButton size="sm" kind="quiet" onClick={onList} data-testid="activity-my-tables"><List size={15} strokeWidth={1.7} aria-hidden />My tables and history</SheetButton>
    </div>
  </div>;
}
