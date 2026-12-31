"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import useSWR from "swr";
import { Bug, Check, Copy, ExternalLink, Flag, FlaskConical, KeyRound, List, LogOut, Menu, MoreHorizontal, Plus, Radio, UserPlus } from "lucide-react";
import type { RemoteRoom, RemoteVisibility, SeatCount } from "@yugidraft/shared/remote";
import { ActivityTableSlotContext, type ActivityHudClasses, type ActivityLeave, type ActivityTableSlot } from "@/lib/activity/table-slot";
import { isTypingTarget } from "@/lib/typing-target";
import { PRIVACY_URL, TERMS_URL } from "@/components/auth/legal-links";
import { SheetButton, cx } from "@/components/duel/sheet-ui";
import { createOwnTable, createPracticeTable } from "@/components/remote/ui/create";
import { RemoteBugReportDialog } from "@/components/remote/ui/remote-bug-report";
import { collectRemoteDiagnostics } from "@/components/remote/ui/remote-diagnostics";
import { RemoteTableScreen } from "@/components/remote/ui/table";
import s from "@/components/remote/ui/remote-ui.module.css";
import a from "./activity.module.css";
import { useActivitySession, type ActivitySession } from "./activity-shell";
import { changeVoiceTable, setWantsToWatch } from "./instance-client";
import { HEARTBEAT_MS, useActivityPresence } from "./presence";

const tablePath = (slug: string) => `/discord/remote/${encodeURIComponent(slug)}`;
/** Creates a solo practice table (one seat, no opponent) and opens it. Rejects with a plain message. */
async function openPractice(push: (path: string) => void) {
  try { push(tablePath((await createPracticeTable()).slug)); }
  catch (error) { throw new Error(error instanceof Error && error.message ? error.message : "Could not start solo practice."); }
}

/**
 * A table inside DuelCam: the website's RemoteTableScreen, plus what only the Activity has (ActivityTableSlot): Invite through
 * Discord, the More menu, the voice-channel lobby settings (seats, public or private), the presence heartbeat that keeps a
 * seat while DuelCam is open, the "disconnected, waiting" notice of a running duel, and following the channel to its next
 * table (a rematch).
 */
export function ActivityTable({ slug, hybridEnabled }: { slug: string; hybridEnabled: boolean }) {
  const session = useActivitySession()!;
  const router = useRouter();
  // The room as the table screen loaded it (same SWR key, no second fetch).
  const { data: room } = useSWR<RemoteRoom>(`remote:${slug}`, null);
  const ended = room?.status === "ended";
  // Faster on a finished table, so a rematch opens for the watchers too.
  const presence = useActivityPresence(ended ? 4000 : HEARTBEAT_MS);
  const channelTable = presence.data?.table ?? null;
  const voiceTable = channelTable?.slug === slug;
  // A check-in answer from before this table existed (another page, the launch pad's choice screen): ask once more for this table.
  const asked = useRef("");
  const staleAnswer = !!presence.data && !voiceTable && !ended && presence.data.hold?.slug !== slug;
  useEffect(() => { if (staleAnswer && asked.current !== slug) { asked.current = slug; void presence.mutate(); } }, [staleAnswer, slug, presence]);
  // Follow the channel only into this table's own rematch. Any other new table of the channel is offered, never forced, so
  // nobody loses the result screen.
  const rematchSlug = room?.rematch?.slug;
  // A lobby that one player returned to is not forced on the other players: their end screen has Join lobby.
  const joinsByChoice = !!room?.rematch?.lobby && room.mySeat >= 0;
  useEffect(() => { if (ended && rematchSlug && !joinsByChoice && channelTable?.slug === rematchSlug) router.replace(tablePath(rematchSlug)); }, [ended, rematchSlug, joinsByChoice, channelTable, router]);
  const offer = !ended || (rematchSlug && channelTable?.slug === rematchSlug) ? null
    : channelTable && channelTable.slug !== slug ? { label: "Go to this channel's new table", path: tablePath(channelTable.slug) }
    : !channelTable && presence.data && !presence.data.privateTable && presence.data.hold?.slug !== slug && !room?.solo ? { label: "New table in this channel", path: "/discord" } : null;
  const away = room?.status === "active" && voiceTable ? presence.data?.away ?? [] : [];

  const refresh = presence.mutate;
  const getDiagnostics = useCallback(() => collectRemoteDiagnostics({ room: room ?? null, isActivity: true }), [room]);
  const slot = useMemo<ActivityTableSlot>(() => ({
    voiceTable,
    Actions: ({ variant, leave, hud }) => <ActivityActions variant={variant} hud={hud} slug={slug} voiceTable={voiceTable} session={session} leave={leave} getDiagnostics={getDiagnostics} />,
    openInvite: () => session.openInvite(),
    setSeatCount: async (seatCount: SeatCount) => { await changeVoiceTable(slug, { seatCount }); },
    setVisibility: async (visibility: RemoteVisibility) => { await changeVoiceTable(slug, { visibility }); },
    rememberWatching: (on: boolean) => { setWantsToWatch(session.instanceId, on); void refresh(); },
    startSoloDemo: () => openPractice(path => router.push(path)),
  }), [voiceTable, slug, session, refresh, router, getDiagnostics]);

  return <ActivityTableSlotContext.Provider value={slot}>
    <RemoteTableScreen slug={slug} hybridEnabled={hybridEnabled} />
    {away.length ? <p className={a.away} role="status" data-testid="activity-away">{away.join(", ")} disconnected · waiting</p> : null}
    {offer ? <p className={a.away} data-testid="activity-channel-offer"><SheetButton size="sm" onClick={() => router.push(offer.path)}>{offer.label}</SheetButton></p> : null}
  </ActivityTableSlotContext.Provider>;
}

