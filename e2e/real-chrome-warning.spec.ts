/**
 * Chrome's own warning about a field, in the installed Google Chrome: "Please
 * include an '@' in the email address. 'jane.doe' is missing an '@'." It repeats
 * what was typed, and no element of the page tells where it is, so the extension
 * works that out. A new Chrome can draw it elsewhere: these tests would tell.
 */
import { expect, test } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { CHROME, Chrome, loadExtension } from './real-chrome';

/** Everything is lime, so whatever else can be seen was drawn by Chrome. */
const page = `<!doctype html><title>Page</title><style>
  body, input, button, iframe, #box { margin: 0; padding: 0; border: 0; outline: 0; background: #0f0; color: #0f0; caret-color: #0f0; }
  body { height: 3000px; font: 16px sans-serif; } #box { position: absolute; } ::-webkit-scrollbar { display: none; }
</style><body>`;
const field = '<form onsubmit="return false"><input id=mail type=email style="position:absolute;height:20px"></form>';
const pages: Record<string, string> = {
  '/': page + field,
  '/box': `${page}<div id=box style="left:300px;top:150px;width:300px;height:80px;overflow:auto">${field}<div style="height:900px"></div></div>`,
  '/frame': `${page}<iframe id=frame style="position:absolute;left:300px;top:150px;width:300px;height:80px"></iframe><script>frame.srcdoc = ${JSON.stringify(page + field)}</script>`,
  '/video': `${page}<form onsubmit="return false"><input type=email style="display:block;box-sizing:border-box;width:500px;height:60px;margin:100px 0 0 80px;background:#f0f;color:#f0f"><button style="width:200px;height:50px;margin:200px 0 0 80px">Send</button></form>`,
};

