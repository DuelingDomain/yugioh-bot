"use client";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { PhoneCameraSession, forgetPhonePass, initialSessionState } from "@/lib/remote/phone-camera-session";
import { PHONE_ZONES, type PhoneZone } from "@/lib/remote/phone-protocol";
import { applyCameraTheme } from "@/lib/remote/duelcam-theme";
import { previewLink, type LinkPreview } from "@/lib/remote/camera-device-client";
import type { CamState } from "@/lib/remote/setup-help";
import { workerInterval } from "@/lib/remote/keep-alive";
import { duelFontClasses } from "@/components/duel/fonts";
import { ThemedSelect } from "@/components/ui/themed-select";
import { useCompanionReport } from "../ui/setup-help/companion-report";
import s from "./phone.module.css";

/** Scan mode (the phone held in the hand, no live video) is hidden: it needs the virtual board, which is hidden too. */
const SCAN_MODE_UI: boolean = false;

/** The words for the phone's own camera settings, for the page that was refused the camera. */
function blockedHelp(userAgent: string, touchMac: boolean) {
  if (/Android/i.test(userAgent)) return "Tap the lock icon by the web address. Tap Permissions, then Camera, then Allow.";
  if (/iPhone|iPad|iPod/i.test(userAgent) || (touchMac && /Macintosh/.test(userAgent))) {
    return /CriOS|FxiOS|EdgiOS/.test(userAgent)
      ? "Open iPhone Settings, tap your browser, then turn on Camera."
      : "Tap “aA” in the address bar. Tap Website Settings, then Camera, then Allow.";
  }
  return "Click the camera icon in the address bar and allow the camera.";
}
const PROBLEMS = {
  denied: { title: "The camera is blocked", body: "" },
  busy: { title: "Another app is using the camera", body: "Close the other app or call." },
  none: { title: "No camera found", body: "This page needs a camera." },
} as const;
const plainError = (error: string) => /failed to fetch|load failed|networkerror/i.test(error) ? "No connection. Check Wi-Fi." : error;
/** The link token: in the fragment (`#pair=`, it never reaches a server), or in the older `?pair=`. */
const pairFromUrl = () => new URLSearchParams(location.hash.slice(1)).get("pair") ?? new URL(location.href).searchParams.get("pair") ?? undefined;

/** Who sees the video, and whether it can be recorded. Shown before Start and while live. */
function Notice({ recorded }: { recorded?: boolean }) {
  return <ul className={s.notice} data-testid="phone-notice">
    {recorded === false ? null : <li className={s.noticeRec} data-testid="phone-recording-notice">This video can be recorded.</li>}
    <li>Players and spectators at this table see this video.</li>
    <li data-testid="phone-mat-only">Point your camera at your play mat, not your face.</li>
  </ul>;
}

