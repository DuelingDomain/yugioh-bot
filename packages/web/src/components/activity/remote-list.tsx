"use client";

import { useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import useSWRInfinite from "swr/infinite";
import { Plus } from "lucide-react";
import type { RemoteHistoryPage } from "@yugidraft/shared/remote";
import { SheetButton } from "@/components/duel/sheet-ui";
import ui from "@/components/duel/sheet-ui.module.css";
import styles from "@/components/duel/lobby.module.css";
import { RemoteHistoryRow, RemoteLiveRow, useRemoteLive } from "@/components/remote/ui/history-rows";
import { remoteApi } from "@/components/remote/ui/api";
import { createOwnTable } from "@/components/remote/ui/create";
import { ActivityFooter } from "./activity-shell";

/**
 * The Remote part of the website's Duels page, inside the Activity: my live tables and the open public ones (same rows
 * and polling as the website), then my finished tables with Replay. The rows link to /discord routes (runtime mapping).
 */
export function ActivityRemoteList() {
  const router = useRouter();
  const notice = useSearchParams().get("notice");
  const live = useRemoteLive(true);
  const history = useSWRInfinite<RemoteHistoryPage>(
    (index, previous: RemoteHistoryPage | null) => index === 0 ? "?scope=history" : previous?.nextCursor ? `?scope=history&cursor=${encodeURIComponent(previous.nextCursor)}` : null,
    path => remoteApi<RemoteHistoryPage>(path));
  const items = history.data?.flatMap(page => page.items) ?? [];
  const more = !!history.data?.[history.data.length - 1]?.nextCursor;
  const [loadingMore, setLoadingMore] = useState(false);

  // Not /discord: that route goes back to the voice channel's table.
  const [creating, setCreating] = useState(false);
  const [problem, setProblem] = useState("");
  const newTable = async () => {
    setCreating(true); setProblem("");
    try { router.push(`/discord/remote/${encodeURIComponent((await createOwnTable()).slug)}`); }
    catch (error) { setProblem(error instanceof Error && error.message ? error.message : "Could not start a new table."); setCreating(false); }
  };

  return <main className="mx-auto flex min-h-screen w-full max-w-3xl flex-col gap-6 px-4 py-6">
    <header className="flex flex-wrap items-end justify-between gap-3">
      <div className="flex flex-col gap-1">
        <p className="text-xs uppercase tracking-widest text-text-secondary">Dueling Domain · DuelCam</p>
        <h1 className="font-display text-2xl">My tables</h1>
      </div>
      <SheetButton size="sm" kind="primary" loading={creating} disabled={creating} onClick={() => void newTable()} data-testid="activity-new-table"><Plus size={15} strokeWidth={1.7} aria-hidden />New table</SheetButton>
    </header>
    {problem ? <p className={ui.alert} role="alert">{problem}</p> : null}
    {notice === "closed" ? <p className={ui.hint} role="status">The host closed that table.</p> : null}
    <section className="flex flex-col gap-2" aria-labelledby="activity-live">
      <h2 id="activity-live" className={ui.sectionTitle}>Live tables</h2>
      {live.tables.length ? <ul className={styles.list}>{live.tables.map(table => <RemoteLiveRow key={table.slug} table={table} yours={live.own.has(table.slug)} />)}</ul>
        : <p className={ui.hint}>{live.ready ? "No live tables. Start one from New table." : "Loading…"}</p>}
    </section>
    <section className="flex flex-col gap-2" aria-labelledby="activity-history">
      <h2 id="activity-history" className={ui.sectionTitle}>Match history</h2>
      {history.error ? <p className={ui.alert} role="alert">{history.error instanceof Error ? history.error.message : "Could not load the history"}</p> : null}
      {items.length ? <ul className={styles.list}>{items.map(duel => <RemoteHistoryRow key={duel.slug} duel={duel} />)}</ul>
        : <p className={ui.hint}>{history.data ? "No finished tables yet." : "Loading…"}</p>}
      {more ? <SheetButton size="sm" kind="quiet" loading={loadingMore} disabled={loadingMore}
        onClick={() => { setLoadingMore(true); void history.setSize(history.size + 1).finally(() => setLoadingMore(false)); }}>Show more</SheetButton> : null}
    </section>
    <ActivityFooter />
  </main>;
}
