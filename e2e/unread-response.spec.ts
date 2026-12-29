import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { BrowserContext, Page, Worker } from '@playwright/test';
import type { SessionEvent } from '../lib/session/types';
import { test, expect, dispatch, tabIdForUrl } from './support';

const TIMEOUT_MS = 15_000;

interface CaseSpec {
  id: 'A' | 'B' | 'C' | 'D';
  title: string;
  status: number;
  noStore: boolean;
  readBody: boolean;
}

const CASES: readonly CaseSpec[] = [
  { id: 'A', title: 'A. 500 with cache-control: no-store, body read', status: 500, noStore: true, readBody: true },
  { id: 'B', title: 'B. 500 with cache-control: no-store, body unread', status: 500, noStore: true, readBody: false },
  { id: 'C', title: 'C. 500 without cache-control, body unread', status: 500, noStore: false, readBody: false },
  { id: 'D', title: 'D. 200 with cache-control: no-store, body unread', status: 200, noStore: true, readBody: false },
];

type EndpointSpec = Pick<CaseSpec, 'status' | 'noStore'>;

interface TestServer {
  port: number;
  received: string[];
  register: (path: string, spec: EndpointSpec) => void;
  close: () => Promise<void>;
}

async function startServer(): Promise<TestServer> {
  const received: string[] = [];
  const endpoints = new Map<string, EndpointSpec>();
  const server = http.createServer((req, res) => {
    const host = (req.headers.host ?? '').split(':')[0] ?? '';
    const url = new URL(req.url ?? '/', `http://${host || '127.0.0.1'}`);
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (host === 'shop.test' && url.pathname === '/page') {
      const target = url.searchParams.get('target') ?? '';
      const read = url.searchParams.get('readBody') === '1' ? 'await res.text();' : '';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><meta charset="utf-8"><button id="go" type="button">Send</button><p id="status">idle</p>` +
          `<script>document.getElementById('go').onclick=async()=>{const res=await fetch(${JSON.stringify(target)});${read}document.getElementById('status').textContent='done:'+res.status;};</script>`,
      );
      return;
    }
    const spec = endpoints.get(url.pathname);
    if (host === 'shop.test' && spec) {
      const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' };
      if (spec.noStore) headers['cache-control'] = 'no-store';
      res.writeHead(spec.status, headers);
      res.end(JSON.stringify({ ok: spec.status < 400 }), () => received.push(url.pathname));
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    port, received,
    register: (path, spec) => endpoints.set(path, spec),
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

let server: TestServer;
let seq = 0;
const uniquePath = (label: string) => `/api/${label}-${Date.now()}-${++seq}`;

test.beforeEach(async () => { server = await startServer(); });
test.afterEach(async () => { await server.close(); });

async function getEvents(background: Worker, sessionId: string): Promise<SessionEvent[]> {
  return (await dispatch<{ events: SessionEvent[] }>(background, { kind: 'events/get', sessionId })).events;
}

function findNet(events: SessionEvent[], path: string) {
  return events.find(
    (e): e is Extract<SessionEvent, { type: 'net-request' }> =>
      e.type === 'net-request' && e.payload.method === 'GET' && e.payload.url.includes(path),
  );
}

async function startSession(
  context: BrowserContext,
  background: Worker,
  target: string,
  readBody = false,
  screenshotPolicy: 'on-demand' | 'key-moments' = 'on-demand',
): Promise<{
  page: Page;
  tabId: number;
  sessionId: string;
}> {
  const page = await context.newPage();
  await page.goto(`http://shop.test:${server.port}/page?target=${encodeURIComponent(target)}&readBody=${readBody ? '1' : '0'}`);
  await expect(page.locator('#go')).toBeVisible();
  const tabId = await tabIdForUrl(background, `http://shop.test:${server.port}/page`);
  const started = await dispatch<{ ok: boolean; session?: { id: string }; error?: string }>(background, {
    kind: 'session/start',
    tabId,
    settings: { screenshotPolicy },
  });
  expect(started.ok, started.error).toBe(true);
  const state = await dispatch<{ attachedTabIds: number[]; error?: string }>(background, { kind: 'session/getState' });
  expect(state.attachedTabIds, state.error).toContain(tabId);
  return { page, tabId, sessionId: started.session!.id };
}

async function watchResponseReceived(background: Worker, tabId: number): Promise<() => Promise<void>> {
  await background.evaluate((targetTabId) => {
    const urls: string[] = [];
    const listener = (source: chrome.debugger.Debuggee, method: string, params?: object) => {
      if (source.tabId !== targetTabId || method !== 'Network.responseReceived') return;
      const url = (params as { response?: { url?: string } } | undefined)?.response?.url;
      if (url) urls.push(url);
    };
    chrome.debugger.onEvent.addListener(listener);
    (globalThis as Record<string, unknown>).__srSeenResp = { urls, listener };
  }, tabId);
  return () => background.evaluate(() => {
    const g = globalThis as Record<string, unknown>;
    const state = g.__srSeenResp as { listener?: (s: chrome.debugger.Debuggee, m: string, p?: object) => void } | undefined;
    if (state?.listener) chrome.debugger.onEvent.removeListener(state.listener);
    delete g.__srSeenResp;
  });
}

async function waitResponseReceived(background: Worker, path: string): Promise<void> {
  await expect.poll(
    () => background.evaluate((p) => {
      const state = (globalThis as Record<string, unknown>).__srSeenResp as { urls: string[] } | undefined;
      return state?.urls.some((u) => u.includes(p)) ?? false;
    }, path),
    { timeout: TIMEOUT_MS, message: `Timed out waiting for Network.responseReceived on ${path}` },
  ).toBe(true);
}

async function fetchUnread(page: Page, path: string, expectedStatus: number): Promise<void> {
  await page.evaluate(async (target) => {
    const res = await fetch(target);
    document.getElementById('status')!.textContent = `done:${res.status}`;
  }, path);
  await expect(page.locator('#status')).toHaveText(`done:${expectedStatus}`);
  await expect.poll(() => server.received.includes(path), { timeout: TIMEOUT_MS }).toBe(true);
}

for (const spec of CASES) {
  test(spec.title, async ({ context, background }) => {
    const path = uniquePath(spec.id.toLowerCase());
    server.register(path, spec);
    const { page, sessionId } = await startSession(context, background, path, spec.readBody);
    let stopped = false;
    try {
      await page.locator('#go').click();
      await expect(page.locator('#status')).toHaveText(`done:${spec.status}`);
      await expect.poll(() => server.received.includes(path), { timeout: TIMEOUT_MS }).toBe(true);

      if (spec.id === 'D') {
        // Non-error responses have no timer (a stream or download may still run); they record on stop or detach.
        expect.soft(findNet(await getEvents(background, sessionId), path)).toBeUndefined();
      } else {
        await expect.soft.poll(
          async () => findNet(await getEvents(background, sessionId), path)?.payload.status,
          { timeout: TIMEOUT_MS, message: `Case ${spec.id}: expected ${path} with status ${spec.status} before stop` },
        ).toBe(spec.status);
      }

      await dispatch(background, { kind: 'session/stop' });
      stopped = true;
      const recorded = findNet(await getEvents(background, sessionId), path);
      expect.soft(recorded?.payload.status).toBe(spec.status);
      if (spec.id === 'B' || spec.id === 'D') {
        expect.soft(recorded?.payload.responseBody?.present).toBe(false);
      }
    } finally {
      if (!stopped) await dispatch(background, { kind: 'session/stop' }).catch(() => {});
    }
  });
}

test('E. pause flushes pending unread error and ignores unread error received while paused', async ({ context, background }) => {
  const before = uniquePath('pause-before');
  const during = uniquePath('pause-during');
  const after = uniquePath('pause-after');
  for (const p of [before, during, after]) server.register(p, { status: 500, noStore: true });

  const { page, tabId, sessionId } = await startSession(context, background, before);
  const stopWatch = await watchResponseReceived(background, tabId);
  let stopped = false;
  try {
    await page.locator('#go').click();
    await expect(page.locator('#status')).toHaveText('done:500');
    await expect.poll(() => server.received.includes(before), { timeout: TIMEOUT_MS }).toBe(true);
    await waitResponseReceived(background, before);

    await dispatch(background, { kind: 'session/pause' });
    await expect.poll(async () => findNet(await getEvents(background, sessionId), before)?.payload, { timeout: TIMEOUT_MS })
      .toMatchObject({ status: 500, responseBody: { present: false } });
    await fetchUnread(page, during, 500);
    await waitResponseReceived(background, during);
    await dispatch(background, { kind: 'session/resume' });
    await fetchUnread(page, after, 500);
    // Waiting for after's 5s timer proves enough time elapsed for any leaked paused timer to fire.
    await expect.poll(async () => findNet(await getEvents(background, sessionId), after)?.payload, { timeout: TIMEOUT_MS })
      .toMatchObject({ status: 500, responseBody: { present: false } });
    expect.soft(findNet(await getEvents(background, sessionId), during)).toBeUndefined();

    await dispatch(background, { kind: 'session/stop' });
    stopped = true;
    const events = await getEvents(background, sessionId);
    expect.soft(findNet(events, before)?.payload).toMatchObject({ status: 500, responseBody: { present: false } });
    expect.soft(findNet(events, during)).toBeUndefined();
    expect.soft(findNet(events, after)?.payload).toMatchObject({ status: 500, responseBody: { present: false } });
  } finally {
    await stopWatch().catch(() => {});
    if (!stopped) await dispatch(background, { kind: 'session/stop' }).catch(() => {});
  }
});

test('F. unread 200 with no-store arriving before pause is recorded when stopped while paused', async ({ context, background }) => {
  const path = uniquePath('stop-paused-200');
  server.register(path, { status: 200, noStore: true });
  const { page, tabId, sessionId } = await startSession(context, background, path);
  const stopWatch = await watchResponseReceived(background, tabId);
  let stopped = false;
  try {
    await page.locator('#go').click();
    await expect(page.locator('#status')).toHaveText('done:200');
    await expect.poll(() => server.received.includes(path), { timeout: TIMEOUT_MS }).toBe(true);
    await waitResponseReceived(background, path);

    await dispatch(background, { kind: 'session/pause' });
    await dispatch(background, { kind: 'session/stop' });
    stopped = true;
    expect(findNet(await getEvents(background, sessionId), path)?.payload).toMatchObject({
      status: 200,
      responseBody: { present: false },
    });
  } finally {
    await stopWatch().catch(() => {});
    if (!stopped) await dispatch(background, { kind: 'session/stop' }).catch(() => {});
  }
});

test('G. key-moments screenshots an active unread 500 but takes none when paused right after', async ({ context, background }) => {
  const activeErr = uniquePath('shot-active-500');
  const pausedErr = uniquePath('shot-paused-500');
  for (const p of [activeErr, pausedErr]) server.register(p, { status: 500, noStore: true });

  const { page, tabId, sessionId } = await startSession(
    context,
    background,
    activeErr,
    false,
    'key-moments',
  );
  const stopWatch = await watchResponseReceived(background, tabId);
  const shotCount = async () =>
    (await getEvents(background, sessionId)).filter((e) => e.type === 'screenshot').length;
  const paintPattern = (mode: 'top' | 'left') =>
    page.evaluate((m) => {
      document.body.style.margin = '0';
      document.body.style.minHeight = '100vh';
      document.body.style.background =
        m === 'top'
          ? 'linear-gradient(to bottom, #111 0 50%, #fff 50% 100%)'
          : 'linear-gradient(to right, #111 0 50%, #fff 50% 100%)';
    }, mode);

  let stopped = false;
  try {
    await expect.poll(shotCount, { timeout: TIMEOUT_MS }).toBeGreaterThanOrEqual(1);
    const initialShots = await shotCount();

    // High-contrast halves guarantee a large perceptual hash gap so dedup cannot hide a shot.
    await paintPattern('top');
    await fetchUnread(page, activeErr, 500);
    await expect.poll(
      async () => findNet(await getEvents(background, sessionId), activeErr)?.payload,
      { timeout: TIMEOUT_MS },
    ).toMatchObject({ status: 500, responseBody: { present: false } });
    await expect.poll(shotCount, { timeout: TIMEOUT_MS }).toBeGreaterThan(initialShots);
    const shotsAfterActive = await shotCount();

    await paintPattern('left');
    await fetchUnread(page, pausedErr, 500);
    await waitResponseReceived(background, pausedErr);
    await dispatch(background, { kind: 'session/pause' });
    await page.waitForTimeout(2_000);

    const events = await getEvents(background, sessionId);
    expect(findNet(events, pausedErr)?.payload).toMatchObject({
      status: 500,
      responseBody: { present: false },
    });
    expect(events.filter((e) => e.type === 'screenshot')).toHaveLength(shotsAfterActive);

    await dispatch(background, { kind: 'session/stop' });
    stopped = true;
  } finally {
    await stopWatch().catch(() => {});
    if (!stopped) await dispatch(background, { kind: 'session/stop' }).catch(() => {});
  }
});
