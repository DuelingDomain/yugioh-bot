import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { authenticatePlayer } from "../stack/login-auth.mjs";

const BASE = "http://localhost:3436";
const WS_PORT = 3437;

/** Next dev reloads the page while it compiles a new route, which drops the camera: keep only the first sync and error messages. */
const noHmr = (context: BrowserContext) => context.routeWebSocket(/\/_next\/(webpack-)?hmr/, socket => {
  const server = socket.connectToServer(); let synced = false;
  server.onMessage(message => {
    try {
      const value = JSON.parse(String(message));
      if (value.type === "sync") { if (synced) return; synced = true; }
      else if (!["turbopack-connected", "devtoolsConfig", "isrManifest", "cacheIndicator", "runtimeErrors", "serverError"].includes(value.type)) return;
    } catch { /* Forward binary development error messages. */ }
    socket.send(message);
  });
});
/** Next dev has no `/remote-video` route (the reverse proxy has): send that socket to the ws server. */
const relayRoute = (context: BrowserContext) => context.addInitScript(port => {
  const Native = window.WebSocket;
  window.WebSocket = class extends Native {
    constructor(url: string | URL, protocols?: string | string[]) { super(String(url).replace(/:\d+\/remote-video/, `:${port}/remote-video`), protocols); }
  };
}, WS_PORT);

type Color = readonly [number, number, number];
const PHONE_COLOR: Color = [210, 110, 20], SECOND_PHONE_COLOR: Color = [130, 30, 160], WEBCAM_COLOR: Color = [30, 60, 200];
/** A camera of one solid color with a moving block, so a feed that shows it can be told from any other. */
const colorCamera = (context: BrowserContext, color: Color = PHONE_COLOR) => context.addInitScript(color => {
  navigator.mediaDevices.getUserMedia = async () => {
    const canvas = document.createElement("canvas"); canvas.width = 1280; canvas.height = 720;
    const paint = canvas.getContext("2d")!;
    const draw = () => { paint.fillStyle = `rgb(${color})`; paint.fillRect(0, 0, 1280, 720); paint.fillStyle = "#fff"; paint.fillRect((Date.now() / 4) % 1180, 560, 100, 80); };
    draw(); setInterval(draw, 50);
    return canvas.captureStream(20);
  };
}, color.join(","));
const noWebcam = (context: BrowserContext) => context.addInitScript(() => {
  navigator.mediaDevices.getUserMedia = async () => { throw new DOMException("No camera", "NotFoundError"); };
  navigator.mediaDevices.enumerateDevices = async () => [];
});

/** The `<video>` in this element plays the picture of this color (the first phone's by default). */
const playsPhone = (page: Page, testId: string, color: Color = PHONE_COLOR) => page.evaluate(([id, color]) => {
  const video = document.querySelector<HTMLVideoElement>(`[data-testid="${id}"] video`);
  if (!video?.videoWidth) return false;
  const canvas = document.createElement("canvas"); canvas.width = 100; canvas.height = 100;
  const paint = canvas.getContext("2d")!; paint.drawImage(video, 0, 0, 100, 100);
  const [r, g, b] = paint.getImageData(5, 40, 1, 1).data;
  return Math.abs(r! - color[0]) + Math.abs(g! - color[1]) + Math.abs(b! - color[2]) < 90;
}, [testId, color] as const);
/** The feed plays this camera and its frames move. */
async function showsPhone(page: Page, testId: string, color: Color = PHONE_COLOR) {
  await expect.poll(() => playsPhone(page, testId, color), { timeout: 60_000, message: `${testId} plays rgb(${color})` }).toBe(true);
  const frames = () => page.locator(`[data-testid="${testId}"] video`).evaluate(node => (node as HTMLVideoElement).getVideoPlaybackQuality().totalVideoFrames);
  const before = await frames();
  await expect.poll(frames, { timeout: 20_000 }).toBeGreaterThan(before + 5);
}
/** A single blank frame while the stream switches is not a confirmed stop. */
async function losesPhone(page: Page, testId: string, color: Color = PHONE_COLOR) {
  let absentSince = 0;
  await expect.poll(async () => {
    if (await playsPhone(page, testId, color)) absentSince = 0;
    else absentSince ||= Date.now();
    return absentSince !== 0 && Date.now() - absentSince >= 1_000;
  }, { timeout: 60_000, intervals: [250], message: `${testId} lost rgb(${color})` }).toBe(true);
}
/** The stack's ws server. Stopped, it confirms no camera removal. */
const relayProcess = () => Number(readFileSync(join(test.info().outputDir, "../../ws.pid"), "utf8"));
/** A table of the Discord Activity: only such a table gives a website player a webcam companion link without the Activity. */
function markDiscordTable(slug: string) {
  const Database = createRequire(import.meta.url)("better-sqlite3");
  const db = new Database(join(test.info().outputDir, "../../phone.sqlite"));
  try { db.prepare("update remote_tables set discord_instance_id='e2e-instance' where slug=?").run(slug); } finally { db.close(); }
}

