import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConsolePayload, ErrorPayload, NetRequestPayload, RawEvent } from '@/lib/session/types';
import { makeDefaultSettings } from '@/lib/session/settings';
import { ConsoleCapturer } from './console';
import { NetworkCapturer } from './network';
import { PageCaptureSource, type PageCaptureDeps } from './page-source';
import type { PageRecord } from './page-protocol';

const CONSOLE = new Set(['Runtime.consoleAPICalled', 'Runtime.exceptionThrown', 'Log.entryAdded']);

/** The orchestrator's wiring, as in entrypoints/background.ts. */
function wire(deps: Partial<PageCaptureDeps> = {}) {
  const emitted: RawEvent[] = [];
  const settings = makeDefaultSettings();
  const full: PageCaptureDeps = {
    injectHook: vi.fn(async () => {}),
    setRegistered: vi.fn(async () => {}),
    captureVisibleTab: vi.fn(async () => 'data:image/jpeg;base64,QUJD'),
    onPageNavigation: vi.fn(),
    ...deps,
  };
  const source = new PageCaptureSource(full);
  const network = new NetworkCapturer({
    send: (tabId, method, params) => source.send(tabId, method, params),
    getSettings: () => settings,
    emit: (raw) => emitted.push(raw),
    storeBodyAsset: vi.fn(async () => 'asset-1'),
    sessionStart: () => 0,
  });
  const consoleCap = new ConsoleCapturer((raw) => emitted.push(raw), () => settings);
  source.onEvent((tabId, method, params) => {
    if (method.startsWith('Network.')) network.handle(tabId, method, params);
    else if (CONSOLE.has(method)) consoleCap.handle(tabId, method, params);
  });
  return { source, emitted, deps: full };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('PageCaptureSource', () => {
  beforeEach(() => vi.useRealTimers());
  afterEach(() => vi.useRealTimers());

  it('registers the hook once for the first tab and removes it after the last', async () => {
    const { source, deps } = wire();
    await source.attach(1);
    await source.attach(2);
    await source.attach(2);
    expect(vi.mocked(deps.setRegistered).mock.calls.every(([on]) => on === true)).toBe(true);
    expect(deps.injectHook).toHaveBeenCalledTimes(2);
    expect(source.attachedTabs()).toEqual([1, 2]);
    await source.detach(1);
    expect(deps.setRegistered).toHaveBeenLastCalledWith(true);
    await source.detach(2);
    expect(deps.setRegistered).toHaveBeenLastCalledWith(false);
  });

  it('keeps the hook registered when the last tab detaches as another attaches', async () => {
    let registered = false;
    const { source } = wire({
      setRegistered: vi.fn(async (on: boolean) => {
        await new Promise((r) => setTimeout(r, 5));
        registered = on;
      }),
    });
    await source.attach(1);
    await Promise.all([source.detach(1), source.attach(2)]);
    expect(registered).toBe(true);
  });

  it('reports a failed registration even when the current page was hooked', async () => {
    const { source, deps } = wire({ setRegistered: vi.fn(async () => Promise.reject(new Error('denied'))) });
    await expect(source.attach(1)).rejects.toThrow(/current page only.*\(denied\)/);
    expect(deps.injectHook).toHaveBeenCalledWith(1);
    expect(source.isAttached(1)).toBe(true);
    // The queue still works for later calls.
    vi.mocked(deps.setRegistered).mockResolvedValue(undefined);
    await expect(source.attach(2)).resolves.toBeUndefined();
  });

  it('reports a failed injection but keeps capturing later pages of the tab', async () => {
    const { source, deps } = wire({ injectHook: vi.fn(async () => Promise.reject(new Error('no access'))) });
    await expect(source.attach(1)).rejects.toThrow(/could not start on the current page \(no access\)/);
    expect(source.isAttached(1)).toBe(true);
    expect(deps.setRegistered).toHaveBeenCalledWith(true);
  });

  it('drops a queued screenshot once the tab detaches', async () => {
    const { source, deps } = wire();
    await source.attach(1);
    const first = source.captureScreenshot(1, 80);
    const second = source.captureScreenshot(1, 80); // waits out the gap
    await first;
    await source.detach(1);
    await source.attach(1); // a new session on the same tab
    await expect(second).rejects.toThrow(/Capture stopped/);
    expect(deps.captureVisibleTab).toHaveBeenCalledTimes(1);
  });

  it('redacts fields of logged objects before the console capturer sees them', async () => {
    vi.useFakeTimers();
    const { source, emitted } = wire({ redactJson: (j) => j.replace(/"password":"[^"]*"/, '"password":"«redacted»"') });
    await source.attach(1);
    source.ingest(1, [{ k: 'console', t: 1, level: 'log', args: [{ type: 'object', description: '{"user":"a","password":"hunter2"}', json: true }] }]);
    vi.advanceTimersByTime(1_000);
    const text = (emitted[0]!.payload as ConsolePayload).text;
    expect(text).not.toContain('hunter2');
    expect(text).toContain('«redacted»');
  });

  it('assembles a fetch with request and response bodies into one net-request', async () => {
    const { source, emitted } = wire();
    await source.attach(7);
    const records: PageRecord[] = [
      { k: 'req', id: 'page.a.1', t: 1_000, type: 'Fetch', method: 'POST', url: 'https://api.example.com/items', headers: { 'content-type': 'application/json' }, body: '{"name":"x"}' },
      { k: 'res', id: 'page.a.1', t: 1_250, status: 201, statusText: 'Created', headers: { 'content-type': 'application/json' }, mime: 'application/json', body: '{"id":5}' },
    ];
    source.ingest(7, records);
    await flush();
    await flush();
    expect(emitted).toHaveLength(1);
    const p = emitted[0]!.payload as NetRequestPayload;
    expect(emitted[0]!.type).toBe('net-request');
    expect(p.method).toBe('POST');
    expect(p.url).toBe('https://api.example.com/items');
    expect(p.status).toBe(201);
    expect(p.timing?.durationMs).toBe(250);
    expect(p.requestBody?.text).toContain('"name"');
    expect(p.responseBody?.text).toBe('{"id":5}');
  });

  it('records a failed XHR and a response with no readable body', async () => {
    const { source, emitted } = wire();
    await source.attach(1);
    source.ingest(1, [
      { k: 'req', id: 'x1', t: 1, type: 'XHR', method: 'GET', url: 'https://a.test/down', headers: {} },
      { k: 'fail', id: 'x1', t: 2, error: 'net::ERR_FAILED' },
      { k: 'req', id: 'x2', t: 3, type: 'Fetch', method: 'GET', url: 'https://a.test/logo.png', headers: {} },
      { k: 'res', id: 'x2', t: 4, status: 200, statusText: 'OK', headers: { 'content-type': 'image/png' }, mime: 'image/png' },
    ]);
    await flush();
    await flush();
    const byUrl = Object.fromEntries(emitted.map((e) => [(e.payload as NetRequestPayload).url, e.payload as NetRequestPayload]));
    expect(byUrl['https://a.test/down']?.failed).toBe(true);
    expect(byUrl['https://a.test/logo.png']?.status).toBe(200);
    expect(byUrl['https://a.test/logo.png']?.responseBody?.present).toBe(false);
  });

  it('turns console and exception records into console and error events', async () => {
    const { source, emitted } = wire();
    await source.attach(3);
    vi.useFakeTimers();
    source.ingest(3, [
      { k: 'console', t: 1, level: 'warning', args: [{ type: 'string', value: 'careful' }, { type: 'number', value: 2 }], stack: [{ functionName: 'f', url: 'https://a.test/app.js', lineNumber: 9, columnNumber: 0 }] },
      { k: 'exception', t: 2, origin: 'error', message: 'Uncaught TypeError: x is undefined', description: 'TypeError: x is undefined\n    at g (https://a.test/app.js:3:1)' },
      { k: 'exception', t: 3, origin: 'rejection', message: 'Uncaught (in promise) nope' },
    ]);
    vi.advanceTimersByTime(1_000);
    const con = emitted.find((e) => e.type === 'console')!.payload as ConsolePayload;
    expect(con.level).toBe('warn');
    expect(con.text).toBe('careful 2');
    expect(con.source).toBe('https://a.test/app.js:9');
    const errors = emitted.filter((e) => e.type === 'error').map((e) => e.payload as ErrorPayload);
    expect(errors.map((e) => e.message)).toEqual(['TypeError: x is undefined', 'Uncaught (in promise) nope']);
  });

  it('collects WebSocket frames into one net-request on close', async () => {
    const { source, emitted } = wire();
    await source.attach(1);
    source.ingest(1, [
      { k: 'ws-open', id: 'w', t: 1, url: 'wss://a.test/live' },
      { k: 'ws-frame', id: 'w', t: 2, dir: 'sent', opcode: 1, data: 'ping' },
      { k: 'ws-frame', id: 'w', t: 3, dir: 'recv', opcode: 1, data: 'pong' },
      { k: 'ws-close', id: 'w', t: 4 },
    ]);
    const p = emitted[0]!.payload as NetRequestPayload;
    expect(p.url).toBe('wss://a.test/live');
    expect(p.wsFrames?.map((f) => `${f.dir}:${f.text}`)).toEqual(['sent:ping', 'recv:pong']);
  });

  it('ignores tabs it is not capturing, and routes from subframes', async () => {
    const { source, emitted, deps } = wire();
    source.ingest(9, [{ k: 'console', t: 1, level: 'log', args: [] }]);
    await source.attach(1);
    source.ingest(1, [{ k: 'route', t: 1, url: 'https://a.test/#x', method: 'hash' }], 4);
    source.ingest(1, [{ k: 'route', t: 2, url: 'https://a.test/y', method: 'pushState' }, { k: 'open', t: 3, url: 'https://b.test/' }], 0);
    expect(emitted).toHaveLength(0);
    expect(deps.onPageNavigation).toHaveBeenCalledTimes(2);
    expect(vi.mocked(deps.onPageNavigation!).mock.calls.map((c) => c[1].k)).toEqual(['route', 'open']);
  });

  it('drops responses for requests it never saw start', async () => {
    const { source, emitted } = wire();
    await source.attach(1);
    source.ingest(1, [
      { k: 'res', id: 'early', t: 1, status: 200, statusText: '', headers: {}, mime: 'text/plain', body: 'x' },
      { k: 'fail', id: 'early2', t: 1, error: 'x' },
      { k: 'ws-frame', id: 'early3', t: 1, dir: 'recv', opcode: 1, data: 'x' },
    ]);
    await flush();
    expect(emitted).toHaveLength(0);
  });

  it('redacts the fields of a rejected value before it becomes the error text', async () => {
    const { source, emitted } = wire({ redactJson: (j) => j.replace(/"token":"[^"]*"/, '"token":"«redacted»"') });
    await source.attach(1);
    source.ingest(1, [{ k: 'exception', t: 1, origin: 'rejection', message: 'Uncaught (in promise)', reason: { type: 'object', description: '{"token":"secret"}', json: true } }]);
    const message = (emitted[0]!.payload as ErrorPayload).message;
    expect(message).toBe('Uncaught (in promise) {"token":"«redacted»"}');
  });

  it('drops screenshots queued before a pause, and takes ones asked for after it', async () => {
    const { source, deps } = wire();
    await source.attach(1);
    const first = source.captureScreenshot(1, 80);
    const queued = source.captureScreenshot(1, 80);
    await first;
    source.dropQueuedScreenshots();
    await expect(queued).rejects.toThrow(/Capture stopped/);
    await expect(source.captureScreenshot(1, 80)).resolves.toEqual({ data: 'QUJD' });
    expect(deps.captureVisibleTab).toHaveBeenCalledTimes(2);
  });

  it('serves each response body once, then reports it gone', async () => {
    const source = new PageCaptureSource({
      injectHook: async () => {},
      setRegistered: async () => {},
      captureVisibleTab: async () => '',
    });
    await source.attach(1);
    source.ingest(1, [
      { k: 'req', id: 'r', t: 0, type: 'Fetch', method: 'GET', url: 'https://a.test/', headers: {} },
      { k: 'res', id: 'r', t: 1, status: 200, statusText: '', headers: {}, mime: 'text/plain', body: 'hello' },
    ]);
    await expect(source.send(1, 'Network.getResponseBody', { requestId: 'r' })).resolves.toEqual({ body: 'hello', base64Encoded: false });
    await expect(source.send(1, 'Network.getResponseBody', { requestId: 'r' })).rejects.toThrow();
    await expect(source.send(1, 'Page.captureScreenshot')).rejects.toThrow();
  });

  it('takes screenshots from the visible tab without the data URL prefix', async () => {
    const { source, deps } = wire();
    await expect(source.captureScreenshot(1, 80)).rejects.toThrow(/Capture stopped/); // not attached
    await source.attach(1);
    await expect(source.captureScreenshot(1, 80)).resolves.toEqual({ data: 'QUJD' });
    expect(deps.captureVisibleTab).toHaveBeenCalledWith(1, 80);
  });

  it('reports a lost tab to detach handlers', async () => {
    const { source } = wire();
    const onDetach = vi.fn();
    source.onDetach(onDetach);
    await source.attach(4);
    source.lost(4, 'target_closed');
    expect(onDetach).toHaveBeenCalledWith(4, 'target_closed');
    expect(source.isAttached(4)).toBe(false);
  });
});
