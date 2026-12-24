/**
 * Scrolling in the installed Google Chrome, recorded the way people really do
 * it: without a click on the extension's toolbar icon. The video must be real
 * video at about 30 frames per second, every private (magenta) field must stay
 * covered, and the black boxes must sit on the fields instead of stretching
 * over the page. The page is lime.
 */
import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CHROME, Chrome, loadExtension } from './real-chrome';
import { probe, timing } from './video-metrics';

test.skip(!existsSync(CHROME), 'Google Chrome is not installed');

const field = (style = '') =>
  `<input type=password style="display:block;box-sizing:border-box;width:500px;height:60px;border:0;background:#f0f;${style}">`;
const doc = (body: string, style = '', html = '') =>
  `<!doctype html><html ${html}><body style="margin:0;background:#0f0;font:16px sans-serif;${style}">${body}`;
const text = (n: number) => `<p style="margin:0;height:40px;color:#060">Line ${n}. The quick brown fox jumps over the lazy dog.</p>`;
/** A long page with a private field every 500 pixels. */
const fields = (count: number) =>
  Array.from({ length: count }, (_, i) => `<div style="height:500px">${text(i)}${field('margin-left:80px')}${text(i)}</div>`).join('');

/** A script that takes long. Chrome goes on scrolling and turning things meanwhile, but always with the page as it was drawn last. */
const busy = 'const busy = (ms) => { for (const end = performance.now() + ms; performance.now() < end; ); };';
/** Turns by itself, so Chrome keeps sending pictures. */
const turning = `<style>@keyframes turn { to { transform: rotate(1turn) } }</style>
  <div style="position:fixed;right:40px;top:40px;width:60px;height:60px;background:#0a0;animation:turn 1s linear infinite"></div>`;

const column = Array.from({ length: 14 }, () => `<div style="height:500px;padding-top:150px;box-sizing:border-box">${field('width:260px')}</div>`).join('');

