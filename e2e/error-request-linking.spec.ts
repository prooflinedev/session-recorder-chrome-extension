import http from 'node:http';
import fs from 'node:fs/promises';
import zlib from 'node:zlib';
import { test, expect, extUrl, dispatch, tabIdForUrl } from './support';
import type { SessionEvent } from '../lib/session/types';

/** Read text entries from a ZIP buffer via its End-of-Central-Directory table. */
function readZipTextEntries(buf: Buffer): Record<string, string> {
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('Invalid zip: EOCD not found');

  const cdEntries = buf.readUInt16LE(eocdOffset + 10);
  let pos = buf.readUInt32LE(eocdOffset + 16);
  const out: Record<string, string> = {};

  for (let i = 0; i < cdEntries; i += 1) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.toString('utf8', pos + 46, pos + 46 + nameLen);
    pos += 46 + nameLen + extraLen + commentLen;

    if (!name.endsWith('.json') && !name.endsWith('.md')) continue;
    const lhNameLen = buf.readUInt16LE(localOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lhNameLen + lhExtraLen;
    const slice = buf.subarray(dataStart, dataStart + compSize);
    const raw = method === 0 ? slice : zlib.inflateRawSync(slice);
    out[name] = raw.toString('utf8');
  }
  return out;
}

async function startFixtureServer(): Promise<{
  url: string;
  bigReq: string;
  bigRes: string;
  close: () => Promise<void>;
}> {
  const bigReq = JSON.stringify({
    action: 'checkout',
    MARKER: 'REQ_500_BODY_PRESERVED',
    pad: 'r'.repeat(5000),
  });
  const bigRes = JSON.stringify({
    error: 'Payment gateway exploded',
    MARKER: 'RES_500_BODY_PRESERVED',
    pad: 's'.repeat(5000),
  });

  const html = `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Error Linking E2E</title></head>
  <body>
    <button id="run">Trigger Error Flow</button>
    <div id="done">idle</div>
    <script>
      const BIG_REQ = ${JSON.stringify(bigReq)};
      document.getElementById('run').addEventListener('click', async () => {
        await fetch('/api/ping?i=1');
        await fetch('/api/ping?i=2');
        await fetch('/api/checkout', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: BIG_REQ,
        });
        await fetch('/api/ping?i=3');
        setTimeout(() => {
          fetch('/api/drop', { method: 'POST', body: '{}' });
        }, 120);
        document.getElementById('done').textContent = 'triggered';
      });
    </script>
  </body>
</html>`;

  const server = http.createServer((req, res) => {
    const reqUrl = req.url ?? '/';
    if (reqUrl === '/' || reqUrl.startsWith('/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (reqUrl.startsWith('/api/ping')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (reqUrl.startsWith('/api/checkout')) {
      req.resume();
      req.on('end', () => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(bigRes);
      });
      return;
    }
    if (reqUrl.startsWith('/api/drop')) {
      req.socket?.destroy();
      return;
    }
    res.writeHead(404).end('not found');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}/`,
    bigReq,
    bigRes,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('captures CDP error-to-request links, jumps to collapsed rows, and preserves payloads in L3 ZIP', async ({
  context,
  background,
  extensionId,
}) => {
  const srv = await startFixtureServer();
  try {
    const page = await context.newPage();
    await page.goto(srv.url);
    const tabId = await tabIdForUrl(background, srv.url);

    const started = await dispatch<{ ok: boolean; session?: { id: string } }>(
      background,
      { kind: 'session/start', tabId },
    );
    expect(started.ok).toBe(true);
    const sessionId = started.session!.id;

    await page.click('#run');
    await expect(page.locator('#done')).toHaveText('triggered');

    // Wait for CDP to record the 3 pings, the 500 checkout request + error, and the dropped request + exception.
    await expect
      .poll(async () => {
        const { events } = await dispatch<{ events: SessionEvent[] }>(background, {
          kind: 'events/get',
          sessionId,
        });
        const has500 = events.some(
          (e) =>
            e.type === 'net-request' &&
            e.payload.url.includes('/api/checkout') &&
            e.payload.status === 500,
        );
        const hasDrop = events.some(
          (e) =>
            e.type === 'net-request' &&
            e.payload.url.includes('/api/drop') &&
            e.payload.failed === true,
        );
        const hasLinkedErr = events.some(
          (e) => e.type === 'error' && Boolean(e.payload.linkedRequestId),
        );
        return has500 && hasDrop && hasLinkedErr;
      })
      .toBe(true);

    const stopped = await dispatch<{ ok: boolean }>(background, {
      kind: 'session/stop',
    });
    expect(stopped.ok).toBe(true);

    const { events } = await dispatch<{ events: SessionEvent[] }>(background, {
      kind: 'events/get',
      sessionId,
    });

    const net500 = events.find(
      (e): e is Extract<SessionEvent, { type: 'net-request' }> =>
        e.type === 'net-request' &&
        e.payload.url.includes('/api/checkout') &&
        e.payload.status === 500,
    );
    expect(net500).toBeDefined();
    expect(net500!.payload.requestBody?.text).toBe(srv.bigReq);
    expect(net500!.payload.responseBody?.text).toBe(srv.bigRes);

    const linked500Err = events.find(
      (e): e is Extract<SessionEvent, { type: 'error' }> =>
        e.type === 'error' &&
        e.payload.linkedRequestId === net500!.payload.requestId,
    );
    expect(linked500Err).toBeDefined();
    expect(linked500Err!.payload.origin).toBe('network');

    // Open interactive report viewer and verify clicking the jump button expands the collapsed network group.
    const reportPage = await context.newPage();
    await reportPage.goto(extUrl(extensionId, `report.html?session=${sessionId}`));

    const jumpBtn = reportPage
      .locator('button.r-link-req', { hasText: '/api/checkout' })
      .first();
    await expect(jumpBtn).toBeVisible();

    const targetRow = reportPage
      .locator(`.r-net[data-request-id="${net500!.payload.requestId}"]`)
      .first();
    await expect(targetRow).toBeAttached();

    const enclosingDetails = targetRow.locator('xpath=ancestor::details[1]');
    if ((await enclosingDetails.count()) > 0) {
      await expect(enclosingDetails).not.toHaveAttribute('open', '');
    }

    await jumpBtn.click();
    await expect(targetRow).toHaveClass(/r-net--linked/);
    if ((await enclosingDetails.count()) > 0) {
      await expect(enclosingDetails).toHaveAttribute('open', '');
    }

    // Switch to Minimal (L3) and download the ZIP bundle; verify linked & failing >4KB payloads survive L3.
    await reportPage.getByRole('button', { name: 'Minimal', exact: true }).click();
    await expect(
      reportPage.locator('button.r-link-req', { hasText: '/api/checkout' }).first(),
    ).toBeVisible();

    const [download] = await Promise.all([
      reportPage.waitForEvent('download'),
      reportPage.click('#download'),
    ]);
    const zipPath = await download.path();
    expect(zipPath).toBeTruthy();
    const entries = readZipTextEntries(await fs.readFile(zipPath!));

    const reportMdKey = Object.keys(entries).find((k) => k.endsWith('report.md'));
    expect(reportMdKey).toBeDefined();
    const reportMd = entries[reportMdKey!]!;
    expect(reportMd).toContain('- Linked request:');
    expect(reportMd).toContain(`\`${net500!.payload.requestId}\``);
    expect(reportMd).toContain('REQ_500_BODY_PRESERVED');
    expect(reportMd).toContain('RES_500_BODY_PRESERVED');
  } finally {
    await srv.close();
  }
});