/** Pixels of pictures, and which of them are neither lime nor dark. */
function odd(input: Buffer, filter: string[]) {
  const { stdout, stderr, status } = spawnSync('ffmpeg', ['-loglevel', 'error', '-i', 'pipe:0', ...filter, '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { input, maxBuffer: 1 << 30 });
  expect(status, stderr.toString()).toBe(0);
  return { pixels: stdout, isOdd: (i: number) => stdout[i]! > 100 || stdout[i + 2]! > 100 };
}

test.skip(!existsSync(CHROME), 'Google Chrome is not installed');

let server: http.Server;
let origin: string;
test.beforeAll(async () => {
  server = http.createServer((request, response) => { response.setHeader('content-type', 'text/html').end(pages[request.url ?? ''] ?? ''); });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  origin = `http://localhost:${(server.address() as AddressInfo).port}`;
});
test.afterAll(() => { server.close(); });

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

for (const window of ['1280,800', '700,800']) test(`Chrome's warning is inside the covered area in a window of ${window}`, async () => {
  test.setTimeout(120_000);
  const chrome = new Chrome({ window });
  try {
    const { worker, openTab } = await loadExtension(chrome);
    const results: string[] = [];
    const check = async (tabId: number, tab: string, what: string, { x = 0, y = 200, width = 200, value = 'jane.doe', message = '', frame = false }) => {
      const inPage = frame ? 'frame.contentDocument' : 'document';
      // The first answer makes the extension look at the page.
      const ask = `chrome.tabs.sendMessage(${tabId}, { kind: 'privacy/regions' })`;
      await chrome.evaluate(worker, ask);
      await chrome.evaluate(tab, `(() => {
        const mail = ${inPage}.querySelector('#mail');
        mail.blur();
        Object.assign(mail.style, { left: '${x}px', top: '${y}px', width: '${width}px' });
        mail.value = ${JSON.stringify(value)};
        mail.setCustomValidity(${JSON.stringify(message)});
        mail.reportValidity();
      })()`);
      let most = 0;
      // It grows for a second, and near the right edge it gets narrower meanwhile.
      for (const ms of [150, 250, 900]) {
        await wait(ms);
        const { report } = await chrome.evaluate<{ report: { areas: { x: number; y: number; width: number; height: number }[]; viewport: { width: number; height: number }; zoom?: { scale: number; x: number; y: number } } }>(worker, ask);
        const { data } = await chrome.send<{ data: string }>('Page.captureScreenshot', { format: 'png' }, tab);
        const png = Buffer.from(data, 'base64');
        const wide = png.readUInt32BE(16);
        const { scale, x: left, y: top } = report.zoom ?? { scale: 1, x: 0, y: 0 };
        const perPixel = report.viewport.width / wide / scale;
        const { pixels, isOdd } = odd(png, []);
        let shown = 0, open = 0;
        for (let i = 0; i < pixels.length; i += 3) {
          // Dark text is lime nowhere, so look for anything that is not lime.
          if (!isOdd(i) && pixels[i + 1]! > 200) continue;
          shown++;
          const px = left + ((i / 3) % wide) * perPixel, py = top + Math.floor(i / 3 / wide) * perPixel;
          if (!report.areas.some((a) => a.x <= px && a.y <= py && a.x + a.width >= px + perPixel && a.y + a.height >= py + perPixel)) open++;
        }
        most = Math.max(most, shown);
        expect(open, `${what}, after ${ms} ms: ${JSON.stringify(report.areas)}`).toBe(0);
      }
      expect(most, `Chrome shows no warning: ${what}`).toBeGreaterThan(3000);
      results.push(`${what}: ${most} pixels`);
    };

    const plain = await openTab(origin + '/');
    const tab = await chrome.attach((t) => t.type === 'page' && t.url === origin + '/');
    const [vw, vh] = await chrome.evaluate<number[]>(tab, '[innerWidth, innerHeight]') as [number, number];
    const middle = Math.round(vw * 0.35);
    await check(plain, tab, 'middle', { x: middle });
    await check(plain, tab, 'left edge', { x: 0 });
    await check(plain, tab, 'right edge', { x: vw - 200 });
    await check(plain, tab, 'narrow at the right edge', { x: vw - 60, width: 60 });
    await check(plain, tab, 'half out on the right', { x: vw - 100 });
    await check(plain, tab, 'bottom', { x: middle, y: vh - 40 });
    await check(plain, tab, 'nearly enough room below', { x: middle, y: vh - 90 });
    await check(plain, tab, 'long address', { x: middle, value: 'a.very.long.name.of.a.person.'.repeat(4) });
    await check(plain, tab, "the page's own long text", { x: middle, message: 'No such person: jane.doe. '.repeat(12) });
    await check(plain, tab, "the page's own lines at the right edge", { x: vw - 200, message: 'jane.doe\nis\nnot known here, please try another name' });
    for (const zoom of [0.5, 2]) {
      await chrome.evaluate(worker, `chrome.tabs.setZoom(${plain}, ${zoom})`);
      await wait(300);
      await check(plain, tab, `browser zoom ${zoom}`, { x: Math.round((vw / zoom) * 0.35), y: 100 });
    }
    await chrome.evaluate(worker, `chrome.tabs.setZoom(${plain}, 1)`);
    await chrome.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1.5 }, tab);
    await wait(300);
    await check(plain, tab, 'pinched', { x: 20 });
    for (const [path, frame] of [['/box', false], ['/frame', true]] as const) {
      const id = await openTab(origin + path);
      await check(id, await chrome.attach((t) => t.type === 'page' && t.url === origin + path), path, { x: 20, y: 40, width: 100, frame });
    }
    console.log(results.join('\n'));
  } finally {
    await chrome.close();
  }
});

