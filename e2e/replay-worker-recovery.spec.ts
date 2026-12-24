import { dispatch, expect, extUrl, tabIdForUrl, test } from './support';

test('a restarted worker clears interrupted replay and releases its offscreen document', async ({
  background, context, extensionId,
}) => {
  const page = await context.newPage();
  await page.goto('http://localhost:5319/');
  const tabId = await tabIdForUrl(background, page.url());
  const control = await context.newPage();
  await control.goto(extUrl(extensionId, 'options.html'));
  await dispatch(background, { kind: 'replay/state' });

  // Simulate the state left by an interrupted replay, without an active
  // debugger or live frame requests keeping the original worker awake.
  await background.evaluate(async (id) => {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: [chrome.offscreen.Reason.USER_MEDIA],
      justification: 'Test recovery after interrupted replay',
    });
    await chrome.storage.session.set({ instantReplayTab: id });
  }, tabId);
  const offscreenCount = () => control.evaluate(async () =>
    (await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] })).length);
  expect(await offscreenCount()).toBe(1);

  const cdp = await context.newCDPSession(control);
  const { targetInfos } = await cdp.send('Target.getTargets');
  const target = targetInfos.find((t) => t.type === 'service_worker' && t.url === background.url());
  expect(target).toBeDefined();
  await cdp.send('Target.closeTarget', { targetId: target!.targetId });
  await expect.poll(async () => (await cdp.send('Target.getTargets')).targetInfos
    .some((t) => t.targetId === target!.targetId), { timeout: 5000 }).toBe(false);

  const state = await control.evaluate(() => chrome.runtime.sendMessage({ kind: 'replay/state' }));
  expect(state).toMatchObject({ active: false, videoOn: false, error: expect.stringMatching(/interrupted/i) });
  expect(await control.evaluate(() => chrome.storage.session.get('instantReplayTab'))).toEqual({});
  await expect.poll(offscreenCount, { timeout: 3000 }).toBe(0);

  await page.bringToFront();
  const start = await control.evaluate((id) => chrome.runtime.sendMessage({ kind: 'replay/start', tabId: id }), tabId);
  expect(start).toMatchObject({ ok: true });
  expect(await control.evaluate(() => chrome.runtime.sendMessage({ kind: 'replay/stop' }))).toMatchObject({ ok: true });
  expect(await offscreenCount()).toBe(0);
  expect(page.isClosed()).toBe(false);
});
