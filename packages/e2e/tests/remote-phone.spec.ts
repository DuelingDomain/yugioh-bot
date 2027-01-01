import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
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

const PHONE_COLOR = [210, 110, 20] as const;
/** The phone's camera is a solid color with a moving block, so a feed that shows it can be told from any other. */
const phoneCamera = (context: BrowserContext) => context.addInitScript(color => {
  navigator.mediaDevices.getUserMedia = async () => {
    const canvas = document.createElement("canvas"); canvas.width = 1280; canvas.height = 720;
    const paint = canvas.getContext("2d")!;
    const draw = () => { paint.fillStyle = `rgb(${color})`; paint.fillRect(0, 0, 1280, 720); paint.fillStyle = "#fff"; paint.fillRect((Date.now() / 4) % 1180, 560, 100, 80); };
    draw(); setInterval(draw, 50);
    return canvas.captureStream(20);
  };
}, PHONE_COLOR.join(","));
const noWebcam = (context: BrowserContext) => context.addInitScript(() => {
  navigator.mediaDevices.getUserMedia = async () => { throw new DOMException("No camera", "NotFoundError"); };
  navigator.mediaDevices.enumerateDevices = async () => [];
});

/** The `<video>` in this element plays the phone's picture. */
const playsPhone = (page: Page, testId: string) => page.evaluate(([id, color]) => {
  const video = document.querySelector<HTMLVideoElement>(`[data-testid="${id}"] video`);
  if (!video?.videoWidth) return false;
  const canvas = document.createElement("canvas"); canvas.width = 100; canvas.height = 100;
  const paint = canvas.getContext("2d")!; paint.drawImage(video, 0, 0, 100, 100);
  const [r, g, b] = paint.getImageData(5, 40, 1, 1).data;
  return Math.abs(r! - color[0]!) + Math.abs(g! - color[1]!) + Math.abs(b! - color[2]!) < 90;
}, [testId, PHONE_COLOR] as const);
/** The feed plays the phone and its frames move. */
async function showsPhone(page: Page, testId: string) {
  await expect.poll(() => playsPhone(page, testId), { timeout: 60_000, message: `${testId} plays the phone` }).toBe(true);
  const frames = () => page.locator(`[data-testid="${testId}"] video`).evaluate(node => (node as HTMLVideoElement).getVideoPlaybackQuality().totalVideoFrames);
  const before = await frames();
  await expect.poll(frames, { timeout: 20_000 }).toBeGreaterThan(before + 5);
}

