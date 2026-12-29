import { unzipSync } from 'fflate';
import type { SessionEvent } from '../lib/session/types';
import { test, expect, dispatch, extUrl, tabIdForUrl } from './support';

test('names the file of errors that Chrome reports without a stack', async ({
  context, background, extensionId,
}) => {
  const page = await context.newPage();
  await page.goto('/error-location.html');
  const tabId = await tabIdForUrl(background, 'http://localhost:5319/error-location.html');
  const started = await dispatch<{ ok: boolean; session?: { id: string } }>(background, {
    kind: 'session/start', tabId, settings: { screenshotPolicy: 'on-demand' },
  });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;
  const state = await dispatch<{ attachedTabIds: number[]; error?: string }>(background, {
    kind: 'session/getState',
  });
  // This needs real CDP error events. Never pass on a degraded recording.
  expect(state.attachedTabIds, state.error).toContain(tabId);

  await page.getByRole('button', { name: 'Load a script with a syntax error' }).click();
  await page.getByRole('button', { name: 'Load a missing script' }).click();
  const sources = async () => {
    const { events } = await dispatch<{ events: SessionEvent[] }>(background, { kind: 'events/get', sessionId });
    return events.flatMap((event) => (event.type === 'error' ? [event.payload.source] : [])).sort();
  };
  const broken = 'http://localhost:5319/error-location-broken.js?token=«redacted»:3:10';
  const missing = 'http://localhost:5319/error-location-missing.js';
  await expect.poll(sources).toEqual([broken, missing]);
  await dispatch(background, { kind: 'session/stop' });

  const report = await context.newPage();
  await report.goto(extUrl(extensionId, `report.html?session=${sessionId}`));
  await expect(report.locator('.r-err', { hasText: 'SyntaxError' })).toContainText(broken);
  await expect(report.locator('.r-err', { hasText: 'Failed to load resource' })).toContainText(missing);

  await report.evaluate(() => {
    (window as any).__errorZip = null;
    chrome.downloads.download = (async (options: { url: string }) => {
      (window as any).__errorZip = Array.from(new Uint8Array(await (await fetch(options.url)).arrayBuffer()));
      return 1;
    }) as typeof chrome.downloads.download;
  });
  await report.getByRole('button', { name: /Download .zip/i }).click();
  await expect.poll(() => report.evaluate(() => (window as any).__errorZip !== null)).toBe(true);
  const files = unzipSync(Uint8Array.from(await report.evaluate(() => (window as any).__errorZip as number[])));
  const name = Object.keys(files).find((file) => file.endsWith('/report.md'))!;
  const markdown = new TextDecoder().decode(files[name]!);
  expect(markdown).toContain(`Unexpected token '<' @ ${broken}`);
  expect(markdown).toContain(`404 (File not found) @ ${missing}`);
  expect(markdown).not.toContain('demo-secret');
});
