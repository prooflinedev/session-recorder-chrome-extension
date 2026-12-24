/**
 * Pausing and stopping a recording in the installed Google Chrome: nothing from
 * a pause may be stored, everything before and after it must be, and Stop works
 * even when the page hangs.
 */
import { expect, test } from '@playwright/test';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { CHROME, Chrome, loadExtension } from './real-chrome';

const page = (title: string) => `<!doctype html><title>${title}</title><body>
<button id=go>Go</button><a id=next href="/second">Next</a><input id=city>
<script>
  const socket = new WebSocket('ws://' + location.host + '/chat');
  socket.onmessage = ({ data }) => document.body.append(data);
  city.oninput = () => { go.textContent = 'Go ' + city.value; };
  go.onclick = () => {
    const text = city.value;
    console.log('log ' + text);
    fetch('/save?what=' + text, { method: 'POST', body: 'body ' + text });
    socket.send('send ' + text);
  };
</script>`;

const server = http.createServer((req, res) => {
  if (req.url!.startsWith('/hangs')) return;
  if (req.url!.startsWith('/save')) return res.setHeader('content-type', 'application/json').end(JSON.stringify({ saved: req.url }));
  res.setHeader('content-type', 'text/html').end(page(req.url === '/' ? 'First' : 'Second'));
});
/** Answers every message of a socket with "echo" and the message. */
const sockets = new Set<Duplex>();
server.on('upgrade', (req, socket: Duplex) => {
  sockets.add(socket);
  const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.on('error', () => {});
  socket.on('data', (frame: Buffer) => {
    if ((frame[0]! & 15) !== 1) return void socket.end();
    const length = frame[1]! & 127, mask = frame.subarray(2, 6);
    const text = Buffer.from(frame.subarray(6, 6 + length).map((byte, i) => byte ^ mask[i % 4]!)).toString();
    const answer = Buffer.from(`echo ${text}`);
    socket.write(Buffer.concat([Buffer.of(0x81, answer.length), answer]));
  });
});
test.beforeAll(() => new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve())));
test.afterAll(() => { for (const socket of sockets) socket.destroy(); server.closeAllConnections(); server.close(); });
test.skip(!existsSync(CHROME), 'Google Chrome is not installed');

async function record(chrome: Chrome) {
  const { worker, request, openTab } = await loadExtension(chrome);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const tabId = await openTab(url);
  const tab = await chrome.attach((target) => target.type === 'page' && target.url === url);
  const { session } = await request<{ session: { id: string } }>({ kind: 'session/start', tabId });
  const wait = (ms: number) => chrome.evaluate(worker, `new Promise((resolve) => setTimeout(resolve, ${ms}))`);
  const click = async (selector: string) => {
    const [x, y] = await chrome.evaluate<number[]>(tab, `(() => { const r = document.querySelector('${selector}').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) await chrome.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, tab);
  };
  /** Types a word into the page and does everything with it that can be recorded. */
  const use = async (word: string) => {
    await chrome.evaluate(tab, 'city.value = ""');
    await click('#city');
    for (const text of word) await chrome.send('Input.insertText', { text }, tab);
    await click('#go');
    await expect.poll(() => chrome.evaluate(tab, 'document.body.textContent')).toContain(`echo send ${word}`);
    await wait(300);
  };
  const events = async () => (await request<{ events: { type: string; payload: any }[] }>({ kind: 'events/get', sessionId: session.id })).events;
  return { worker, request, tab, use, click, wait, events, session };
}

test('a recording keeps nothing from a pause, and goes on after it on another page', async () => {
  test.setTimeout(60_000);
  const chrome = new Chrome();
  try {
    const { request, tab, use, click, wait, events } = await record(chrome);
    await use('before');
    expect(await request({ kind: 'session/pause' })).toMatchObject({ ok: true });
    await use('during');
    await click('#next');
    await expect.poll(() => chrome.evaluate(tab, 'document.title')).toBe('Second');
    await wait(500);
    await use('hidden');
    expect(await request({ kind: 'session/resume' })).toMatchObject({ ok: true });
    await use('after');
    await chrome.evaluate(tab, 'void fetch("/hangs")');
    await wait(300);
    await request({ kind: 'session/stop' });

    const all = await events();
    const text = JSON.stringify(all);
    expect(text).not.toMatch(/during|hidden/);
    const has = (type: string, word: string) => all.filter((event) => event.type === type && JSON.stringify(event.payload).includes(word)).length;
    for (const word of ['before', 'after']) {
      expect({ word, clicks: has('click', word), inputs: has('input', word), logs: has('console', `log ${word}`), requests: has('net-request', `/save?what=${word}`), answers: has('net-request', `echo send ${word}`) })
        .toEqual({ word, clicks: 1, inputs: 1, logs: 1, requests: 1, answers: 1 });
    }
    expect(all.find((event) => event.type === 'net-request' && event.payload.url.endsWith('/hangs'))?.payload).toMatchObject({ unfinished: true });
  } finally {
    await chrome.close();
  }
});

test('Stop works while the page hangs, and keeps what was recorded', async () => {
  test.setTimeout(60_000);
  const chrome = new Chrome();
  try {
    const { worker, request, tab, use, wait, events, session } = await record(chrome);
    await use('before');
    await chrome.evaluate(tab, 'void setTimeout(() => { for (const end = Date.now() + 20_000; Date.now() < end;); })');
    await wait(300);
    const start = Date.now();
    expect(await request({ kind: 'session/stop' })).toMatchObject({ ok: true });
    expect(Date.now() - start).toBeLessThan(8000);
    expect(JSON.stringify(await events())).toContain('/save?what=before');
    expect(await request({ kind: 'session/get', sessionId: session.id })).toMatchObject({ session: { status: 'stopped' } });
    expect(await chrome.evaluate(worker, 'chrome.debugger.getTargets().then((targets) => targets.filter((target) => target.attached && target.type === "page" && target.url.includes("127.0.0.1")).length)')).toBeLessThanOrEqual(1);
  } finally {
    await chrome.close();
  }
});