const pages: Record<string, string> = {
  '/long': doc(fields(14)),
  '/right-to-left': doc(`<div style="width:3000px">${fields(8)}</div>`, '', 'dir=rtl'),
  '/pinned': doc(
    `<div style="position:sticky;top:0;height:60px;z-index:2">${field()}</div>` +
      `<div style="position:fixed;right:0;bottom:0;z-index:2">${field('width:200px')}</div>` +
      `<div style="height:300px"></div><div style="position:sticky;top:80px;z-index:1">${field('margin-left:600px;width:300px')}</div>` + fields(8),
  ),
  // Three ways in which scripts make a side column follow the page. A script runs a moment after Chrome has scrolled.
  '/moved-by-script': doc(
    `<div style="height:7000px"></div><div id=fixed style="position:fixed;left:0;top:0">${column}</div>` +
      `<div id=inner style="position:fixed;left:400px;top:0;height:100vh;overflow:hidden">${column}</div>` +
      `<div style="position:absolute;left:800px;top:0;height:7000px"><div id=sticky style="position:sticky;top:0">${column}</div></div>` +
      `<script>addEventListener('scroll', () => {
        for (const busy = performance.now() + 10; performance.now() < busy; );
        fixed.style.top = sticky.style.top = -scrollY + 'px';
        inner.scrollTop = scrollY;
      })</script>`,
  ),
  // The list scrolls inside the page. Its heading (blue) must stay readable. `busy`: a script often keeps the page from drawing.
  '/box': doc(
    `<div style="height:120px;background:#00f"></div>` +
      `<div id=box style="height:420px;width:900px;overflow:auto">${fields(8)}</div><div style="height:100px;background:#00f"></div>` +
      `<script>${busy} if (location.search.includes('busy')) setInterval(busy, 500, 200)</script>`,
  ),
  // A field is moved, taken away and put back, each time just before a long script.
  '/changes': doc(
    `${turning}<div id=slot style="position:absolute;left:100px;top:100px">${field()}</div><script>${busy}
      const all = slot.innerHTML;
      let round = 0;
      setInterval(() => {
        const step = round++ % 3;
        slot.style.top = step === 0 ? '400px' : '100px';
        slot.innerHTML = step === 1 ? '' : all;
        setTimeout(busy, 0, 400);
      }, 1000);
    </script>`,
  ),
  // The field moves while another tab is in front. Back on this one, a long script comes before anything new is drawn.
  '/moves-when-hidden': doc(
    `${turning}<div id=slot style="position:absolute;left:100px;top:100px">${field()}</div><script>${busy}
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) return busy(300);
        setTimeout(() => { slot.style.top = slot.style.top === '100px' ? '400px' : '100px'; }, 300);
      });
    </script>`,
  ),
  // Private fields at the very ends of a box that scrolls in both directions.
  '/ends': doc(
    `<div style="height:200px"></div><div style="height:420px;width:900px;margin-left:200px;overflow:auto;border:4px solid #0a0">` +
      `<div style="width:1600px;height:900px;position:relative">` +
      [[0, 0], [0, 840], [1100, 0], [1100, 840]].map(([x, y]) => field(`position:absolute;left:${x}px;top:${y}px`)).join('') +
      `</div></div><div style="height:300px"></div>`,
  ),
  // Private fields next to something that scrolls sideways: a box, or an embedded page.
  '/beside': doc(
    [[30, 60], [30, 400], [850, 560]].map(([x, y]) => field(`position:absolute;left:${x}px;top:${y}px`)).join('') +
      `<div id=place style="position:absolute;left:600px;top:100px;width:600px;height:400px"></div><script>
        const site = location.search.includes('other') ? 'http://127.0.0.1:' + location.port : '';
        place.innerHTML = location.search
          ? '<iframe src="' + site + '/wide" style="width:100%;height:100%;border:0"></iframe>'
          : '<div style="height:100%;overflow:auto"><div style="width:1400px;height:300px;background:#0a0"></div></div>';
      </script>`,
  ),
  '/wide': doc('<div style="width:1400px;height:300px"></div>'),
  // Nothing here is private by itself: the test draws masks over #inside and #outside.
  '/drawn': doc(
    `<div style="height:60px"></div><div style="height:420px;width:900px;overflow:auto">` +
      Array.from({ length: 60 }, (_, i) => (i === 7 ? '<p id=inside style="margin:0 0 0 80px;width:300px;height:40px"></p>' : text(i))).join('') +
      `</div><p id=outside style="margin:60px 0 0 80px;width:300px;height:40px"></p><div style="height:3000px"></div>`,
  ),
  // 36,000 elements. `seal` adds a private field to each of six empty ones, for a moment and in a way that nothing announces.
  '/huge': doc(
    Array.from({ length: 6 }, (_, i) => `<div class=host style="position:fixed;left:${(i % 3) * 400}px;top:${80 + Math.floor(i / 3) * 300}px"></div>`).join('') +
      Array.from({ length: 4000 }, (_, i) => `<article style="height:80px"><div></div><div><b>Card ${i}</b><p>Some <i>text</i> <span>with</span> <a>parts</a></p>${i % 20 ? '<p></p>' : field('height:40px')}</div></article>`).join('') +
      `<script>function seal() {
        document.querySelectorAll('.host').forEach((host, i) => setTimeout(() => {
          const root = host.attachShadow({ mode: 'closed' });
          root.innerHTML = '<input type=password style="width:300px;height:60px;border:0;background:#f0f">';
          setTimeout(() => root.replaceChildren(), 600);
        }, i * 1000));
      }</script>`,
  ),
  // Posts are added ahead of the screen and removed behind it, like in most feeds. Every second one holds a video.
  // `box`: the feed scrolls in a box of the page, like in many web apps.
  // `playing`: a video is only there while half of it is on the screen.
  '/feed': doc(
    `<div id=box><div id=feed style="position:relative;height:60000px"></div></div><script>
      const shown = new Map(), inBox = location.search.includes('box'), playing = location.search.includes('playing');
      if (inBox) box.style.cssText = 'height:100vh;overflow:auto';
      const video = '<video style="display:block;width:560px;height:200px;background:#f0f"></video>';
      const seen = new IntersectionObserver((slots) => slots.forEach(({ target, isIntersecting }) => { target.innerHTML = isIntersecting ? video : ''; }), { threshold: 0.5 });
      function fill() {
        const at = inBox ? box.scrollTop : scrollY;
        const first = Math.max(0, Math.floor((at - 700) / 300)), last = Math.floor((at + innerHeight + 700) / 300);
        for (const [i, post] of shown) if (i < first || i > last) { post.remove(); shown.delete(i); }
        for (let i = first; i <= last; i++) if (!shown.has(i)) {
          const post = document.createElement('article');
          post.style.cssText = 'position:absolute;left:300px;width:600px;height:290px;top:' + i * 300 + 'px';
          post.innerHTML = '<p>Post ' + i + '</p>' + (i % 2 ? '<div style="height:200px">' + (playing ? '' : video) + '</div>' : '<p>Only text</p>');
          feed.append(post);
          if (playing && i % 2) seen.observe(post.lastChild);
          shown.set(i, post);
        }
      }
      (inBox ? box : window).addEventListener('scroll', fill, { passive: true });
      fill();
    </script>`,
  ),
  // Pop-ups with a private field. Each one is drawn at one place first, and then put at another. One of two scrolls with the page.
  '/pop-ups': doc(
    `${fields(40)}<script>
      let popup, count = 0;
      setInterval(() => {
        popup?.remove();
        popup = document.createElement('div');
        popup.innerHTML = '<input type=password style="display:block;width:300px;height:60px;border:0;background:#f0f">';
        const from = count % 2 ? scrollY : 0;
        popup.style.cssText = 'position:' + (count++ % 2 ? 'absolute' : 'fixed') + ';left:900px;top:' + (from + 20) + 'px';
        document.body.append(popup);
        const place = () => { popup.style.top = from + 320 + 'px'; };
        requestAnimationFrame(() => requestAnimationFrame(place));
      }, 500);
    </script>`,
  ),
  // Three common ways to say how the page scrolls.
  '/body-scrolls': doc(fields(4), 'height:100%;overflow:auto', 'style="height:100%;overflow:hidden"'),
  '/clipped-sideways': doc(fields(4), 'overflow-x:hidden'),
  '/always-a-scrollbar': doc(fields(4), '', 'style="overflow-y:scroll"'),
  // Shows nothing until its style sheet is there.
  '/next': doc(`<link rel=stylesheet href=/slow.css><div style="position:fixed;left:0;top:0;width:200px;height:100%;background:#00f"></div><div style="margin-left:700px">${fields(8)}</div>`),
};