test("the owner's phone is the table camera: gate, duel, lost and back, rematch and lobby with no new scan, revoke, quit; others get nothing", async ({ browser }) => {
  // Set E2E_PHONE_SHOTS to a folder to keep pictures of each step.
  const shots = process.env.E2E_PHONE_SHOTS;
  const shot = async (page: Page, name: string) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png` }); };
  const desktop = { viewport: { width: 1440, height: 900 } }, handset = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, permissions: ["camera"] };
  const [owner, guest, guestNoCam, phone, phone2, ownerPc, spectator] = await Promise.all([
    browser.newContext(desktop), browser.newContext(desktop), browser.newContext(desktop),
    browser.newContext(handset), browser.newContext(handset), browser.newContext(desktop), browser.newContext(desktop),
  ]);
  const contexts = [owner, guest, guestNoCam, phone, phone2, ownerPc, spectator];
  try {
    // `ownerPc` is the owner at a computer with a webcam; `spectator` watches with WebRTC.
    for (const [context, userId] of [[owner, 101], [ownerPc, 101], [guest, 102], [guestNoCam, 102], [spectator, 105]] as const) await authenticatePlayer(context.request, { userId }, process.env.E2E_AUTH_SECRET!, BASE);
    for (const context of contexts) { await noHmr(context); await relayRoute(context); }
    await noWebcam(owner); await noWebcam(guestNoCam); await colorCamera(phone); await colorCamera(phone2, SECOND_PHONE_COLOR); await colorCamera(ownerPc, WEBCAM_COLOR);
    // The guest stands for a Discord Activity viewer: no WebRTC, so every picture reaches them over the relay.
    await guest.addInitScript(() => {
      for (const key of ["RTCPeerConnection", "webkitRTCPeerConnection"]) {
        Object.defineProperty(window, key, { value: null, configurable: true, writable: true });
      }
    });
    // Keep relay fallback from masking a broken LiveKit subscription.
    // A hidden spectator alone cannot trigger a desktop companion's on-demand LiveKit upload.
    let allowSpectatorRelay = false;
    await spectator.routeWebSocket(/\/remote-video(?:\?|$)/, socket => {
      if (allowSpectatorRelay) socket.connectToServer();
      else void socket.close();
    });

    const created = await owner.request.post("/api/remote", { data: { gameId: "ygo", seatCount: 2, visibility: "public", bestOf: 1 } });
    expect(created.status(), await created.text()).toBe(201);
    let slug = (await created.json()).slug as string;
    expect((await guest.request.post(`/api/remote/${slug}/seat`, { data: { seat: 1 } })).ok()).toBe(true);

    // A normal user: no phone option, also with no webcam, and the server refuses.
    const other = await guestNoCam.newPage();
    await other.goto(`/duels/remote/${slug}`);
    await expect(other.getByTestId("lobby-camera-preview")).toBeVisible({ timeout: 120_000 });
    await other.getByTestId("lobby-cam-start").click();
    await expect(other.getByText("No camera found").first()).toBeVisible();
    await expect(other.getByTestId("lobby-cam-use-phone")).toHaveCount(0);
    await expect(other.getByRole("radio", { name: "Phone" })).toHaveCount(0);
    const refused = await guestNoCam.request.post(`/api/remote/${slug}/phone`, { data: {} });
    expect(refused.status()).toBe(403);
    expect((await refused.json()).code).toBe("PHONE_CAMERA_NOT_ALLOWED");
    await shot(other, "0-normal-user-no-phone"); await other.close();

    // The owner has no webcam: Ready is refused.
    const a = await owner.newPage(), b = await guest.newPage();
    const codes: string[] = [];
    a.on("request", request => { if (request.method() === "POST" && request.url().endsWith("/phone")) codes.push(request.url()); });
    await Promise.all([a.goto(`/duels/remote/${slug}`), b.goto(`/duels/remote/${slug}`)]);
    await expect(a.getByTestId("ready")).toBeDisabled({ timeout: 120_000 });
    expect((await owner.request.post(`/api/remote/${slug}/ready`, { data: { ready: true } })).ok()).toBe(false);

    // Back to Webcam before a scan cancels the code.
    await a.getByTestId("lobby-cam-start").click();
    await a.getByTestId("lobby-cam-use-phone").click();
    await expect(a.getByTestId("phone-qr")).toBeVisible();
    await a.getByRole("radio", { name: "Webcam" }).click({ force: true });
    await expect(a.getByTestId("phone-qr")).toHaveCount(0);
    await expect.poll(async () => (await (await owner.request.get(`/api/remote/${slug}/phone`)).json()).phones.length).toBe(0);
    await a.getByRole("radio", { name: "Phone" }).click({ force: true });
    await expect(a.getByTestId("phone-qr")).toBeVisible();
    const url = await a.getByTestId("phone-pair-url").getAttribute("href");
    expect(url).toContain("/cam#pair=");
    await shot(a, "1-lobby-qr");

    // The phone: no session, one Start click.
    const mobile = await phone.newPage();
    // The page's real questions to the server: the link preview (is it recorded?) and "where is my next table?".
    const previews: unknown[] = [], follows: string[] = [];
    mobile.on("response", async response => {
      if (!response.url().endsWith("/phone/connect") || !response.ok()) return;
      const asked = response.request().postData() ?? "";
      const answer = await response.json().catch(() => null) as { state?: string; recorded?: boolean } | null;
      if (answer && asked.startsWith('{"preview"')) previews.push(answer.recorded);
      if (answer && asked.startsWith('{"follow"')) follows.push(String(answer.state));
    });
    // Run with REMOTE_RECORD_ALL=1 to check the recorded case.
    const recorded = process.env.REMOTE_RECORD_ALL === "1";
    const saysRecorded = async () => {
      await expect(mobile.getByTestId("phone-recording-notice")).toHaveCount(recorded ? 1 : 0);
      await expect(mobile.getByTestId("phone-recording")).toHaveCount(recorded ? 1 : 0);
    };
    await mobile.goto(url!);
    await expect(mobile.getByTestId("phone-link-start")).toBeEnabled({ timeout: 120_000 });
    await expect(mobile.getByTestId("phone-recording-notice")).toHaveCount(recorded ? 1 : 0);
    await mobile.getByTestId("phone-link-start").click();
    await expect(mobile.getByTestId("phone-connection")).toContainText(/connected/, { timeout: 60_000 });
    await saysRecorded();
    expect((await phone.cookies()).some(cookie => cookie.name.includes("session"))).toBe(false);
    await showsPhone(a, "lobby-seat-cam-0");
    await showsPhone(b, "lobby-seat-cam-0");
    await shot(mobile, "2-phone-live"); await shot(a, "3-lobby-phone-live"); await shot(b, "4-lobby-relay-viewer");
    const codesAfterScan = codes.length;

    // Both ready, the duel starts.
    await a.getByTestId("ready").click();
    await b.getByTestId("lobby-cam-start").click();
    await expect(b.getByTestId("ready")).toBeEnabled();
    await b.getByTestId("ready").click();
    await expect(a.getByTestId("start")).toBeEnabled({ timeout: 60_000 });
    await a.getByTestId("start").click();
    await showsPhone(a, "feed-0");
    await showsPhone(b, "feed-0");

    // The phone page goes away (a locked or closed phone), then comes back: no new scan. Five times in one duel.
    for (let round = 1; round <= 5; round++) await test.step(`phone page away and back ${round}`, async () => {
      await mobile.goto("about:blank");
      await expect(a.getByTestId("phone-lost")).toBeVisible({ timeout: 60_000 });
      await expect(b.getByTestId("phone-lost-0")).toBeVisible({ timeout: 60_000 });
      if (round === 1) { await shot(a, "5-duel-phone-stopped"); await shot(b, "6-duel-opponent-notice"); }
      const back = Date.now();
      await mobile.goBack();
      await showsPhone(a, "feed-0");
      await showsPhone(b, "feed-0");
      await expect(a.getByTestId("phone-lost")).toHaveCount(0);
      console.log(`reload ${round}: both screens show the phone after ${Date.now() - back} ms`);
    });

    // Each viewer reloads in the duel: the phone's picture moves again for both (WebRTC for the owner, relay for the guest).
    await a.reload(); await showsPhone(a, "feed-0");
    await b.reload(); await showsPhone(b, "feed-0");
    await showsPhone(a, "feed-0");

    const concede = async () => {
      const room = await (await guest.request.get(`/api/remote/${slug}`)).json();
      const done = await guest.request.post(`/api/remote/${slug}/actions`, { data: { baseSeq: room.lastSeq, action: { type: "player.concede", actorSeat: 1, idempotencyKey: `e2e-${slug}` } } });
      expect(done.ok(), await done.text()).toBe(true);
    };
    const moved = async (page: Page, from: string) => {
      await expect.poll(() => new URL(page.url()).pathname, { timeout: 60_000 }).not.toContain(from);
      return new URL(page.url()).pathname.split("/").pop()!;
    };

    // Rematch: the phone moves to the new table.
    await concede();
    await a.getByTestId("rematch-button").click();
    await b.getByTestId("rematch-accept").click();
    slug = await moved(a, slug);
    await showsPhone(a, "feed-0");
    await showsPhone(b, "feed-0");
    await shot(a, "7-rematch-phone-moved");
    // The real follow and preview answers brought the phone here, with the right recording notice.
    expect(follows).toContain("pair");
    expect(previews).toEqual([recorded, recorded]);
    await saysRecorded();

    // The opponent opens the lobby first and the owner's screen is moved there with no press of their own (the DuelCam
    // Activity does that): the phone stays until its player asks for it.
    await concede();
    const old = slug;
    await b.getByTestId("rematch-lobby").click();
    slug = await moved(b, old);
    await a.goto(`/duels/remote/${slug}`);
    await expect(a.getByTestId("lobby-phone-again")).toBeVisible({ timeout: 60_000 });
    await expect(mobile.getByTestId("phone-waiting")).toBeVisible();
    await shot(a, "8-lobby-use-my-phone-again");
    await a.getByTestId("lobby-phone-again").click();
    await showsPhone(a, "lobby-seat-cam-0");
    await showsPhone(b, "lobby-seat-cam-0");
    await expect(a.getByTestId("lobby-phone-again")).toHaveCount(0);
    await shot(a, "9-lobby-phone-back");
    expect(codes.length, "no new code after the scan").toBe(codesAfterScan);

    // A second phone replaces the first. The video server is silent, so the PC warns directly with the new code.
    const relay = relayProcess();
    const unconfirmed = a.getByTestId("camera-off-unconfirmed"), retry = unconfirmed.getByRole("button", { name: "Try again" });
    let replacement: string | null = null;
    process.kill(relay, "SIGSTOP");
    try {
      await a.getByTestId("pair-phone").click(); // "Replace phone"
      await expect(a.getByTestId("phone-qr")).toBeVisible({ timeout: 30_000 });
      await expect(unconfirmed).toBeVisible({ timeout: 5_000 });
      replacement = await a.getByTestId("phone-pair-url").getAttribute("href");
      await shot(a, "9a-lobby-replace-unconfirmed");
    } finally { process.kill(relay, "SIGCONT"); }
    await retry.click({ timeout: 2000 }).catch(() => undefined);
    await expect(unconfirmed).toHaveCount(0, { timeout: 30_000 });
    const second = await phone2.newPage();
    await second.goto(replacement!);
    await second.getByTestId("phone-link-start").click({ timeout: 60_000 });
    await showsPhone(a, "lobby-seat-cam-0", SECOND_PHONE_COLOR);
    await showsPhone(b, "lobby-seat-cam-0", SECOND_PHONE_COLOR);
    const out = mobile.getByText(/This phone was disconnected|Another camera took over/);
    await expect(out).toBeVisible({ timeout: 60_000 });
    await expect(mobile.getByTestId("phone-preview")).toHaveCount(0);
    // The first phone reloads: it does not take the seat back.
    await mobile.reload();
    await expect(mobile.getByTestId("phone-camera-page")).toBeVisible();
    await mobile.waitForTimeout(8_000);
    await expect(mobile.getByTestId("phone-preview")).toHaveCount(0);
    await showsPhone(a, "lobby-seat-cam-0", SECOND_PHONE_COLOR);
    await showsPhone(b, "lobby-seat-cam-0", SECOND_PHONE_COLOR);
    await shot(mobile, "9a2-first-phone-after-reload");
    expect(codes.length, "one new code, from Replace phone").toBe(codesAfterScan + 1);

    // Unpair while the video relay does not answer (the ws server is stopped): the removal is not confirmed, so the PC
    // keeps the phone, also after a reload, and offers a retry. A table that the player opens then has its webcam.
    const tableA = slug;
    const createdB = await ownerPc.request.post("/api/remote", { data: { gameId: "ygo", seatCount: 2, visibility: "public", bestOf: 1 } });
    expect(createdB.status(), await createdB.text()).toBe(201);
    const tableB = (await createdB.json()).slug as string;
    const pc = await ownerPc.newPage();
    const ownVideo = async () => {
      await expect(pc.getByTestId("lobby-cam-start")).toBeVisible({ timeout: 60_000 });
      await pc.getByTestId("lobby-cam-start").click();
      await showsPhone(pc, "lobby-seat-cam-0", WEBCAM_COLOR);
    };
    process.kill(relay, "SIGSTOP");
    try {
      await a.getByTestId("lobby-phone-unpair").click();
      await expect(unconfirmed).toBeVisible({ timeout: 30_000 });
      await expect(a.getByTestId("lobby-phone-unpair")).toBeVisible();
      await a.reload();
      await expect(unconfirmed).toBeVisible({ timeout: 60_000 });
      await expect(a.getByTestId("lobby-phone-unpair")).toBeVisible();
      await shot(a, "9b-lobby-revoke-unconfirmed");
      await pc.goto(`/duels/remote/${tableB}`);
      await expect(pc.getByTestId("camera-off-unconfirmed")).toContainText(`table ${tableA}`, { timeout: 60_000 });
      await ownVideo();
      await shot(pc, "9c-other-table-webcam");
      const again = a.waitForResponse(response => response.url().endsWith("/phone/confirm-removal"), { timeout: 30_000 });
      await retry.click();
      expect((await again).status()).toBe(503);
      await expect(unconfirmed).toBeVisible();
    } finally { process.kill(relay, "SIGCONT"); }
    // The relay is back: the retry confirms it (the server's own cleanup loop can be first).
    await retry.click({ timeout: 2000 }).catch(() => undefined);
    await expect(unconfirmed).toHaveCount(0, { timeout: 30_000 });
    await expect(a.getByTestId("lobby-phone-unpair")).toHaveCount(0);
    await losesPhone(b, "lobby-seat-cam-0", SECOND_PHONE_COLOR);
    await expect(second.getByText("This phone was disconnected")).toBeVisible({ timeout: 60_000 });
    await shot(second, "10-phone-revoked");

    // The other table: the website webcam starts, stops and starts again, for a relay player and a WebRTC spectator.
    const guestB = await guest.newPage(), watch = await spectator.newPage();
    expect((await guest.request.post(`/api/remote/${tableB}/seat`, { data: { seat: 1 } })).ok()).toBe(true);
    expect((await spectator.request.post(`/api/remote/${tableB}/spectate`, { data: {} })).ok()).toBe(true);
    await Promise.all([guestB.goto(`/duels/remote/${tableB}`), watch.goto(`/duels/remote/${tableB}`), pc.reload()]);
    const start = pc.getByTestId("lobby-cam-start");
    await expect(start.or(pc.getByTestId("lobby-cam-stop"))).toBeVisible();
    if (await start.isVisible()) await start.click();
    await showsPhone(guestB, "lobby-seat-cam-0", WEBCAM_COLOR);
    await showsPhone(watch, "spectator-cam-0", WEBCAM_COLOR);
    for (let round = 1; round <= 2; round++) {
      await pc.getByTestId("lobby-cam-stop").click();
      await losesPhone(guestB, "lobby-seat-cam-0", WEBCAM_COLOR);
      await losesPhone(watch, "spectator-cam-0", WEBCAM_COLOR);
      await ownVideo();
      await showsPhone(guestB, "lobby-seat-cam-0", WEBCAM_COLOR);
      await showsPhone(watch, "spectator-cam-0", WEBCAM_COLOR);
    }
    await pc.getByTestId("lobby-cam-stop").click();
    await losesPhone(guestB, "lobby-seat-cam-0", WEBCAM_COLOR);
    await pc.close();

    // The Discord webcam companion: its link opened on the phone page goes to the computer page, and stays unused.
    allowSpectatorRelay = true;
    markDiscordTable(tableB);
    const companionLink = async () => {
      const issued = await ownerPc.request.post(`/api/remote/${tableB}/phone`, { data: { kind: "desktop" } });
      expect(issued.status(), await issued.text()).toBe(201);
      return `/duels/remote/${tableB}/cam#pair=${encodeURIComponent((await issued.json()).token)}`;
    };
    const link = await companionLink(), wrong = await phone.newPage();
    await wrong.goto(link);
    await expect(wrong.getByTestId("desktop-camera-page")).toBeVisible({ timeout: 60_000 });
    await expect(wrong.getByTestId("desktop-camera-confirm")).toBeVisible();
    await shot(wrong, "10a-desktop-link-on-phone");
    await wrong.close();
    // Start, Stop, and start again with a new link.
    const companion = await ownerPc.newPage();
    const runCompanion = async (target: string) => {
      await companion.goto("about:blank");
      await companion.goto(`${target}&mode=desktop`);
      await companion.getByTestId("desktop-camera-confirm").click({ timeout: 60_000 });
      await showsPhone(guestB, "lobby-seat-cam-0", WEBCAM_COLOR);
      await showsPhone(watch, "spectator-cam-0", WEBCAM_COLOR);
    };
    await runCompanion(link);
    await companion.getByTestId("desktop-camera-stop").click();
    await losesPhone(guestB, "lobby-seat-cam-0", WEBCAM_COLOR);
    await losesPhone(watch, "spectator-cam-0", WEBCAM_COLOR);
    await runCompanion(await companionLink());
    await expect(companion.getByTestId("earlier-camera-unconfirmed")).toHaveCount(0);
    await companion.getByTestId("desktop-camera-stop").click();
    await losesPhone(guestB, "lobby-seat-cam-0", WEBCAM_COLOR);
    await Promise.all([companion.close(), guestB.close(), watch.close()]);

    // Quit match is final: pair again, duel, quit. The phone does not go to another table.
    // The PC goes back to Webcam and makes no code by itself; choosing Phone gives a new one.
    await expect(a.getByRole("radio", { name: "Webcam" })).toBeChecked({ timeout: 60_000 });
    expect(codes.length, "no code made by itself").toBe(codesAfterScan + 1);
    await a.getByRole("radio", { name: "Phone" }).click({ force: true });
    await expect(a.getByTestId("phone-qr")).toBeVisible();
    const again = await a.getByTestId("phone-pair-url").getAttribute("href");
    await mobile.goto("about:blank");
    await mobile.goto(again!);
    await mobile.getByTestId("phone-link-start").click({ timeout: 60_000 });
    await showsPhone(b, "lobby-seat-cam-0");
    await expect(a.getByTestId("ready")).toBeEnabled({ timeout: 60_000 });
    await a.getByTestId("ready").click();
    await expect(b.getByTestId("lobby-cam-stop").or(b.getByTestId("lobby-cam-start"))).toBeVisible();
    if (await b.getByTestId("lobby-cam-start").isVisible()) await b.getByTestId("lobby-cam-start").click();
    await expect(b.getByTestId("ready")).toBeEnabled({ timeout: 60_000 });
    await b.getByTestId("ready").click();
    await expect(a.getByTestId("start")).toBeEnabled({ timeout: 60_000 });
    expect((await spectator.request.post(`/api/remote/${slug}/spectate`, { data: {} })).ok()).toBe(true);
    allowSpectatorRelay = false;
    const viewer = await spectator.newPage();
    await viewer.goto(`/duels/remote/${slug}`);
    await a.getByTestId("start").click();
    await showsPhone(b, "feed-0");
    await showsPhone(viewer, "feed-0");

    await a.getByTestId("log-button").click(); await a.getByTestId("drawer-tab-settings").click();
    const cameraSwitch = a.getByTestId("camera-switch");
    await expect(cameraSwitch).toHaveAttribute("aria-checked", "true");
    process.kill(relay, "SIGSTOP");
    try {
      await cameraSwitch.click();
      await a.waitForTimeout(1_500);
      await expect(cameraSwitch).toHaveAttribute("aria-checked", "true");
      await expect(unconfirmed).toBeVisible({ timeout: 30_000 });
      await expect(cameraSwitch).toHaveAttribute("aria-checked", "true");
      await shot(a, "10b-camera-off-unconfirmed");
    } finally { process.kill(relay, "SIGCONT"); }
    await retry.click({ timeout: 2000 }).catch(() => undefined);
    await expect(unconfirmed).toHaveCount(0, { timeout: 30_000 });
    await expect(cameraSwitch).toHaveAttribute("aria-checked", "false");
    await shot(a, "10c-camera-off");
    await losesPhone(b, "feed-0");
    await losesPhone(viewer, "feed-0");
    await expect(mobile.getByText("This phone was disconnected")).toBeVisible({ timeout: 60_000 });
    // The phone pairs again in the same duel, with a new code.
    const renewed = await owner.request.post(`/api/remote/${slug}/phone`, { data: {} });
    expect(renewed.status(), await renewed.text()).toBe(201);
    await mobile.goto("about:blank");
    await mobile.goto(`/duels/remote/${slug}/cam#pair=${encodeURIComponent((await renewed.json()).token)}`);
    await mobile.getByTestId("phone-link-start").click({ timeout: 60_000 });
    await showsPhone(b, "feed-0");
    await showsPhone(viewer, "feed-0");
    const live = await (await owner.request.get(`/api/remote/${slug}`)).json();
    const quit = await owner.request.post(`/api/remote/${slug}/actions`, { data: { baseSeq: live.lastSeq, action: { type: "player.leave", actorSeat: 0, quitMatch: true, idempotencyKey: `e2e-quit-${slug}` } } });
    expect(quit.ok(), await quit.text()).toBe(true);
    await expect(mobile.getByText("This phone was disconnected")).toBeVisible({ timeout: 60_000 });
    await expect(mobile.getByTestId("phone-preview")).toHaveCount(0);
    await shot(mobile, "11-phone-after-quit");
  } finally { await Promise.allSettled(contexts.map(context => context.close())); }
});
