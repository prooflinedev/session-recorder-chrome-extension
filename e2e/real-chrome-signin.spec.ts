/**
 * Signing in with an ordinary form, in the installed Google Chrome. Chrome keeps
 * the filled form on the screen until the next page draws for the first time,
 * and that page has nothing private to cover. The form is magenta, the pages are
 * lime, and the page after it has a blue bar.
 */
import { expect, test } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CHROME, Chrome, loadExtension } from './real-chrome';
import { probe } from './video-metrics';

const NAME = 'ada.private@example.com', PASSWORD = 'correct-horse-battery';
const style = `<style>
  body { margin: 0; background: #0f0; font: 20px sans-serif; }
  input { display: block; box-sizing: border-box; width: 500px; height: 60px; margin: 20px 0 0 80px; border: 0; outline: 0; background: #f0f; color: #f0f; caret-color: #f0f; }
  button { margin: 20px 0 0 80px; border: 0; background: #0f0; color: #0f0; }
  h1 { margin: 0; height: 150px; background: #00f; color: #00f; }
</style>`;

const server = http.createServer((request, response) => {
  const url = new URL(request.url!, 'http://localhost'), late = url.searchParams.get('late');
  if (url.pathname === '/late.css') return void setTimeout(() => response.setHeader('content-type', 'text/css').end(), Number(late));
  if (request.method === 'POST') return void setTimeout(() => response.writeHead(303, { location: `${url.searchParams.get('to')}/home?late=${late}` }).end(), 500);
  response.setHeader('content-type', 'text/html').end(`<!doctype html><title>${url.pathname}</title>` + (url.pathname === '/home'
    ? `<link rel=stylesheet href="/late.css?late=${late}">${style}<h1>Welcome</h1>`
    : `${style}<form method=post action="/session${url.search}"><input type=email name=email><input type=password name=password><button>Sign in</button></form>`));
});
test.beforeAll(() => new Promise<void>((resolve) => server.listen(0, () => resolve())));
test.afterAll(() => { server.close(); });
test.skip(!existsSync(CHROME), 'Google Chrome is not installed');

for (const [pipeline, host, late] of [
  ['replay', 'localhost', 600], ['replay', 'shop.test', 2000], ['recording', 'shop.test', 600], ['recording', 'localhost', 2000],
] as const) test(`${pipeline} covers a filled sign-in form until ${host} has drawn the next page ${late} ms later`, async () => {
  test.setTimeout(60_000);
  const { port } = server.address() as AddressInfo;
  const url = `http://localhost:${port}/sign-in?late=${late}&to=${encodeURIComponent(`http://${host}:${port}`)}`;
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const chrome = new Chrome();
  const dir = mkdtempSync(path.join(tmpdir(), 'video-signin-'));
  try {
    const { worker, request, openTab, storedVideo } = await loadExtension(chrome);
    const tabId = await openTab(url);
    const tab = await chrome.attach((t) => t.type === 'page' && t.url === url);
    let id = '';
    if (pipeline === 'recording') {
      id = (await request<{ session: { id: string } }>({ kind: 'session/start', tabId })).session.id;
      expect(await request({ kind: 'video/toggle', on: true })).toMatchObject({ ok: true });
    } else expect(await request({ kind: 'replay/start', tabId })).toMatchObject({ ok: true });
    await wait(1200);
    for (const [y, text] of [[50, NAME], [130, PASSWORD]] as const) {
      for (const type of ['mousePressed', 'mouseReleased']) await chrome.send('Input.dispatchMouseEvent', { type, x: 300, y, button: 'left', clickCount: 1 }, tab);
      await chrome.send('Input.insertText', { text }, tab);
    }
    await wait(300);
    const sent = Date.now();
    for (const type of ['keyDown', 'keyUp']) await chrome.send('Input.dispatchKeyEvent', { type, key: 'Enter', windowsVirtualKeyCode: 13, text: type === 'keyDown' ? '\r' : undefined }, tab);
    await wait(500 + late + 2000);
    const back = Date.now();
    await chrome.evaluate(tab, 'void history.back()');
    await wait(2000);
    if (pipeline === 'recording') await request({ kind: 'session/stop' });
    else id = (await request<{ session: { id: string } }>({ kind: 'replay/save' })).session.id;

    const { events } = await request<{ events: { type: string; payload: { tStart?: number } }[] }>({ kind: 'events/get', sessionId: id });
    const { session } = await request<{ session: { startedAt: number } }>({ kind: 'session/get', sessionId: id });
    const file = path.join(dir, 'video.webm');
    writeFileSync(file, Buffer.from(await storedVideo(id), 'base64'));
    const origin = session.startedAt + events.find((event) => event.type === 'video-segment')!.payload.tStart!;
    const cells = 320 * 180;
    const { stdout, status } = spawnSync('ffmpeg', ['-loglevel', 'error', '-i', file, '-fps_mode', 'passthrough', '-vf', 'scale=320:180:flags=area', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { maxBuffer: 1 << 30 });
    expect(status).toBe(0);
    const frames = probe(file).times.map((time, frame) => {
      const seen = { at: Math.round(origin + time * 1000 - sent), lime: 0, blue: 0, magenta: 0 };
      for (let i = frame * cells * 3; i < (frame + 1) * cells * 3; i += 3) {
        const [r, g, b] = [stdout[i]!, stdout[i + 1]!, stdout[i + 2]!];
        if (r > 120 && b > 120 && g < 120) seen.magenta++;
        else if (g > 180 && r < 90 && b < 90) seen.lime++;
        else if (b > 180 && r < 80 && g < 80) seen.blue++;
      }
      return seen;
    });
    const welcome = frames.find((frame) => frame.blue > cells * 0.1);
    const again = frames.find((frame) => frame.at > back - sent && frame.lime > cells * 0.5 && !frame.blue);
    const summary = JSON.stringify({ frames: frames.length, whileWaiting: frames.filter(({ at }) => at > 0 && at < 500 + late).length, welcome: welcome?.at, back: back - sent, again: again?.at });
    console.log(pipeline, host, late, summary);
    expect(frames.filter((frame) => frame.magenta), summary).toEqual([]);
    expect(welcome?.at, summary).toBeLessThan(500 + late + 1500);
    expect(again?.at, summary).toBeLessThan(back - sent + 1500);

    // Neither what was recorded, nor anything that was stored for it.
    const stored = await chrome.evaluate<string>(worker, `new Promise((resolve) => {
      const open = indexedDB.open('session-recorder');
      open.onsuccess = () => {
        const all = open.result.transaction('assets').objectStore('assets').getAll();
        all.onsuccess = async () => resolve((await Promise.all(all.result.filter((asset) => asset.kind !== 'video').map((asset) => asset.blob.text()))).join('\\n'));
      };
    })`);
    for (const text of ['ada.private', 'correct-horse']) expect(JSON.stringify(events) + decodeURIComponent(stored.replace(/%(?![0-9a-f]{2})/gi, '%25')), text).not.toContain(text);
    expect(JSON.stringify(events)).toContain('/session');
  } finally {
    await chrome.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