type Look = { columnBlack: number; shown: boolean; leaked: number; black: number; blue: number };
/** What each saved frame shows: private pixels, and which share of it is black or blue. */
function look(file: string, measureColumn: boolean): Look[] {
  const width = 700, height = 380, size = width * height * 3;
  const out = spawnSync(
    'ffmpeg',
    ['-loglevel', 'error', '-i', file, '-fps_mode', 'passthrough', '-vf', `scale=${width}:${height}:flags=neighbor`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'],
    { maxBuffer: 2 * 1024 * 1024 * 1024 },
  );
  expect(out.status, out.stderr?.toString()).toBe(0);
  return Array.from({ length: out.stdout.length / size }, (_, f) => {
    // /box has a 500 x 420 field strip at (80, 120) in a 1400 x 757 viewport.
    const start = Math.round(120 * height / 757), end = Math.round(540 * height / 757);
    let lime = 0, leaked = 0, black = 0, blue = 0, column = 0;
    for (let i = f * size; i < (f + 1) * size; i += 3) {
      const r = out.stdout[i]!, g = out.stdout[i + 1]!, b = out.stdout[i + 2]!;
      if (r > 150 && b > 150 && g < 100) leaked++;
      else if (g > 180 && r < 90 && b < 90) lime++;
      else if (r < 40 && g < 40 && b < 40) {
        black++;
        if (!measureColumn) continue;
        const pixel = (i - f * size) / 3, x = pixel % width, y = Math.floor(pixel / width);
        if (x >= 40 && x < 290 && y >= start && y < end) column++;
      } else if (b > 180 && r < 80 && g < 80) blue++;
    }
    return { columnBlack: column / (250 * (end - start)), shown: lime > 500, leaked, black: black / (width * height), blue: blue / (width * height) };
  });
}

/** How bright the darkest edge of the last picture is, one pixel wide. A black line there would be 0. */
function darkestEdge(file: string, width: number, height: number): number {
  const out = spawnSync('ffmpeg', ['-loglevel', 'error', '-sseof', '-0.5', '-i', file, '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1'], { maxBuffer: 64 * 1024 * 1024 });
  expect(out.status, out.stderr?.toString()).toBe(0);
  const mean = (count: number, at: (i: number) => number) => Array.from({ length: count }, (_, i) => out.stdout[at(i)]!).reduce((a, b) => a + b) / count;
  return Math.min(
    mean(width, (x) => x), mean(width, (x) => (height - 1) * width + x),
    mean(height, (y) => y * width), mean(height, (y) => y * width + width - 1),
  );
}

type Tools = {
  chrome: Chrome;
  tab: string;
  worker: string;
  tabId: number;
  /** Turns the mouse wheel for `ms`, like a hand that scrolls fast, slows down and turns back. */
  wheel: (ms: number, options?: { x?: number; y?: number; sideways?: boolean; most?: number }) => Promise<void>;
};

/** Records a page while `during` runs. Returns what the video shows, and what `during` returned. */
async function record<T = void>(
  pipeline: 'replay' | 'recording',
  url: string,
  during: (tools: Tools) => Promise<T>,
  options: ConstructorParameters<typeof Chrome>[0] = {},
  rest = 700,
) {
  const server = http.createServer((request, response) => {
    if (request.url === '/slow.css') {
      response.setHeader('content-type', 'text/css');
      return void setTimeout(() => response.end(), 400);
    }
    response.setHeader('content-type', 'text/html');
    response.end(pages[(request.url ?? '').split('?')[0]!] ?? '');
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = `http://localhost:${(server.address() as AddressInfo).port}${url}`;
  // A Retina MacBook: the page is about 1400x757, two screen pixels each.
  const chrome = new Chrome({ window: '1400,900', scale: 2, ...options });
  const dir = mkdtempSync(path.join(tmpdir(), 'video-scroll-'));
  try {
    const { worker, request, openTab, storedVideo } = await loadExtension(chrome);
    const tabId = await openTab(address);
    const tab = await chrome.attach((t) => t.type === 'page' && t.url === address);
    let seed = 5;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const wheel: Tools['wheel'] = async (ms, { x = 400, y = 400, sideways = false, most = 220 } = {}) => {
      for (const end = Date.now() + ms; Date.now() < end; ) {
        const step = (random() < 0.62 ? 1 : -1) * (15 + random() * most);
        for (let i = 6 + Math.floor(random() * 14); i > 0 && Date.now() < end; i--) {
          void chrome.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: sideways ? step : 0, deltaY: sideways ? 0 : step }, tab);
          await new Promise((resolve) => setTimeout(resolve, 16));
        }
        await new Promise((resolve) => setTimeout(resolve, random() * 120));
      }
    };
    let sessionId: string;
    let origin: number;
    if (pipeline === 'replay') {
      expect(await request({ kind: 'replay/start', tabId })).toMatchObject({ ok: true });
      expect(await request({ kind: 'replay/state' })).toMatchObject({ captureMode: 'stream' });
    } else {
      const started = await request<{ ok: boolean; session: { id: string } }>({ kind: 'session/start', tabId });
      expect(started.ok).toBe(true);
      sessionId = started.session.id;
      expect(await request({ kind: 'video/toggle', on: true })).toMatchObject({ ok: true, videoOn: true });
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const from = Date.now();
    const result = await during({ chrome, tab, worker, tabId, wheel });
    const to = Date.now();
    await new Promise((resolve) => setTimeout(resolve, rest));
    const ended = Date.now();
    if (pipeline === 'replay') {
      const saved = await request<{ ok: boolean; error?: string; session: { id: string } }>({ kind: 'replay/save' });
      expect(saved.ok, saved.error).toBe(true);
      sessionId = saved.session.id;
    } else {
      await request({ kind: 'video/toggle', on: false });
      await request({ kind: 'session/stop' });
    }
    const { events } = await request<{ events: { type: string; payload: { text?: string; tStart?: number } }[] }>({ kind: 'events/get', sessionId: sessionId! });
    const { session } = await request<{ session: { startedAt: number } }>({ kind: 'session/get', sessionId: sessionId! });
    origin = session.startedAt + events.find((e) => e.type === 'video-segment')!.payload.tStart!;
    const note = events.filter((e) => e.type === 'session-note').map((e) => e.payload.text ?? '').join(' ').split('excluded.')[1]?.trim() ?? '';
    const file = path.join(dir, 'video.webm');
    writeFileSync(file, Buffer.from(await storedVideo(sessionId!), 'base64'));
    const info = probe(file);
    const seen = look(file, url === '/box').map((frame, i) => ({ ...frame, at: origin + info.times[i]! * 1000 }));
    const inside = (t: number) => origin + t * 1000 > from + 200 && origin + t * 1000 < to;
    const moving = seen.filter((_, i) => inside(info.times[i]!));
    const time = timing(info.times.filter(inside));
    const share = (test: (frame: Look) => boolean) => moving.filter(test).length / moving.length;
    const summary = JSON.stringify({ size: `${info.width}x${info.height}`, all: seen.length, moving: moving.length, ...time, leaked: seen.filter((f) => f.leaked > 6).length, note });
    if (process.env.KEEP_VIDEO) copyFileSync(file, path.join(process.env.KEEP_VIDEO, `${test.info().title.replace(/\W+/g, '-')}.webm`));
    return { info, seen, moving, time, share, summary, result, ended, edge: darkestEdge(file, info.width, info.height) };
  } finally {
    await chrome.close();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const pipeline of ['replay', 'recording'] as const) {
  test(`${pipeline} is smooth video with tight masks while a page scrolls, without a toolbar click`, async () => {
    test.setTimeout(120_000);
    const { info, seen, time, share, summary } = await record(pipeline, '/long', ({ wheel }) => wheel(8000));
    console.log(pipeline, summary);
    expect(info.width, summary).toBe(1920);
    expect(seen.filter((f) => f.leaked > 6), summary).toEqual([]);
    expect(time.fps, summary).toBeGreaterThanOrEqual(27);
    expect(time.p95GapMs, summary).toBeLessThanOrEqual(70);
    expect(share((f) => f.shown), summary).toBeGreaterThanOrEqual(0.98);
    // At most two fields are in view: 504x64 of 1400x757 pixels each.
    const fieldShare = (504 * 64) / (1400 * 757);
    expect(share((f) => f.black <= 2 * fieldShare * 1.3), summary).toBeGreaterThanOrEqual(0.97);
  });
}

// `least`: frames per second.
for (const [pipeline, url, what, least = 25] of [
  ['replay', '/feed', 'a feed adds and removes videos'],
  ['recording', '/feed', 'a feed adds and removes videos'],
  ['replay', '/feed?box', 'a feed in a box of the page adds and removes videos'],
  ['replay', '/feed?playing', 'a feed adds and removes videos on the screen'],
  // How far a box is scrolled in a picture is not known, so each removal of a visible video hides it for a moment.
  ['replay', '/feed?playing-box', 'a feed in a box of the page adds and removes videos on the screen', 5],
] as ['replay' | 'recording', string, string, number?][]) {
  test(`${pipeline} stays ${least < 25 ? 'video' : 'smooth'} while ${what}`, async () => {
    test.setTimeout(120_000);
    const { seen, time, share, summary } = await record(pipeline, url, async ({ chrome, tab }) => {
      for (const end = Date.now() + 7000; Date.now() < end; ) {
        void chrome.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 600, y: 400, deltaX: 0, deltaY: 40 }, tab);
        await new Promise((resolve) => setTimeout(resolve, 16));
      }
    });
    console.log(url, pipeline, summary);
    expect(seen.filter((f) => f.leaked > 6), summary).toEqual([]);
    expect(time.fps, summary).toBeGreaterThanOrEqual(least);
    expect(time.maxGapMs, summary).toBeLessThanOrEqual(least < 25 ? 1000 : 300);
    expect(share((f) => f.shown), summary).toBeGreaterThanOrEqual(0.98);
  });
}

// `light`: the share of frames in which less than a quarter is black. `least`: frames per second.
for (const [name, url, during, light = 0.9, least = 25] of [
  ['a right-to-left page scrolling both ways', '/right-to-left', async ({ wheel }) => {
    await wheel(3000);
    await wheel(3000, { sideways: true });
  }],
  ['fields that stay on the screen while the page scrolls', '/pinned', ({ wheel }) => wheel(6000)],
  // Three private columns, whose masks cover their whole way.
  ['side columns that scripts move along with the page', '/moved-by-script', ({ wheel }) => wheel(6000), 0],
  ['a page zoomed to 125% in Chrome', '/long?zoomed', ({ wheel }) => wheel(6000)],
  // Chrome does not tell how far a box in the page is scrolled in a picture, so its masks are longer.
  ['a page whose body scrolls by itself', '/body-scrolls', ({ wheel }) => wheel(4000), 0.75],
  ['a page whose body hides what is too wide', '/clipped-sideways', ({ wheel }) => wheel(4000)],
  ['a page that always has a scrollbar', '/always-a-scrollbar', ({ wheel }) => wheel(4000)],
  // Two each second, and a mask covers the whole way of each. When one goes while the page stands still, the picture is hidden for a moment.
  ['pop-ups that come, move and go', '/pop-ups', ({ wheel }) => wheel(6000), 0.6, 20],
] as [string, string, (tools: Tools) => Promise<void>, number?, number?][]) {
  test(`replay covers ${name}`, async () => {
    test.setTimeout(120_000);
    const { seen, time, share, summary } = await record('replay', url, async (tools) => {
      if (url.endsWith('zoomed')) {
        await tools.chrome.evaluate(tools.worker, `chrome.tabs.setZoom(${tools.tabId}, 1.25).then(() => 1)`);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      await during(tools);
    });
    console.log(url, summary);
    expect(seen.filter((f) => f.leaked > 6), summary).toEqual([]);
    expect(time.fps, summary).toBeGreaterThanOrEqual(least);
    expect(share((f) => f.shown), summary).toBeGreaterThanOrEqual(0.95);
    expect(share((f) => f.black < 0.25), summary).toBeGreaterThanOrEqual(light);
  });
}

for (const [by, gap] of [['quick strokes', 16], ['very quick strokes', 6], ['a finger', 16]] as const) test(`replay covers fields that are pulled past the ends of their box by ${by}`, async () => {
  test.setTimeout(120_000);
  const { seen, summary } = await record('replay', '/ends', async ({ chrome, tab }) => {
    if (by === 'a finger') await chrome.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 }, tab);
    // Up at the top, down at the bottom, and to both sides.
    for (const [right, down] of [[0, -1], [0, 1], [0, 1], [1, 0], [1, 0], [0, -1], [0, -1], [-1, 0], [-1, 0], [0, 1], [0, 1]] as const) {
      let x = 650, y = 400;
      const touch = (type: string) => void chrome.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] }, tab);
      if (by === 'a finger') touch('touchStart');
      for (const step of [30, 90, 160, 200, 180, 150, 120, 90, 60, 40, 20, 10]) {
        if (by === 'a finger') {
          x -= right * Math.min(step, 40);
          y -= down * Math.min(step, 40);
          touch('touchMove');
        } else void chrome.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: right * step, deltaY: down * step }, tab);
        await new Promise((resolve) => setTimeout(resolve, gap));
      }
      if (by === 'a finger') touch('touchEnd');
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
  });
  console.log('/ends', by, summary);
  expect(seen.filter((f) => f.leaked > 6), summary).toEqual([]);
});

