import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { authenticatePlayer } from "../stack/login-auth.mjs";
import { startTwoPlayerTable } from "./remote-table";

const BASE = `http://localhost:${process.env.E2E_WEB_PORT ?? 3310}`;
const WS_PORT = process.env.E2E_WS_PORT ?? "3312";

/** The per-seat feed health label and the vision pill are drawn by the classic table layout only; the Command Deck (default) has neither. */
const classicLayout = (context: BrowserContext) => context.addInitScript(() => localStorage.setItem("dd-duelcam-ui", "classic"));

test("two seated browsers exchange field video, detect stalled frames and reconnect", async ({ browser }) => {
  test.setTimeout(300_000);
  const alice = await browser.newContext(); const bob = await browser.newContext();
  try {
    for (const [context, userId] of [[alice, 101], [bob, 102]] as const) {
      await authenticatePlayer(context.request, { userId }, process.env.E2E_AUTH_SECRET!, BASE);
      await classicLayout(context);
      // Test the real RTP stall, without adding production-only test controls.
      await context.addInitScript(() => {
        const reset = { hold: false };
        Object.assign(window, { cameraReset: reset });
        const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getUserMedia = async constraints => {
          const stream = await capture(constraints);
          for (const track of stream.getVideoTracks()) {
            const capabilities = track.getCapabilities.bind(track), settings = track.getSettings.bind(track), apply = track.applyConstraints.bind(track);
            const controls = { exposureMode: 'continuous', exposureTime: 120 };
            track.getCapabilities = () => ({ ...capabilities(), exposureMode: ['continuous', 'manual'], exposureTime: { min: 10, max: 1000 } });
            track.getSettings = () => ({ ...settings(), ...controls });
            track.applyConstraints = async value => {
              if (reset.hold && value?.advanced?.some(control => Object.values(control).includes('continuous'))) return new Promise<void>(() => {});
              for (const control of value?.advanced ?? []) Object.assign(controls, control);
              await apply(value);
            };
          }
          return stream;
        };
        // Keep the LiveKit signal sockets so the test can cut them: Chrome's offline mode does not close an open socket.
        const sockets: WebSocket[] = []; const NativeSocket = window.WebSocket;
        Object.assign(window, { signalSockets: sockets });
        window.WebSocket = class extends NativeSocket { constructor(url: string | URL, protocols?: string | string[]) { super(url, protocols); sockets.push(this); } };
        const original = RTCPeerConnection.prototype.addTransceiver;
        const senders: { sender: RTCRtpSender; track: MediaStreamTrack }[] = [];
        Object.assign(window, { videoSenders: senders });
        RTCPeerConnection.prototype.addTransceiver = function (...args) {
          const transceiver = original.apply(this, args);
          if (args[0] instanceof MediaStreamTrack && args[0].kind === "video") senders.push({ sender: transceiver.sender, track: args[0] });
          return transceiver;
        };
      });
    }
    const slug = await startTwoPlayerTable(alice.request, bob.request);
    const a = await alice.newPage(); const b = await bob.newPage();
    await Promise.all([a.goto(`/duels/remote/${slug}`), b.goto(`/duels/remote/${slug}`)]);
    for (const page of [a, b]) {
      await expect(page.getByTestId("remote-table")).toBeVisible();
      await page.getByTestId("camera-on-feed").click();
    }
    const video = (page: Page, seat: number) => page.locator(`[data-testid="feed-${seat}"] video`);
    const frames = (page: Page, seat: number) => video(page, seat).evaluate(node => (node as HTMLVideoElement).getVideoPlaybackQuality().totalVideoFrames);
    const health = (page: Page, seat: number) => page.locator(`[data-hl="${seat}"]`);
    for (const page of [a, b]) for (const seat of [0, 1]) {
      await expect(video(page, seat)).toBeVisible({ timeout: 60_000 });
      await expect.poll(() => frames(page, seat)).toBeGreaterThan(10);
    }
    const size = await video(a, 0).evaluate(node => ({ width: (node as HTMLVideoElement).videoWidth, height: (node as HTMLVideoElement).videoHeight }));
    expect(size.width).toBeGreaterThan(0); expect(size.width).toBeLessThanOrEqual(1920); expect(size.height).toBeLessThanOrEqual(1080);
    await expect(health(b, 0)).toContainText("Good");
    const beforeCancelledLeave = await frames(b, 0);
    await a.evaluate(() => window.dispatchEvent(new Event('beforeunload')));
    await expect.poll(() => video(b, 0).evaluateAll(nodes => nodes.length ? (nodes[0] as HTMLVideoElement).getVideoPlaybackQuality().totalVideoFrames : 0), { timeout: 5_000 }).toBeGreaterThan(beforeCancelledLeave + 15);
    // The Info tab of the drawer lists the same feeds.
    await b.getByTestId("log-button").click(); await b.getByTestId("drawer-tab-info").click();
    await expect(b.getByTestId("log-drawer")).toContainText("E2E Alice");
    await b.keyboard.press("Escape");

    // Alice's sender stops: Bob sees the frozen feed, then it recovers.
    await a.evaluate(async () => {
      const senders = (window as unknown as { videoSenders: { sender: RTCRtpSender; track: MediaStreamTrack }[] }).videoSenders;
      for (const entry of senders) if (entry.sender.track) entry.track = entry.sender.track;
      if (!senders.length) throw new Error("No captured camera sender");
      await Promise.all(senders.map(({ sender }) => sender.replaceTrack(null)));
    });
    await expect(health(b, 0)).toContainText("Frozen");
    await a.evaluate(async () => {
      const senders = (window as unknown as { videoSenders: { sender: RTCRtpSender; track: MediaStreamTrack }[] }).videoSenders;
      await Promise.all(senders.map(({ sender, track }) => sender.replaceTrack(track)));
    });
    await expect(health(b, 0)).toContainText("Good");

    // A short network blip: the SDK keeps the room and Bob's feed keeps moving on Alice's screen.
    await bob.setOffline(true); await b.waitForTimeout(3_000); await bob.setOffline(false);
    await expect(health(b, 0)).toContainText("Good", { timeout: 40_000 });
    const before = await frames(a, 1);
    await expect.poll(() => frames(a, 1), { timeout: 30_000 }).toBeGreaterThan(before + 5);

    // A hard drop: Bob loses the signal socket for good. His screen says so and offers the way back in.
    await bob.setOffline(true);
    await b.evaluate(() => { for (const socket of (window as unknown as { signalSockets: WebSocket[] }).signalSockets) if (socket.url.includes("/rtc")) socket.close(); });
    await expect(health(b, 0)).toContainText(/Reconnecting|No feed/, { timeout: 60_000 });
    await bob.setOffline(false);
    // The SDK resumes by itself when it can. When it gave up, the screen offers the way back in.
    const rejoin = b.getByTestId("camera-on-feed");
    await expect(async () => {
      if (await rejoin.isVisible()) await rejoin.click();
      await expect(health(b, 0)).toContainText("Good", { timeout: 2_000 });
    }).toPass({ timeout: 90_000, intervals: [1_000] });
    const afterJoin = await frames(a, 1);
    await expect.poll(() => frames(a, 1), { timeout: 30_000 }).toBeGreaterThan(afterJoin + 5);

    // A stalled UVC reset must not delay LiveKit's leave message on tab close.
    await expect(video(b, 0)).toBeVisible();
    await a.evaluate(() => { (window as unknown as { cameraReset: { hold: boolean } }).cameraReset.hold = true; });
    const leaving = Date.now();
    await a.close();
    await expect(video(b, 0)).toHaveCount(0, { timeout: 2_000 });
    console.info(`Remote camera leave observed in ${Date.now() - leaving} ms`);
    // Camera off is in the drawer Settings tab.
    await b.getByTestId("log-button").click(); await b.getByTestId("drawer-tab-settings").click();
    await b.getByTestId("camera-switch").click();
    await expect(video(b, 1)).toHaveCount(0);
    expect(await b.evaluate(() => (window as unknown as { videoSenders: { track: MediaStreamTrack }[] }).videoSenders.every(({ track }) => track.readyState === "ended"))).toBe(true);
  } finally { await Promise.allSettled([alice.close(), bob.close()]); }
});

