/**
 * A recording ends when nothing it records is left: closing its last tab ends
 * it on the spot, and a recording that was live when the browser quit or
 * crashed is saved as ended on the next launch instead of coming back as a
 * "REC" with nothing attached. A plain service-worker restart, where the tab
 * is still open, still recovers the recording.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserContext, Page, Worker } from '@playwright/test';
import {
  test,
  expect,
  dispatch,
  extUrl,
  launchExtension,
  serviceWorkerOf,
  tabIdForUrl,
} from './support';

const DEMO = 'http://localhost:5319/';

type StartRes = { ok: boolean; session?: { id: string }; error?: string };
type Ev = { type: string; t: number; payload: any };
type EventsRes = { events: Ev[] };
type Stored = { id: string; status: string; startedAt: number; endedAt?: number };
type StateRes = { recording: boolean; session: Stored | null };

async function events(background: Worker, sessionId: string): Promise<Ev[]> {
  return (await dispatch<EventsRes>(background, { kind: 'events/get', sessionId })).events;
}

async function stored(background: Worker, sessionId: string): Promise<Stored | null> {
  return (await dispatch<{ session: Stored | null }>(background, { kind: 'session/get', sessionId })).session;
}

function notes(list: Ev[]): string[] {
  return list.filter((e) => e.type === 'session-note').map((e) => e.payload.text);
}

/**
 * Stop the worker the way Chrome does when it idles out (DevTools' Stop),
 * from an extension page, which can see the extension's worker. Playwright
 * does not report the restarted worker, so `send` talks to it the way the
 * side panel does; the first message wakes it and init() then rehydrates.
 */
async function stopWorker(context: BrowserContext, background: Worker, extensionId: string) {
  const panel: Page = await context.newPage();
  await panel.goto(extUrl(extensionId, 'sidepanel.html'));
  const cdp = await context.newCDPSession(panel);
  const versions: Array<{ versionId: string; scriptURL: string; runningStatus: string }> = [];
  cdp.on('ServiceWorker.workerVersionUpdated', (e) => versions.push(...e.versions));
  await cdp.send('ServiceWorker.enable');
  await expect.poll(() => versions.some((v) => v.runningStatus === 'running')).toBe(true);
  const running = versions.find((v) => v.scriptURL === background.url() && v.runningStatus === 'running')!;
  await cdp.send('ServiceWorker.stopWorker', { versionId: running.versionId });
  await expect
    .poll(() => versions.some((v) => v.versionId === running.versionId && v.runningStatus === 'stopped'))
    .toBe(true);
  const send = <T>(msg: Record<string, unknown>) =>
    panel.evaluate((m) => chrome.runtime.sendMessage(m), msg) as Promise<T>;
  return { panel, send };
}

test('closing the last recorded tab ends the recording and opens the report', async ({
  context,
  background,
  extensionId,
}) => {
  const page = await context.newPage();
  await page.goto(DEMO);
  const tabId = await tabIdForUrl(background, DEMO);
  const started = await dispatch<StartRes>(background, { kind: 'session/start', tabId });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;
  await page.waitForTimeout(500);
  await page.click('h1');
  await expect.poll(async () => (await events(background, sessionId)).some((e) => e.type === 'click')).toBe(true);

  const report = context.waitForEvent('page', (p) => p.url().startsWith(extUrl(extensionId, 'share.html')));
  await page.close();

  await expect.poll(async () => (await stored(background, sessionId))?.status).toBe('stopped');
  expect((await report).url()).toContain(`session=${sessionId}`);
  const ended = notes(await events(background, sessionId));
  expect(ended).toContain('Recording ended because every recorded tab was closed.');
  // Not the "recording continues" warning: nothing is left to re-attach to.
  expect(ended.some((n) => n.startsWith('All tabs are detached'))).toBe(false);
  const state = await dispatch<StateRes>(background, { kind: 'session/getState' });
  expect(state.recording).toBe(false);

  const next = await context.newPage();
  await next.goto(`${DEMO}?again=1`);
  const again = await dispatch<StartRes>(background, {
    kind: 'session/start',
    tabId: await tabIdForUrl(background, `${DEMO}?again=1`),
  });
  expect(again.ok).toBe(true);
  await dispatch(background, { kind: 'session/stop' });
});

test('a service-worker restart with the tab still open keeps recording', async ({
  context,
  background,
  extensionId,
}) => {
  const page = await context.newPage();
  await page.goto(DEMO);
  const started = await dispatch<StartRes>(background, {
    kind: 'session/start',
    tabId: await tabIdForUrl(background, DEMO),
  });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;
  await page.waitForTimeout(500);

  const { send } = await stopWorker(context, background, extensionId);
  const panelEvents = async () =>
    (await send<EventsRes>({ kind: 'events/get', sessionId })).events;

  await expect
    .poll(async () => (await panelEvents()).some((e) => e.type === 'session-note' && e.payload.kind === 'rehydrate'))
    .toBe(true);
  const state = await send<StateRes>({ kind: 'session/getState' });
  expect(state.recording).toBe(true);
  expect(state.session!.id).toBe(sessionId);

  // Clicks are captured again after the restart.
  await page.click('h1');
  await expect
    .poll(async () => (await panelEvents()).some((e) => e.type === 'click'))
    .toBe(true);
  await send({ kind: 'session/stop' });
});

