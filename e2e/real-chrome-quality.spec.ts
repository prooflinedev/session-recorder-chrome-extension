/**
 * Video quality in the installed Google Chrome: on a 1920x1080 page, both
 * Instant Replay and a normal recording save full 1080p video at a steady
 * 30 frames per second, and the private (magenta) field never shows.
 */
import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CHROME, Chrome, loadExtension } from './real-chrome';
import { frames, probe, timing } from './video-metrics';

// A lime page with a private field and a box that moves on every frame.
const page =
  `<!doctype html><body style="margin:0;background:#0f0;overflow:hidden">` +
  `<input type=password style="display:block;margin:40px;width:500px;height:60px;border:0;background:#f0f">` +
  `<div id=box style="position:absolute;left:0;bottom:20px;width:60px;height:60px;background:#06c"></div>` +
  `<script>(function f(t){box.style.transform='translateX('+((t/4)%(innerWidth-60))+'px)';requestAnimationFrame(f)})(0)</script>`;

test.skip(!existsSync(CHROME), 'Google Chrome is not installed');

for (const pipeline of ['replay', 'recording'] as const) {
  test(`${pipeline} saves 1080p video at 30 fps in real Chrome`, async () => {
    test.setTimeout(120_000);
    const server = http.createServer((_request, response) => {
      response.setHeader('content-type', 'text/html');
      response.end(page);
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const url = `http://localhost:${(server.address() as AddressInfo).port}/`;
    // Headless Chrome keeps 87 pixels of the window for itself and the
    // "started debugging this browser" bar takes 56 more: the page is 1920x1080.
    const chrome = new Chrome({ window: '1920,1223' });
    const dir = mkdtempSync(path.join(tmpdir(), 'video-quality-'));
    try {
      const { request, openTab, storedVideo } = await loadExtension(chrome);
      const tabId = await openTab(url);
      const tab = await chrome.attach((t) => t.type === 'page' && t.url === url);
      const viewport = () => chrome.evaluate<string>(tab, '`${innerWidth * devicePixelRatio}x${innerHeight * devicePixelRatio}`');
      let sessionId: string;
      if (pipeline === 'replay') {
        expect(await request({ kind: 'replay/start', tabId })).toMatchObject({ ok: true });
        await new Promise((resolve) => setTimeout(resolve, 8000));
        const saved = await request<{ ok: boolean; session: { id: string } }>({ kind: 'replay/save' });
        expect(saved.ok).toBe(true);
        sessionId = saved.session.id;
      } else {
        const started = await request<{ ok: boolean; session: { id: string } }>({ kind: 'session/start', tabId });
        expect(started.ok).toBe(true);
        expect(await request({ kind: 'video/toggle', on: true })).toMatchObject({ ok: true });
        await new Promise((resolve) => setTimeout(resolve, 8000));
        await request({ kind: 'video/toggle', on: false });
        sessionId = started.session.id;
      }
      const file = path.join(dir, 'video.webm');
      writeFileSync(file, Buffer.from(await storedVideo(sessionId), 'base64'));
      const info = probe(file);
      const time = timing(info.times);
      const seen = frames(file);
      const page = await viewport();
      const summary = JSON.stringify({ page, ...info, times: undefined, ...time, ...seen });
      // The video has the page's own pixels, and the page is 1080p.
      expect(`${info.width}x${info.height}`, summary).toBe(page);
      expect(page, summary).toBe('1920x1080');
      expect(time.fps, summary).toBeGreaterThanOrEqual(28);
      expect(seen.distinct / time.duration, summary).toBeGreaterThanOrEqual(25);
      expect(seen.leaked, summary).toBe(0);
      expect(seen.shown / seen.count, summary).toBeGreaterThanOrEqual(0.8);
    } finally {
      await chrome.close();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('the sound of a recording matches its picture in real Chrome', async () => {
  test.setTimeout(120_000);
  // After a click, the page turns blue and beeps at the same moment, once a second.
  const beeping =
    `<!doctype html><body style="margin:0;background:#0f0"><script>addEventListener('click', () => {
      const sound = new AudioContext();
      setInterval(() => {
        // So quiet that nobody hears it. Chrome records silence when its sound is off.
        const beep = sound.createOscillator();
        beep.connect(new GainNode(sound, { gain: 0.005 })).connect(sound.destination);
        beep.start();
        beep.stop(sound.currentTime + 0.2);
        document.body.style.background = '#00f';
        setTimeout(() => { document.body.style.background = '#0f0'; }, 200);
      }, 1000);
    }, { once: true })</script>`;
  const server = http.createServer((_request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end(beeping);
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const url = `http://localhost:${(server.address() as AddressInfo).port}/`;
  // Chrome only gives the sound of a tab after a click on the toolbar icon.
  const chrome = new Chrome({ toolbarClick: true });
  const dir = mkdtempSync(path.join(tmpdir(), 'video-sound-'));
  try {
    const { request, openTab, storedVideo } = await loadExtension(chrome);
    const tabId = await openTab(url);
    const tab = await chrome.attach((t) => t.type === 'page' && t.url === url);
    const started = await request<{ ok: boolean; session: { id: string } }>({ kind: 'session/start', tabId });
    expect(started.ok).toBe(true);
    expect(await request({ kind: 'video/toggle', on: true })).toMatchObject({ ok: true });
    for (const type of ['mousePressed', 'mouseReleased']) await chrome.send('Input.dispatchMouseEvent', { type, x: 300, y: 300, button: 'left', clickCount: 1 }, tab);
    await new Promise((resolve) => setTimeout(resolve, 8500));
    await request({ kind: 'video/toggle', on: false });
    const file = path.join(dir, 'video.webm');
    writeFileSync(file, Buffer.from(await storedVideo(started.session.id), 'base64'));

    const decode = (args: string[]) => {
      const run = spawnSync('ffmpeg', ['-loglevel', 'error', '-copyts', '-i', file, ...args, 'pipe:1'], { maxBuffer: 256 * 1024 * 1024 });
      expect(run.status, run.stderr?.toString()).toBe(0);
      return run.stdout;
    };
    const { times } = probe(file);
    const pixels = decode(['-fps_mode', 'passthrough', '-vf', 'scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo']);
    const blue = times.map((_, i) => pixels[i * 3 + 2]! > 150);
    const flashes = times.filter((_, i) => blue[i] && !blue[i - 1]);
    const rate = 8000;
    const samples = decode(['-vn', '-af', `aresample=${rate}:async=1:first_pts=0`, '-ac', '1', '-f', 's16le']);
    const beeps: number[] = [];
    for (let i = 0, loudAt = -rate; i < samples.length / 2; i++) {
      if (Math.abs(samples.readInt16LE(i * 2)) < 60) continue;
      if (i - loudAt > rate / 2) beeps.push(i / rate);
      loudAt = i;
    }
    // How much later the sound comes than the picture, in milliseconds.
    const late = flashes.slice(1, -1).map((flash) => Math.round((beeps.reduce((a, b) => (Math.abs(b - flash) < Math.abs(a - flash) ? b : a), Infinity) - flash) * 1000));
    const summary = JSON.stringify({ flashes: flashes.length, beeps: beeps.length, late });
    console.log('sound', summary);
    expect(late.length, summary).toBeGreaterThanOrEqual(4);
    const middle = [...late].sort((a, b) => a - b)[Math.floor(late.length / 2)]!;
    expect(Math.abs(middle), summary).toBeLessThanOrEqual(35);
  } finally {
    await chrome.close();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('replay follows a linked tab at 30 fps in real Chrome', async () => {
  test.setTimeout(120_000);
  const server = http.createServer((_request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end(page);
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const url = `http://localhost:${(server.address() as AddressInfo).port}/`;
  const chrome = new Chrome({ window: '1920,1223' });
  const dir = mkdtempSync(path.join(tmpdir(), 'video-quality-'));
  try {
    const { request, openTab, storedVideo } = await loadExtension(chrome);
    const tabId = await openTab(url);
    expect(await request({ kind: 'replay/start', tabId })).toMatchObject({ ok: true });
    const first = await chrome.attach((t) => t.type === 'page' && t.url === url);
    await chrome.send('Runtime.evaluate', { expression: "window.open('/?linked-tab'); 1", userGesture: true }, first);
    await expect.poll(() => request<{ tabId?: number }>({ kind: 'replay/state' }).then((s) => s.tabId)).not.toBe(tabId);
    await new Promise((resolve) => setTimeout(resolve, 8000));
    const saved = await request<{ ok: boolean; session: { id: string } }>({ kind: 'replay/save' });
    expect(saved.ok).toBe(true);
    const file = path.join(dir, 'video.webm');
    writeFileSync(file, Buffer.from(await storedVideo(saved.session.id), 'base64'));
    const info = probe(file);
    const end = info.times.at(-1)!;
    const tail = info.times.filter((t) => t > end - 6);
    const seen = frames(file);
    const summary = JSON.stringify({ ...info, times: undefined, tailFps: tail.length / 6, ...seen });
    expect(tail.length / 6, summary).toBeGreaterThanOrEqual(28);
    expect(seen.leaked, summary).toBe(0);
  } finally {
    await chrome.close();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// Closing the side panel or resizing the window changes the page's shape.
// The video changes shape with it, in the same file, so it never shows black
// bars or a shrunken page, and the file still plays in Chrome and ffmpeg.
for (const pipeline of ['replay', 'recording'] as const) {
  test(`${pipeline} follows the page when it changes shape in real Chrome`, async () => {
    test.setTimeout(150_000);
    let video = Buffer.alloc(0);
    const server = http.createServer((request, response) => {
      if (request.url === '/video.webm') {
        response.setHeader('content-type', 'video/webm');
        return response.end(video);
      }
      response.setHeader('content-type', 'text/html');
      response.end(request.url === '/player' ? '<video id=v muted></video>' : page);
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const url = `http://localhost:${(server.address() as AddressInfo).port}/`;
    // A 1400x1080 page, like a window with the side panel open.
    const chrome = new Chrome({ window: '1400,1223' });
    const dir = mkdtempSync(path.join(tmpdir(), 'video-shape-'));
    try {
      const { worker, request, openTab, storedVideo } = await loadExtension(chrome);
      const tabId = await openTab(url);
      const tab = await chrome.attach((t) => t.type === 'page' && t.url === url);
      const viewport = () => chrome.evaluate<string>(tab, '`${innerWidth * devicePixelRatio}x${innerHeight * devicePixelRatio}`');
      let sessionId: string;
      const resize = (width: number) =>
        chrome.evaluate(worker, `chrome.tabs.get(${tabId}).then((t) => chrome.windows.update(t.windowId, { width: ${width} })).then(() => 1)`);
      const widen = async () => {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        // Like closing the side panel: the page becomes 1920x1080.
        await resize(1920);
        await new Promise((resolve) => setTimeout(resolve, 5000));
        // Like opening it again to save: back to 1400x1080.
        await resize(1400);
        await new Promise((resolve) => setTimeout(resolve, 4000));
      };
      if (pipeline === 'replay') {
        expect(await request({ kind: 'replay/start', tabId })).toMatchObject({ ok: true });
        await widen();
        const saved = await request<{ ok: boolean; session: { id: string } }>({ kind: 'replay/save' });
        expect(saved.ok).toBe(true);
        sessionId = saved.session.id;
      } else {
        const started = await request<{ ok: boolean; session: { id: string } }>({ kind: 'session/start', tabId });
        expect(started.ok).toBe(true);
        expect(await request({ kind: 'video/toggle', on: true })).toMatchObject({ ok: true });
        await widen();
        await request({ kind: 'video/toggle', on: false });
        sessionId = started.session.id;
      }
      const page = await viewport();
      expect(page).toBe('1400x1080');
      video = Buffer.from(await storedVideo(sessionId), 'base64');
      const file = path.join(dir, 'video.webm');
      writeFileSync(file, video);

      // Every frame decodes without an error, and each part has the page's shape at the time.
      const decoded = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v', '-show_entries', 'frame=width,height', '-of', 'csv=p=0', file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      expect(decoded.stderr).toBe('');
      const sizes = decoded.stdout.trim().split('\n').map((line) => line.replace(/,+$/, '').replace(',', 'x'));
      const summary = JSON.stringify({ page, first: sizes[0], last: sizes.at(-1), shapes: [...new Set(sizes)] });
      expect(sizes[0], summary).toBe('1400x1080');
      expect(sizes, summary).toContain('1920x1080');
      expect(sizes.at(-1), summary).toBe(page);

      // No black bars while wide or after narrowing again: the page fills the whole picture.
      const cropsAt = (args: string[]) => {
        const run = spawnSync('ffmpeg', ['-hide_banner', ...args, '-i', file, '-vf', 'cropdetect=24:2:0', '-f', 'null', '-'], { encoding: 'utf8' });
        return new Set([...run.stderr.matchAll(/crop=(\d+):(\d+)/g)].map((m) => `${m[1]}x${m[2]}`));
      };
      expect(cropsAt(['-ss', '6', '-t', '1.5']), summary).toEqual(new Set(['1920x1080']));
      expect(cropsAt(['-sseof', '-2']), summary).toEqual(new Set([page]));

      const seen = frames(file);
      expect(seen.leaked, summary).toBe(0);
      expect(seen.shown / seen.count, summary).toBeGreaterThanOrEqual(0.8);

      // Chrome plays the file to the end and follows the change of size.
      await openTab(url + 'player');
      const player = await chrome.attach((t) => t.type === 'page' && t.url === url + 'player');
      const played = await chrome.evaluate<{ error: number | null; ended: boolean; widths: number[] }>(player, `new Promise((resolve) => {
        const v = document.getElementById('v');
        const widths = [];
        v.addEventListener('resize', () => widths.push(v.videoWidth));
        v.addEventListener('ended', () => resolve({ error: v.error && v.error.code, ended: true, widths }));
        v.addEventListener('error', () => resolve({ error: v.error && v.error.code, ended: false, widths }));
        v.playbackRate = 8;
        v.src = '/video.webm';
        v.play();
        setTimeout(() => resolve({ error: v.error && v.error.code, ended: v.ended, widths }), 20000);
      })`);
      expect(played, summary).toMatchObject({ error: null, ended: true });
      expect(played.widths, summary).toContain(1920);
      expect(played.widths.at(-1), summary).toBe(1400);
    } finally {
      await chrome.close();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
