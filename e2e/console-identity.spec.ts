import { unzipSync } from 'fflate';
import type { SessionEvent } from '../lib/session/types';
import { test, expect, dispatch, extUrl, tabIdForUrl } from './support';

test('keeps the same warning from two recorded tabs separate', async ({ context, background }) => {
  const page = await context.newPage();
  await page.goto('/console-identity.html');
  const firstTabId = await tabIdForUrl(background, 'http://localhost:5319/console-identity.html');
  const started = await dispatch<{ ok: boolean; session?: { id: string } }>(background, {
    kind: 'session/start', tabId: firstTabId, settings: { screenshotPolicy: 'on-demand' },
  });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;
  const [popup] = await Promise.all([
    context.waitForEvent('page'),
    page.evaluate(() => {
      window.open(`${location.origin}/console-identity.html?second=1`, '_blank', 'noopener');
    }),
  ]);
  await popup.waitForLoadState();
  let secondTabId = -1;
  await expect.poll(async () => {
    const state = await dispatch<{ attachedTabIds: number[]; session: { tabs: Array<{ tabId: number; role: string }> } }>(
      background, { kind: 'session/getState' },
    );
    secondTabId = state.session.tabs.find((tab) => tab.role === 'adopted')?.tabId ?? -1;
    return state.attachedTabIds.includes(firstTabId) && state.attachedTabIds.includes(secondTabId);
  }).toBe(true);
  // Invoke real page code without adding an intervening click or navigation event.
  await background.evaluate(async (tabs) => {
    for (const tabId of tabs) await chrome.scripting.executeScript({
      target: { tabId }, world: 'MAIN',
      func: () => (window as unknown as { ordersWarning: () => void }).ordersWarning(),
    });
  }, [firstTabId, secondTabId]);
  await expect.poll(async () => {
    const { events } = await dispatch<{ events: SessionEvent[] }>(background, { kind: 'events/get', sessionId });
    return events.filter((event) => event.type === 'console' && event.payload.text === 'Save failed')
      .map((event) => event.tabId).sort();
  }).toEqual([firstTabId, secondTabId].sort());
  await dispatch(background, { kind: 'session/stop' });
});

test('keeps real same-text warnings from different script files through Standard ZIP export', async ({
  context, background, extensionId,
}) => {
  const page = await context.newPage();
  await page.goto('/console-identity.html');
  const tabId = await tabIdForUrl(background, 'http://localhost:5319/console-identity.html');
  const started = await dispatch<{ ok: boolean; session?: { id: string } }>(background, {
    kind: 'session/start', tabId, settings: { screenshotPolicy: 'on-demand' },
  });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;
  const state = await dispatch<{ attachedTabIds: number[]; error?: string }>(background, {
    kind: 'session/getState',
  });
  // This regression needs real CDP console capture. Never pass on a degraded recording.
  expect(state.attachedTabIds, state.error).toContain(tabId);
  await page.getByRole('button', { name: 'Warn from Orders and Profile' }).click();
  const warnings = async () => {
    const { events } = await dispatch<{ events: SessionEvent[] }>(background, { kind: 'events/get', sessionId });
    return events.filter((event) => event.type === 'console' && event.payload.text === 'Save failed');
  };
  await expect.poll(async () => (await warnings()).length).toBe(2);
  const recorded = await warnings();
  expect(recorded.map((event) => event.payload)).toEqual([
    expect.objectContaining({ source: expect.stringContaining('console-orders.js:') }),
    expect.objectContaining({ source: expect.stringContaining('console-profile.js:') }),
  ]);
  await dispatch(background, { kind: 'session/stop' });

  const report = await context.newPage();
  await report.goto(extUrl(extensionId, `report.html?session=${sessionId}`));
  await expect(report.getByRole('button', { name: /Download .zip/i })).toBeVisible();
  await report.evaluate(() => {
    (window as any).__identityZip = null;
    chrome.downloads.download = (async (options: { url: string }) => {
      (window as any).__identityZip = Array.from(new Uint8Array(await (await fetch(options.url)).arrayBuffer()));
      return 1;
    }) as typeof chrome.downloads.download;
  });
  await report.getByRole('button', { name: 'Standard', exact: true }).click();
  await report.getByRole('button', { name: /Download .zip/i }).click();
  await expect.poll(() => report.evaluate(() => (window as any).__identityZip !== null)).toBe(true);
  const bytes = await report.evaluate(() => (window as any).__identityZip as number[]);
  const files = unzipSync(Uint8Array.from(bytes));
  const jsonPath = Object.keys(files).find((name) => name.endsWith('/session.json'))!;
  const exported = JSON.parse(new TextDecoder().decode(files[jsonPath]!));
  const exportedWarnings = exported.events.filter((event: SessionEvent) =>
    event.type === 'console' && event.payload.text === 'Save failed');
  expect(exportedWarnings).toHaveLength(2);
  expect(exportedWarnings.map((event: SessionEvent) => event.payload)).toEqual(recorded.map((event) => event.payload));
});
