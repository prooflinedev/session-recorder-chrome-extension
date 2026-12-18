import { unzipSync } from 'fflate';
import { test, expect, extUrl, dispatch, tabIdForUrl } from './support';

type StartRes = { ok: boolean; session?: { id: string }; error?: string };
type Ev = { type: string; payload: any };

const LISTED = 'https://jsonplaceholder.typicode.com';

for (const redactionEnabled of [true, false]) {
  test(`keeps only metadata for a listed host (redaction ${redactionEnabled ? 'on' : 'off'})`, async ({
    context,
    background,
    extensionId,
  }) => {
    await context.route(`${LISTED}/**`, (route) => {
      if (route.request().isNavigationRequest())
        return route.fulfill({ contentType: 'text/html', body: '<h1>Listed page</h1>' });
      return route.fulfill({
        contentType: 'text/plain',
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-headers': '*',
          'access-control-expose-headers': 'x-marigold',
          'x-marigold': 'MARIGOLD-H-43',
        },
        body: 'MARIGOLD-R-44',
      });
    });
    await context.route('http://localhost:5319/echo**', (route) =>
      route.fulfill({
        contentType: 'text/plain',
        headers: { 'x-clover': 'CLOVER-H-43' },
        body: 'CLOVER-R-44',
      }),
    );

    const page = await context.newPage();
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Demo');

    const tabId = await tabIdForUrl(background, 'http://localhost:5319');
    const started = await dispatch<StartRes>(background, {
      kind: 'session/start',
      tabId,
      settings: { redactionEnabled, metadataOnlyHosts: ['jsonplaceholder.typicode.com'] },
    });
    expect(started.ok).toBe(true);
    const sessionId = started.session!.id;
    await page.waitForTimeout(800);

    await page.evaluate(async (listed) => {
      const post = { method: 'POST', headers: { 'content-type': 'text/plain' } };
      for (const r of await Promise.all([
        fetch(`${listed}/todos/1?marigold=MARIGOLD-Q-41`),
        fetch(`${listed}/posts`, { ...post, body: 'MARIGOLD-B-42' }),
        fetch('/echo?clover=CLOVER-Q-41'),
        fetch('/echo', { ...post, body: 'CLOVER-B-42' }),
      ]))
        await r.text();
    }, LISTED);
    const recorded = async () =>
      (await dispatch<{ events: Ev[] }>(background, { kind: 'events/get', sessionId })).events;
    const requestsTo = (events: Ev[], prefix: string) =>
      events.filter((e) => e.type === 'net-request' && e.payload.url.startsWith(prefix)).length;
    // The recorder reads response bodies after loading finishes; navigating
    // first would evict them before it gets the chance.
    await expect
      .poll(async () => {
        const events = await recorded();
        return [requestsTo(events, `${LISTED}/`), requestsTo(events, 'http://localhost:5319/echo')];
      })
      .toEqual([2, 2]);

    await page.goto(`${LISTED}/page?marigold=MARIGOLD-N-45`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Listed page');
    await expect
      .poll(async () => {
        const events = await recorded();
        return [
          requestsTo(events, `${LISTED}/page`),
          events.some((e) => e.type === 'nav' && e.payload.url.startsWith(`${LISTED}/page`)),
        ];
      })
      .toEqual([1, true]);

    await dispatch(background, { kind: 'session/stop' });

    const workspace = await context.newPage();
    await workspace.goto(extUrl(extensionId, `share.html?session=${sessionId}`));
    const opened = context.waitForEvent('page');
    await workspace.getByRole('link', { name: 'Full timeline' }).click();
    const sp = await opened;
    await expect(sp.getByRole('button', { name: /Download .zip/i })).toBeVisible();
    await sp.evaluate(() => {
      (window as any).__dl = null;
      chrome.downloads.download = (async (opts: { url: string; filename: string }) => {
        const buf = await fetch(opts.url).then((r) => r.arrayBuffer());
        (window as any).__dl = Array.from(new Uint8Array(buf));
        return 1;
      }) as typeof chrome.downloads.download;
    });
    await sp.getByRole('button', { name: 'Full', exact: true }).click();
    await sp.getByRole('button', { name: /Download .zip/i }).click();
    await sp.waitForFunction(() => (window as any).__dl !== null, undefined, {
      timeout: 20_000,
    });
    const bytes = (await sp.evaluate(() => (window as any).__dl)) as number[];

    const decoder = new TextDecoder();
    const files = Object.entries(unzipSync(Uint8Array.from(bytes))).map(
      ([name, data]) => [name, decoder.decode(data)] as const,
    );
    for (const [name, text] of files) expect(text, name).not.toContain('MARIGOLD');
    for (const sentinel of ['CLOVER-Q-41', 'CLOVER-B-42', 'CLOVER-H-43', 'CLOVER-R-44'])
      expect(files.some(([, text]) => text.includes(sentinel)), sentinel).toBe(true);

    const fileText = (suffix: string) => files.find(([name]) => name.endsWith(suffix))![1];
    const { events } = JSON.parse(fileText('/session.json')) as { events: Ev[] };
    const listed = events.filter(
      (e) => e.type === 'net-request' && e.payload.url.startsWith(`${LISTED}/`),
    );
    expect(listed.length).toBeGreaterThan(0);
    for (const e of listed) expect(e.payload.metadataOnly, e.payload.url).toBe(true);
    expect(listed.map((e) => e.payload.url)).toContain(`${LISTED}/todos/1`);
    expect(events.some((e) => e.type === 'nav' && e.payload.url === `${LISTED}/page`)).toBe(
      true,
    );

    const report = fileText('/report.md');
    expect(report).toContain('- **Metadata-only hosts:** `jsonplaceholder.typicode.com` (');
    expect(report).toContain('[metadata only]');
  });
}
