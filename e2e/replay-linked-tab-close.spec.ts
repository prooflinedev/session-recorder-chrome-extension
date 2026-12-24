import { test, expect, dispatch, extUrl, tabIdForUrl } from './support';

test('closing the last linked tab in the background ends replay and leaves unrelated tabs alone', async ({ background, context }) => {
  const first = await context.newPage();
  await first.goto('http://localhost:5319/');
  const tabId = await tabIdForUrl(background, first.url());
  expect(await dispatch(background, { kind: 'replay/start', tabId })).toMatchObject({ ok: true });
  const popup = first.waitForEvent('popup');
  await first.evaluate(() => { window.open('/?linked-tab'); });
  const second = await popup;
  await second.bringToFront();
  await second.waitForLoadState();
  const linkedId = await tabIdForUrl(background, second.url());
  await expect.poll(() => dispatch(background, { kind: 'replay/state' })).toMatchObject({ tabId: linkedId });
  const other = await context.newPage();
  await other.goto('http://localhost:5319/?unrelated');
  await other.bringToFront();
  await second.close();
  await expect.poll(() => dispatch(background, { kind: 'replay/state' })).toMatchObject({ active: true });
  await first.close();
  await expect.poll(() => dispatch(background, { kind: 'replay/state' })).toMatchObject({ active: false, videoOn: false });
  await expect.poll(() => background.evaluate(() => chrome.storage.session.get('instantReplayTab'))).toEqual({});
  expect(other.isClosed()).toBe(false);
  expect(other.url()).toContain('?unrelated');
});

test('closing a followed linked tab keeps the replay and returns to the first tab', async ({ background, context, extensionId }) => {
  test.setTimeout(120_000);
  const origin = 'http://localhost:5319';
  // Solid colors identify which tab a saved frame shows.
  await context.route('**/replay-close-*', route =>
    route.fulfill({ contentType: 'text/html', body:
      '<body style="background:' + (route.request().url().endsWith('blue') ? 'blue' : 'red') + '"></body>' }));
  const first = await context.newPage();
  await first.goto(origin + '/replay-close-red');
  const [tab] = await background.evaluate(() => chrome.tabs.query({}).then(tabs => tabs.filter(t => t.url?.endsWith('/replay-close-red'))));
  expect(await dispatch(background, { kind: 'replay/start', tabId: tab!.id })).toMatchObject({ ok: true });
  await first.waitForTimeout(4000);

  const popup = first.waitForEvent('popup');
  await first.evaluate(url => { window.open(url); }, origin + '/replay-close-blue');
  const second = await popup;
  await second.bringToFront();
  await expect.poll(() => dispatch<{ tabId: number }>(background, { kind: 'replay/state' }).then(s => s.tabId)).not.toBe(tab!.id);
  await second.waitForTimeout(4000);

  await second.close();
  await first.bringToFront();
  await expect.poll(() => dispatch(background, { kind: 'replay/state' }), { timeout: 10_000 })
    .toMatchObject({ active: true, tabId: tab!.id });
  await first.waitForTimeout(4000);
  expect((await dispatch<{ error?: string }>(background, { kind: 'replay/state' })).error).toBeUndefined();

  const saved = await dispatch<{ ok: boolean; error?: string; session: { id: string } }>(background, { kind: 'replay/save' });
  expect(saved.ok, saved.error).toBe(true);
  const report = await context.newPage();
  await report.goto(extUrl(extensionId, 'report.html?session=' + saved.session.id));
  const video = report.locator('video');
  await expect(video).toHaveCount(1);
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.duration)).toBeGreaterThan(10);
  const colorAt = (time: number) => video.evaluate(async (v: HTMLVideoElement, t: number) => {
    await new Promise<void>(resolve => { v.onseeked = () => resolve(); v.currentTime = t < 0 ? v.duration + t : t; });
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(v, 0, 0, 1, 1);
    const [r, , b] = ctx.getImageData(0, 0, 1, 1).data;
    return r! > 180 && b! < 80 ? 'red' : b! > 180 && r! < 80 ? 'blue' : 'other';
  }, time);
  expect(await colorAt(2), 'Footage from before the linked tab is kept').toBe('red');
  expect(await colorAt(6), 'The linked tab was recorded').toBe('blue');
  expect(await colorAt(-1), 'Replay returned to the first tab').toBe('red');
  await dispatch(background, { kind: 'replay/stop' });
});