/**
 * Invite (Discord's dialog, I) and More (M): the website link for people outside Discord, join by code, solo practice, lists.
 * A table opened straight from the voice channel has no footer: the More menu carries the Privacy and Terms links.
 * During a duel it also carries Surrender and Quit match (`leave`), which open the table's own confirm dialog.
 * `duel` (a running duel or solo practice): a short menu. The table code with Copy, Open on Dueling Domain, Surrender and Quit
 * match, then Privacy, Terms and the fan-made note. No join by code, no new practice table, no lists: those are for the lobby.
 */
export function ActivityActions({ variant, slug, voiceTable, session, leave, getDiagnostics, hud }: { hud?: ActivityHudClasses; variant: "sheet" | "bar" | "duel"; slug: string; voiceTable: boolean; session: ActivitySession; leave?: ActivityLeave; getDiagnostics?: () => unknown }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [bugOpen, setBugOpen] = useState(false);
  const [copied, setCopied] = useState<"" | "done" | "manual">("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const link = new URL(`/duels/remote/${slug}`, session.publicOrigin).href;
  const invite = useCallback(() => { void session.openInvite().then(ok => { if (!ok) setProblem(`Discord did not open the invite. Use the website link in ${hud ? "Menu" : "More"}.`); }); }, [session, hud]);

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.ctrlKey || event.metaKey || event.altKey || isTypingTarget(event.target)) return;
      if (event.key === "Escape" && open) { setOpen(false); return; }
      if (document.querySelector('[role="alertdialog"],[role="dialog"][aria-modal="true"]')) return;
      if (event.key === "i" || event.key === "I") { event.preventDefault(); invite(); }
      else if (event.key === "m" || event.key === "M") { event.preventDefault(); setOpen(value => !value); }
    };
    const outside = (event: PointerEvent) => { if (open && box.current && !box.current.contains(event.target as Node)) setOpen(false); };
    window.addEventListener("keydown", key); window.addEventListener("pointerdown", outside);
    return () => { window.removeEventListener("keydown", key); window.removeEventListener("pointerdown", outside); };
  }, [open, invite]);

  const go = (path: string) => { setOpen(false); router.push(path); };
  const solo = async () => {
    setBusy(true); setProblem("");
    try { await openPractice(go); }
    catch (error) { setProblem(error instanceof Error ? error.message : "Could not start solo practice."); }
    finally { setBusy(false); }
  };
  const copy = async () => { try { await navigator.clipboard.writeText(link); setCopied("done"); } catch { setCopied("manual"); } };
  const newTable = async () => {
    setBusy(true); setProblem("");
    try { go(tablePath((await createOwnTable()).slug)); }
    catch (error) { setProblem(error instanceof Error && error.message ? error.message : "Could not start a new table."); }
    finally { setBusy(false); }
  };
  const validCode = /^[A-Za-z0-9_-]{1,100}$/.test(code.trim());

  const inviteLabel = <><UserPlus size={15} strokeWidth={1.7} aria-hidden /><span className={a.label}>Invite</span><kbd className={a.kbd}>I</kbd></>;
  const moreLabel = <><MoreHorizontal size={15} strokeWidth={1.7} aria-hidden /><span className={a.label}>More</span><kbd className={a.kbd}>M</kbd></>;
  // In the Command Deck top bar these look like History and Settings. "Menu" there, so it is not the dock's duel actions.
  const menuName = hud ? "Menu" : "More";
  const duel = variant === "duel";
  const leaveRows = leave?.onSurrender || leave?.onQuit ? <><div className={a.sep} />
    {leave.onSurrender ? <button type="button" role="menuitem" className={cx(a.item, a.danger)} data-testid="surrender-button"
      onClick={event => { const opener = moreButton.current ?? event.currentTarget; setOpen(false); leave.onSurrender?.(opener); }}><Flag size={15} aria-hidden />{leave.practice ? "End practice" : "Surrender"}</button> : null}
    {leave.onQuit ? <button type="button" role="menuitem" className={cx(a.item, a.danger)} aria-label="Quit match" data-testid="quit-button"
      onClick={event => { const opener = moreButton.current ?? event.currentTarget; setOpen(false); leave.onQuit?.(opener); }}><LogOut size={15} aria-hidden />Quit match</button> : null}</> : null;
  const legalRows = <><div className={a.sep} />
    <div className={a.legal}>
      <button type="button" role="menuitem" className={a.legalItem} onClick={() => { setOpen(false); session.openExternal(PRIVACY_URL); }} data-testid="activity-privacy">Privacy</button>
      <span aria-hidden>·</span>
      <button type="button" role="menuitem" className={a.legalItem} onClick={() => { setOpen(false); session.openExternal(TERMS_URL); }} data-testid="activity-terms">Terms</button>
    </div>
    <p className={a.note} data-testid="activity-menu-disclaimer">Unofficial fan-made companion. Not affiliated with Konami, Discord, or YGOPRODeck.</p></>;
  return <div className={hud ? hud.row : cx(a.row, variant !== "sheet" && a.bar)} ref={box}>
    {hud
      ? <><button type="button" className={hud.button} onClick={invite} title="Invite people from Discord (I)" aria-label="Invite" aria-keyshortcuts="i" data-testid="activity-invite"><UserPlus size={14} strokeWidth={1.8} aria-hidden /><span className={hud.label}>Invite</span><kbd>I</kbd></button>
        <button type="button" ref={moreButton} className={hud.button} aria-label="Menu" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)} title="Menu: table code, website, report a bug (M)" aria-keyshortcuts="m" data-testid="activity-more"><Menu size={14} strokeWidth={1.8} aria-hidden /><span className={hud.label}>Menu</span><kbd>M</kbd></button></>
      : variant !== "sheet"
      ? <><button type="button" className={s.tb} onClick={invite} title="Invite people from Discord (I)" aria-keyshortcuts="i" data-testid="activity-invite">{inviteLabel}</button>
        <button type="button" ref={moreButton} className={cx(s.tb, a.barBtn)} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)} title="More (M)" aria-keyshortcuts="m" data-testid="activity-more">{moreLabel}</button></>
      : <><SheetButton size="sm" onClick={invite} title="Invite people from Discord (I)" aria-keyshortcuts="i" data-testid="activity-invite">{inviteLabel}</SheetButton>
        <SheetButton size="sm" className={a.barBtn} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)} title="More (M)" aria-keyshortcuts="m" data-testid="activity-more">{moreLabel}</SheetButton></>}
    {open && duel ? <div className={cx(a.menu, a.duelMenu)} role="menu" aria-label={menuName} data-testid="activity-menu" data-variant="duel">
      <div className={a.codeCard} data-testid="activity-table-code">
        <span className={a.codeLabel}>Table code</span>
        <b className={a.codeValue}>{slug}</b>
        <button type="button" role="menuitem" className={a.copyPill} data-copied={copied === "done" || undefined} onClick={() => void copy()} aria-label={copied === "done" ? "Website link copied" : "Copy website link"} data-testid="activity-copy-code">
          {copied === "done" ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}{copied === "done" ? "Copied" : "Copy"}</button>
      </div>
      {copied === "manual" ? <p className={cx(a.note, a.link)}>Copy this link: {link}</p> : null}
      <button type="button" role="menuitem" className={a.item} onClick={() => { setOpen(false); session.openExternal(link); }} data-testid="activity-open-site"><ExternalLink size={15} aria-hidden />Open on Dueling Domain</button>
      <button type="button" role="menuitem" className={a.item} onClick={() => { setOpen(false); setBugOpen(true); }} data-testid="activity-report-bug"><Bug size={15} aria-hidden />Report bug</button>
      {leaveRows}
      {legalRows}
    </div> : null}
    {open && !duel ? <div className={a.menu} role="menu" aria-label={menuName} data-testid="activity-menu">
      <button type="button" role="menuitem" className={a.item} onClick={() => void copy()}>{copied === "done" ? <Check size={15} aria-hidden /> : <Copy size={15} aria-hidden />}{copied === "done" ? "Website link copied" : "Copy website link"}</button>
      {copied === "manual" ? <p className={cx(a.note, a.link)}>Copy this link: {link}</p> : null}
      <button type="button" role="menuitem" className={a.item} onClick={() => { setOpen(false); session.openExternal(link); }}><ExternalLink size={15} aria-hidden />Open in browser</button>
      <p className={a.note}>For friends outside Discord. Table code <b className={a.codeText}>{slug}</b>.</p>
      <div className={a.sep} />
      <form className={a.code} onSubmit={event => { event.preventDefault(); if (validCode) go(tablePath(code.trim())); }}>
        <input value={code} onChange={event => setCode(event.target.value)} placeholder="Table code" aria-label="Table code" data-testid="activity-join-code" />
        <SheetButton type="submit" size="sm" disabled={!validCode}><KeyRound size={14} strokeWidth={1.7} aria-hidden />Join</SheetButton>
      </form>
      <button type="button" role="menuitem" className={a.item} disabled={busy} onClick={() => void newTable()} data-testid="activity-more-new-table"><Plus size={15} aria-hidden />New table</button>
      <button type="button" role="menuitem" className={a.item} disabled={busy} onClick={() => void solo()} data-testid="activity-solo"><FlaskConical size={15} aria-hidden />Solo practice</button>
      {voiceTable ? null : <button type="button" role="menuitem" className={a.item} onClick={() => go("/discord")}><Radio size={15} aria-hidden />This voice channel&apos;s table</button>}
      <button type="button" role="menuitem" className={a.item} onClick={() => go("/discord/remote")}><List size={15} aria-hidden />My tables and history</button>
      <button type="button" role="menuitem" className={a.item} onClick={() => { setOpen(false); setBugOpen(true); }} data-testid="activity-report-bug"><Bug size={15} aria-hidden />Report bug</button>
      {leaveRows}
      {legalRows}
    </div> : null}
    {problem ? <p className={a.note} role="alert">{problem}</p> : null}
    {bugOpen ? <RemoteBugReportDialog slug={slug} getDiagnostics={getDiagnostics ?? (() => collectRemoteDiagnostics({ room: null, isActivity: true }))} onClose={() => setBugOpen(false)} /> : null}
  </div>;
}
