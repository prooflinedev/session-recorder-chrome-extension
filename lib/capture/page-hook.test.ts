// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installPageHook, isTextMime, parseRawHeaders, parseStack, plainCopy, toRemoteObject, type PageHookHandle } from './page-hook';
import { PAGE_BODY_CAP_CHARS, PAGE_WS_FRAME_CHARS, PAGE_WS_FRAMES, type PageRecord } from './page-protocol';
import { chunkRecords, startPageRelay } from './page-relay';

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('page hook helpers', () => {
  it('parses Chrome and Safari stacks, 0-based, skipping the hook itself', () => {
    const chrome = 'Error\n    at fetchItems (https://a.test/app.js:10:5)\n    at https://a.test/main.js:2:1\n    at x (chrome-extension://id/page-hook.js:1:1)';
    expect(parseStack(chrome)).toEqual([
      { functionName: 'fetchItems', url: 'https://a.test/app.js', lineNumber: 9, columnNumber: 4 },
      { functionName: '', url: 'https://a.test/main.js', lineNumber: 1, columnNumber: 0 },
    ]);
    const safari = 'wrapped@safari-web-extension://id/page-hook.js:3:9\nload@https://a.test/app.js:7:12\n@https://a.test/app.js:1:1';
    expect(parseStack(safari).map((f) => `${f.functionName}:${f.lineNumber}`)).toEqual(['load:6', ':0']);
  });

  it('knows which bodies are text', () => {
    expect(['application/json', 'application/vnd.api+json', 'text/html', 'application/x-www-form-urlencoded'].every(isTextMime)).toBe(true);
    expect(['text/event-stream', 'image/png', 'application/octet-stream', ''].some(isTextMime)).toBe(false);
  });

  it('describes console arguments as remote objects', () => {
    const s = JSON.stringify;
    expect(toRemoteObject('a', s)).toEqual({ type: 'string', value: 'a' });
    expect(toRemoteObject(null, s)).toEqual({ type: 'object', subtype: 'null', value: null });
    expect(toRemoteObject({ a: 1 }, s).description).toBe('{"a":1}');
    expect(toRemoteObject(new TypeError('bad'), s).description).toContain('bad');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(toRemoteObject(cyclic, s).description).toBe('{"self":"[Circular]"}');
  });

  it('copies logged objects without running their getters or toJSON', () => {
    let calls = 0;
    const obj = {
      a: 1,
      get lazy() {
        calls++;
        return 'x';
      },
      toJSON() {
        calls++;
        return {};
      },
      nested: { b: [1, { c: 'd' }] },
    };
    (obj as Record<string, unknown>).self = obj;
    const d = toRemoteObject(obj, JSON.stringify);
    expect(calls).toBe(0);
    expect(JSON.parse(d.description!)).toEqual({ a: 1, lazy: '[Getter]', toJSON: '[Function]', nested: { b: [1, { c: 'd' }] }, self: '[Circular]' });
    expect(plainCopy(new Date(0), 0, new WeakSet())).toBe('1970-01-01T00:00:00.000Z');
  });

  it('summarizes binary data and collections instead of listing them', () => {
    const big = new Uint8Array(5_000_000);
    const started = performance.now();
    expect(plainCopy(big, 0, new WeakSet())).toBe('Uint8Array(5000000)');
    expect(performance.now() - started).toBeLessThan(50);
    expect(plainCopy(new ArrayBuffer(8), 0, new WeakSet())).toBe('ArrayBuffer(8)');
    expect(plainCopy(new Map([[1, 2]]), 0, new WeakSet())).toBe('Map(1)');
    expect(plainCopy(new Set([1]), 0, new WeakSet())).toBe('Set(1)');
    const many = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`k${i}`, i]));
    expect(Object.keys(plainCopy(many, 0, new WeakSet()) as object)).toHaveLength(51);
  });

  it('parses raw XHR headers', () => {
    expect(parseRawHeaders('Content-Type: application/json\r\nX-Id: 1\r\n')).toEqual({ 'content-type': 'application/json', 'x-id': '1' });
  });
});

