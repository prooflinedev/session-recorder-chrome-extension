// Instant Replay records the real tab picture and covers private areas with
// black boxes. These tests cover what the old page-redraw approach failed at:
// heavy real-world pages, switching tabs, and keeping the extension's own
// activity out of the report. Requires ffmpeg and ffprobe on PATH.
import { spawnSync } from 'node:child_process';
import type { Worker } from '@playwright/test';
import { test, expect, dispatch, extUrl } from './support';

const origin = 'http://localhost:5319';

// Green marks public content that must stay readable. Magenta marks private
// content that must never reach a saved pixel.
const privateField =
  '<input type="password" value="test-only" style="display:block;background:magenta;width:240px;height:80px;border:0">';
const banner = (color: string) =>
  `<main style="background:${color};height:80px;width:100%">Payment failed</main>`;

/** A page shaped like a modern web app: thousands of nodes, modern color syntax, many scripts. */
function heavyPage(): string {
  const rows = Array.from(
    { length: 4000 },
    (_, i) => `<div style="color:oklch(40% 0.1 ${i % 360});padding:1px">Row ${i}</div>`,
  ).join('');
  // External module scripts and stylesheets, like a bundled single-page app.
  const scripts = Array.from({ length: 40 }, (_, i) => `<script type="module" src="/heavy-app/chunk-${i}.js"></script>`).join('');
  const styles = Array.from({ length: 10 }, (_, i) => `<link rel="stylesheet" href="/heavy-app/style-${i}.css">`).join('');
  return '<!doctype html><head>' + styles + '</head><body style="margin:0;background:color(srgb 1 1 1)">' +
    '<svg width="16" height="16" viewBox="0 0 16 16"><path d="M0 0h16v16z"/></svg>' +
    banner('lime') + privateField + rows + scripts + '</body>';
}

async function serveHeavyApp(context: import('@playwright/test').BrowserContext): Promise<void> {
  await context.route('**/heavy-app**', route => {
    const url = route.request().url();
    if (url.endsWith('.js')) return route.fulfill({ contentType: 'text/javascript', body: 'window.__loaded = (window.__loaded || 0) + 1;' });
    if (url.endsWith('.css')) return route.fulfill({ contentType: 'text/css', body: 'div { line-height: 1.2 }' });
    return route.fulfill({ contentType: 'text/html', body: heavyPage() });
  });
}

type Decoded = { frames: number; duration: number; pixels: Buffer; stride: number };