export function PhoneCameraPage({ slug }: { slug: string }) {
  const [camera, setCamera] = useState<PhoneCameraSession | null>(null);
  const [code, setCode] = useState("");
  const [zone, setZone] = useState<PhoneZone>("M1");
  const [torch, setTorch] = useState(false);
  const [locked, setLocked] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const state = useSyncExternalStore(camera?.subscribe ?? (() => () => undefined), camera?.getSnapshot ?? (() => initialSessionState), () => initialSessionState);
  // "link": the page opened with a camera link and connects by itself; the code form shows only when that fails.
  // "confirm": a camera link waits for one Start click that names the seat owner and the table, so nobody streams to a stranger's seat by accident.
  // "linkerror": the link could not be read (network, server); Try again reads it again.
  const [opened, setOpened] = useState<"code" | "confirm" | "linkerror" | "link" | "expired">("code");
  const [linkInfo, setLinkInfo] = useState<LinkPreview | null>(null);
  const reading = useRef<AbortController | undefined>(undefined);
  useEffect(() => opened === "confirm" ? applyCameraTheme(linkInfo?.duelcamThemes) : undefined, [opened, linkInfo]);
  const readLink = useCallback((token: string) => {
    setOpened("confirm"); setLinkInfo(null);
    reading.current?.abort();
    const abort = reading.current = new AbortController(), limit = setTimeout(() => abort.abort(), 8000);
    void previewLink(slug, token, abort.signal).then(info => {
      if (reading.current !== abort) return;
      if (info.kind !== "desktop") { setLinkInfo(info); return; }
      // A computer's webcam link opened without `mode=desktop`: the computer page redeems it, never this one.
      history.replaceState(null, "", `${location.pathname}#${new URLSearchParams({ ...Object.fromEntries(new URLSearchParams(location.hash.slice(1))), pair: token, mode: "desktop" })}`);
      location.reload();
    }, error => {
      if (reading.current !== abort) return;
      if ((error as { status?: number }).status !== 401) { setOpened("linkerror"); return; }
      // The new QR code is dead: an older pass on this phone must not stream to its older seat instead.
      forgetPhonePass(slug); setOpened("expired");
    }).finally(() => clearTimeout(limit));
  }, [slug]);
  // A phone or tablet has a rear camera; a desktop browser has one camera, so the words say "camera".
  const [handheld, setHandheld] = useState(true);
  // The camera link's token, kept for Try again after an error that is not an expired link (network, server busy).
  const linkToken = useRef<string | undefined>(undefined);
  // The table the camera is on: it changes when the phone follows the player to the next game.
  const table = state.slug ?? slug;

  useEffect(() => {
    setHandheld(/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent)));
    const token = pairFromUrl(); linkToken.current = token;
    const cam = new PhoneCameraSession(slug); setCamera(cam);
    // Connect by itself only on a page the person sees: a prerendered or background page would use up the one-time link.
    // A phone link always waits for the Start click, also in a browser that remembers this player.
    const start = () => { if (token) readLink(token); else if (sessionStorage.getItem(`remote-phone:${slug}`)) void cam.connect(); };
    const shown = () => document.visibilityState === "visible" && !(document as Document & { prerendering?: boolean }).prerendering;
    let waiting = false;
    const onShow = () => { if (waiting && shown()) { waiting = false; document.removeEventListener("visibilitychange", onShow); document.removeEventListener("prerenderingchange", onShow); start(); } };
    if (shown()) start(); else { waiting = true; if (token) setOpened("confirm"); document.addEventListener("visibilitychange", onShow); document.addEventListener("prerenderingchange", onShow); }
    // A new QR code scanned into this same tab changes only the fragment: load the page again for it.
    const onHash = () => { if (new URLSearchParams(location.hash.slice(1)).has("pair")) location.reload(); };
    window.addEventListener("hashchange", onHash);
    return () => { const open = reading.current; reading.current = undefined; open?.abort(); window.removeEventListener("hashchange", onHash); document.removeEventListener("visibilitychange", onShow); document.removeEventListener("prerenderingchange", onShow); cam.dispose(); };
  }, [slug, readLink]);

  useEffect(() => {
    const el = video.current; if (!el) return;
    el.srcObject = state.stream;
    // After a lock the preview can stay paused.
    const play = () => { if (state.stream && document.visibilityState === "visible") void el.play()?.catch(() => undefined); };
    play();
    document.addEventListener("visibilitychange", play);
    return () => { document.removeEventListener("visibilitychange", play); el.srcObject = null; };
  }, [state.stream]);

  // The address follows the camera to the next table, so a reload stays there.
  useEffect(() => { if (state.slug && location.pathname !== `/duels/remote/${state.slug}/cam`) history.replaceState(null, "", `/duels/remote/${state.slug}/cam`); }, [state.slug]);
  // A stopped or ended camera goes back to the code form.
  useEffect(() => { if (state.ended || state.replaced) setOpened("code"); }, [state.ended, state.replaced]);

  const paired = state.connection === "connected" || state.connection === "reconnecting" || state.connection === "Reconnecting…";
  // Only a refused link (401) is "expired"; another error keeps the link and offers Try again.
  useEffect(() => { if (opened === "link" && state.expired) setOpened("expired"); }, [opened, state.expired]);
  const linkPairing = opened === "link" && !state.expired;
  const linkFailed = linkPairing && !!state.error && !state.busy;
  const waiting = !!state.waiting;
  const problem = !waiting && !state.busy && !state.stream && (state.problem === "denied" || state.problem === "busy" || state.problem === "none") ? state.problem : "";
  const session = !state.tap && !problem && (waiting || !!state.stream || paired);
  const live = paired && !!state.stream;

  const retry = () => {
    let device = false; try { device = !!sessionStorage.getItem(`remote-phone:${table}`); } catch { /* storage blocked */ }
    // The link may already be used up when only the video step failed: then the stored device pass reconnects.
    void camera?.connect(device ? undefined : linkToken.current, undefined, linkInfo?.recorded);
  };
  const stop = () => { setOpened("code"); setCode(""); void camera?.disconnect(); };
  // On every screen while a session runs or retries.
  const stopButton = <button type="button" className={s.secondary} data-testid="phone-stop" onClick={stop}>Stop camera</button>;

  // Setup status for the table: what this page sees, as one closed-list value.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!live) { setSlow(false); return; }
    return workerInterval(() => setSlow(!!camera?.slow), 4000);
  }, [live, camera]);
  const cam: CamState | null = waiting ? null
    : !paired && opened === "confirm" ? (linkInfo ? "page-open" : null)
    : !paired && opened === "linkerror" ? "link-error"
    : state.problem === "denied" ? "blocked" : state.problem === "busy" ? "in-use" : state.problem === "none" ? "no-camera"
    : live ? (slow ? "slow" : "sending") : state.asking ? "permission" : linkFailed ? "no-connection"
    : paired || (linkPairing && state.busy) ? "connecting" : null;
  useCompanionReport(table, cam, () => {
    // An unused camera link proves the seat before Start; after that only the device token does (the link is used up).
    if (opened === "confirm" || opened === "linkerror") return linkToken.current ?? "";
    try { return sessionStorage.getItem(`remote-phone:${table}`) ?? ""; } catch { return ""; }
  });

  const camWord = handheld ? "Rear camera" : "Camera";
  const hint = state.light < 25 ? "Too dark. Add a lamp." : state.sharpness < 60 ? "Blurry. Move closer and hold still." : "The picture is clear.";
  const note = waiting ? "" : paired && !state.ownerReady ? "Waiting for your PC. Keep the table open there." : state.note;
  const showForm = !linkPairing && opened !== "confirm" && opened !== "linkerror";
  const lens = !!state.caps.zoom && state.caps.zoom.min < 1;
  const canLock = !!(state.caps.focusMode?.includes("manual") || state.caps.exposureMode?.includes("manual"));

  return <main className={`${duelFontClasses} ${s.phone}`} data-testid="phone-camera-page">
    <header className={s.header}>
      <span className={s.gem} aria-hidden="true" />
      <div>
        <h1>Phone camera</h1>
        <div className={s.status} role="status" data-testid="phone-connection"><i data-on={state.connection === "connected" && !problem} /><span>{problem ? "Camera off" : paired ? `${state.connection} · camera only` : state.connection}</span></div>
      </div>
      <span className={s.seat}>Table {table}</span>
    </header>

    {state.tap ? <section className={s.card} data-testid="phone-tap">
      <h2 role="alert">Tap to start the camera</h2>
      <p>Your phone did not start the video by itself. Low Power Mode can cause this.</p>
      <button className={s.primary} data-testid="phone-tap-start" onClick={() => camera?.playVideo()}>Start camera</button>
      {stopButton}
    </section> : null}

    {problem ? <section className={s.card} data-testid="phone-problem">
      <h2 role="alert">{PROBLEMS[problem].title}</h2>
      <p>{problem === "denied" ? blockedHelp(navigator.userAgent, navigator.maxTouchPoints > 1) : PROBLEMS[problem].body}</p>
      <p>Then tap Try again.{problem === "denied" ? " If it stays blocked, reload this page." : ""}</p>
      <button className={s.primary} disabled={state.busy} data-testid="phone-camera-retry" onClick={retry}>Try again</button>
      {state.active ? stopButton : null}
    </section> : null}

    {!state.tap && !problem && !session ? <section className={s.card}>
      {linkPairing && !linkFailed ? <p role="status" data-testid="phone-link-pairing">Connecting with your camera link…</p> : null}
      {state.asking ? <p role="status">Tap Allow so the camera can start.</p> : null}
      {linkFailed ? <>
        <p role="alert" className={s.error}>{plainError(state.error)}</p>
        <button className={s.primary} disabled={!camera || state.busy} data-testid="phone-link-retry" onClick={retry}>Try again</button>
      </> : null}
      {opened === "linkerror" ? <>
        <p role="alert" className={s.error}>Could not read the link.</p>
        <button className={s.primary} data-testid="phone-link-read-retry" onClick={() => { if (linkToken.current) readLink(linkToken.current); }}>Try again</button>
      </> : null}
      {opened === "confirm" ? <>
        <h2>Use this phone as your camera</h2>
        <Notice recorded={linkInfo?.recorded} />
        <p>Your browser asks for the camera. Tap Allow.</p>
        <button className={s.primary} disabled={!camera || !linkInfo} data-testid="phone-link-start" onClick={() => { setOpened("link"); void camera?.connect(linkToken.current, undefined, linkInfo?.recorded); }}>
          {linkInfo ? `Start camera for ${linkInfo.name}'s seat at table ${linkInfo.table}` : "Reading the link…"}</button>
      </> : null}
      {showForm ? <form className={s.pairForm} onSubmit={e => { e.preventDefault(); setOpened("code"); void camera?.connect(undefined, code.trim().toUpperCase() || undefined); }}>
        <h2>{state.replaced ? "Another camera took over" : state.ended === "timeout" ? "No new game started" : state.ended === "removed" ? "This phone was disconnected" : opened === "expired" ? "This link ended" : "Connect to your PC"}</h2>
        <p>{opened === "expired" || state.ended ? "Scan the new QR code on your PC, or type its code." : "Scan the QR code on your PC, or type its 8-character code."}</p>
        <label>Pairing code<input aria-label="Pairing code" autoCapitalize="characters" autoComplete="off" autoCorrect="off" spellCheck={false} maxLength={8} placeholder="ABCD2345" value={code} onChange={e => setCode(e.target.value.toUpperCase())} /></label>
        {state.error && !state.ended ? <p role="alert" className={s.error}>{plainError(state.error)}</p> : null}
        <button className={s.primary} disabled={!camera || state.busy} data-testid="phone-connect">{state.busy ? "Connecting…" : "Connect camera"}</button>
        <Notice />
      </form> : null}
      {state.active ? stopButton : null}
    </section> : null}

    {session ? <section className={s.workspace}>
      <div className={s.preview} data-testid="phone-preview">
        <video ref={video} autoPlay muted playsInline />
        {!state.stream ? <div className={s.rest}><b>{state.asking ? "Tap Allow" : waiting ? "Waiting" : "Starting the camera…"}</b></div> : null}
        {state.stream && !waiting ? <div className={s.guide} aria-hidden="true"><i /><i /><i /><i /></div> : null}
        {live && state.recorded ? <span className={s.rec} data-testid="phone-recording"><i aria-hidden="true" />Can be recorded</span> : null}
        {state.stream && !waiting ? <span className={s.frameLabel}>Fit your whole field in the frame</span> : null}
      </div>

      <div className={s.controls}>
        {waiting ? <div className={s.waiting} role="status" data-testid="phone-waiting">
          <h2>Waiting for the next game</h2>
          <p>Nothing is sent now. Keep this page open: the camera joins your next game by itself.</p>
        </div> : <>
          <Notice recorded={state.recorded} />
          <p className={s.help}>Put the phone above your mat, sideways. Use a charger.</p>
          {state.error ? <p role="alert" className={s.error}>{plainError(state.error)}</p> : null}
          {/^reconnecting/i.test(state.connection) || (!state.busy && !state.stream && state.error) ? <button className={s.primary} data-testid="phone-camera-retry" onClick={retry}>Try again</button> : null}
          <div className={s.meters}>
            <label>Light<meter min={0} max={100} low={25} value={state.light} /><b>{state.light}%</b></label>
            <label>Sharpness<meter min={0} max={600} low={60} value={state.sharpness} /><b>{state.sharpness}</b></label>
          </div>
          {state.stream ? <p className={s.help}>{hint}</p> : null}
          {state.devices.length > 1 ? <ThemedSelect label={camWord} testId="rear-camera" disabled={!paired} value={state.deviceId}
            choices={state.devices.map((d, i) => ({ value: d.deviceId, label: `${/ultra|0[.,]5/.test(d.label.toLowerCase()) ? "0.5× Ultra-wide · " : ""}${d.label || `Camera ${i + 1}`}` }))}
            onChange={id => { setTorch(false); setLocked(false); void camera?.setCamera(id); }} /> : null}
          {state.caps.torch || canLock || lens ? <div className={s.hardware}>
            {state.caps.torch ? <button className={s.secondary} aria-pressed={torch} onClick={() => { setTorch(!torch); void camera?.constraint({ torch: !torch }); }}>Torch {torch ? "on" : "off"}</button> : null}
            {canLock ? <button className={s.secondary} aria-pressed={locked} onClick={() => { setLocked(!locked); void camera?.lockCamera(!locked); }}>{locked ? "Unlock focus" : "Lock focus"}</button> : null}
            {lens ? <button className={s.secondary} onClick={() => void camera?.constraint({ zoom: state.caps.zoom!.min })}>Widest view</button> : null}
          </div> : null}
          {SCAN_MODE_UI ? <>
            <div className={s.hardware} aria-label="Camera mode">
              <button className={s.secondary} aria-pressed={state.mode === "video"} disabled={!paired} onClick={() => void camera?.setMode("video")}>Field camera</button>
              <button className={s.secondary} aria-pressed={state.mode === "scan"} disabled={!paired} onClick={() => void camera?.setMode("scan")} data-testid="phone-scan-mode">Scan mode</button>
            </div>
            <ThemedSelect label="Scan zone" testId="scan-zone" value={zone} choices={PHONE_ZONES.map(z => ({ value: z, label: z }))} onChange={z => setZone(z as PhoneZone)} />
            <button className={s.primary} disabled={!paired || !state.ownerReady || state.busy} onClick={() => void camera?.scan(zone)} data-testid="phone-scan">{state.busy ? "Reading card…" : "Scan card"}</button>
            {state.busy && paired ? <button className={s.secondary} onClick={() => camera?.cancelScan()}>Cancel scan</button> : null}
          </> : null}
        </>}
        <p className={s.note} role="status" data-testid="phone-note">{note}</p>
        {state.wake || state.battery ? <p className={s.help}>{state.wake} {state.battery}</p> : null}
        {stopButton}
      </div>
    </section> : null}
  </main>;
}
