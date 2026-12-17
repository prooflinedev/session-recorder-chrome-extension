import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { unzipSync } from 'fflate';
import { test, expect, extUrl, dispatch, tabIdForUrl } from './support';
import type { SessionEvent } from '../lib/session/types';

const canary = 'test-only-sensitive-value';
const json = `{"password":"${canary}", "projectRef":"${canary}", "keep":"✓"}`;
const tail = `{"password":"${canary}`;
const fixtures = {
  ndjson: {
    mime: 'application/x-ndjson',
    wire: json + '\r\n' + canary + '\n' + tail,
    metadataLines: 0,
  },
  sse: {
    mime: 'text/event-stream',
    wire: `:${canary}\r\n\r\nid: ${canary}\r\nevent: ${canary}\r\ndata: ${json.replace(', ', ',\r\ndata: ')}\r\n\r\ndata: ${canary}\r\n\r\ndata: ${tail}`,
    metadataLines: 3,
  },
};

for (const [format, fixture] of Object.entries(fixtures)) {
  for (const redactionEnabled of [true, false]) {
    test(`interrupted ${format} with redaction ${redactionEnabled ? 'on' : 'off'}`, async ({
      context, background, extensionId,
    }) => {
      // Split a code point across network chunks and end inside a different one.
      const wire = Buffer.concat([Buffer.from(fixture.wire), Buffer.from([0xe2, 0x82])]);
      const split = wire.indexOf(Buffer.from('✓')) + 1;
      const server = createServer((req, res) => {
        if (req.url !== '/stream') {
          res.setHeader('content-type', 'text/html');
          res.end('<title>Interrupted stream</title>');
          return;
        }
        res.writeHead(200, { 'Content-Type': fixture.mime, 'Transfer-Encoding': 'chunked' });
        res.write(wire.subarray(0, split));
        setTimeout(() => res.write(wire.subarray(split)), 100);
        setTimeout(() => res.socket?.end(), 250); // EOF before the terminating chunk
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      try {
        const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
        const page = await context.newPage();
        await page.goto(origin);
        const tabId = await tabIdForUrl(background, origin);
        const started = await dispatch<{ ok: boolean; session: { id: string } }>(background, {
          kind: 'session/start', tabId,
          settings: { redactionEnabled, captureApiSpec: true,
            customRedaction: { headerNames: [], urlParamPatterns: [], bodyKeyPatterns: ['^projectRef$'] } },
        });
        expect(started.ok).toBe(true);
        const sessionId = started.session.id;
        await page.evaluate(async () => {
          const response = await fetch('/stream');
          await response.arrayBuffer().catch(() => undefined);
        });
        const url = origin + '/stream';
        await expect.poll(async () => {
          const { events } = await dispatch<{ events: SessionEvent[] }>(background, { kind: 'events/get', sessionId });
          return events.some(e => e.type === 'net-request' && e.payload.url === url);
        }).toBe(true);
        await dispatch(background, { kind: 'session/stop' });
        const report = await context.newPage();
        await report.goto(extUrl(extensionId, 'report.html?session=' + sessionId + '&level=L0'));
        // The report page labels the body as partial, like report.md and the HAR.
        await expect(report.locator('.r-net__note', { hasText: 'Partial response body' })).toBeVisible();
        // Use the normal export button and read its blob before handing it to the OS.
        await report.evaluate(() => {
          chrome.downloads.download = async ({ url }) => {
            const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
            document.body.dataset.zip = JSON.stringify(Array.from(bytes));
            return 1;
          };
        });
        await report.getByRole('button', { name: 'Download .zip' }).click();
        await report.waitForFunction(() => !!document.body.dataset.zip);
        const zip = unzipSync(Uint8Array.from(JSON.parse(await report.locator('body').getAttribute('data-zip') ?? '[]')));
        function file(name: string): string {
          const key = Object.keys(zip).find(k => k.endsWith('/' + name));
          if (!key) throw Error('Missing ' + name);
          return Buffer.from(zip[key]!).toString();
        }
        const events: SessionEvent[] = JSON.parse(file('session.json')).events;
        const event = events.find(e => e.type === 'net-request' && e.payload.url === url);
        if (event?.type !== 'net-request') throw Error('Missing stream');
        const body = event.payload.responseBody!;
        const har = JSON.parse(file('network.har')).log.entries.find(
          (e: { request: { url: string } }) => e.request.url === url,
        ).response;
        expect(har._error).toBe('net::ERR_INCOMPLETE_CHUNKED_ENCODING');
        expect(har.content._partial).toBe(true);
        expect(har.content.text).toBe(body.text);
        expect(file('report.md')).toContain('Partial response body');
        if (redactionEnabled) {
          const safe = { password: '«redacted»', projectRef: '«redacted»', keep: '✓' };
          expect(body.text).toBe(format === 'sse' ? 'data: ' + JSON.stringify(safe) + '\n\n' : JSON.stringify(safe) + '\n');
          expect(body.streamOmissions).toEqual({ metadataLines: fixture.metadataLines, invalidRecords: 1, incompleteRecords: 1 });
          expect(har.content._streamOmissions).toEqual(body.streamOmissions);
          expect(file('report.md')).toContain('Unterminated record omitted');
          expect(body.assetId).toBeUndefined();
          for (const data of Object.values(zip)) expect(Buffer.from(data).includes(canary)).toBe(false);
          const foundRaw = await background.evaluate(async marker => {
            const db = await new Promise<IDBDatabase>((resolve, reject) => {
              const req = indexedDB.open('session-recorder');
              req.onsuccess = () => resolve(req.result);
              req.onerror = () => reject(req.error);
            });
            try {
              for (const store of ['events', 'assets']) {
                const rows = await new Promise<Record<string, unknown>[]>((resolve, reject) => {
                  const req = db.transaction(store).objectStore(store).getAll();
                  req.onsuccess = () => resolve(req.result);
                  req.onerror = () => reject(req.error);
                });
                for (const row of rows) {
                  if (row.kind === 'net-body' || JSON.stringify(row).includes(marker)) return true;
                  for (const value of Object.values(row)) {
                    if (value instanceof Blob && (await value.text()).includes(marker)) return true;
                  }
                }
              }
              return false;
            } finally { db.close(); }
          }, canary);
          expect(foundRaw).toBe(false);
        } else {
          expect(body.base64).toBe(true);
          expect(har.content.encoding).toBe('base64');
          expect(Buffer.from(body.text!, 'base64')).toEqual(wire);
          expect(body.streamOmissions).toBeUndefined();
        }
      } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });
  }

  // Streaming is enabled at responseReceived for every NDJSON/SSE response.
  // A response that completes must still go through the ordinary body path.
  test(`completed ${format} keeps the ordinary body`, async ({ context, background }) => {
    const wire = Buffer.from(format === 'sse' ? `data: ${json}\n\ndata: {"n":2}\n\n` : `${json}\n{"n":2}\n`);
    const server = createServer((req, res) => {
      if (req.url !== '/stream') {
        res.setHeader('content-type', 'text/html');
        res.end('<title>Completed stream</title>');
        return;
      }
      res.writeHead(200, { 'Content-Type': fixture.mime });
      res.write(wire.subarray(0, 10));
      setTimeout(() => res.end(wire.subarray(10)), 100);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      const page = await context.newPage();
      await page.goto(origin);
      const tabId = await tabIdForUrl(background, origin);
      const started = await dispatch<{ ok: boolean; session: { id: string } }>(background, {
        kind: 'session/start', tabId, settings: { redactionEnabled: false },
      });
      expect(started.ok).toBe(true);
      const sessionId = started.session.id;
      await page.evaluate(async () => { await (await fetch('/stream')).arrayBuffer(); });
      const url = origin + '/stream';
      let event: SessionEvent | undefined;
      await expect.poll(async () => {
        const { events } = await dispatch<{ events: SessionEvent[] }>(background, { kind: 'events/get', sessionId });
        event = events.find(e => e.type === 'net-request' && e.payload.url === url);
        return !!event;
      }).toBe(true);
      await dispatch(background, { kind: 'session/stop' });
      if (event?.type !== 'net-request') throw Error('Missing stream');
      expect(event.payload.failed).toBeFalsy();
      const body = event.payload.responseBody!;
      expect(body.present).toBe(true);
      expect(body.partial).toBeUndefined();
      expect(body.streamOmissions).toBeUndefined();
      // SSE bodies are currently shown as a binary marker; how they are
      // represented belongs to the ordinary path, so only NDJSON is compared.
      if (format === 'ndjson') {
        expect(Buffer.from(body.text!, body.base64 ? 'base64' : 'utf8')).toEqual(wire);
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
}
