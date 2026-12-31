"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { RemoteRoom } from "@yugidraft/shared/remote";
import { AlertTriangle, Play } from "lucide-react";
import { cx, SheetButton } from "@/components/duel/sheet-ui";
import { ThemedSelect as SheetSelect } from "@/components/ui/themed-select";
import ui from "@/components/duel/sheet-ui.module.css";
import { ACTIVITY_DISCLAIMER, PRIVACY_URL, TERMS_URL } from "@/components/auth/legal-links";
import { useActivityTableSlot } from "@/lib/activity/table-slot";
import { readDuelcamSetup, useDuelcamSetup } from "@/lib/remote/duelcam-setup";
import { cameraPermissionGranted, markCameraReady } from "./camera-choice";
import { remoteFormatName, useSavedDecks } from "./create";
import { readGuidedQuery } from "./GuidedSetupCoach";
import type { LobbySetup } from "./lobby-checklist";
import { CameraStep } from "./lobby-parts";
import { remoteRetentionNotice } from "./retention-notice";
import type { RoomController } from "./use-remote-room";
import g from "./activity-greenroom.module.css";
import p from "./practice-lobby.module.css";
import { deckSheetPage } from "./deck-sheet";

/**
 * The start of a solo practice table. A player who finished the camera setup before goes straight to the table. A new player
 * sets the camera up once here; the table starts when that setup is done, or when the player presses Start practice.
 * There is no opponent, no Ready, no dice and no rules form.
 */
export function PracticeLobby({ ctl, room, voiceRecognition = false }: { ctl: RoomController; room: RemoteRoom; voiceRecognition?: boolean }) {
  const { operation, busy, error } = ctl;
  const activity = useActivityTableSlot();
  const me = room.seats.find(seat => seat.seat === room.mySeat), user = me?.userId ?? undefined;
  const { setup, complete } = useDuelcamSetup(user);
  /** Finished before this screen opened: no camera step is shown, so the camera opens once, at the table. */
  const [returning] = useState(() => readDuelcamSetup(user).duelcamSetupCompleted);
  /** First-boot guided setup (`?guided=1`) skips the lobby and opens the live 1-seat table with GuidedSetupCoach. */
  const [guided] = useState(() => typeof window !== "undefined" && readGuidedQuery(window.location.search).guided);
  const autoStart = returning || guided;
  const [failed, setFailed] = useState(false);
  const [camera, setCamera] = useState<LobbySetup | null>(null);
  const issues = me?.deck?.validation.issues ?? [];
  const sent = useRef(false);
  const start = useCallback(async () => {
    if (sent.current) return;
    sent.current = true;
    if (!await operation("start")) { sent.current = false; setFailed(true); }
  }, [operation]);
  // One automatic start. After a refusal the player presses Start practice, so a broken table does not send again and again.
  const auto = useRef(false);
  useEffect(() => {
    if (!me || auto.current || issues.length || (!setup.duelcamSetupCompleted && !guided)) return;
    auto.current = true;
    void (async () => {
      // The table turns the camera on by itself when the browser already allows it. The camera step leaves the same mark.
      if (autoStart && setup.camera && await cameraPermissionGranted()) markCameraReady(room.slug, true);
      await start();
    })();
  }, [me, issues.length, setup.duelcamSetupCompleted, setup.camera, autoStart, guided, room.slug, start]);
  const press = () => {
    // Start with a working camera and no zones is the choice to go on without them, so the setup is not asked again.
    if (camera?.camera && !setup.duelcamSetupCompleted) { auto.current = true; complete({ withoutZones: true }); }
    void start();
  };
  const leave = <SheetButton kind="quiet" block disabled={busy} onClick={() => void operation("close")} data-testid="practice-leave">Leave</SheetButton>;
  const alert = error ? <div className={cx(ui.banner, ui.bannerBad)} role="alert"><AlertTriangle size={16} strokeWidth={1.7} aria-hidden /><div className={ui.bannerBody}>{error}</div></div> : null;

  if (autoStart && !failed && !issues.length) return <div className={deckSheetPage} data-testid="practice-starting">
    <div className={p.starting} role="status"><h1 className={p.title}>{guided ? "Guided camera setup" : "Solo practice"}</h1><p className={ui.hint}>{guided ? "Opening live practice table for your setup…" : "Starting with your saved camera setup…"}</p></div>
  </div>;

  const green = !!activity;
  const page = <>
      <header className={green ? g.head : p.head}>
        <h1 className={green ? g.title : p.title}>Solo practice</h1>
        <span className={cx(ui.chip, ui.chipAccent)}>{remoteFormatName(room.format?.id ?? "normal")}</span>
        {activity ? <div className={g.headActions}><activity.Actions variant="sheet" /></div> : null}
      </header>
      {alert}
      <div className={green ? g.grid : p.grid}>
        <section className={green ? g.room : p.camera} aria-label="Field camera"><CameraStep room={room} voiceRecognition={voiceRecognition} onSetup={setCamera} greenroom={green} /></section>
        <aside className={green ? g.panel : p.panel} aria-label="Start practice">
          <div className={p.body}>
            <p className={ui.hint}>Set up your camera once. Practice starts when the camera and your play mat zones are ready. Next time you go straight to the table.</p>
            <PracticeDeck room={room} ctl={ctl} />
            {issues.length ? <ul className={p.issues} role="alert">{issues.map((issue, i) => <li key={i}>{issue.message}</li>)}</ul> : null}
          </div>
          <div className={p.actions}>
            <SheetButton kind="primary" size="lg" block disabled={busy || !me || !!issues.length} onClick={press} data-testid="practice-start">Start practice<Play size={16} strokeWidth={1.7} aria-hidden /></SheetButton>
            <p className={ui.hint}>{issues.length ? "Fix the deck problems, or choose No deck, to start." : camera?.camera ? "You can also start now and set up the zones at the table." : "You can start without a camera and turn it on at the table."}</p>
            {leave}
          </div>
        </aside>
      </div>
      {green ? <footer className={g.footer}>{ACTIVITY_DISCLAIMER}{" "}<a href={PRIVACY_URL}>Privacy</a>{" · "}<a href={TERMS_URL}>Terms</a></footer>
        : <p className={ui.hint}>{remoteRetentionNotice(!!room.recordingEnabled)}</p>}
  </>;
  return green ? <div className={cx(deckSheetPage, g.page)} data-testid="practice-lobby" data-greenroom="">{page}</div>
    : <div className={deckSheetPage} data-testid="practice-lobby"><div className={p.wrap}>{page}</div></div>;
}

function PracticeDeck({ room, ctl }: { room: RemoteRoom; ctl: RoomController }) {
  const saved = useSavedDecks(), deck = room.seats.find(seat => seat.seat === room.mySeat)?.deck, decks = saved.data?.decks ?? [];
  const choices = !deck || deck.savedDeckId === null || decks.some(item => item.id === deck.savedDeckId) ? decks : [...decks, { id: deck.savedDeckId, name: deck.name }];
  return <SheetSelect label="Your deck (optional)" ariaLabel="Your deck" value={deck?.savedDeckId ?? ""} disabled={ctl.busy} testId="practice-deck"
    choices={[{ value: "", label: "No deck" }, ...choices.map(item => ({ value: item.id, label: item.name }))]}
    onChange={value => void ctl.operation("deck", { savedDeckId: value === "" ? null : Number(value), seat: room.mySeat })} />;
}
