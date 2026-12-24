/**
 * Chrome can end the extension's worker at any time and start it again. In the
 * installed Google Chrome, a recording with video must go on after that, and
 * Stop must take Chrome's "started debugging this browser" bar away.
 */
import { expect, test } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CHROME, Chrome, extensionId, loadExtension } from './real-chrome';
import { probe } from './video-metrics';

// A lime page with a private field and a box that moves on every frame.
const page =
  `<!doctype html><title>Page</title><body style="margin:0;background:#0f0;overflow:hidden">` +
  `<input type=password style="display:block;margin:40px;width:500px;height:60px;border:0;background:#f0f"><button id=go style="margin:40px;font-size:40px">Go</button>` +
  `<div id=box style="position:absolute;left:0;bottom:20px;width:200px;height:200px;background:#06c"></div>` +
  `<script>(function f(t){box.style.transform='translateX('+((t/4)%(innerWidth-200))+'px)';requestAnimationFrame(f)})(0);` +
  `let n = 0; go.onclick = () => { n++; console.log('log ' + n); fetch('/save?click=' + n); };</script>`;

test.skip(!existsSync(CHROME), 'Google Chrome is not installed');

test('a recording with video goes on after Chrome restarted the worker', async () => {
  test.setTimeout(60_000);
  const server = http.createServer((_request, response) => { response.setHeader('content-type', 'text/html').end(page); });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const url = `http://localhost:${(server.address() as AddressInfo).port}/`;
  const chrome = new Chrome();
  const dir = mkdtempSync(path.join(tmpdir(), 'video-restart-'));
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const isWorker = (target: { type: string; url: string }) => target.type === 'service_worker' && target.url.includes(extensionId);
  try {
    const { request, openTab } = await loadExtension(chrome);
    const tabId = await openTab(url);
    const tab = await chrome.attach((t) => t.type === 'page' && t.url === url);
    const press = async () => {
      const [x, y] = await chrome.evaluate<number[]>(tab, `(() => { const r = go.getBoundingClientRect(); return [r.x + 20, r.y + 20]; })()`);
      for (const type of ['mousePressed', 'mouseReleased']) await chrome.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, tab);
    };
    const started = await request<{ session: { id: string; startedAt: number } }>({ kind: 'session/start', tabId });
    expect(await request({ kind: 'video/toggle', on: true })).toMatchObject({ ok: true });
    await press();
    await wait(2000);

    const { targetInfos } = await chrome.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>('Target.getTargets');
    const restarted = Date.now();
    await chrome.send('Target.closeTarget', { targetId: targetInfos.find(isWorker)!.targetId });
    await press();
    const worker = await chrome.attach(isWorker);
    await expect.poll(() => chrome.evaluate(worker, 'typeof globalThis.__srTest')).toBe('function');
    const ask = <T>(message: object) => chrome.evaluate<T>(worker, `globalThis.__srTest(${JSON.stringify(message)})`);
    await expect.poll(() => ask<object>({ kind: 'session/getState' })).toMatchObject({ recording: true, videoOn: true, attachedTabIds: [tabId] });
    expect((await ask<{ error?: string }>({ kind: 'session/getState' })).error).toBeUndefined();
    await wait(1000);
    await press();
    await wait(3000);
    expect(await ask({ kind: 'session/stop' })).toMatchObject({ ok: true });

    const { events } = await ask<{ events: { type: string; t: number; payload: any }[] }>({ kind: 'events/get', sessionId: started.session.id });
    const all = JSON.stringify(events);
    expect(events.filter((event) => event.type === 'click')).toHaveLength(3);
    for (const part of ['log 1', 'log 3', '/save?click=1', '/save?click=3']) expect(all).toContain(part);
    // Chrome refuses a second debugger of the same extension.
    await chrome.evaluate(worker, `chrome.debugger.attach({ tabId: ${tabId} }, '1.3').then(() => chrome.debugger.detach({ tabId: ${tabId} }))`);

    const segments = events.filter((event) => event.type === 'video-segment').map((event) => event.payload as { assetId: string; tStart: number; tEnd: number });
    const seen: { at: number; dark: number; lime: number; magenta: number; changed: number }[] = [];
    for (const [i, segment] of segments.entries()) {
      const file = path.join(dir, `${i}.webm`);
      writeFileSync(file, Buffer.from(await chrome.evaluate<string>(worker, `new Promise((resolve, reject) => {
        const open = indexedDB.open('session-recorder');
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const get = open.result.transaction('assets').objectStore('assets').get('${segment.assetId}');
          get.onsuccess = async () => {
            const bytes = new Uint8Array(await get.result.blob.arrayBuffer());
            let text = '';
            for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768));
            resolve(btoa(text));
          };
        };
      })`), 'base64'));
      const { times } = probe(file);
      const size = 160 * 90 * 3;
      const { stdout, status } = spawnSync('ffmpeg', ['-loglevel', 'error', '-i', file, '-fps_mode', 'passthrough', '-vf', 'scale=160:90:flags=neighbor', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { maxBuffer: 1 << 30 });
      expect(status).toBe(0);
      times.forEach((time, frame) => {
        const one = { at: started.session.startedAt + segment.tStart + time * 1000 - restarted, dark: 0, lime: 0, magenta: 0, changed: 0 };
        for (let i = frame * size; i < (frame + 1) * size; i += 3) {
          const [r, g, b] = [stdout[i]!, stdout[i + 1]!, stdout[i + 2]!];
          if (r < 16 && g < 16 && b < 16) one.dark++;
          if (g > 180 && r < 90 && b < 90) one.lime++;
          if (r > 170 && b > 170 && g < 90) one.magenta++;
          if (frame && Math.abs(r - stdout[i - size]!) + Math.abs(g - stdout[i + 1 - size]!) > 60) one.changed++;
        }
        seen.push(one);
      });
    }
    const later = seen.filter(({ at }) => at > 1500);
    const summary = JSON.stringify({ segments, frames: seen.length, later: later.length, moving: later.filter(({ changed }) => changed > 3).length, black: later.filter(({ dark }) => dark > 160 * 90 * 0.9).length });
    expect(seen.filter(({ magenta }) => magenta > 0), summary).toEqual([]);
    // Without live pictures there are only ten a second.
    expect(later.length, summary).toBeGreaterThan(45);
    expect(later.filter(({ changed, lime }) => changed > 3 && lime > 160 * 90 * 0.5).length, summary).toBeGreaterThan(later.length * 0.8);
  } finally {
    await chrome.close();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
