import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, expect, dispatch, tabIdForUrl } from './support';

type StartRes = {
  ok: boolean;
  session?: { id: string; tabs: Array<{ attached: boolean }> };
  error?: string;
};

type CapturedEvent = {
  type: string;
  tabId?: number;
  payload: {
    level?: string;
    text?: string;
    message?: string;
    origin?: string;
    url?: string;
    status?: number;
    responseBody?: { text?: string };
  };
};

type EventsRes = { events: CapturedEvent[] };

const MARKERS = ['CHILD', 'GRANDCHILD'] as const;

test('captures console, exceptions, and HTTP error bodies from nested OOPIFs', async ({
  context,
  background,
}) => {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fixture.test');
    if (url.pathname === '/failure') {
      const marker = url.searchParams.get('marker') ?? 'UNKNOWN';
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ evidence: `OOPIF_RESPONSE_BODY_${marker}` }));
      return;
    }

    if (url.pathname === '/parent') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>OOPIF parent</title><h1>OOPIF parent</h1><main id="mount"></main>');
      return;
    }

    if (url.pathname === '/frame') {
      const marker = url.searchParams.get('marker') ?? 'UNKNOWN';
      const nested = url.searchParams.get('nested');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><title>OOPIF ${marker}</title><p>${marker}</p><script>
        console.error(${JSON.stringify(`OOPIF_CONSOLE_ERROR_${marker}`)});
        fetch('/failure?marker=${encodeURIComponent(marker)}').catch(() => {});
        setTimeout(() => { throw new Error(${JSON.stringify(`OOPIF_UNCAUGHT_EXCEPTION_${marker}`)}); }, 0);
        if (${JSON.stringify(nested)} !== null) {
          const iframe = document.createElement('iframe');
          iframe.src = ${JSON.stringify(nested)};
          document.body.appendChild(iframe);
        }
      </script>`);
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as AddressInfo;

  try {
    const page = await context.newPage();
    await page.goto(`http://parent.test:${port}/parent`);
    const tabId = await tabIdForUrl(background, `http://parent.test:${port}`);
    const started = await dispatch<StartRes>(background, {
      kind: 'session/start',
      tabId,
    });
    expect(started.ok).toBe(true);
    expect(started.session?.tabs[0]?.attached).toBe(true);
    const sessionId = started.session!.id;

    const grandchildUrl = `http://grandchild.test:${port}/frame?marker=GRANDCHILD`;
    const childUrl = `http://child.test:${port}/frame?marker=CHILD&nested=${encodeURIComponent(grandchildUrl)}`;
    await page.evaluate((url) => {
      const iframe = document.createElement('iframe');
      iframe.src = url;
      document.querySelector('#mount')!.appendChild(iframe);
    }, childUrl);

    let events: CapturedEvent[] = [];
    try {
      await expect.poll(async () => {
        const result = await dispatch<EventsRes>(background, {
          kind: 'events/get',
          sessionId,
        });
        events = result.events;
        return MARKERS.every((marker) => {
          const consoleFound = events.some((event) =>
            event.type === 'console' && event.payload.text?.includes(`OOPIF_CONSOLE_ERROR_${marker}`),
          );
          const exceptionFound = events.some((event) =>
            event.type === 'error' && event.payload.message?.includes(`OOPIF_UNCAUGHT_EXCEPTION_${marker}`),
          );
          const bodyFound = events.some((event) =>
            event.type === 'net-request' &&
            event.payload.url?.includes(`/failure?marker=${marker}`) &&
            event.payload.responseBody?.text?.includes(`OOPIF_RESPONSE_BODY_${marker}`),
          );
          return consoleFound && exceptionFound && bodyFound;
        });
      }, { timeout: 30_000 }).toBe(true);
    } catch (error) {
      console.error('OOPIF frames:', page.frames().map((frame) => frame.url()));
      console.error('OOPIF capture events:', JSON.stringify(events.filter((event) =>
        ['console', 'error', 'net-request', 'session-note'].includes(event.type),
      )));
      throw error;
    }

    await dispatch(background, { kind: 'session/stop' });
    events = (await dispatch<EventsRes>(background, {
      kind: 'events/get',
      sessionId,
    })).events;

    expect(events.some((event) =>
      event.type === 'session-note' &&
      /Deep capture unavailable/.test(event.payload.text ?? ''),
    )).toBe(false);

    for (const marker of MARKERS) {
      const consoleEvent = events.find((event) =>
        event.type === 'console' &&
        event.payload.level === 'error' &&
        event.payload.text?.includes(`OOPIF_CONSOLE_ERROR_${marker}`),
      );
      expect(consoleEvent, `${marker} console error`).toBeDefined();
      expect(consoleEvent?.tabId).toBe(tabId);

      const exception = events.find((event) =>
        event.type === 'error' &&
        event.payload.origin === 'exception' &&
        event.payload.message?.includes(`OOPIF_UNCAUGHT_EXCEPTION_${marker}`),
      );
      expect(exception, `${marker} uncaught exception`).toBeDefined();
      expect(exception?.tabId).toBe(tabId);

      const network = events.find((event) =>
        event.type === 'net-request' && event.payload.url?.includes(`/failure?marker=${marker}`),
      );
      expect(network, `${marker} failed HTTP request`).toBeDefined();
      expect(network?.tabId).toBe(tabId);
      expect(network?.payload.status).toBe(500);
      expect(network?.payload.responseBody?.text).toContain(`OOPIF_RESPONSE_BODY_${marker}`);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
});
