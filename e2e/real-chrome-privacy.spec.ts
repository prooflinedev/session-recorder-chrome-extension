/**
 * Privacy of video in the installed Google Chrome, in every way it can be
 * captured: live pictures, granted tab video, and masked screenshots. A private
 * field is magenta and the page is lime, so a single magenta pixel in any saved
 * frame is a leak.
 */
import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { CHROME, Chrome, loadExtension, REFUSE_LIVE_PICTURES } from './real-chrome';

const field =
  '<input type=password style="display:block;box-sizing:border-box;width:500px;height:60px;border:0;background:#f0f">';
const page = (body: string) => `<!doctype html><body style="margin:0;background:#0f0">${body}`;
const pages: Record<string, string> = {
  '/still': page(field),
  '/late-shadow': page('<div id="host"></div>'),
  // Scrolls up and down without stopping.
  '/scrolling': page(
    `<div style="height:300px"></div>${field}<div style="height:3000px"></div>` +
      `<script>const t0=performance.now();(function f(t){scrollTo(0,130+130*Math.sin((t-t0)/250));requestAnimationFrame(f)})(t0)</script>`,
  ),
  // A banner appears and disappears, pushing the field down and back.
  '/banner': page(
    `<div id=b style="height:120px;display:none"></div>${field}` +
      `<script>setInterval(()=>{b.style.display=b.style.display?'':'none'},700)</script>`,
  ),
  '/zoomed': page(`<div style="height:250px"></div><div style="margin-left:400px">${field}</div>`),
  '/overflow': page(
    `<div data-sr-redact style="position:relative;width:100px;height:40px">` +
      `<div style="position:absolute;top:100px;left:200px;width:400px;height:80px;background:#f0f">secret</div></div>`,
  ),
  // A private box's open suggestion list (magenta), linked to the box.
  '/suggestions': page(
    `<label for=h>Handle</label><input id=h role=combobox aria-controls=s2 style="display:block;width:400px;height:40px;border:0">` +
      `<div id=s2 role=listbox style="width:400px;height:200px;background:#f0f"><div role=option>dddawn.tngl.sh</div></div>`,
  ),
  // The same, but the list is not linked: it is covered while the box has focus.
  '/suggestions-unlinked': page(
    `<input type=email autofocus style="display:block;width:400px;height:40px;border:0">` +
      `<div role=listbox style="width:400px;height:200px;background:#f0f"><div role=option>ada@example.com</div></div>`,
  ),
  '/contents': page(
    `<div data-sr-redact style="display:contents"><div style="width:400px;height:80px;background:#f0f">secret</div></div>`,
  ),
};