for (const pipeline of ['replay', 'recording'] as const) test(`${pipeline} covers only the fields again once a scrolling box has sprung back from past its ends`, async () => {
  test.setTimeout(120_000);
  const { seen, summary, ended, edge } = await record(pipeline, '/body-scrolls', async ({ chrome, tab }) => {
    for (const way of [3000, -3000]) {
      await chrome.evaluate(tab, `new Promise((done) => chrome.gpuBenchmarking.smoothScrollByXY(0, ${way}, () => done(1), 400, 400, 2, 4000, true))`);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }, { window: '1440,900' }, 1500);
  console.log('back from past the ends', pipeline, `edge ${Math.round(edge)}`, summary);
  expect(seen.filter((f) => f.leaked > 6), summary).toEqual([]);
  // The mouse has not moved since. Two fields are in view.
  const rest = seen.filter((f) => f.at > ended - 700);
  expect(rest.length, summary).toBeGreaterThan(10);
  expect(Math.max(...rest.map((f) => f.black)), summary).toBeLessThanOrEqual(((2 * 504 * 64) / (1440 * 757)) * 1.3);
  // No thin black line around the page: 1440x757 is not exactly the shape of a video, whose sides are even.
  expect(edge, summary).toBeGreaterThan(100);
});

// Chrome moves the whole page then, not only what is pulled.
for (const [what, url] of [['a box', '/beside'], ['an embedded page', '/beside?frame'], ['an embedded page of another site', '/beside?other']] as const) test(`replay covers fields beside ${what} that is pulled sideways past its end`, async () => {
  test.setTimeout(120_000);
  const { seen, summary } = await record('replay', url, async ({ chrome, tab }) => {
    await chrome.evaluate(tab, `new Promise((done) => chrome.gpuBenchmarking.pointerActionSequence(
      [{ source: 'mouse', actions: [{ name: 'pointerMove', x: 20, y: 20 }, { name: 'pointerMove', x: 800, y: 300 }] }], () => done(1)))`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    for (const step of [-60, 60, -60]) {
      for (let i = 0; i < 45; i++) {
        void chrome.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 800, y: 300, deltaX: step, deltaY: 0 }, tab);
        await new Promise((resolve) => setTimeout(resolve, 16));
      }
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
  });
  console.log(url, summary);
  expect(seen.filter((f) => f.leaked > 6), summary).toEqual([]);
});

test('replay covers fields in a scrolling box and keeps its heading readable', async () => {
  test.setTimeout(120_000);
  const { seen, moving, time, summary } = await record('replay', '/box', ({ wheel }) => wheel(7000, { x: 300, y: 300 }));
  console.log('/box', summary);
  expect(seen.filter((f) => f.leaked > 6), summary).toEqual([]);
  expect(time.fps, summary).toBeGreaterThanOrEqual(20);
  // The blue bars above and below the box are 220 of 757 pixels high.
  const readable = moving.filter((f) => f.blue > (220 / 757) * 0.97).length / moving.length;
  expect(readable, summary).toBeGreaterThanOrEqual(0.99);
});

test('replay covers fields in a scrolling box while scripts keep the page busy', async () => {
  test.setTimeout(120_000);
  const { seen, share, time, summary } = await record('replay', '/box?busy', async ({ chrome, tab, wheel }) => {
    // Evenly, one or two pixels per millisecond, down and up again.
    for (const deltaY of [16, -16, 32, -32]) for (const end = Date.now() + 1500; Date.now() < end; ) {
      void chrome.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 300, y: 300, deltaX: 0, deltaY }, tab);
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
    await wheel(3000, { x: 300, y: 300 });
  });
  console.log('/box?busy', summary);
  expect(seen.filter((f) => f.leaked > 6), summary).toEqual([]);
  expect(time.fps, summary).toBeGreaterThanOrEqual(20);
  expect(share((f) => f.shown), summary).toBeGreaterThanOrEqual(0.95);
});