// Stands in for a loaded card reader: Alice's real controller still sends (rate limit, fps, size), and only the reader fields are rewritten on the wire.
test("a peer and a spectator see each player's vision speed on that player's feed", async ({ browser }) => {
  test.setTimeout(240_000);
  const alice = await browser.newContext(), bob = await browser.newContext(), watcher = await browser.newContext();
  try {
    await alice.addInitScript(() => {
      const dec = new TextDecoder(), enc = new TextEncoder();
      const varint = (b: Uint8Array, at: number): [number, number] => { let v = 0, s = 0, c: number, i = at; do { c = b[i++]!; v += (c & 127) * 2 ** s; s += 7; } while (c & 128); return [v, i]; };
      const lenBytes = (n: number) => { const o: number[] = []; while (n > 127) { o.push((n & 127) | 128); n = Math.floor(n / 128); } o.push(n); return o; };
      const walk = (b: Uint8Array): Uint8Array | null => {
        const out: Uint8Array[] = []; let i = 0, changed = false;
        while (i < b.length) {
          const start = i; let tag: number; [tag, i] = varint(b, i); const wire = tag & 7;
          if (wire === 0) { [, i] = varint(b, i); out.push(b.subarray(start, i)); }
          else if (wire === 1 || wire === 5) { i += wire === 1 ? 8 : 4; out.push(b.subarray(start, i)); }
          else if (wire === 2) {
            let n: number; [n, i] = varint(b, i); if (i + n > b.length) return null; const body = b.subarray(i, i + n); i += n;
            let next: Uint8Array = body;
            if (body[0] === 0x7b && body[body.length - 1] === 0x7d) {
              try { const report = JSON.parse(dec.decode(body)); if (typeof report.b === "string" && "d" in report) next = enc.encode(JSON.stringify({ ...report, b: "g", m: 82 })); } catch { /* not a vision report */ }
            } else next = walk(body) ?? body;
            if (next !== body) { changed = true; out.push(Uint8Array.from([...lenBytes(tag), ...lenBytes(next.length)]), next); } else out.push(b.subarray(start, i));
          } else return null;
        }
        if (!changed) return b;
        const joined = new Uint8Array(out.reduce((sum, part) => sum + part.length, 0)); let at = 0; for (const part of out) { joined.set(part, at); at += part.length; } return joined;
      };
      const proto = RTCDataChannel.prototype as unknown as { send(this: RTCDataChannel, data: unknown): void };
      const send = proto.send;
      proto.send = function (this: RTCDataChannel, data: unknown) {
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
        const next = bytes && walk(bytes);
        return send.call(this, next && next !== bytes ? next : data);
      };
    });
    for (const [context, userId] of [[alice, 101], [bob, 102], [watcher, 105]] as const) await authenticatePlayer(context.request, { userId }, process.env.E2E_AUTH_SECRET!, BASE);
    for (const context of [alice, bob, watcher]) await classicLayout(context);
    const slug = await startTwoPlayerTable(alice.request, bob.request, "public");
    expect((await watcher.request.post(`/api/remote/${slug}/spectate`, { data: {} })).ok()).toBe(true);
    const a = await alice.newPage(), b = await bob.newPage(), w = await watcher.newPage();
    await Promise.all([a.goto(`/duels/remote/${slug}`), b.goto(`/duels/remote/${slug}`), w.goto(`/duels/remote/${slug}`)]);
    for (const [page, seat] of [[a, 0], [b, 1]] as const) {
      await expect(page.getByTestId("remote-table")).toBeVisible();
      // The first click can land before the table video controller is ready, so click again until the own camera shows.
      await expect(async () => {
        const on = page.getByTestId("camera-on-feed");
        if (await on.count()) await on.click();
        await expect(page.locator(`[data-testid="feed-${seat}"] video`)).toBeVisible({ timeout: 5_000 });
      }).toPass({ timeout: 90_000, intervals: [2_000] });
    }
    const chip = (page: Page) => page.locator('[data-testid="feed-col-0"] [data-testid="peer-vision"]').first();
    // The pill has one short status. The numbers are in its tooltip, which is always in the page.
    const details = (page: Page) => page.getByTestId("peer-vision-details").first();
    // Auto-detect is off by default, so the pill says "Tap mode"; the reader speed stays in its tooltip.
    await expect(chip(b)).toContainText("Tap mode", { timeout: 90_000 });
    await expect(details(b)).toContainText("GPU · 82 ms", { timeout: 90_000 });
    await expect(details(w)).toContainText("GPU · 82 ms", { timeout: 90_000 });
    await expect(details(w)).toContainText(/Alice's computer.*Last read: about 82 ms/);
    // Your own feed carries no chip, and a seat without video shows none.
    await expect(a.locator('[data-testid="feed-col-0"] [data-testid="peer-vision"]')).toHaveCount(0);
    await expect(b.locator('[data-testid="feed-col-1"] [data-testid="peer-vision"]')).toHaveCount(0);
  } finally { await Promise.allSettled([alice.close(), bob.close(), watcher.close()]); }
});

// Each camera source has its own color, so a feed shows which source it plays.
const SOURCES = { aliceWeb: [30, 60, 200], alicePhone: [210, 110, 20], bobPhone: [20, 150, 60] } as const;
type Source = keyof typeof SOURCES;

/** A canvas in place of the webcam: a solid color, the source name and a moving block with a clock. */
async function fakeCamera(context: BrowserContext, source: Source) {
  await context.addInitScript(([name, color]) => {
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async constraints => {
      if (!constraints?.video) return real(constraints);
      const canvas = document.createElement("canvas"); canvas.width = 1280; canvas.height = 720;
      const paint = canvas.getContext("2d")!;
      const draw = () => {
        paint.fillStyle = `rgb(${color})`; paint.fillRect(0, 0, 1280, 720);
        paint.fillStyle = "#fff"; paint.font = "bold 90px sans-serif"; paint.textAlign = "center";
        paint.fillText(String(name), 640, 330);
        paint.fillText(new Date().toISOString().slice(14, 22), 640, 450);
        paint.fillRect((Date.now() / 4) % 1180, 560, 100, 80);
      };
      draw(); setInterval(draw, 50);
      return canvas.captureStream(20);
    };
  }, [source, SOURCES[source].join(",")] as const);
}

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
async function relayRoute(context: BrowserContext) {
  await context.addInitScript(port => {
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) { super(String(url).replace(/:\d+\/remote-video/, `:${port}/remote-video`), protocols); }
    };
  }, WS_PORT);
}

