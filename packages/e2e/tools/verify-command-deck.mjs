import { chromium, expect } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Run against an already running, authorized local stack and auth bridge.
const output = process.env.COMMAND_DECK_EVIDENCE_DIR ?? '/tmp/command-deck-evidence';
const origin = process.env.COMMAND_DECK_ORIGIN ?? 'http://localhost:3000';
const bridge = process.env.COMMAND_DECK_AUTH_BRIDGE ?? 'http://localhost:3098';
const rooms = { match: 'qbw8skz7', solo: process.env.COMMAND_DECK_SOLO_SLUG ?? 'tl9tw0zb', multi: process.env.COMMAND_DECK_MULTI_SLUG ?? 'tup951ig' };
const browser = await chromium.launch({ headless: true, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
const verifyMode = process.env.COMMAND_DECK_VERIFY_MODE ?? "all";
const results = [];
const errors = [];
const rect = locator => locator.boundingBox();
async function check(page, label) {
  const state = await page.evaluate(() => {
    const app = document.querySelector('[data-testid="remote-table"]');
    const visible = el => !!el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
    const controls = [...(app?.querySelectorAll('[data-testid="cd-top-hud"] button, [data-testid="cd-dock-wrap"] button') ?? [])].filter(visible);
    const clipped = controls.filter(el => { const r = el.getBoundingClientRect(); return r.x < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1; }).map(el => el.getAttribute('data-testid') ?? el.textContent);
    const issues = [...document.querySelectorAll('nextjs-portal')].flatMap(el => [...(el.shadowRoot?.querySelectorAll('[data-issues-count]') ?? [])].map(n => n.textContent));
    return { width: innerWidth, height: innerHeight, overflow: document.documentElement.scrollWidth > innerWidth || (app?.scrollWidth ?? 0) > innerWidth, clipped, issues };
  });
  expect(state.overflow, `${label}: overflow`).toBe(false);
  expect(state.clipped, `${label}: clipped controls`).toEqual([]);
  expect(state.issues.filter(text => Number(text) > 0), `${label}: Next issues`).toEqual([]);
  results.push({ label, ...state });
}
async function cleanCamera(page) {
  for (const seat of await page.locator('[data-testid^="seat-"][data-view]').all()) {
    expect(await seat.locator('header, [class*="fside"], [class*="ptrack"], [class*="feedTagRow"], [class*="toolsBar"]').count()).toBe(0);
  }
  await expect(page.getByTestId('phase-track')).toHaveCount(1);
  const stage = await rect(page.getByTestId('cd-stage'));
  expect(stage.x).toBe(0); expect(stage.y).toBe(0);
  const size = page.viewportSize(); expect(stage.width).toBe(size.width); expect(stage.height).toBe(size.height);
}
try {
  if (verifyMode !== "interactions") {
  for (const viewport of [{ width: 1280, height: 720 }, { width: 1440, height: 900 }, { width: 1920, height: 1080 }]) {
    const key = `${viewport.width}x${viewport.height}`;
    const dir = path.join(output, key); await mkdir(dir, { recursive: true });
    const context = await browser.newContext({ viewport, permissions: ['camera', 'microphone'] });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push({ key, type: 'pageerror', message: error.message }));
    page.on('console', message => { if (message.type() === 'error') errors.push({ key, type: 'console', message: message.text() }); });
    const go = async slug => { console.log(`${key}: ${slug}`); await page.goto(`${bridge}/go?next=${encodeURIComponent(`/duels/remote/${slug}`)}`); await expect(page.getByTestId('remote-table')).toHaveAttribute('data-status', 'active'); await page.evaluate(async slug => { await fetch(`/api/remote/${slug}/activity`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); }, slug); await page.waitForTimeout(700); };
    const shot = async name => { console.log(`${key}: ${name}`); await check(page, `${key}/${name}`); await page.screenshot({ path: path.join(dir, name) }); };
    await go(rooms.match); await cleanCamera(page);
    await expect(page.getByTestId('cd-pip-grip')).toBeVisible();
    await expect(page.getByTestId('cd-pip-resize')).toBeVisible();
    await shot('1v1-pip-default.png');
    const pip = page.getByTestId('cd-self-pip'); await pip.hover();
    expect(await pip.evaluate(el => [...el.querySelectorAll('*')].filter(n => { const s = getComputedStyle(n); return /(auto|scroll)/.test(s.overflow + s.overflowX + s.overflowY) && (n.scrollWidth > n.clientWidth || n.scrollHeight > n.clientHeight); }).map(n => n.className))).toEqual([]);
    await cleanCamera(page); await shot('1v1-pip-hover.png');
    for (const seat of [0, 1]) {
      const pill = page.getByTestId(`lp-pill-${seat}`); await pill.click();
      const anchor = await rect(pill), pop = await rect(page.getByTestId('lp-popover'));
      expect(pop.y - (anchor.y + anchor.height)).toBeCloseTo(8, 0);
      expect(pop.x).toBeCloseTo(anchor.x, 0);
      await expect(page.getByRole('button', { name: 'Apply', exact: true })).toBeVisible();
      await page.getByRole('textbox', { name: /Change .* LP/ }).fill('=8000/2');
      await expect(page.getByTestId('lp-preview')).toContainText('4000');
      if (seat === 0) { await page.getByRole('textbox', { name: /Change .* LP/ }).fill('-2800'); await shot('1v1-lp-popover.png'); }
      await page.keyboard.press('Escape');
    }
    await page.evaluate(() => { window.__feeds = [...document.querySelectorAll('[data-testid^="feed-"]')]; });
    await page.keyboard.press('w'); await expect(page.getByTestId('classic-field-shell')).toBeVisible(); await page.waitForTimeout(350);
    await expect(page.getByTestId('cd-top-hud')).toHaveCount(0); await expect(page.getByTestId('cd-dock-wrap')).toHaveCount(0);
    await expect(page.getByTestId('field-0')).toBeVisible(); await expect(page.getByTestId('field-1')).toBeVisible();
    expect(await page.evaluate(() => window.__feeds.every(el => el.isConnected))).toBe(true);
    await shot('1v1-field-classic.png');
    await page.getByTestId('view-board').click(); await page.waitForTimeout(350); await cleanCamera(page);
    expect(await page.evaluate(() => window.__feeds.every(el => el.isConnected))).toBe(true);
    // Camera tools and piles are available outside the PiP, even after the round trip.
    await page.getByText('Players ···', { exact: true }).click();
    await expect(page.getByTestId('camera-tools-0')).toBeVisible();
    await expect(page.getByTestId('camera-hide-1')).toBeVisible();
    await page.getByTestId('seat-pile-0-graveyard').click();
    await expect(page.getByTestId('pile-viewer')).toBeVisible(); await page.keyboard.press('Escape');
    await page.getByText('Players ···', { exact: true }).click();
    await go(rooms.solo); await cleanCamera(page); await expect(page.getByTestId('cd-self-pip')).toHaveCount(0); await expect(page.getByTestId('cd-field-toggle')).toHaveCount(0); await shot('solo-practice.png');
    await go(rooms.multi); await expect(page.getByTestId('command-deck-shell')).toHaveCount(0); await expect(page.getByTestId('cd-top-hud')).toHaveCount(0); await expect(page.getByTestId('view-board')).toHaveCount(0);
    await page.keyboard.press('w'); await expect(page.getByTestId('field-0')).toHaveCount(0); await expect(page.getByTestId('rail')).toBeVisible(); await shot('4way-classic.png');
    await context.close();
  }
  // Additional desktop widths and persisted browser preferences, including fallback.
  const page = await browser.newPage({ viewport: { width: 960, height: 720 } });
  page.on('pageerror', error => errors.push({ type: 'pageerror', message: error.message }));
  page.on('console', message => { if (message.type() === 'error') errors.push({ type: 'console', message: message.text() }); });
  await page.goto(`${bridge}/go?next=${encodeURIComponent(`/duels/remote/${rooms.match}`)}`); await page.getByTestId('command-deck-shell').waitFor();
  for (const width of [960, 1024, 1366]) { await page.setViewportSize({ width, height: 768 }); await page.waitForTimeout(400); await check(page, `${width}-desktop`); }
  await page.evaluate(() => localStorage.setItem('dd-command-deck-pip:v1', JSON.stringify({ corner: 'tl', widthPx: 420, layout: 'split' })));
  await page.reload(); await expect(page.locator('[data-cd-layout="1v1-split"]')).toBeVisible(); await check(page, 'persisted-split-hydration');
  await page.goto(`${origin}/duels/remote/${rooms.match}?ui=classic`); await page.getByTestId('remote-table').waitFor(); await expect(page.getByTestId('command-deck-shell')).toHaveCount(0); await check(page, 'classic-query-fallback');
  await page.evaluate(() => localStorage.setItem('dd-duelcam-ui', 'classic')); await page.goto(`${origin}/duels/remote/${rooms.match}`); await page.getByTestId('remote-table').waitFor(); await expect(page.getByTestId('command-deck-shell')).toHaveCount(0); await check(page, 'classic-storage-fallback');
  await page.close();
  }
  if (verifyMode !== "screenshots") {
  // The local stack has no LiveKit SFU. Exercise the real local camera path in an isolated
  // two-seat solo fixture: only this browser response changes, never the stored match.
  const cameraPage = await browser.newPage({ viewport: { width: 1440, height: 900 }, permissions: ['camera', 'microphone'] });
  cameraPage.on('pageerror', error => errors.push({ type: 'camera-fixture', message: error.message }));
  cameraPage.on('console', message => { if (message.type() === 'error') errors.push({ type: 'camera-fixture', message: message.text() }); });
  await cameraPage.route(`**/api/remote/${rooms.match}`, async route => {
    const response = await route.fetch(); const room = await response.json();
    await route.fulfill({ response, json: { ...room, solo: true } });
  });
  await cameraPage.goto(`${bridge}/go?next=${encodeURIComponent(`/duels/remote/${rooms.match}`)}`);
  // Exercise the visible drag/resize affordances, all four corner mappings, ghost peek and drawer dodge.
  const pip = cameraPage.getByTestId('cd-self-pip');
  await cameraPage.getByRole('button', { name: 'Expand picture-in-picture', exact: true }).click();
  await cameraPage.waitForTimeout(350);
  expect(await pip.locator('[class*="fside"], [class*="toolsBar"]').count()).toBe(0);
  await cameraPage.screenshot({ path: path.join(output, '1v1-pip-expanded.png') });
  const handle = await rect(cameraPage.getByTestId('cd-pip-resize'));
  const beforeWidth = (await rect(pip)).width;
  await cameraPage.mouse.move(handle.x + 12, handle.y + 12); await cameraPage.mouse.down();
  await cameraPage.mouse.move(handle.x + 72, handle.y + 46, { steps: 10 }); await cameraPage.mouse.up(); await cameraPage.waitForTimeout(350);
  const resized = await rect(pip); expect(resized.width).toBeLessThan(beforeWidth); expect(resized.width / resized.height).toBeCloseTo(16 / 9, 1);
  for (const [corner, x, y, inner] of [['tl', 50, 100, 'br'], ['tr', 1390, 100, 'bl'], ['bl', 50, 750, 'tr'], ['br', 1390, 750, 'tl']]) {
    const grip = await rect(cameraPage.getByTestId('cd-pip-grip'));
    await cameraPage.mouse.move(grip.x + 8, grip.y + 12); await cameraPage.mouse.down(); await cameraPage.mouse.move(x, y, { steps: 12 }); await cameraPage.waitForTimeout(50); await cameraPage.mouse.up(); await cameraPage.waitForTimeout(350);
    await expect(pip).toHaveAttribute('data-corner', corner);
    await expect(cameraPage.getByTestId('cd-pip-resize')).toHaveAttribute('data-resize-corner', inner);
  }
  await cameraPage.keyboard.down('Alt'); await expect(pip).toHaveAttribute('data-ghost', 'true'); await cameraPage.keyboard.up('Alt'); await expect(pip).not.toHaveAttribute('data-ghost');
  const beforeDrawer = await rect(pip);
  await cameraPage.getByTestId('log-button').click(); await cameraPage.waitForTimeout(400);
  expect((await rect(pip)).x).toBeLessThan(beforeDrawer.x);
  await cameraPage.screenshot({ path: path.join(output, '1v1-history-dodge.png') });
  await cameraPage.getByTestId('log-button').click(); await cameraPage.waitForTimeout(400);
  await cameraPage.getByTestId('cd-pip-grip').dblclick(); await expect(cameraPage.locator('[data-cd-layout="1v1-split"]')).toBeVisible();
  await cameraPage.getByTestId('cd-layout-pip').click();
  results.push({ label: 'PiP interactions', corners: 4, resizeAspectLocked: true, expandedCameraClean: true, ghostPeek: true, drawerDodge: true, doubleClickSplit: true });
  await cameraPage.getByTestId('camera-on-feed').click();
  await cameraPage.locator('[data-testid="feed-0"] video').waitFor({ timeout: 20000 });
  await cameraPage.waitForFunction(() => document.querySelector('[data-testid="feed-0"] video')?.readyState >= 2);
  await cameraPage.evaluate(() => { window.__video = document.querySelector('[data-testid="feed-0"] video'); window.__stream = window.__video.srcObject; window.__time = window.__video.currentTime; });
  await cameraPage.keyboard.press('w'); await cameraPage.waitForTimeout(400); await cameraPage.keyboard.press('w'); await cameraPage.waitForTimeout(400);
  expect(await cameraPage.evaluate(() => window.__video === document.querySelector('[data-testid="feed-0"] video') && window.__video.srcObject === window.__stream && window.__video.currentTime > window.__time && window.__stream.getVideoTracks().every(track => track.readyState === 'live'))).toBe(true);
  results.push({ label: 'local-camera-fixture-transition', sameVideo: true, sameStream: true, framesAdvanced: true, networkVideo: 'Not tested: no local LiveKit SFU' });
  await cameraPage.close();
  }
  expect(errors, 'browser errors').toEqual([]);
} finally {
  await mkdir(output, { recursive: true });
  await writeFile(path.join(output, verifyMode === 'interactions' ? 'interactions.json' : 'verification.json'), JSON.stringify({ results, errors }, null, 2));
  await browser.close();
}
console.log(`Verified ${results.length} scenarios; ${errors.length} browser errors. Evidence: ${output}`);