for (const pipeline of ['replay', 'recording'] as const) test(`${pipeline} covers a field where it still shows after a script moved or removed it`, async () => {
  test.setTimeout(120_000);
  const { seen, share, summary } = await record(pipeline, '/changes', () => new Promise((resolve) => setTimeout(resolve, 7000)));
  console.log('/changes', pipeline, summary);
  expect(seen.filter((f) => f.leaked > 6), summary).toEqual([]);
  // A picture from around the moment a field went or came back is hidden until the page has drawn.
  expect(share((f) => f.shown), summary).toBeGreaterThanOrEqual(0.5);
});

test('replay covers a field that moved while another tab was in front', async () => {
  test.setTimeout(120_000);
  const { seen, summary, result: back } = await record('replay', '/moves-when-hidden', async ({ chrome, worker, tabId }) => {
    const times: number[] = [];
    // The last time, the page has long forgotten what it looked like.
    for (const away of [700, 900, 700, 6500]) {
      const other = await chrome.evaluate<number>(worker, "chrome.tabs.create({ url: 'about:blank' }).then((tab) => tab.id)");
      await new Promise((resolve) => setTimeout(resolve, away));
      await chrome.evaluate(worker, `chrome.tabs.update(${tabId}, { active: true }).then(() => chrome.tabs.remove(${other}))`);
      times.push(Date.now());
      await new Promise((resolve) => setTimeout(resolve, 1200));
    }
    return times;
  });
  const waits = back.map((at) => (seen.find((f) => f.shown && f.at > at)?.at ?? Number.POSITIVE_INFINITY) - at);
  console.log('/moves-when-hidden', `shown again after ${waits.map((ms) => Math.round(ms)).join(', ')} ms`, summary);
  expect(seen.filter((f) => f.leaked > 6), summary).toEqual([]);
  // 0.3 seconds of it are the script.
  expect(Math.max(...waits), summary).toBeLessThan(900);
});