for (const pipeline of ['replay', 'recording'] as const) test(`${pipeline} does not show what Chrome repeats of a mistyped address`, async () => {
  test.setTimeout(60_000);
  const chrome = new Chrome();
  try {
    const { worker, request, openTab, storedVideo } = await loadExtension(chrome);
    const tabId = await openTab(origin + '/video');
    const tab = await chrome.attach((t) => t.type === 'page' && t.url === origin + '/video');
    const click = async (x: number, y: number) => {
      for (const type of ['mousePressed', 'mouseReleased']) await chrome.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, tab);
    };
    const type = async (text: string) => {
      for (const letter of text) { await chrome.send('Input.insertText', { text: letter }, tab); await wait(60); }
    };
    let id = '';
    if (pipeline === 'recording') {
      id = (await request<{ session: { id: string } }>({ kind: 'session/start', tabId })).session.id;
      expect(await request({ kind: 'video/toggle', on: true })).toMatchObject({ ok: true });
    } else expect(await request({ kind: 'replay/start', tabId })).toMatchObject({ ok: true });
    await wait(1000);
    await click(300, 130);
    await type('ada.private.person');
    await click(180, 385);
    await wait(1500);
    if (pipeline === 'recording') expect(await request({ kind: 'screenshot/capture' })).toMatchObject({ ok: true });
    // Chrome changes its text meanwhile, takes it away, and shows it again.
    await type('.two');
    await wait(500);
    await type('@example.com');
    await wait(500);
    await type('@');
    await click(180, 385);
    await wait(700);
    await click(900, 600);
    await wait(700);
    if (pipeline === 'recording') await request({ kind: 'session/stop' });
    else id = (await request<{ session: { id: string } }>({ kind: 'replay/save' })).session.id;

    // Small cells are averaged: at the edge of a black box a compressed picture has thin grey lines.
    const cells = 320 * 180, size = cells * 3;
    const { pixels, isOdd } = odd(Buffer.from(await storedVideo(id), 'base64'), ['-fps_mode', 'passthrough', '-vf', 'scale=320:180:flags=area']);
    const frames = Math.floor(pixels.length / size);
    let shown = 0, covered = 0;
    const open: string[] = [];
    for (let frame = 0; frame < frames; frame++) {
      let lime = 0, dark = 0, other = 0;
      for (let i = frame * size; i < (frame + 1) * size; i += 3) {
        if (isOdd(i)) other++;
        else if (pixels[i + 1]! > 180) lime++;
        else if (pixels[i + 1]! < 20) dark++;
      }
      if (lime > cells * 0.6) shown++;
      // The field alone is 125 cells wide and less than 20 high.
      if (dark > 2 * 125 * 20 && lime > cells * 0.6) covered++;
      if (other > 3) open.push(`${frame}: ${other}`);
    }
    console.log(`${pipeline}: ${shown} of ${frames} frames show the page, ${covered} with the warning covered`);
    expect(open).toEqual([]);
    expect(shown).toBeGreaterThan(frames * 0.9);
    expect(covered).toBeGreaterThan(30);
    expect(covered).toBeLessThan(frames * 0.8);

    const { events } = await request<{ events: { type: string; payload: { assetId?: string } }[] }>({ kind: 'events/get', sessionId: id });
    expect(JSON.stringify(events)).not.toContain('ada.private');
    if (pipeline === 'replay') return;
    const screenshot = events.find((event) => event.type === 'screenshot')!.payload.assetId!;
    const picture = Buffer.from(await chrome.evaluate<string>(worker, `new Promise((resolve) => {
      const open = indexedDB.open('session-recorder');
      open.onsuccess = () => {
        const get = open.result.transaction('assets').objectStore('assets').get('${screenshot}');
        get.onsuccess = async () => resolve(btoa(String.fromCharCode(...new Uint8Array(await get.result.blob.arrayBuffer()))));
      };
    })`), 'base64');
    const still = odd(picture, ['-vf', 'scale=320:180:flags=area']);
    let other = 0, lime = 0;
    for (let i = 0; i < still.pixels.length; i += 3) if (still.isOdd(i)) other++; else if (still.pixels[i + 1]! > 180) lime++;
    expect(other).toBeLessThan(4);
    expect(lime).toBeGreaterThan(cells * 0.6);
  } finally {
    await chrome.close();
  }
});