/** What the `<video>` in this element plays now: the source by color, or "none". */
const playing = (page: Page, testId: string): Promise<Source | "none"> => page.evaluate(([id, sources]) => {
  const video = document.querySelector<HTMLVideoElement>(`[data-testid="${id}"] video`);
  if (!video?.videoWidth) return "none";
  const canvas = document.createElement("canvas"); canvas.width = 100; canvas.height = 100;
  const paint = canvas.getContext("2d")!; paint.drawImage(video, 0, 0, 100, 100);
  const [r, g, b] = paint.getImageData(5, 40, 1, 1).data;
  const match = Object.entries(sources).find(([, [sr, sg, sb]]) => Math.abs(r! - sr) + Math.abs(g! - sg) + Math.abs(b! - sb) < 90);
  return match ? match[0] : "none";
}, [testId, SOURCES] as const) as Promise<Source | "none">;
const frameCount = (page: Page, testId: string) => page.locator(`[data-testid="${testId}"] video`).evaluate(node => (node as HTMLVideoElement).getVideoPlaybackQuality().totalVideoFrames);

/** The feed plays this source and its frames move. */
async function shows(page: Page, testId: string, source: Source) {
  await expect.poll(() => playing(page, testId), { timeout: 60_000, message: `${testId} plays ${source}` }).toBe(source);
  const before = await frameCount(page, testId);
  await expect.poll(() => frameCount(page, testId), { timeout: 20_000 }).toBeGreaterThan(before + 5);
}