// Scroll at the same speed with periodic main-thread stalls. Check the actual
// column as well as the surrounding page and never accept exposed field pixels.
for (const stall of [0, 45, 85]) test(`replay leaves most of a list readable while it scrolls evenly (stall ${stall} ms)`, async () => {
  test.setTimeout(120_000);
  const { seen, moving, time, summary, result } = await record('replay', '/box', async ({ chrome, tab }) => {
    if (stall) await chrome.evaluate(tab, `window.loadTimer = setInterval(() => busy(${stall}), 240)`);
    let distance = 0;
    for (const deltaY of [16, -16]) {
      for (const end = Date.now() + 3000; Date.now() < end; ) {
        void chrome.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 300, y: 300, deltaX: 0, deltaY }, tab);
        await new Promise((resolve) => setTimeout(resolve, 16));
      }
      if (deltaY > 0) distance = await chrome.evaluate<number>(tab, 'box.scrollTop');
    }
    await chrome.evaluate(tab, 'clearInterval(window.loadTimer)');
    return distance;
  });
  const black = moving.reduce((sum, f) => sum + f.black, 0) / moving.length / ((500 * 420) / (1400 * 757));
  const column = moving.reduce((sum, f) => sum + f.columnBlack, 0) / moving.length;
  console.log('/box evenly', { stall, column, black }, summary);
  expect(result).toBeGreaterThan(1500);
  expect(seen.filter((f) => f.leaked > 0), summary).toEqual([]);
  expect(time.fps, summary).toBeGreaterThanOrEqual(20);
  expect(column, summary).toBeLessThanOrEqual(0.6);
  expect(black, summary).toBeLessThanOrEqual(0.6);
});