/** Counts frames that show the page (lime) and frames with private (magenta) pixels. */
function inspect(video: Buffer) {
  const width = 320, height = 180, stride = width * height * 3;
  const decoded = spawnSync(
    'ffmpeg',
    ['-loglevel', 'error', '-i', 'pipe:0', '-fps_mode', 'passthrough', '-vf', `scale=${width}:${height}:flags=neighbor`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'],
    { input: video, maxBuffer: 1024 * 1024 * 1024 },
  );
  expect(decoded.status, decoded.stderr?.toString()).toBe(0);
  let shown = 0, leaked = 0;
  const frames = decoded.stdout.length / stride;
  for (let frame = 0; frame < frames; frame++) {
    let lime = 0, magenta = 0;
    for (let i = frame * stride; i < (frame + 1) * stride; i += 3) {
      const r = decoded.stdout[i]!, g = decoded.stdout[i + 1]!, b = decoded.stdout[i + 2]!;
      if (g > 180 && r < 90 && b < 90) lime++;
      if (r > 170 && b > 170 && g < 90) magenta++;
    }
    if (lime > 500) shown++;
    if (magenta > 8) leaked++;
  }
  return { frames, shown, leaked };
}

test.skip(!existsSync(CHROME), 'Google Chrome is not installed');

for (const mode of ['smooth video', 'screenshots'] as const) {
  test(`replay never shows a private field in real Chrome, using ${mode}`, async () => {
    test.setTimeout(240_000);
    const server = http.createServer((request, response) => {
      response.setHeader('content-type', 'text/html');
      response.end(pages[request.url ?? ''] ?? '');
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const origin = `http://localhost:${(server.address() as AddressInfo).port}`;
    const chrome = new Chrome();
    try {
      const { worker, request, openTab, storedVideo } = await loadExtension(chrome);
      if (mode === 'screenshots') await chrome.evaluate(worker, REFUSE_LIVE_PICTURES);
      const results: string[] = [];
      for (const path of Object.keys(pages)) {
        const tabId = await openTab(origin + path);
        if (path === '/zoomed') {
          const tab = await chrome.attach((t) => t.type === 'page' && t.url === origin + path);
          await chrome.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1.6 }, tab);
        }
        expect(await request({ kind: 'replay/start', tabId })).toMatchObject({ ok: true });
        expect(await request({ kind: 'replay/state' })).toMatchObject({
          captureMode: mode === 'screenshots' ? 'screenshot' : 'stream',
        });
        if (path === '/late-shadow') {
          const tab = await chrome.attach((t) => t.type === 'page' && t.url === origin + path);
          await chrome.evaluate(tab, `document.querySelector('#host').attachShadow({mode:'closed'}).innerHTML = ${JSON.stringify(field)}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 7000));
        const saved = await request<{ ok: boolean; session: { id: string } }>({ kind: 'replay/save' });
        expect(saved.ok).toBe(true);
        const { events } = await request<{ events: { type: string; payload: { text?: string } }[] }>({
          kind: 'events/get',
          sessionId: saved.session.id,
        });
        const note = events.find((event) => event.type === 'session-note')?.payload.text ?? '';
        const result = inspect(Buffer.from(await storedVideo(saved.session.id), 'base64'));
        results.push(`${path}: ${result.shown} of ${result.frames} frames shown. ${note.split('excluded.')[1]?.trim() ?? ''}`);
        expect(result.leaked, `Private pixels in ${path} (${mode}). ${note}`).toBe(0);
        // A page that keeps moving hides more frames; the others must mostly show.
        const expected = path === '/scrolling' || path === '/banner' ? 0.2 : 0.6;
        expect(result.shown / result.frames, `Frames showing ${path} (${mode}). ${note}`).toBeGreaterThanOrEqual(expected);
        await request({ kind: 'replay/stop' });
        await chrome.evaluate(worker, `chrome.tabs.remove(${tabId}).then(() => 1)`);
      }
      console.log(`${mode}\n  ` + results.join('\n  '));
    } finally {
      await chrome.close();
      server.close();
    }
  });
}

for (const mode of ['live pictures', 'granted tab video', 'screenshots'] as const) test(`a normal recording shows the page and hides the private field in real Chrome, using ${mode}`, async () => {
  test.setTimeout(120_000);
  const server = http.createServer((request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end(pages[request.url ?? ''] ?? '');
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const origin = `http://localhost:${(server.address() as AddressInfo).port}`;
  const chrome = new Chrome({ toolbarClick: mode === 'granted tab video' });
  try {
    const { worker, request, openTab, storedVideo } = await loadExtension(chrome);
    if (mode !== 'live pictures') await chrome.evaluate(worker, REFUSE_LIVE_PICTURES);
    const tabId = await openTab(origin + '/scrolling');
    const started = await request<{ ok: boolean; session: { id: string } }>({ kind: 'session/start', tabId });
    expect(started.ok).toBe(true);
    expect(await request({ kind: 'video/toggle', on: true })).toMatchObject({ ok: true, videoOn: true });
    await new Promise((resolve) => setTimeout(resolve, 7000));
    await request({ kind: 'video/toggle', on: false });
    const result = inspect(Buffer.from(await storedVideo(started.session.id), 'base64'));
    await request({ kind: 'session/stop' });
    expect(result.leaked, 'Private pixels in the recording').toBe(0);
    expect(result.frames).toBeGreaterThan(mode === 'screenshots' ? 20 : 150);
    expect(result.shown / result.frames, 'Frames showing the page').toBeGreaterThanOrEqual(0.5);
  } finally {
    await chrome.close();
    server.close();
  }
});
