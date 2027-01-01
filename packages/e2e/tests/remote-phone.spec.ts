import { expect, test, type BrowserContext, type Page } from "@playwright/test";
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

test("the owner's phone is the table camera: gate, duel, lost and back, rematch and lobby with no new scan; others get nothing", async ({ browser }) => {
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

    const created = await owner.request.post("/api/remote", { data: { gameId: "ygo", seatCount: 2, visibility: "public" } });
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
    await mobile.goto(url!);
    await mobile.getByTestId("phone-link-start").click({ timeout: 120_000 });
    await expect(mobile.getByTestId("phone-connection")).toContainText(/connected/, { timeout: 60_000 });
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

    // The phone page goes away (a locked or closed phone), then comes back: no new scan.
    await mobile.goto("about:blank");
    await expect(a.getByTestId("phone-lost")).toBeVisible({ timeout: 60_000 });
    await expect(b.getByTestId("phone-lost-0")).toBeVisible({ timeout: 60_000 });
    await shot(a, "5-duel-phone-stopped"); await shot(b, "6-duel-opponent-notice");
    await mobile.goBack();
    await showsPhone(a, "feed-0");
    await showsPhone(b, "feed-0");
    await expect(a.getByTestId("phone-lost")).toHaveCount(0);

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

    // The opponent returns to the lobby first: the phone waits until its player asks for it.
    await concede();
    await b.getByTestId("rematch-lobby").click();
    const join = a.getByTestId("rematch-join-lobby");
    const old = slug;
    await expect.poll(async () => (await join.count()) > 0 || !a.url().includes(old), { timeout: 60_000 }).toBe(true);
    if (a.url().includes(old)) await join.click();
    slug = await moved(a, old);
    await expect(a.getByTestId("lobby-phone-again")).toBeVisible({ timeout: 60_000 });
    await expect(mobile.getByTestId("phone-waiting")).toBeVisible();
    await shot(a, "8-lobby-use-my-phone-again");
    await a.getByTestId("lobby-phone-again").click();
    await showsPhone(a, "lobby-seat-cam-0");
    await showsPhone(b, "lobby-seat-cam-0");
    await expect(a.getByTestId("lobby-phone-again")).toHaveCount(0);
    await shot(a, "9-lobby-phone-back");
    expect(codes.length, "no new code after the scan").toBe(codesAfterScan);

    // Revoke ends it: the phone is no camera any more.
    expect((await owner.request.delete(`/api/remote/${slug}/phone`)).ok()).toBe(true);
    await expect.poll(() => playsPhone(b, "lobby-seat-cam-0")).toBe(false);
  } finally { await Promise.allSettled(contexts.map(context => context.close())); }
});
