// Recording and replay controls used at awkward moments: while a page or video
// is still starting, across windows, and after a cancelled mask.
import type { Page, Worker } from '@playwright/test';
import { test, expect, dispatch, extUrl, tabIdForUrl } from './support';

const origin = 'http://localhost:5319';
type Saved = { ok: boolean; error?: string; session: { id: string } };
type Event = { type: string; t: number; tabId?: number; payload: Record<string, unknown> };

const eventsOf = async (background: Worker, sessionId: string) =>
  (await dispatch<{ events: Event[] }>(background, { kind: 'events/get', sessionId })).events;

async function startReplay(background: Worker, page: Page): Promise<number> {
  await page.bringToFront();
  const tabId = await tabIdForUrl(background, page.url());
  expect(await dispatch(background, { kind: 'replay/start', tabId })).toMatchObject({ ok: true });
  return tabId;
}

const replayTab = (background: Worker) =>
  dispatch<{ tabId?: number }>(background, { kind: 'replay/state' }).then((state) => state.tabId);

test('replay keeps what a linked tab logs and loads while it opens', async ({ background, context }) => {
  await context.route('**/controls-linked', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<script>console.error("failed while opening")</script><p>Linked</p>' }));
  const first = await context.newPage();
  await first.goto(origin + '/');
  const firstId = await startReplay(background, first);
  const popup = first.waitForEvent('popup');
  await first.evaluate(() => { window.open('/controls-linked'); });
  const second = await popup;
  await second.bringToFront();
  await expect.poll(() => replayTab(background)).not.toBe(firstId);
  // Going back and forth must not repeat the old message.
  await first.bringToFront();
  await expect.poll(() => replayTab(background)).toBe(firstId);
  await second.bringToFront();
  await expect.poll(() => replayTab(background)).not.toBe(firstId);
  await second.waitForTimeout(1500);
  const saved = await dispatch<Saved>(background, { kind: 'replay/save' });
  expect(saved.ok, saved.error).toBe(true);
  const logged = (await eventsOf(background, saved.session.id)).filter((e) => JSON.stringify(e.payload).includes('failed while opening'));
  expect(logged).toHaveLength(1);
  await dispatch(background, { kind: 'replay/stop' });
});

test('replay follows a linked tab that never finishes loading', async ({ background, context }) => {
  await context.route('**/controls-stuck', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<p>Shown</p><script src="/controls-never"></script>' }));
  await context.route('**/controls-never', () => {});
  const first = await context.newPage();
  await first.goto(origin + '/');
  const firstId = await startReplay(background, first);
  const popup = first.waitForEvent('popup');
  await first.evaluate(() => { window.open('/controls-stuck'); });
  await (await popup).bringToFront();
  await expect.poll(() => replayTab(background), { timeout: 8000 }).not.toBe(firstId);
  expect(await dispatch(background, { kind: 'replay/state' })).toMatchObject({ active: true });
  await dispatch(background, { kind: 'replay/stop' });
});

test('replay follows the user between windows, not a page loading behind them', async ({ background, context }) => {
  const first = await context.newPage();
  await first.goto(origin + '/');
  const firstId = await startReplay(background, first);
  const popup = first.waitForEvent('popup');
  await first.evaluate(() => { window.open('/?second-window', '', 'popup,width=700,height=500'); });
  const second = await popup;
  await second.waitForLoadState();
  const secondId = await tabIdForUrl(background, second.url());
  // Headless Chrome keeps every window focused, so Chrome's report is imitated.
  const focus = (tabId: number) => background.evaluate(async (id) => {
    const { windowId } = await chrome.tabs.get(id);
    const front = await chrome.windows.get(windowId);
    Object.assign(chrome.windows, { getLastFocused: async () => front });
    (chrome.windows.onFocusChanged as unknown as { dispatch: (id: number) => void }).dispatch(windowId);
  }, tabId);
  await focus(secondId);
  await expect.poll(() => replayTab(background)).toBe(secondId);
  await focus(firstId);
  await expect.poll(() => replayTab(background)).toBe(firstId);
  await second.reload();
  await first.waitForTimeout(1000);
  expect(await replayTab(background)).toBe(firstId);
  await dispatch(background, { kind: 'replay/stop' });
});

test('stopping replay while it starts leaves the page switched off', async ({ background, context }) => {
  const page = await context.newPage();
  await page.goto(origin + '/');
  await page.bringToFront();
  const tabId = await tabIdForUrl(background, page.url());
  // The debugger going away stops replay at once, also while it is starting.
  const started = await background.evaluate(async (id) => {
    const scripting = chrome.scripting as unknown as { executeScript: (injection: unknown) => Promise<unknown> };
    const real = scripting.executeScript;
    scripting.executeScript = async (injection) => {
      const result = await real.call(scripting, injection);
      scripting.executeScript = real;
      (chrome.debugger.onDetach as unknown as { dispatch: (source: object, reason: string) => void })
        .dispatch({ tabId: id }, 'canceled_by_user');
      await new Promise((resolve) => setTimeout(resolve, 500));
      return result;
    };
    return (globalThis as unknown as { __srTest: (m: unknown) => Promise<{ ok: boolean }> }).__srTest({ kind: 'replay/start', tabId: id });
  }, tabId);
  expect(started.ok).toBe(false);

  const other = await context.newPage();
  await other.goto(origin + '/?recorded');
  const start = await dispatch<Saved>(background, { kind: 'session/start', tabId: await tabIdForUrl(background, other.url()) });
  expect(start.ok, start.error).toBe(true);
  await page.bringToFront();
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.waitForTimeout(500);
  await dispatch(background, { kind: 'session/stop' });
  const events = await eventsOf(background, start.session.id);
  expect(events.filter((e) => e.tabId === tabId)).toEqual([]);
});

/** Records a session, runs `during` with video on, and returns its events. */
async function recordVideo(background: Worker, page: Page, during: () => Promise<void>): Promise<Event[]> {
  await page.bringToFront();
  const start = await dispatch<Saved>(background, { kind: 'session/start', tabId: await tabIdForUrl(background, page.url()) });
  expect(start.ok, start.error).toBe(true);
  await during();
  await dispatch(background, { kind: 'session/stop' });
  return eventsOf(background, start.session.id);
}
const clips = (events: Event[]) => events.filter((e) => e.type === 'video-segment').map((e) => e.payload as { tStart: number; tEnd: number });

test('pausing while video starts records nothing until recording resumes', async ({ background, context }) => {
  const page = await context.newPage();
  await page.goto(origin + '/');
  let paused = 0, resumed = 0, began = 0;
  const events = await recordVideo(background, page, async () => {
    began = Date.now();
    const toggled = dispatch<{ ok: boolean }>(background, { kind: 'video/toggle', on: true });
    await page.waitForTimeout(100);
    await dispatch(background, { kind: 'session/pause' });
    paused = Date.now() - began;
    expect((await toggled).ok).toBe(true);
    await page.waitForTimeout(3000);
    resumed = Date.now() - began;
    await dispatch(background, { kind: 'session/resume' });
    await page.waitForTimeout(2000);
  });
  const recorded = clips(events);
  const pausedFor = resumed - paused;
  // Only a moment around the start may be recorded, never the pause.
  const duringPause = recorded.filter((c) => c.tStart < resumed - 500).reduce((sum, c) => sum + c.tEnd - c.tStart, 0);
  expect(duringPause).toBeLessThan(pausedFor / 3);
  expect(recorded.some((c) => c.tEnd - c.tStart > 1000 && c.tEnd > resumed)).toBe(true);
});

test('pausing and resuming while video starts still records video', async ({ background, context }) => {
  const page = await context.newPage();
  await page.goto(origin + '/');
  const events = await recordVideo(background, page, async () => {
    const toggled = dispatch<{ ok: boolean }>(background, { kind: 'video/toggle', on: true });
    await page.waitForTimeout(50);
    await dispatch(background, { kind: 'session/pause' });
    await dispatch(background, { kind: 'session/resume' });
    expect((await toggled).ok).toBe(true);
    await page.waitForTimeout(2500);
  });
  expect(clips(events).some((c) => c.tEnd - c.tStart > 1500)).toBe(true);
});

test('closing the recorded tab ends its video instead of recording black', async ({ background, context }) => {
  const page = await context.newPage();
  await page.goto(origin + '/');
  const events = await recordVideo(background, page, async () => {
    expect(await dispatch(background, { kind: 'video/toggle', on: true })).toMatchObject({ ok: true });
    await page.waitForTimeout(2000);
    await page.close();
    await expect.poll(() => dispatch<{ videoOn: boolean }>(background, { kind: 'session/getState' }).then((state) => state.videoOn)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 3000));
  });
  const [clip, ...rest] = clips(events);
  expect(rest).toEqual([]);
  const closed = events.find((e) => e.type === 'tab-closed')!;
  expect(clip!.tEnd).toBeLessThan(closed.t + 1500);
});

test('cancelling a mask with Escape does not hide the next page', async ({ background, context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(origin + '/');
  const tabId = await tabIdForUrl(background, page.url());
  const key = 'privacy-document-' + tabId;
  const stored = () => background.evaluate((k) => chrome.storage.session.get(k).then((s) => k in s), key);
  const panel = await context.newPage();
  await panel.goto(extUrl(extensionId, 'sidepanel.html'));
  const draw = panel.getByRole('button', { name: 'Draw mask', exact: true });

  // Escape pressed on the page, then in the panel, which still has the keyboard.
  for (const pressed of [page, panel]) {
    await panel.bringToFront();
    await draw.click();
    await expect(panel.getByText('Drag across the area')).toBeVisible();
    await pressed.bringToFront();
    await pressed.keyboard.press('Escape');
    await page.waitForTimeout(300);
    expect(await stored()).toBe(false);
  }
  await expect(panel.getByText('Cancelled.')).toBeVisible();

  // Leaving the page while choosing ties nothing to it either.
  await draw.click();
  await expect(panel.getByText('Drag across the area')).toBeVisible();
  await page.reload();
  expect(await stored()).toBe(false);

  // A mask that exists keeps protecting against the next page.
  await panel.bringToFront();
  await draw.click();
  await page.bringToFront();
  await page.mouse.move(50, 50);
  await page.mouse.down();
  await page.mouse.move(200, 120);
  await page.mouse.up();
  await expect.poll(stored).toBe(true);
  await panel.bringToFront();
  await draw.click();
  await page.bringToFront();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  expect(await stored()).toBe(true);
});

test('stopping right after video is turned on leaves nothing recording', async ({ background, context }) => {
  const page = await context.newPage();
  await page.goto(origin + '/');
  await page.bringToFront();
  const tabId = await tabIdForUrl(background, page.url());
  const recording = () => background.evaluate(async () =>
    (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT' as chrome.runtime.ContextType] })).length);
  for (const wait of [0, 200, 350, 500]) {
    expect(await dispatch(background, { kind: 'session/start', tabId })).toMatchObject({ ok: true });
    const toggled = dispatch(background, { kind: 'video/toggle', on: true });
    await page.waitForTimeout(wait);
    await dispatch(background, { kind: 'session/stop' });
    await toggled;
    await expect.poll(recording, { message: `stopped after ${wait} ms` }).toBe(0);
    expect(await dispatch(background, { kind: 'session/getState' })).toMatchObject({ videoOn: false });
    await page.bringToFront();
  }
});

test('stopping while video starts does not turn on the microphone that was next', async ({ background, context }) => {
  const page = await context.newPage();
  await page.goto(origin + '/');
  await page.bringToFront();
  const tabId = await tabIdForUrl(background, page.url());
  await background.evaluate(async () => {
    await chrome.storage.local.set({ micGranted: true, videoFromStart: true, micFromStart: true });
    // The video answers after Stop, while the recording is still being closed.
    const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const send = chrome.runtime.sendMessage.bind(chrome.runtime) as (message: unknown) => Promise<unknown>;
    const detach = chrome.debugger.detach.bind(chrome.debugger);
    Object.assign(chrome.runtime, { sendMessage: async (message: { kind?: string }) => {
      const reply = await send(message);
      if (message.kind === 'video/start') await later(1500);
      return reply;
    } });
    Object.assign(chrome.debugger, { detach: (target: chrome.debugger.Debuggee, done: () => void) => {
      void later(3000).then(() => detach(target, done));
    } });
  });
  expect(await dispatch(background, { kind: 'session/start', tabId })).toMatchObject({ ok: true });
  await page.waitForTimeout(1000);
  await dispatch(background, { kind: 'session/stop' });
  await page.waitForTimeout(1500);
  expect(await background.evaluate(async () =>
    (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT' as chrome.runtime.ContextType] })).length)).toBe(0);
  expect(await dispatch(background, { kind: 'session/getState' })).toMatchObject({ videoOn: false, micOn: false });
});

test('turning video off while the microphone starts keeps the microphone', async ({ background, context }) => {
  const page = await context.newPage();
  await page.goto(origin + '/');
  await page.bringToFront();
  const tabId = await tabIdForUrl(background, page.url());
  await background.evaluate(() => chrome.storage.local.set({ micGranted: true }));
  expect(await dispatch(background, { kind: 'session/start', tabId })).toMatchObject({ ok: true });
  expect(await dispatch(background, { kind: 'video/toggle', on: true })).toMatchObject({ videoOn: true });
  const [mic, video] = await Promise.all([
    dispatch(background, { kind: 'mic/toggle', on: true }),
    dispatch(background, { kind: 'video/toggle', on: false }),
  ]);
  expect(video).toMatchObject({ videoOn: false });
  expect(mic).toMatchObject({ micOn: true });
  await dispatch(background, { kind: 'session/stop' });
});

test('text selected or typed with Option in a private box is not recorded', async ({ background, context }) => {
  await context.route('**/controls-fields', (route) => route.fulfill({ contentType: 'text/html', body:
    '<form><input type="email" value="private-person"><input name="city" value="public-place"></form>' }));
  const page = await context.newPage();
  await page.goto(origin + '/controls-fields');
  await page.bringToFront();
  const start = await dispatch<Saved>(background, { kind: 'session/start', tabId: await tabIdForUrl(background, page.url()) });
  for (const name of ['email', 'city']) {
    const field = page.locator(name === 'email' ? '[type=email]' : '[name=city]');
    await field.click();
    await field.press('ControlOrMeta+a');
    await page.waitForTimeout(900);
  }
  await page.locator('[type=email]').press('Alt+@');
  await page.waitForTimeout(500);
  await dispatch(background, { kind: 'session/stop' });
  const events = await eventsOf(background, start.session.id);
  expect(JSON.stringify(events)).not.toContain('private-person');
  expect(events.filter((e) => e.type === 'text-select').map((e) => e.payload.text)).toEqual(['public-place']);
  expect(events.filter((e) => e.type === 'key').map((e) => JSON.stringify(e.payload)).join()).not.toContain('@');
});
