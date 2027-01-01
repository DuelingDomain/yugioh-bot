"use client";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AlertTriangle, ShieldCheck } from "lucide-react";
import { PhoneCamera, initialPhoneState, desktopPair, clearDesktopPair } from "@/lib/remote/phone-capture";
import { applyCameraTheme } from "@/lib/remote/duelcam-theme";
import { claimDevice, followPair, forgetDevice, previewLink, readCameraId, readDevice, rememberDevice, saveCameraId, startDevice, stopPair, type Claim, type LinkPreview, type StoredDevice } from "@/lib/remote/camera-device-client";
import { holdWebLock, workerInterval } from "@/lib/remote/keep-alive";
import { ThemedSelect } from "@/components/ui/themed-select";
import { duelFontClasses } from "@/components/duel/fonts";
import { useCompanionReport } from "../ui/setup-help/companion-report";
import type { CamState } from "@/lib/remote/setup-help";
import s from "./desktop-camera.module.css";

/** What the page shows. The first five follow the camera; the rest are page modes. */
export type DesktopStage = "connecting" | "connected" | "busy" | "denied" | "none" | "expired" | "waiting" | "stopped" | "elsewhere" | "confirm" | "linkerror";
type Mode = "camera" | "waiting" | "expired" | "stopped" | "elsewhere" | "confirm" | "linkerror";
const CAMERA_LOCK = "dd-desktop-camera";
const noop = () => () => undefined;

const TEXT: Record<DesktopStage, { title: string; body: string }> = {
  connecting: { title: "Connecting your camera…", body: "Allow the camera if your browser asks. This takes a few seconds." },
  connected: { title: "Connected — go back to Discord", body: "Your camera is live at your DuelCam seat. Switch back to Discord to play." },
  busy: { title: "Your camera is in use by another app — turn off your Discord camera", body: "Windows lets one app use a webcam at a time. Close the other app or turn off its camera, then press Try again." },
  denied: { title: "The browser blocked the camera", body: "Click the camera icon in the address bar and allow the camera. Then press Try again." },
  none: { title: "No camera found", body: "Connect a webcam, then press Try again." },
  expired: { title: "This camera link has expired", body: "Go back to DuelCam in Discord and press Use webcam again. Each link works one time, for 2 minutes." },
  waiting: { title: "Waiting for your next table", body: "This PC is remembered. When you take a seat in DuelCam, the camera starts here by itself." },
  stopped: { title: "Camera stopped", body: "DuelCam does not show your camera now. To show it again, press Use webcam in DuelCam." },
  linkerror: { title: "Could not read the link", body: "Check your connection and try again. The link stays valid for 2 minutes." },
  confirm: { title: "Start your camera?", body: "Your webcam goes to this seat only. Check the name and the table code." },
  elsewhere: { title: "The camera opened in another window", body: "You can close this window." },
};

/** True when the key press is for a form field, not a hotkey. */
const typing = (target: EventTarget | null) => target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || !!target.closest("[role=listbox]"));

/**
 * The DuelCam webcam companion: a browser tab on the player's computer that the Discord Activity opens with a one-use
 * link (`/cam#pair=…&mode=desktop`). After one Start camera click (none when this browser remembers the same player) it
 * starts the webcam and publishes it for the player's seat (the phone camera pipeline, with desktop words). With "Remember this PC" it waits for the player's next seated
 * DuelCam table and starts the camera there with no click. A live camera moves with the player to another table, remembered or
 * not, and the webcam keeps running while it moves.
 */
export function DesktopCameraPage({ slug }: { slug: string }) {
  // A cached document keeps its React tree. Remount the session so every poll, report and Start uses a fresh controller.
  const [visit, setVisit] = useState({ id: 0, slug, pair: "" });
  const restore = useCallback((slug: string, pair: string) => setVisit(old => ({ id: old.id + 1, slug, pair })), []);
  return <DesktopCameraSession key={visit.id} firstSlug={visit.slug} pendingPair={visit.pair} restore={restore} />;
}

