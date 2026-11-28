import { unzipSync } from 'fflate';
import { test, expect, extUrl, dispatch, tabIdForUrl } from './support';

type EventsRes = { events: Array<{ type: string; payload: any }> };

test('records a busy page tied to the click that caused it', async ({
  context,
  background,
  extensionId,
}) => {
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Demo');

  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<{ ok: boolean; session?: { id: string } }>(background, {
    kind: 'session/start',
    tabId,
  });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;
  await page.waitForTimeout(800);

  await page.click('#btn-busy');
  await expect
    .poll(async () => {
      const r = await dispatch<EventsRes>(background, { kind: 'events/get', sessionId });
      return r.events.some((e) => e.type === 'freeze');
    })
    .toBe(true);
  await dispatch(background, { kind: 'session/stop' });

  const { events } = await dispatch<EventsRes>(background, { kind: 'events/get', sessionId });
  const freeze = events.find((e) => e.type === 'freeze');
  expect(freeze, 'a freeze event').toBeTruthy();
  expect(freeze!.payload.cause).toBe('interaction');
  expect(freeze!.payload.durationMs).toBeGreaterThanOrEqual(1000);
  expect(freeze!.payload.interaction.descriptor.text).toBe('Busy work');
  expect(freeze!.payload.scripts[0].fn).toBe('busyWork');

  // The exported report carries it.
  const workspace = await context.newPage();
  await workspace.goto(extUrl(extensionId, `share.html?session=${sessionId}`));
  // The share page's technical details list it with the other diagnostics.
  await expect(workspace.getByText('"type": "freeze"')).toBeAttached();
  const opened = context.waitForEvent('page');
  await workspace.getByRole('link', { name: 'Full timeline' }).click();
  const sp = await opened;
  await sp.evaluate(() => {
    (window as any).__dl = null;
    chrome.downloads.download = (async (opts: { url: string; filename: string }) => {
      const buf = await fetch(opts.url).then((r) => r.arrayBuffer());
      (window as any).__dl = { bytes: Array.from(new Uint8Array(buf)) };
      return 1;
    }) as typeof chrome.downloads.download;
  });
  await sp.getByRole('button', { name: 'Full', exact: true }).click();
  await sp.getByRole('button', { name: /Download .zip/i }).click();
  await sp.waitForFunction(() => (window as any).__dl !== null, undefined, { timeout: 20_000 });
  const dl = (await sp.evaluate(() => (window as any).__dl)) as { bytes: number[] };
  const files = unzipSync(Uint8Array.from(dl.bytes));
  const key = Object.keys(files).find((k) => k.endsWith('/report.md'))!;
  expect(new TextDecoder().decode(files[key])).toContain('PAGE BUSY');
});

test('keeps a busy-page freeze when Stop comes right after the click', async ({
  context,
  background,
}) => {
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Demo');

  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<{ ok: boolean; session?: { id: string } }>(background, {
    kind: 'session/start',
    tabId,
  });
  const sessionId = started.session!.id;
  await page.waitForTimeout(800);

  await page.click('#btn-busy');
  // No wait: the content script flushes its buffered entries as Stop deactivates it.
  await dispatch(background, { kind: 'session/stop' });

  await expect
    .poll(async () => {
      const r = await dispatch<EventsRes>(background, { kind: 'events/get', sessionId });
      return r.events.some((e) => e.type === 'freeze');
    })
    .toBe(true);
});