test('closing every tab while the worker is stopped ends the recording and its offscreen recorder', async ({
  context,
  background,
  extensionId,
}) => {
  const page = await context.newPage();
  await page.goto(DEMO);
  const started = await dispatch<StartRes>(background, {
    kind: 'session/start',
    tabId: await tabIdForUrl(background, DEMO),
  });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;
  await page.waitForTimeout(500);
  // Stands in for a microphone recording: the offscreen document outlives the worker.
  await background.evaluate(() =>
    chrome.offscreen.createDocument({
      url: chrome.runtime.getURL('offscreen.html'),
      reasons: [chrome.offscreen.Reason.USER_MEDIA],
      justification: 'e2e: a recorder that outlives the worker',
    }),
  );

  const { panel, send } = await stopWorker(context, background, extensionId);
  await page.close();

  await expect
    .poll(async () => (await send<{ session: Stored | null }>({ kind: 'session/get', sessionId })).session?.status)
    .toBe('stopped');
  const list = (await send<EventsRes>({ kind: 'events/get', sessionId })).events;
  expect(notes(list)).toContain('Recording ended because every recorded tab was closed.');
  expect(notes(list)).not.toContain('Recording ended because the browser was closed.');
  const offscreen = await panel.evaluate(() =>
    chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] }),
  );
  expect(offscreen).toHaveLength(0);
  expect((await send<StateRes>({ kind: 'session/getState' })).recording).toBe(false);
});

test('deleting a recording while it is stopping removes it for good', async ({ context, background }) => {
  const page = await context.newPage();
  await page.goto(DEMO);
  const started = await dispatch<StartRes>(background, {
    kind: 'session/start',
    tabId: await tabIdForUrl(background, DEMO),
  });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;
  await page.waitForTimeout(500);
  await page.click('h1');
  await expect.poll(async () => (await events(background, sessionId)).some((e) => e.type === 'click')).toBe(true);

  // The delete arrives while the stop is still shutting down.
  const [stopped, deleted] = await Promise.all([
    dispatch<{ ok: boolean }>(background, { kind: 'session/stop' }),
    dispatch<{ ok: boolean }>(background, { kind: 'session/delete', sessionId }),
  ]);
  expect(stopped.ok).toBe(true);
  expect(deleted.ok).toBe(true);
  await page.waitForTimeout(500);
  expect(await stored(background, sessionId)).toBeNull();
  expect(await events(background, sessionId)).toEqual([]);
});

/**
 * Record on a real profile, end the browser without pressing Stop, and
 * relaunch the same profile (new tab ids). `crash` kills the browser process,
 * so Chrome sends no tab-close events first; `quit` closes it normally.
 */
async function recordThenRelaunch(profile: string, end: 'quit' | 'crash') {
  const first = await launchExtension(profile);
  let sessionId: string;
  let lastEventAt: number;
  try {
    const background = await serviceWorkerOf(first.context);
    const page = await first.context.newPage();
    await page.goto(DEMO);
    const started = await dispatch<StartRes>(background, {
      kind: 'session/start',
      tabId: await tabIdForUrl(background, DEMO),
    });
    expect(started.ok).toBe(true);
    sessionId = started.session!.id;
    await page.waitForTimeout(500);
    await page.click('h1');
    await expect.poll(async () => (await events(background, sessionId)).some((e) => e.type === 'click')).toBe(true);
    const session = (await stored(background, sessionId))!;
    lastEventAt = session.startedAt + Math.max(...(await events(background, sessionId)).map((e) => e.t));
  } catch (e) {
    await first.close();
    throw e;
  }
  if (end === 'crash') execFileSync('pkill', ['-9', '-f', profile]);
  await first.close();
  const endedBy = Date.now();
  await new Promise((r) => setTimeout(r, 3_000));

  const second = await launchExtension(profile);
  const background = await serviceWorkerOf(second.context);
  await expect.poll(async () => (await stored(background, sessionId))?.status).toBe('stopped');
  const session = (await stored(background, sessionId))!;
  // Ended when the browser went away, not when it came back.
  expect(session.endedAt).toBeGreaterThanOrEqual(lastEventAt);
  expect(session.endedAt).toBeLessThanOrEqual(endedBy);
  const list = await events(background, sessionId);
  expect(list.some((e) => e.type === 'session-note' && e.payload.kind === 'rehydrate')).toBe(false);
  const state = await dispatch<StateRes>(background, { kind: 'session/getState' });
  expect(state.recording).toBe(false);
  return { second, background, list };
}

test('a recording live when the browser crashed is saved as ended on relaunch', async () => {
  const profile = mkdtempSync(path.join(tmpdir(), 'recorder-e2e-profile-'));
  try {
    const { second, background, list } = await recordThenRelaunch(profile, 'crash');
    try {
      expect(notes(list)).toContain('Recording ended because the browser was closed.');
      expect(notes(list)).not.toContain('Recording ended because every recorded tab was closed.');
      // Just saved: no report tab on launch.
      expect(second.context.pages().some((p) => p.url().includes('share.html'))).toBe(false);

      const page = await second.context.newPage();
      await page.goto(DEMO);
      const again = await dispatch<StartRes>(background, {
        kind: 'session/start',
        tabId: await tabIdForUrl(background, DEMO),
      });
      expect(again.ok).toBe(true);
      await dispatch(background, { kind: 'session/stop' });
    } finally {
      await second.close();
    }
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});

test('a recording live when the browser quit is not revived on relaunch', async () => {
  const profile = mkdtempSync(path.join(tmpdir(), 'recorder-e2e-profile-'));
  try {
    // A normal quit closes every tab first, so it usually ends as a tab close
    // before the browser exits; if it is cut short, relaunch ends it instead.
    const { second } = await recordThenRelaunch(profile, 'quit');
    await second.close();
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});