function DesktopCameraSession({ firstSlug, pendingPair, restore }: { firstSlug: string; pendingPair: string; restore(slug: string, pair: string): void }) {
  const [slug, setSlug] = useState(firstSlug);
  // The table the camera is on now, set before React renders it.
  const slugRef = useRef(firstSlug);
  const linkRef = useRef(pendingPair);
  // The fragment is stripped before preview. Keep the unused link in this tab through a reload, only until Start.
  const previewKey = `dd-cam-preview:${firstSlug}`;
  const keepLink = useCallback((pair: string) => {
    linkRef.current = pair;
    try { if (pair) sessionStorage.setItem(previewKey, pair); else sessionStorage.removeItem(previewKey); } catch { /* memory only */ }
  }, [previewKey]);
  const [camera, setCamera] = useState<PhoneCamera | null>(null);
  const page = useRef<AbortSignal | null>(null);
  const cameraRef = useRef<PhoneCamera | null>(null);
  const [mode, setMode] = useState<Mode>("camera");
  const [device, setDevice] = useState<StoredDevice | null>(null);
  const [note, setNote] = useState("");
  const [working, setWorking] = useState(false);
  const [remembering, setRemembering] = useState(false);
  // A camera link waits for one click unless this browser remembers the same player: whose seat, which table.
  const [confirm, setConfirm] = useState<{ preview: LinkPreview | null; token: string } | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  // "Remember this PC" ticked before Start camera: kept until the camera is connected, never used before that.
  const [wantRemember, setWantRemember] = useState(false);
  const rememberAfter = useRef(false);
  const stopping = useRef(false);
  // The table whose earlier camera is not confirmed off. A later answer for that table without the mark clears it.
  const [earlier, setEarlier] = useState("");
  const noteEarlier = useCallback((claim: Claim) => {
    if (claim.state !== "connected" && claim.state !== "pair") return;
    setEarlier(old => claim.earlierCamera ? claim.slug : old === claim.slug ? "" : old);
  }, []);
  const state = useSyncExternalStore(camera?.subscribe ?? noop, camera?.getSnapshot ?? (() => initialPhoneState), () => initialPhoneState);
  const paired = state.connection === "connected" || state.connection === "reconnecting" || state.connection === "Reconnecting…";

  const showTable = useCallback((next: string) => {
    slugRef.current = next; setSlug(next); setNote("");
    try { sessionStorage.setItem(`dd-cam-mode:${next}`, "desktop"); } catch { /* the reload asks again */ }
    if (location.pathname !== `/duels/remote/${next}/cam`) history.replaceState(null, "", `/duels/remote/${next}/cam`);
  }, []);
  const open = useCallback((next: string, pair?: string) => {
    if (!page.current || page.current.aborted || stopping.current) return;
    keepLink("");
    cameraRef.current?.dispose();
    const cam = new PhoneCamera(next, { desktop: true, deviceId: readCameraId() });
    cameraRef.current = cam; setCamera(cam); setMode("camera"); showTable(next);
    void cam.connect(pair);
  }, [showTable, keepLink]);
  // Moves the live camera without a webcam restart. A move that did not happen leaves the camera; the next poll tries again.
  const hop = useCallback(async (next: string, pair: string) => {
    const cam = cameraRef.current;
    if (!cam) return;
    try { await cam.switchTable(next, pair, () => showTable(next)); }
    catch { if (cameraRef.current === cam) open(next, pair); }
  }, [open, showTable]);
  // The camera link waiting for its Start click (kept for Try again when the preview could not be read).
  useEffect(() => {
    const signal = page.current;
    if (mode !== "confirm" || !signal || signal.aborted) return;
    const release = applyCameraTheme(confirm?.preview?.duelcamThemes);
    if (!release) return;
    signal.addEventListener("abort", release, { once: true });
    return () => { signal.removeEventListener("abort", release); if (!signal.aborted) release(); };
  }, [mode, confirm]);
  const previewRequest = useRef(0);
  const readLink = useCallback((pair: string) => {
    const signal = page.current;
    if (!signal || signal.aborted) return;
    const request = ++previewRequest.current;
    void previewLink(firstSlug, pair, signal).then(preview => {
      if (signal.aborted || request !== previewRequest.current) return;
      if (preview.trusted) open(firstSlug, pair); else { setConfirm({ preview, token: pair }); setMode("confirm"); }
    }, error => {
      if (signal.aborted || request !== previewRequest.current) return;
      const status = (error as { status?: number }).status;
      if (status === 401 || status === 404) { keepLink(""); setMode(readDevice() ? "waiting" : "expired"); }
      else setMode("linkerror");
    });
  }, [firstSlug, open, keepLink]);
  const close = useCallback(() => { rememberAfter.current = false; cameraRef.current?.dispose(); cameraRef.current = null; setCamera(null); }, []);

  // Start once. The token is in the fragment, so it never reached a server log; it leaves the address bar at once.
  // The timer makes React's development double mount start only one session (a pair link works one time).
  useEffect(() => {
    const controller = new AbortController();
    page.current = controller.signal;
    document.title = "Camera · DuelCam";
    const stored = readDevice(); setDevice(stored);
    const start = () => {
      let pair = new URLSearchParams(location.hash.slice(1)).get("pair") ?? linkRef.current;
      if (location.hash) history.replaceState(null, "", location.pathname);
      const resume = desktopPair(firstSlug);
      let stopped = false;
      try {
        sessionStorage.setItem(`dd-cam-mode:${firstSlug}`, "desktop");
        // A new link is a new request from DuelCam; without one, a Stop on this tab holds (also after a reload).
        if (pair) sessionStorage.removeItem(`dd-cam-stopped:${firstSlug}`);
        stopped = sessionStorage.getItem(`dd-cam-stopped:${firstSlug}`) === "1";
        if (!stopped && !pair) pair = sessionStorage.getItem(previewKey) ?? "";
      } catch { /* none */ }
      if (pair) { keepLink(pair); readLink(pair); }
      else if (stopped) setMode("stopped");
      else if (resume?.replaced) { showTable(resume.slug); setMode("elsewhere"); }
      else if (resume) open(resume.slug);
      else setMode(stored ? "waiting" : "expired");
    };
    // Only a page the person sees starts: a prerendered or background tab would use up the one-time link.
    const shown = () => !document.hidden && document.visibilityState === "visible" && !(document as Document & { prerendering?: boolean }).prerendering;
    const onShow = () => { if (shown()) { detach(); start(); } };
    const detach = () => { document.removeEventListener("visibilitychange", onShow); document.removeEventListener("prerenderingchange", onShow); };
    const timer = setTimeout(() => { if (shown()) start(); else { document.addEventListener("visibilitychange", onShow); document.addEventListener("prerenderingchange", onShow); } }, 0);
    const leave = () => {
      controller.abort();
      clearTimeout(timer); detach();
      slugRef.current = cameraRef.current?.activePair?.slug ?? slugRef.current;
      cameraRef.current?.dispose(); cameraRef.current = null;
    };
    // A covered or minimized page keeps its camera: the person duels in Discord in front of it. Only leaving the page ends it.
    const show = (event: PageTransitionEvent) => { if (event.persisted) restore(slugRef.current, linkRef.current); };
    window.addEventListener("pagehide", leave);
    window.addEventListener("pageshow", show);
    return () => {
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("pageshow", show);
      leave();
    };
  }, [firstSlug, open, readLink, restore, keepLink, previewKey, showTable]);

  const modeRef = useRef(mode); modeRef.current = mode;
  useEffect(() => { const el = video.current; if (!el) return; el.srcObject = state.stream; if (state.stream) void el.play().catch(() => undefined); return () => { el.srcObject = null; }; }, [state.stream]);
  useEffect(() => { if (state.deviceId) saveCameraId(state.deviceId); }, [state.deviceId]);

  // The server refused the pair (used elsewhere, revoked, table over): a remembered PC waits for the next table, else the
  // link is spent. Other errors (network, server) keep the session: PhoneCamera retries, and Try again shows.
  const ended = mode === "camera" && state.expired && !!camera;
  useEffect(() => {
    if (!ended) return;
    close();
    if (state.replaced) { setMode("elsewhere"); return; }
    if (device) { setMode("waiting"); setNote("The last table ended. The camera is off."); } else setMode("expired");
  }, [ended, state.replaced, device, close]);

  // Remembered PC: ask for the seated table while this page is active.
  useEffect(() => {
    const signal = page.current;
    if ((mode !== "waiting" && mode !== "elsewhere") || !device || !signal) return;
    let over = false, asking = false;
    const ask = () => {
      if (over || signal.aborted || asking) return; asking = true;
      // A live relay may be rejoining LiveKit and temporarily absent from the server's room list.
      void (async () => {
        const locks = await navigator.locks?.query?.().catch(() => undefined);
        if (over || signal.aborted || locks?.held?.some(lock => lock.name === CAMERA_LOCK)) return;
        const claim = await claimDevice(device, undefined, signal);
        if (over || signal.aborted || modeRef.current !== mode) return;
        noteEarlier(claim);
        if (claim.state === "pair") open(claim.slug, claim.token);
        else if (claim.state === "busy") setNote("Your seat uses no webcam now (phone, No camera, or the camera was stopped in DuelCam).");
        else if (claim.state === "connected") setNote("Your camera runs in another window.");
      })().catch(error => {
        if (over || signal.aborted) return;
        if ((error as { status?: number }).status === 401) { setDevice(null); setMode("expired"); setNote("This PC is not remembered any more."); }
      }).finally(() => { asking = false; });
    };
    ask();
    const stop = workerInterval(ask, 3000);
    return () => { over = true; stop(); };
  }, [mode, device, open, noteEarlier]);

  // Keep-alive while the camera is live: a Web Lock stops tab freezing; a worker tick restarts a camera that stopped.
  useEffect(() => camera ? holdWebLock(CAMERA_LOCK) : undefined, [camera]);
  const live = mode === "camera" && paired && !!state.stream;
  const streamRef = useRef(state.stream); streamRef.current = state.stream;
  useEffect(() => {
    if (!live) return;
    const stop = workerInterval(() => {
      const track = streamRef.current?.getVideoTracks()[0];
      if (track?.readyState === "ended") void cameraRef.current?.setCamera(cameraRef.current.getSnapshot().deviceId);
    }, 5000);
    return stop;
  }, [live]);

  const asking = useRef(false);
  // A live camera follows the player to another table (a solo demo, the next voice table). A remembered PC asks with its
  // credential; otherwise the live camera's own device token asks, and nothing is stored.
  useEffect(() => {
    const signal = page.current;
    if (!live || !signal) return;
    let over = false;
    const ask = () => {
      if (over || signal.aborted || asking.current || stopping.current) return;
      const token = cameraRef.current?.activePair?.token;
      if (!token) return;
      asking.current = true;
      // `asking` holds until the move ends: a poll with the old token during a move would replace the new link.
      void (device ? claimDevice(device, token, signal) : followPair(token, signal)).then(claim => {
        if (over || signal.aborted || stopping.current) return;
        noteEarlier(claim);
        if (claim.state !== "pair" || claim.slug === slug) return;
        return hop(claim.slug, claim.token);
      }).catch(error => {
        if (over || signal.aborted) return;
        if (device && (error as { status?: number }).status === 401) { setDevice(null); setNote("This PC is not remembered any more."); }
      }).finally(() => { asking.current = false; });
    };
    const stop = workerInterval(ask, 1500);
    return () => { over = true; stop(); };
  }, [live, device, slug, hop, noteEarlier]);

  const problem = mode === "camera" && (state.problem === "busy" || state.problem === "denied" || state.problem === "none") ? state.problem : null;
  // An error that is neither a camera problem nor a refused link: show it with Try again.
  const failed = mode === "camera" && !problem && !state.expired && !!state.error && !state.busy && !live;
  const stage: DesktopStage = mode !== "camera" ? mode : problem ?? (live ? "connected" : "connecting");

  // Setup status for the table: what this page sees, as one closed-list value. A live picture over a weak link reads "slow".
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!live) { setSlow(false); return; }
    return workerInterval(() => setSlow(!!cameraRef.current?.slow), 4000);
  }, [live]);
  const tableCam: CamState | null = mode === "confirm" ? "page-open" : mode === "linkerror" ? "link-error" : mode !== "camera" ? null
    : state.problem === "denied" ? "blocked" : state.problem === "busy" ? "in-use" : state.problem === "none" ? "no-camera"
    : live ? (slow ? "slow" : "sending") : state.asking ? "permission" : failed ? "no-connection" : "connecting";
  const tableToken = () => {
    // An unused camera link proves the seat before Start; after that only the device token does (the link is used up).
    if (confirm) return confirm.token;
    if (mode === "linkerror") return linkRef.current;
    return desktopPair(slugRef.current)?.token ?? "";
  };
  useCompanionReport(slug, tableCam, tableToken);

  const retry = useCallback(() => {
    if (paired) void cameraRef.current?.setCamera(cameraRef.current.getSnapshot().deviceId);
    else open(slug);
  }, [paired, open, slug]);
  // Stop holds: the server drops the pair and stores "off" for the seat, and this tab remembers it over a reload.
  const stopCamera = useCallback(async () => {
    if (stopping.current || !cameraRef.current) return;
    stopping.current = true; setWorking(true); setNote("");
    const active = cameraRef.current.activePair;
    const slug = active?.slug ?? slugRef.current;
    close(); setMode("stopped");
    if (slug !== slugRef.current) showTable(slug);
    let token = active?.token;
    try {
      sessionStorage.setItem(`dd-cam-stopped:${slug}`, "1");
      token ??= desktopPair(slug)?.token;
      clearDesktopPair(slug);
    } catch { /* The live camera also holds the token. */ }
    try {
      if (!token) throw new Error("Missing camera token");
      await stopPair(token);
      // A confirmed Stop covers every camera of this seat, and no later poll would clear the warning.
      setEarlier(old => old === slug ? "" : old);
    } catch {
      setNote("Camera stopped on this PC. Could not confirm Stop with DuelCam. Choose No camera in DuelCam to keep the seat off.");
    } finally { stopping.current = false; setWorking(false); }
  }, [close, showTable]);
  // Start again: only a remembered PC can (its credential asks for a new link); otherwise Use webcam in DuelCam.
  const startCamera = useCallback(async () => {
    const signal = page.current;
    if (!device || !signal || signal.aborted || working) return;
    setWorking(true); setNote("");
    try {
      const claim = await startDevice(device, signal);
      if (signal.aborted) return;
      try { sessionStorage.removeItem(`dd-cam-stopped:${slug}`); } catch { /* none */ }
      noteEarlier(claim);
      if (claim.state === "pair") open(claim.slug, claim.token);
      else { setMode("waiting"); if (claim.state === "idle") setNote("Take a seat in DuelCam: the camera starts here by itself."); }
    } catch (error) { if (!signal.aborted) setNote(error instanceof Error ? error.message : "Could not start the camera"); }
    finally { setWorking(false); }
  }, [device, slug, open, working, noteEarlier]);
  const confirmStart = useCallback(() => { if (!confirm) return; const token = confirm.token; rememberAfter.current = wantRemember; setConfirm(null); open(slug, token); }, [confirm, open, slug, wantRemember]);
  async function toggleRemember(on: boolean) {
    const current = cameraRef.current;
    const report = (message: string) => { if (cameraRef.current === current) setNote(message); };
    setRemembering(true); setNote("");
    try {
      if (on) {
        const token = current?.activePair?.token;
        if (!token) { report("Connect the camera first."); return; }
        setDevice(await rememberDevice(token)); report("This PC is remembered for 30 days. Keep this window open between tables.");
      } else if (device) { await forgetDevice(device); setDevice(null); report("This PC is forgotten."); }
    } catch (error) { report(error instanceof Error ? error.message : "Could not change this setting"); }
    finally { setRemembering(false); }
  }

  // The opt-in from the Start screen: the camera is connected now, so remember this PC.
  useEffect(() => {
    if (!live || !rememberAfter.current) return;
    rememberAfter.current = false;
    void toggleRemember(true);
    // toggleRemember reads the current camera; this runs once, when the camera goes live.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live]);

  const canStop = mode === "camera" && !!camera?.activePair;
  // Hotkeys: S stops or starts the camera, R tries again.
  const retryLink = useCallback(() => { setMode("camera"); readLink(linkRef.current); }, [readLink]);
  const keys = useRef({ stage, stopCamera, startCamera, retry, failed, confirmStart, retryLink }); keys.current = { stage, stopCamera, startCamera, retry, failed, confirmStart, retryLink };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.repeat) return;
      const { stage: now, stopCamera: stop, startCamera: start, retry: again } = keys.current;
      const key = event.key.toLowerCase();
      if (key === "s" && cameraRef.current?.activePair) { event.preventDefault(); void stop(); return; }
      if (typing(event.target)) return;
      if (key === "s" && now === "stopped") { event.preventDefault(); void start(); }
      else if (key === "r" && now === "linkerror") { event.preventDefault(); keys.current.retryLink(); }
      else if (key === "enter" && now === "confirm") { event.preventDefault(); keys.current.confirmStart(); }
      else if (key === "r" && (now === "busy" || now === "denied" || now === "none" || keys.current.failed)) { event.preventDefault(); again(); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  // The tab says when the camera is on.
  useEffect(() => { document.title = stage === "connected" ? "● Camera on · DuelCam" : "Camera · DuelCam"; }, [stage]);
  const text = stage === "stopped" && device ? { ...TEXT.stopped, body: "DuelCam does not show your camera now. Press Start camera to show it again." } : TEXT[stage];
  const showPreview = mode === "camera";
  const choices = state.devices.length ? state.devices.map((d, i) => ({ value: d.deviceId, label: d.label || `Camera ${i + 1}` })) : [{ value: state.deviceId || "", label: "Default camera" }];
  return <main className={`${duelFontClasses} ${s.page}`} data-testid="desktop-camera-page" data-state={stage}>
    <section className={s.card} aria-labelledby="desktop-camera-title">
      <header className={s.header}>
        <span className={s.mark} aria-hidden />
        <div><p className={s.eyebrow}>DUELING DOMAIN · DUELCAM</p><p className={s.kicker}>Camera</p></div>
        <span className={s.dot} data-on={stage === "connected" || undefined} data-warn={problem ? true : undefined} aria-hidden />
      </header>
      <h1 id="desktop-camera-title" className={s.title} role={problem ? "alert" : "status"} data-testid="desktop-camera-title">{text.title}</h1>
      <p className={s.body}>{text.body}</p>
      {stage === "connected" ? <div className={s.keepOpen} role="status" data-testid="desktop-camera-keep-open">
        <AlertTriangle size={18} strokeWidth={2} aria-hidden />
        <span><b>Keep this window open — do not close it.</b> Your camera stops if you close this tab. You can cover or minimize it behind Discord.</span>
      </div> : null}

      {showPreview ? <div className={s.preview} data-testid="desktop-camera-preview">
        <video ref={video} autoPlay muted playsInline />
        {!state.stream ? <div className={s.rest}>{problem ? <span className={s.restIcon} aria-hidden>!</span> : <span className={s.spinner} aria-hidden />}</div> : null}
        {live ? <span className={s.chip}><i aria-hidden />{state.ownerReady ? "Live in DuelCam" : "Live · waiting for DuelCam"}{state.resolution ? ` · ${state.resolution}` : ""}</span> : null}
      </div> : null}

      {showPreview && state.devices.length > 1 ? <ThemedSelect label="Camera" testId="desktop-camera-select" value={state.deviceId} disabled={!paired || state.busy} choices={choices}
        onChange={id => { saveCameraId(id); void camera?.setCamera(id); }} /> : null}

      <div className={s.actions}>
        {problem || failed ? <button type="button" className={s.primary} onClick={retry} data-testid="desktop-camera-retry">Try again <kbd>R</kbd></button> : null}
        {canStop ? <button type="button" className={s.secondary} onClick={() => void stopCamera()} data-testid="desktop-camera-stop">Stop camera <kbd>S</kbd></button> : null}
        {stage === "elsewhere" ? <button type="button" className={s.primary} onClick={() => open(slug)} data-testid="desktop-camera-start">Start camera</button> : null}
        {stage === "stopped" && device ? <button type="button" className={s.primary} disabled={working} onClick={() => void startCamera()} data-testid="desktop-camera-start">Start camera <kbd>S</kbd></button> : null}
        {stage === "linkerror" ? <button type="button" className={s.primary} onClick={retryLink} data-testid="desktop-camera-link-retry">Try again <kbd>R</kbd></button> : null}
        {stage === "confirm" && confirm ? <button type="button" className={s.primary} onClick={confirmStart} data-testid="desktop-camera-confirm">
          {confirm.preview ? `Start camera for ${confirm.preview.name}'s seat at table ${confirm.preview.table}` : "Start camera"} <kbd>Enter</kbd></button> : null}
      </div>

      {stage === "confirm" || stage === "connected" || stage === "waiting" || stage === "stopped" || (stage === "expired" && device) ? <label className={s.remember}>
        <input type="checkbox" checked={stage === "confirm" ? wantRemember : !!device} disabled={working || remembering}
          onChange={event => { if (stage === "confirm") setWantRemember(event.target.checked); else void toggleRemember(event.target.checked); }} data-testid="desktop-camera-remember" />
        <span><b>Remember this PC</b><small>Next time, keep this window open: your camera starts by itself when you sit at a DuelCam table. You can forget this PC here or in DuelCam.</small></span>
      </label> : null}
      {earlier === slug ? <p className={s.note} role="alert" data-testid="earlier-camera-unconfirmed">The camera is not confirmed off yet.</p> : null}
      {failed ? <p className={s.note} role="alert">{state.error}</p> : null}
      {note ? <p className={s.note} role="status" data-testid="desktop-camera-note">{note}</p> : null}
      {state.wake && stage === "connected" ? <p className={s.fine}>{state.wake}</p> : null}
      <p className={s.fine} data-testid="desktop-camera-mat-only">Point your camera at your play mat, not your face.</p>
      <div className={s.privacy} data-testid="desktop-camera-privacy">
        <ShieldCheck size={17} strokeWidth={2} aria-hidden />
        <span><b>Your camera goes only to your table.</b> The players and spectators there can see it. The table says if the duel is recorded.</span>
      </div>
    </section>
  </main>;
}