describe('installPageHook', () => {
  let records: PageRecord[];
  let on: boolean;
  let hook: PageHookHandle;
  let realFetch: typeof window.fetch;
  let stub: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    records = [];
    on = true;
    realFetch = window.fetch;
    stub = vi.fn(async () =>
      new Response('{"ok":true}', { status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' } }),
    );
    window.fetch = stub as unknown as typeof window.fetch;
    hook = installPageHook(window as Window & typeof globalThis, (r) => records.push(r), () => on);
  });

  afterEach(() => {
    hook.uninstall();
    window.fetch = realFetch;
  });

  it('reports a fetch with request and response bodies, returning the real response', async () => {
    const res = await window.fetch('/api/items?x=1', { method: 'post', body: '{"a":1}', headers: { 'X-Test': 'y' } });
    expect(await res.json()).toEqual({ ok: true });
    await tick();
    await tick();
    const [req, out] = records;
    expect(req).toMatchObject({ k: 'req', type: 'Fetch', method: 'POST', url: 'http://localhost:3000/api/items?x=1', headers: { 'x-test': 'y' }, body: '{"a":1}' });
    expect(out).toMatchObject({ k: 'res', id: (req as { id: string }).id, status: 200, mime: 'application/json', body: '{"ok":true}' });
  });

  it('reports a failed fetch and still rejects for the page', async () => {
    stub.mockRejectedValueOnce(new TypeError('Load failed'));
    await expect(window.fetch('https://down.test/')).rejects.toThrow('Load failed');
    await tick();
    expect(records.map((r) => r.k)).toEqual(['req', 'fail']);
  });

  it('reports console calls and history changes, and nothing while off', () => {
    const spy = vi.spyOn(console, 'log');
    console.warn('careful', { n: 1 });
    history.pushState({}, '', '/next');
    on = false;
    console.warn('quiet');
    history.pushState({}, '', '/later');
    expect(records.map((r) => r.k)).toEqual(['console', 'route']);
    expect(records[0]).toMatchObject({ level: 'warning', args: [{ type: 'string', value: 'careful' }, { type: 'object', description: '{"n":1}' }] });
    expect(records[1]).toMatchObject({ method: 'pushState', url: 'http://localhost:3000/next' });
    spy.mockRestore();
  });

  it('reports uncaught errors and unhandled rejections', () => {
    window.dispatchEvent(new ErrorEvent('error', { message: 'Uncaught Error: boom', error: new Error('boom'), filename: 'https://a.test/app.js', lineno: 3, colno: 4 }));
    const ev = new Event('unhandledrejection') as Event & { reason: unknown };
    ev.reason = 'nope';
    window.dispatchEvent(ev);
    expect(records).toMatchObject([
      { k: 'exception', origin: 'error', message: 'Uncaught Error: boom' },
      { k: 'exception', origin: 'rejection', message: 'Uncaught (in promise)', reason: { type: 'string', value: 'nope' } },
    ]);
  });

  it('reports links that open a new tab', () => {
    const a = document.createElement('a');
    a.href = 'https://b.test/doc';
    a.target = '_blank';
    a.addEventListener('click', (e) => e.preventDefault());
    document.body.append(a);
    a.click();
    a.remove();
    expect(records).toMatchObject([{ k: 'open', url: 'https://b.test/doc' }]);
  });

  it('records a fetch of a Request object with its body', async () => {
    stub.mockImplementationOnce(async (input: Request) => {
      await input.text(); // the real fetch consumes the body
      return new Response('ok', { headers: { 'content-type': 'text/plain' } });
    });
    await window.fetch(new Request('http://localhost:3000/api/r', { method: 'POST', body: '{"r":1}' }));
    await tick();
    await tick();
    await tick();
    expect(records.map((r) => r.k)).toEqual(['req', 'res']);
    expect(records[0]).toMatchObject({ method: 'POST', body: '{"r":1}' });
  });

  it('leaves out a response body over the cap instead of cutting it', async () => {
    const big = `{"password":"hunter2","pad":"${'x'.repeat(PAGE_BODY_CAP_CHARS)}"}`;
    stub.mockResolvedValueOnce(new Response(big, { headers: { 'content-type': 'application/json' } }));
    await window.fetch('/big');
    for (let i = 0; i < 40 && records.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    const res = records.find((r) => r.k === 'res') as { body?: string };
    expect(res).toBeDefined();
    expect(res.body).toBeUndefined();
  });

  it('leaves out a request body over the cap', async () => {
    await window.fetch('/up', { method: 'POST', body: 'y'.repeat(PAGE_BODY_CAP_CHARS + 1) });
    await tick();
    expect((records[0] as { body?: string }).body).toBeUndefined();
  });

  it('records the headers fetch actually sends when init replaces them', async () => {
    await window.fetch(new Request('http://localhost:3000/h', { headers: { 'x-old': '1' } }), { headers: { 'x-new': '2' } });
    await tick();
    expect((records[0] as { headers: Record<string, string> }).headers).toEqual({ 'x-new': '2' });
  });

  it('hands the page its own promise, so an ignored fetch failure stays unhandled', async () => {
    const failure = Promise.reject(new TypeError('Load failed'));
    failure.catch(() => {});
    stub.mockReturnValueOnce(failure);
    const returned = window.fetch('/x');
    expect(returned).not.toBe(failure);
    await expect(returned).rejects.toThrow('Load failed');
  });

  it('marks logged objects for field redaction, and summarizes long ones', () => {
    expect(toRemoteObject({ password: 'x' }, JSON.stringify)).toMatchObject({ json: true, description: '{"password":"x"}' });
    expect(toRemoteObject({ a: 'z'.repeat(5000) }, JSON.stringify)).toEqual({ type: 'object', subtype: undefined, description: 'Object' });
  });

  it('summarizes a huge logged object without copying or stringifying all of it', () => {
    const state = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, Object.fromEntries(Array.from({ length: 50 }, (_, j) => [`v${j}`, { a: [1, 2, 3] }]))]));
    const stringify = vi.fn(JSON.stringify);
    expect(toRemoteObject(state, stringify)).toEqual({ type: 'object', subtype: undefined, description: 'Object' });
    expect(stringify).not.toHaveBeenCalled();
  });

  it('caps WebSocket frames per socket and their text', () => {
    const ws = new WebSocket('ws://127.0.0.1:1/');
    const send = (data: string) => {
      try {
        ws.send(data);
      } catch {
        /* not open: the frame was still reported */
      }
    };
    send('x'.repeat(20_000));
    for (let i = 0; i < 150; i++) send('y');
    ws.close();
    const frames = records.filter((r) => r.k === 'ws-frame');
    expect(frames).toHaveLength(PAGE_WS_FRAMES);
    expect((frames[0] as { data: string }).data).toHaveLength(PAGE_WS_FRAME_CHARS);
  });

  it('keeps WebSocket subclasses working', () => {
    class Chat extends WebSocket {
      hello(): string {
        return 'hi';
      }
    }
    const ws = new Chat('ws://127.0.0.1:1/');
    expect(ws).toBeInstanceOf(Chat);
    expect(ws).toBeInstanceOf(WebSocket);
    expect(ws.hello()).toBe('hi');
    ws.close();
    expect(records[0]).toMatchObject({ k: 'ws-open', url: 'ws://127.0.0.1:1/' });
  });

  it('reports each send of a reused XHR once', async () => {
    const run = () =>
      new Promise<void>((resolve) => {
        const x = reused;
        x.open('GET', 'http://127.0.0.1:1/x');
        x.onloadend = () => resolve();
        x.send();
      });
    const reused = new XMLHttpRequest();
    await run();
    await run();
    const kinds = records.map((r) => `${r.k}:${(r as { id?: string }).id}`);
    expect(kinds).toHaveLength(4);
    expect(new Set(kinds).size).toBe(4);
    expect(records.filter((r) => r.k === 'fail')).toHaveLength(2);
  });

  it('leaves out a multipart form over the cap', async () => {
    const form = new FormData();
    form.append('a', 'z'.repeat(PAGE_BODY_CAP_CHARS));
    form.append('b', 'more');
    await window.fetch('/form', { method: 'POST', body: form });
    await tick();
    expect((records[0] as { body?: string }).body).toBeUndefined();
  });

  it('resolves relative URLs against the document base', async () => {
    const base = document.createElement('base');
    base.href = 'https://api.example.test/v2/';
    document.head.append(base);
    await window.fetch('items');
    base.remove();
    await tick();
    expect((records[0] as { url: string }).url).toBe('https://api.example.test/v2/items');
  });

  it('reports a non-Error rejection reason as a value, for redaction', () => {
    const ev = new Event('unhandledrejection') as Event & { reason: unknown };
    ev.reason = { code: 401, token: 'secret' };
    window.dispatchEvent(ev);
    expect(records[0]).toMatchObject({ k: 'exception', message: 'Uncaught (in promise)', reason: { type: 'object', json: true } });
  });

  it('reports an XHR reused from its load handler as completed, not aborted', async () => {
    const x = new XMLHttpRequest();
    await new Promise<void>((resolve) => {
      let n = 0;
      x.onload = () => {
        if (++n === 1) {
          x.open('GET', 'data:text/plain,second');
          x.send();
        } else resolve();
      };
      x.open('GET', 'data:text/plain,first');
      x.send();
    });
    await tick();
    const res = records.filter((r) => r.k === 'res') as { body?: string; status: number }[];
    expect(records.filter((r) => r.k === 'fail')).toHaveLength(0);
    expect(res.map((r) => r.body)).toEqual(['first', 'second']);
  });

  it('closes out an in-flight XHR that is opened again', () => {
    const x = new XMLHttpRequest();
    x.open('GET', 'http://127.0.0.1:1/a');
    x.send();
    x.open('GET', 'http://127.0.0.1:1/b');
    const first = (records[0] as { id: string }).id;
    expect(records.map((r) => r.k)).toEqual(['req', 'fail']);
    expect(records[1]).toMatchObject({ id: first, error: 'net::ERR_ABORTED' });
    x.abort();
  });

  it('records one route per change of address', () => {
    history.pushState({}, '', '/r1');
    history.replaceState({ x: 1 }, '', '/r1');
    window.dispatchEvent(new PopStateEvent('popstate'));
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    history.pushState({}, '', '/r2');
    expect(records.filter((r) => r.k === 'route').map((r) => (r as { url: string }).url)).toEqual([
      'http://localhost:3000/r1',
      'http://localhost:3000/r2',
    ]);
  });

  it('restores the page built-ins on uninstall', () => {
    hook.uninstall();
    expect(window.fetch).toBe(stub);
    expect(String(history.pushState)).not.toContain('send(');
  });
});