test("a website webcam and clients without WebRTC see and read each other, in the lobby and the duel", async ({ browser }) => {
  test.setTimeout(600_000);
  // Set E2E_CROSS_VIDEO_SHOTS to a folder to keep pictures of each step.
  const shots = process.env.E2E_CROSS_VIDEO_SHOTS;
  const shot = async (page: Page, name: string) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png` }); };
  const view = { viewport: { width: 1440, height: 900 } };
  const [alice, bob, watcher, bobPhone, alicePhone] = await Promise.all([1, 2, 3, 4, 5].map(() => browser.newContext(view))) as [BrowserContext, BrowserContext, BrowserContext, BrowserContext, BrowserContext];
  const contexts = [alice, bob, watcher, bobPhone, alicePhone];
  try {
    for (const [context, userId] of [[alice, 101], [bob, 102], [watcher, 105]] as const) await authenticatePlayer(context.request, { userId }, process.env.E2E_AUTH_SECRET!, BASE);
    // The HMR route first: the relay rewrite then wraps the socket class that Playwright installs.
    for (const context of contexts) { await noHmr(context); await relayRoute(context); }
    // Alice is a website player with WebRTC. Bob and the watcher stand in for Discord Activity clients without it.
    // Null both names: the WebRTC adapter inside livekit-client restores `RTCPeerConnection` from the webkit one.
    for (const context of [bob, watcher]) await context.addInitScript(() => { for (const key of ["RTCPeerConnection", "webkitRTCPeerConnection"]) Object.defineProperty(window, key, { value: null, configurable: true, writable: true }); });
    await fakeCamera(alice, "aliceWeb"); await fakeCamera(bobPhone, "bobPhone"); await fakeCamera(alicePhone, "alicePhone");
    // Alice's card reader is a stand-in (this stack has no vision models): it answers Dark Magician for any point on her feed.
    await alice.addInitScript(() => { Object.assign(window, { __e2eRecognize: async () => ({ candidates: [{ cardId: 46986414, name: "Dark Magician", score: 0.95 }], tier: "sure", faceDown: false, covered: false }) }); });
    // Count the capture calls of Alice's page: the relay copy must not open the camera a second time.
    await alice.addInitScript(() => {
      const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      Object.assign(window, { cameraOpens: 0 });
      navigator.mediaDevices.getUserMedia = constraints => { if (constraints?.video) (window as unknown as { cameraOpens: number }).cameraOpens++; return open(constraints); };
    });

    const created = await alice.request.post("/api/remote", { data: { gameId: "ygo", seatCount: 2, visibility: "public" } });
    expect(created.status(), await created.text()).toBe(201);
    const slug = (await created.json()).slug as string;
    expect((await bob.request.post(`/api/remote/${slug}/seat`, { data: { seat: 1 } })).ok()).toBe(true);
    expect((await watcher.request.post(`/api/remote/${slug}/spectate`, { data: {} })).ok()).toBe(true);
    const a = await alice.newPage(), b = await bob.newPage(), w = await watcher.newPage();
    await Promise.all([a.goto(`/duels/remote/${slug}`), b.goto(`/duels/remote/${slug}`), w.goto(`/duels/remote/${slug}`)]);

    for (const page of [b, w]) expect(await page.evaluate(() => typeof window.RTCPeerConnection)).not.toBe("function");

    // Lobby: the website webcam reaches both clients without WebRTC, and the camera gate counts it.
    const cameraLive = async () => ((await (await bob.request.get(`/api/remote/${slug}/cameras`)).json()).live as number[]).includes(0);
    await a.getByTestId("lobby-cam-start").click();
    await shows(b, "lobby-seat-cam-0", "aliceWeb");
    await shows(w, "spectator-cam-0", "aliceWeb");
    await expect.poll(cameraLive).toBe(true);
    await shot(b, "1-lobby-activity-player-sees-website-webcam"); await shot(w, "2-lobby-activity-spectator-sees-website-webcam");

    // Bob's camera is the browser page outside Discord. Alice (WebRTC) and the watcher see it.
    const pair = async (context: BrowserContext, phone: BrowserContext) => {
      const issued = await context.request.post(`/api/remote/${slug}/phone`, { data: {} });
      expect(issued.ok(), await issued.text()).toBe(true);
      const page = await phone.newPage();
      await page.goto(`/duels/remote/${slug}/cam?pair=${encodeURIComponent((await issued.json()).token)}`);
      await page.getByTestId("phone-link-start").click();
      return page;
    };
    await pair(bob, bobPhone);
    await shows(a, "lobby-seat-cam-1", "bobPhone");
    await shows(w, "spectator-cam-1", "bobPhone");
    await shot(a, "3-lobby-website-player-sees-activity-camera");

    // Stop sharing and share again.
    await a.getByTestId("lobby-cam-stop").click();
    await expect.poll(() => playing(b, "lobby-seat-cam-0")).toBe("none");
    await expect.poll(() => playing(w, "spectator-cam-0")).toBe("none");
    await expect(b.getByTestId("lobby-seat-cam-0")).not.toContainText("It does not show in Discord");
    await shot(b, "4-lobby-after-stop-sharing");
    await a.getByTestId("lobby-cam-start").click();
    await shows(b, "lobby-seat-cam-0", "aliceWeb");

    // Start: the same camera stays on at the table.
    for (const api of [alice.request, bob.request]) {
      const decks = (await (await api.get("/api/decks")).json()).decks as { id: number }[];
      expect((await api.post(`/api/remote/${slug}/deck`, { data: { savedDeckId: decks[0]!.id } })).ok()).toBe(true);
      const ready = await api.post(`/api/remote/${slug}/ready`, { data: { ready: true } });
      expect(ready.ok(), await ready.text()).toBe(true);
    }
    const started = await alice.request.post(`/api/remote/${slug}/start`, { data: {} });
    expect(started.ok(), await started.text()).toBe(true);
    await shows(b, "feed-0", "aliceWeb");
    await shows(w, "feed-0", "aliceWeb");
    await shows(a, "feed-1", "bobPhone");
    await shot(b, "5-duel-activity-player"); await shot(w, "6-duel-activity-spectator"); await shot(a, "7-duel-website-player");

    // Card click: Bob (no WebRTC) asks Alice's reader over the relay and gets the card.
    const feed = b.locator('[data-testid="feed-0"] video');
    await expect(async () => {
      if (await b.getByTestId("card-popover").isVisible()) return;
      const box = (await feed.boundingBox())!;
      await b.mouse.click(box.x + box.width * 0.4, box.y + box.height * 0.5);
      await expect(b.getByTestId("popover-name")).toHaveText("Dark Magician", { timeout: 8_000 });
    }).toPass({ timeout: 90_000, intervals: [2_000] });
    await shot(b, "8-duel-activity-card-read"); await b.keyboard.press("Escape");

    const cameraOn = async (page: Page) => {
      const on = page.getByTestId("camera-on-feed");
      if (await on.count()) await on.click({ timeout: 2_000 }).catch(() => undefined);
    };
    // Camera off and on again at the table.
    const cameraSwitch = async () => {
      await a.getByTestId("log-button").click(); await a.getByTestId("drawer-tab-settings").click();
      await a.getByTestId("camera-switch").click(); await a.keyboard.press("Escape");
    };
    await cameraSwitch();
    await expect.poll(() => playing(b, "feed-0")).toBe("none");
    await expect.poll(() => playing(w, "feed-0")).toBe("none");
    await shot(b, "9-duel-website-camera-off");
    await cameraSwitch();
    await expect(async () => { await cameraOn(a); await shows(b, "feed-0", "aliceWeb"); }).toPass({ timeout: 90_000 });

    // Reload on each side.
    await a.reload();
    await expect(async () => { await cameraOn(a); expect(await playing(b, "feed-0")).toBe("aliceWeb"); }).toPass({ timeout: 90_000, intervals: [2_000] });
    await shows(b, "feed-0", "aliceWeb");
    await b.reload();
    await shows(b, "feed-0", "aliceWeb");
    await shows(a, "feed-1", "bobPhone");
    await shot(b, "10-duel-after-reloads");

    // Handoff: Alice moves to the browser camera page, then back to the webcam in the table page.
    await pair(alice, alicePhone);
    await shows(b, "feed-0", "alicePhone");
    await shows(w, "feed-0", "alicePhone");
    await shot(b, "11-duel-handoff-to-camera-page");
    expect((await alice.request.delete(`/api/remote/${slug}/phone`)).ok()).toBe(true);
    expect((await alice.request.patch(`/api/remote/${slug}/phone`, { data: { mode: "webcam" } })).ok()).toBe(true);
    await expect(async () => { await cameraOn(a); expect(await playing(b, "feed-0")).toBe("aliceWeb"); }).toPass({ timeout: 90_000, intervals: [2_000] });
    await shows(b, "feed-0", "aliceWeb");
    await shows(w, "feed-0", "aliceWeb");
    await shot(b, "12-duel-handoff-back-to-webcam");
    // One capture for this page load: the relay copy reads the published track.
    expect(await a.evaluate(() => (window as unknown as { cameraOpens: number }).cameraOpens)).toBeLessThanOrEqual(2);
  } finally { await Promise.allSettled(contexts.map(context => context.close())); }
});