async function savedVideo(background: Worker, panel: import('@playwright/test').Page, extensionId: string): Promise<Decoded> {
  const saved = await dispatch<{ ok: boolean; session: { id: string } }>(background, { kind: 'replay/save' });
  expect(saved.ok).toBe(true);
  await dispatch(background, { kind: 'replay/stop' });
  await panel.goto(extUrl(extensionId, 'report.html?session=' + saved.session.id));
  const video = panel.locator('video');
  await expect(video).toHaveCount(1);
  const bytes = Buffer.from(await video.evaluate(async element => {
    const response = await fetch(element.getAttribute('src')!);
    return Array.from(new Uint8Array(await response.arrayBuffer()));
  }));
  const probe = spawnSync('ffprobe', ['-v', 'error', '-count_packets', '-show_entries', 'stream=nb_read_packets:format=duration', '-of', 'json', 'pipe:0'], { input: bytes });
  expect(probe.status, probe.stderr?.toString()).toBe(0);
  const info = JSON.parse(probe.stdout.toString());
  const decode = spawnSync('ffmpeg', ['-loglevel', 'error', '-i', 'pipe:0', '-vf', 'scale=160:90', '-fps_mode', 'passthrough', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { input: bytes, maxBuffer: 256 * 1024 * 1024 });
  expect(decode.status, decode.stderr?.toString()).toBe(0);
  return {
    frames: Number(info.streams[0].nb_read_packets),
    duration: Number(info.format.duration),
    pixels: decode.stdout,
    stride: 160 * 90 * 3,
  };
}

type FrameStats = { black: boolean; leaked: boolean; green: boolean; red: boolean; blue: boolean };
function frameStats(video: Decoded): FrameStats[] {
  const stats: FrameStats[] = [];
  for (let offset = 0; offset + video.stride <= video.pixels.length; offset += video.stride) {
    const s = { black: true, leaked: false, green: false, red: false, blue: false };
    let red = 0, blue = 0;
    for (let i = offset; i < offset + video.stride; i += 3) {
      const r = video.pixels[i]!, g = video.pixels[i + 1]!, b = video.pixels[i + 2]!;
      if (Math.max(r, g, b) > 30) s.black = false;
      if (r > 155 && b > 155 && g < 90) s.leaked = true;
      if (g > 160 && r < 90 && b < 90) s.green = true;
      if (r > 180 && g < 80 && b < 80) red++;
      if (b > 180 && r < 80 && g < 80) blue++;
    }
    // A page background fills most of the frame; require a large share.
    s.red = red > 160 * 90 * 0.3;
    s.blue = blue > 160 * 90 * 0.3;
    stats.push(s);
  }
  return stats;
}

test('records a readable, masked replay of a heavy modern page', async ({ context, background, extensionId }) => {
  test.setTimeout(120_000);
  await serveHeavyApp(context);
  const page = await context.newPage();
  await page.goto(origin + '/heavy-app');
  const [tab] = await background.evaluate(() => chrome.tabs.query({}).then(t => t.filter(x => x.url?.endsWith('/heavy-app'))));
  expect(await dispatch(background, { kind: 'replay/start', tabId: tab!.id })).toMatchObject({ ok: true });
  await page.bringToFront();
  await page.waitForTimeout(8_000);
  const panel = await context.newPage();
  const video = await savedVideo(background, panel, extensionId);
  const stats = frameStats(video);

  expect(stats.some(s => s.leaked), 'Private magenta field reached a saved pixel').toBe(false);
  // The old approach produced only black frames here.
  const readable = stats.filter(s => s.green).length;
  expect(readable / stats.length, 'Most frames should show the public page').toBeGreaterThan(0.7);
  // Screenshots alone give about 2 frames per second; allow for start-up.
  expect(video.frames / video.duration, 'Replay should keep a steady frame rate').toBeGreaterThanOrEqual(1.5);
});

test('keeps showing the page while the user scrolls', async ({ context, background, extensionId }) => {
  test.setTimeout(120_000);
  // Private fields scattered down a long page; scrolling moves all of them between pictures.
  const fields = Array.from({ length: 12 }, () => '<div style="height:300px">' + privateField + '</div>').join('');
  await context.route('**/scrolling', route => route.fulfill({ contentType: 'text/html',
    body: '<body style="margin:0;background:white"><main style="position:sticky;top:0;background:lime;height:80px">Payment failed</main>' + fields + '</body>' }));
  const page = await context.newPage();
  await page.goto(origin + '/scrolling');
  const [tab] = await background.evaluate(() => chrome.tabs.query({}).then(t => t.filter(x => x.url?.endsWith('/scrolling'))));
  expect(await dispatch(background, { kind: 'replay/start', tabId: tab!.id })).toMatchObject({ ok: true });
  await page.bringToFront();
  await page.waitForTimeout(1_000);
  for (let i = 0; i < 40; i++) {
    await page.mouse.wheel(0, i < 20 ? 60 : -60);
    await page.waitForTimeout(150);
  }
  const panel = await context.newPage();
  const stats = frameStats(await savedVideo(background, panel, extensionId));
  expect(stats.some(s => s.leaked), 'Private field reached a saved pixel while scrolling').toBe(false);
  expect(stats.filter(s => s.green).length / stats.length, 'Most frames should show the page while scrolling').toBeGreaterThan(0.6);
});

test('keeps the extension\'s own activity out of the replay report', async ({ context, background, extensionId }) => {
  test.setTimeout(60_000);
  await serveHeavyApp(context);
  const page = await context.newPage();
  await page.goto(origin + '/heavy-app');
  const [tab] = await background.evaluate(() => chrome.tabs.query({}).then(t => t.filter(x => x.url?.endsWith('/heavy-app'))));
  expect(await dispatch(background, { kind: 'replay/start', tabId: tab!.id })).toMatchObject({ ok: true });
  await page.bringToFront();
  await page.waitForTimeout(5_000);
  const saved = await dispatch<{ ok: boolean; session: { id: string; counts?: Record<string, number> } }>(background, { kind: 'replay/save' });
  await dispatch(background, { kind: 'replay/stop' });
  const panel = await context.newPage();
  await panel.goto(extUrl(extensionId, 'report.html?session=' + saved.session.id));
  const text = await panel.locator('body').innerText();
  // The page itself makes no failing requests and logs no errors.
  expect(text).not.toMatch(/sandboxed/i);
  expect(saved.session.counts?.error ?? 0, 'Errors were recorded for a page that has none').toBe(0);
  // The page loaded before replay started. Capturing must not fetch its files again.
  expect(saved.session.counts?.['net-request'] ?? 0, 'Page files were requested again while capturing').toBeLessThan(5);
});

test('follows linked tabs automatically, there and back, without a click', async ({ context, background, extensionId }) => {
  test.setTimeout(120_000);
  // Playwright cannot click the extension's toolbar button, so Chrome refuses
  // the smooth tab stream here. This is exactly the screenshot fallback path.
  await context.route('**/linked-*', route => {
    const second = route.request().url().endsWith('second');
    return route.fulfill({
      contentType: 'text/html',
      body: `<body style="margin:0;background:${second ? 'blue' : 'red'}">${banner('lime')}${privateField}</body>`,
    });
  });
  const first = await context.newPage();
  await first.goto(origin + '/linked-first');
  const [tab] = await background.evaluate(() => chrome.tabs.query({}).then(t => t.filter(x => x.url?.endsWith('/linked-first'))));
  expect(await dispatch(background, { kind: 'replay/start', tabId: tab!.id })).toMatchObject({ ok: true });
  await first.bringToFront();
  await first.waitForTimeout(3_000);
  const popup = first.waitForEvent('popup');
  await first.evaluate(url => { window.open(url); }, origin + '/linked-second');
  const second = await popup;
  await second.bringToFront();
  await expect.poll(() => dispatch<{ tabId?: number }>(background, { kind: 'replay/state' }).then(s => s.tabId), { timeout: 10_000 })
    .not.toBe(tab!.id);
  await second.waitForTimeout(3_000);
  await first.bringToFront();
  await expect.poll(() => dispatch<{ tabId?: number }>(background, { kind: 'replay/state' }).then(s => s.tabId), { timeout: 10_000 })
    .toBe(tab!.id);
  await first.waitForTimeout(3_000);
  const panel = await context.newPage();
  const stats = frameStats(await savedVideo(background, panel, extensionId));

  expect(stats.some(s => s.leaked), 'Private field reached a saved pixel').toBe(false);
  const firstBlue = stats.findIndex(s => s.blue);
  const lastBlue = stats.findLastIndex(s => s.blue);
  expect(stats.findIndex(s => s.red), 'The first tab should appear').toBeLessThan(firstBlue);
  expect(firstBlue, 'The linked tab should appear after the switch').toBeGreaterThan(0);
  expect(stats.slice(firstBlue, lastBlue + 1).some(s => s.red), 'Tabs mixed while on the linked tab').toBe(false);
  expect(stats.slice(lastBlue + 1).some(s => s.red), 'Replay should follow back to the first tab').toBe(true);
});

test('does not follow a tab that was not opened from the recorded tab', async ({ context, background }) => {
  test.setTimeout(60_000);
  await context.route('**/unlinked-*', route => route.fulfill({ contentType: 'text/html', body: '<body style="background:white">x</body>' }));
  const recorded = await context.newPage();
  await recorded.goto(origin + '/unlinked-recorded');
  const [tab] = await background.evaluate(() => chrome.tabs.query({}).then(t => t.filter(x => x.url?.endsWith('/unlinked-recorded'))));
  expect(await dispatch(background, { kind: 'replay/start', tabId: tab!.id })).toMatchObject({ ok: true });
  const other = await context.newPage();
  await other.goto(origin + '/unlinked-other');
  await other.bringToFront();
  await other.waitForTimeout(2_000);
  expect(await dispatch<{ tabId?: number }>(background, { kind: 'replay/state' })).toMatchObject({ tabId: tab!.id });
  await dispatch(background, { kind: 'replay/stop' });
});

test('records an opaque frame while another tab covers the recorded tab', async ({ context, background, extensionId }) => {
  test.setTimeout(60_000);
  // Screenshots capture whatever is visible. An unrelated tab must never be recorded.
  await context.route('**/covered-*', route => {
    const other = route.request().url().endsWith('other');
    return route.fulfill({ contentType: 'text/html', body: `<body style="margin:0;background:${other ? 'magenta' : 'red'}">${banner('lime')}</body>` });
  });
  const recorded = await context.newPage();
  await recorded.goto(origin + '/covered-recorded');
  const [tab] = await background.evaluate(() => chrome.tabs.query({}).then(t => t.filter(x => x.url?.endsWith('/covered-recorded'))));
  expect(await dispatch(background, { kind: 'replay/start', tabId: tab!.id })).toMatchObject({ ok: true });
  await recorded.bringToFront();
  await recorded.waitForTimeout(2_000);
  const other = await context.newPage();
  await other.goto(origin + '/covered-other');
  await other.bringToFront();
  await other.waitForTimeout(2_000);
  await recorded.bringToFront();
  await recorded.waitForTimeout(2_000);
  const panel = await context.newPage();
  const stats = frameStats(await savedVideo(background, panel, extensionId));
  expect(stats.some(s => s.leaked), 'Unrelated tab reached the replay').toBe(false);
  expect(stats.filter(s => s.red).length, 'Recorded tab should be visible before and after').toBeGreaterThan(2);
});