describe('page relay', () => {
  it('splits records into batches under the cap', () => {
    const rec = (n: number): PageRecord => ({ k: 'console', t: n, level: 'log', args: [{ type: 'string', value: 'x'.repeat(100) }] });
    const batches = chunkRecords([rec(1), rec(2), rec(3)], 400);
    expect(batches.map((b) => b.length)).toEqual([2, 1]);
  });

  it('hands records from the hook to the background after the handshake, and switches the hook off', () => {
    const forwarded: PageRecord[][] = [];
    const controls: unknown[] = [];
    document.addEventListener('__sr_page_control', (e) => controls.push(JSON.parse(String((e as CustomEvent).detail))));
    const relay = startPageRelay(document, (r) => forwarded.push(r));
    expect(controls).toEqual([{ ready: true }]);
    document.dispatchEvent(new CustomEvent('__sr_page_hello'));
    expect(controls).toEqual([{ ready: true }, { ready: true }]);
    document.dispatchEvent(new CustomEvent('__sr_page_records', { detail: JSON.stringify([{ k: 'open', t: 1, url: 'https://x.test/' }]) }));
    document.dispatchEvent(new CustomEvent('__sr_page_records', { detail: 'not json' }));
    expect(forwarded).toEqual([[{ k: 'open', t: 1, url: 'https://x.test/' }]]);
    relay.setOn(false);
    expect(controls.at(-1)).toEqual({ on: false });
    // A hook that starts later learns the answer in the handshake.
    document.dispatchEvent(new CustomEvent('__sr_page_hello'));
    expect(controls.at(-1)).toEqual({ ready: true, on: false });
  });
});