test("the owner's phone is the table camera: gate, duel, lost and back, rematch and lobby with no new scan, revoke, quit; others get nothing", async ({ browser }) => {
  // Set E2E_PHONE_SHOTS to a folder to keep pictures of each step.
  const shots = process.env.E2E_PHONE_SHOTS;
  const shot = async (page: Page, name: string) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png` }); };
  const desktop = { viewport: { width: 1440, height: 900 } };
  const [owner, guest, guestNoCam, phone] = await Promise.all([
    browser.newContext(desktop), browser.newContext(desktop), browser.newContext(desktop),
    browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, permissions: ["camera"] }),
  ]);
  const contexts = [owner, guest, guestNoCam, phone];
  try {
    for (const [context, userId] of [[owner, 101], [guest, 102], [guestNoCam, 102]] as const) await authenticatePlayer(context.request, { userId }, process.env.E2E_AUTH_SECRET!, BASE);
    for (const context of contexts) { await noHmr(context); await relayRoute(context); }
    await noWebcam(owner); await noWebcam(guestNoCam); await phoneCamera(phone);
    // The guest stands for a Discord Activity viewer: no WebRTC, so every picture reaches them over the relay.
    await guest.addInitScript(() => { Object.assign(window, { RTCPeerConnection: null }); });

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

    // Unpair while the video relay does not answer (the ws server is stopped): the removal is not confirmed, so the PC
    // keeps the phone, also after a reload, and offers a retry.
    const relay = Number(readFileSync(join(test.info().outputDir, "../../ws.pid"), "utf8"));
    const unconfirmed = a.getByTestId("camera-off-unconfirmed"), retry = unconfirmed.getByRole("button", { name: "Try again" });
    process.kill(relay, "SIGSTOP");
    try {
      await a.getByTestId("lobby-phone-unpair").click();
      await expect(unconfirmed).toBeVisible({ timeout: 30_000 });
      await expect(a.getByTestId("lobby-phone-unpair")).toBeVisible();
      await a.reload();
      await expect(unconfirmed).toBeVisible({ timeout: 60_000 });
      await expect(a.getByTestId("lobby-phone-unpair")).toBeVisible();
      await shot(a, "9b-lobby-revoke-unconfirmed");
      const again = a.waitForResponse(response => response.url().endsWith("/phone/confirm-removal"), { timeout: 30_000 });
      await retry.click();
      expect((await again).status()).toBe(503);
      await expect(unconfirmed).toBeVisible();
    } finally { process.kill(relay, "SIGCONT"); }
    // The relay is back: the retry confirms it (the server's own cleanup loop can be first).
    await retry.click({ timeout: 2000 }).catch(() => undefined);
    await expect(unconfirmed).toHaveCount(0, { timeout: 30_000 });
    await expect(a.getByTestId("lobby-phone-unpair")).toHaveCount(0);
    await expect.poll(() => playsPhone(b, "lobby-seat-cam-0")).toBe(false);
    await expect(mobile.getByText("This phone was disconnected")).toBeVisible({ timeout: 60_000 });
    await shot(mobile, "10-phone-revoked");

    // Quit match is final: pair again, duel, quit. The phone does not go to another table.
    // The PC goes back to Webcam and makes no code by itself; choosing Phone gives a new one.
    await expect(a.getByRole("radio", { name: "Webcam" })).toBeChecked({ timeout: 60_000 });
    expect(codes.length, "no code made by itself").toBe(codesAfterScan);
    await a.getByRole("radio", { name: "Phone" }).click({ force: true });
    await expect(a.getByTestId("phone-qr")).toBeVisible();
    const again = await a.getByTestId("phone-pair-url").getAttribute("href");
    await mobile.goto("about:blank");
    await mobile.goto(again!);
    await mobile.getByTestId("phone-link-start").click({ timeout: 60_000 });
    await showsPhone(b, "lobby-seat-cam-0");
    await expect(a.getByTestId("ready")).toBeEnabled({ timeout: 60_000 });
    await a.getByTestId("ready").click();
    await expect(b.getByTestId("ready").or(b.getByTestId("lobby-cam-start")).first()).toBeVisible();
    if (await b.getByTestId("lobby-cam-start").isVisible()) await b.getByTestId("lobby-cam-start").click();
    await expect(b.getByTestId("ready")).toBeEnabled({ timeout: 60_000 });
    await b.getByTestId("ready").click();
    await expect(a.getByTestId("start")).toBeEnabled({ timeout: 60_000 });
    await a.getByTestId("start").click();
    await showsPhone(b, "feed-0");
    const live = await (await owner.request.get(`/api/remote/${slug}`)).json();
    const quit = await owner.request.post(`/api/remote/${slug}/actions`, { data: { baseSeq: live.lastSeq, action: { type: "player.leave", actorSeat: 0, quitMatch: true, idempotencyKey: `e2e-quit-${slug}` } } });
    expect(quit.ok(), await quit.text()).toBe(true);
    await expect(mobile.getByText("This phone was disconnected")).toBeVisible({ timeout: 60_000 });
    await expect(mobile.getByTestId("phone-preview")).toHaveCount(0);
    await shot(mobile, "11-phone-after-quit");
  } finally { await Promise.allSettled(contexts.map(context => context.close())); }
});