test('replay moves drawn masks along with a scrolling list and with the page', async () => {
  test.setTimeout(120_000);
  const { seen, share, summary } = await record('replay', '/drawn', async ({ chrome, tab, worker, tabId, wheel }) => {
    for (const id of ['inside', 'outside']) {
      const { x, y, right, bottom } = await chrome.evaluate<DOMRect>(tab, `${id}.getBoundingClientRect().toJSON()`);
      await chrome.evaluate(worker, `chrome.tabs.sendMessage(${tabId}, { kind: 'privacy/pick', rectangle: true }, { frameId: 0 })`);
      const mouse = (type: string, x: number, y: number) => chrome.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: 1, clickCount: 1 }, tab);
      await mouse('mousePressed', x - 4, y - 4);
      await mouse('mouseMoved', right + 4, bottom + 4);
      await mouse('mouseReleased', right + 4, bottom + 4);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    await chrome.evaluate(tab, "inside.style.background = outside.style.background = '#f0f'");
    await wheel(4000, { x: 300, y: 300 });
    await wheel(3000, { x: 1200, y: 300 });
  });
  console.log('/drawn', summary);
  expect(seen.filter((f) => f.leaked > 6), summary).toEqual([]);
  expect(share((f) => f.shown), summary).toBeGreaterThanOrEqual(0.95);
  // The whole list would be 36% of the page.
  expect(share((f) => f.black < 0.2), summary).toBeGreaterThanOrEqual(0.9);
});

test('replay leaves a page with very many elements smooth', async () => {
  test.setTimeout(120_000);
  const { seen, time, summary, result: fps } = await record('replay', '/huge', async ({ chrome, tab, wheel }) => {
    await chrome.evaluate(tab, 'void (drawn = 0, since = performance.now(), requestAnimationFrame(function count() { drawn++; requestAnimationFrame(count); }))');
    await wheel(6000);
    return chrome.evaluate<number>(tab, '(drawn * 1000) / (performance.now() - since)');
  });
  console.log('/huge', Math.round(fps), 'frames per second on the page', summary);
  expect(seen.filter((f) => f.leaked > 6), summary).toEqual([]);
  expect(time.fps, summary).toBeGreaterThanOrEqual(20);
  expect(fps, summary).toBeGreaterThanOrEqual(35);
});

test('replay covers private fields that appear in sealed components of a page with very many elements', async () => {
  test.setTimeout(120_000);
  const { seen, share, summary } = await record('replay', '/huge?sealed', async ({ chrome, tab, wheel }) => {
    await chrome.evaluate(tab, 'seal()');
    await wheel(6500);
  });
  console.log('/huge?sealed', summary);
  expect(seen.filter((f) => f.leaked > 6), summary).toEqual([]);
  // Pictures from before such a field was found are hidden.
  expect(share((f) => f.shown), summary).toBeGreaterThanOrEqual(0.8);
});

test('replay covers both pages when a link is followed while scrolling', async () => {
  test.setTimeout(120_000);
  const { seen, summary, result: left } = await record('replay', '/long', async ({ chrome, tab, wheel }) => {
    await wheel(1500);
    const moving = wheel(4000);
    await new Promise((resolve) => setTimeout(resolve, 500));
    await chrome.evaluate(tab, "void (location.href = '/next')");
    const at = Date.now();
    await moving;
    return at;
  });
  console.log('/next', summary);
  expect(seen.filter((f) => f.leaked > 6), summary).toEqual([]);
  const next = seen.find((f) => f.at > left && f.blue > 0.01);
  expect(next, summary).toBeDefined();
  // The style sheet takes 0.4 seconds of this.
  expect(next!.at - left, summary).toBeLessThan(1500);
  const after = seen.filter((f) => f.at > next!.at);
  expect(after.filter((f) => f.shown).length / after.length, summary).toBeGreaterThanOrEqual(0.9);
});

test('replay ends a movement with the last thing that changed', async () => {
  test.setTimeout(120_000);
  const { seen, summary, result: changed } = await record('replay', '/long', ({ chrome, tab }) =>
    // Moves on every frame for a second. Then a blue bar appears, and nothing changes any more.
    chrome.evaluate<number>(tab, `new Promise((resolve) => {
      const start = performance.now();
      requestAnimationFrame(function move(now) {
        scrollTo(0, (now - start) / 4);
        if (now - start < 1000) return requestAnimationFrame(move);
        const bar = document.createElement('div');
        bar.style.cssText = 'position:fixed;top:0;left:0;right:0;height:80px;background:#00f';
        document.body.append(bar);
        resolve(Date.now());
      });
    })`));
  const first = seen.find((f) => f.blue > 0.08);
  expect(first, summary).toBeDefined();
  expect(first!.at - changed, summary).toBeLessThan(400);
  expect(seen.at(-1)!.blue, summary).toBeGreaterThan(0.08);
  expect(seen.filter((f) => f.leaked > 6), summary).toEqual([]);
});

test('replay keeps its newest pictures on a computer that is too slow for it', async () => {
  test.setTimeout(120_000);
  const { seen, summary, ended } = await record('replay', '/long', async ({ chrome, wheel }) => {
    const recorder = await chrome.attach((t) => t.url.endsWith('/offscreen.html'));
    // The encoder has room for another picture only 15 times a second.
    await chrome.evaluate(recorder, `(() => {
      let free = 0;
      const encode = VideoEncoder.prototype.encode;
      VideoEncoder.prototype.encode = function (...frame) { free = Date.now() + 66; return encode.apply(this, frame); };
      Object.defineProperty(VideoEncoder.prototype, 'encodeQueueSize', { get: () => Math.max(0, free - Date.now()) });
    })()`);
    await wheel(5000);
  }, {}, 0);
  console.log('slow', Math.round(ended - seen.at(-1)!.at), 'ms before the end', summary);
  expect(ended - seen.at(-1)!.at, summary).toBeLessThan(150);
  expect(seen.filter((f) => f.leaked > 6), summary).toEqual([]);
});
