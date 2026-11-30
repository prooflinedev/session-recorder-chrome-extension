/**
 * A recording must survive a temporary IndexedDB write failure (for example a
 * full disk): the side panel says events are not being saved, and once storage
 * recovers, the events recorded during the failure are saved with the rest.
 */
import type { Worker } from '@playwright/test';
import { test, expect, dispatch, tabIdForUrl, extUrl } from './support';

type StartRes = { ok: boolean; session?: { id: string } };
type EventsRes = { events: Array<{ type: string; payload: any }> };
type StateRes = { error?: string; session?: { counts: Record<string, number> } };

type FailureGlobal = typeof globalThis & {
  __failEventWrites?: boolean;
  __realPut?: IDBObjectStore['put'];
};

/** Make every write to the events store fail while `__failEventWrites` is set. */
function breakEventWrites(background: Worker) {
  return background.evaluate(() => {
    const g = globalThis as FailureGlobal;
    if (g.__realPut) return;
    const put = IDBObjectStore.prototype.put;
    g.__realPut = put;
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
      if (g.__failEventWrites && this.name === 'events') {
        throw new DOMException('The disk is full.', 'QuotaExceededError');
      }
      return put.apply(this, args);
    };
  });
}

function failWrites(background: Worker, on: boolean) {
  return background.evaluate((value) => {
    (globalThis as FailureGlobal).__failEventWrites = value;
  }, on);
}

/** Undo `breakEventWrites`, so a failing test can't affect the next one. */
function restoreEventWrites(background: Worker) {
  return background.evaluate(() => {
    const g = globalThis as FailureGlobal;
    g.__failEventWrites = false;
    if (g.__realPut) IDBObjectStore.prototype.put = g.__realPut;
    delete g.__realPut;
  });
}

test('keeps events recorded while saving failed and reports the failure', async ({
  context,
  background,
  extensionId,
}) => {
  const page = await context.newPage();
  await page.goto('/');
  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const panel = await context.newPage();
  await panel.goto(extUrl(extensionId, 'sidepanel.html'));

  await breakEventWrites(background);

  try {
    const started = await dispatch<StartRes>(background, { kind: 'session/start', tabId });
    expect(started.ok).toBe(true);
    const sessionId = started.session!.id;
    await page.waitForTimeout(800);
    await dispatch(background, { kind: 'marker/add', name: 'before failure' });

    await failWrites(background, true);
    await dispatch(background, { kind: 'marker/add', name: 'during failure' });
    await page.click('#btn-get');
    const alert = panel.getByRole('alert');
    await expect(alert).toContainText('Some recording events could not be saved');
    await expect(alert).toContainText('Retrying');
    await dispatch(background, { kind: 'marker/add', name: 'still failing' });

    // Storage recovers and nothing new is recorded: the writer must retry on
    // its own, well before the 24 s heartbeat would.
    await failWrites(background, false);
    await expect(alert).toHaveCount(0, { timeout: 15_000 });
    const state = await dispatch<StateRes>(background, { kind: 'session/getState' });
    expect(state.error).toBeUndefined();
    await dispatch(background, { kind: 'marker/add', name: 'after recovery' });

    await dispatch(background, { kind: 'session/stop' });

    const { events } = await dispatch<EventsRes>(background, { kind: 'events/get', sessionId });
    const markers = events.filter((e) => e.type === 'marker').map((e) => e.payload.name);
    expect(markers).toEqual(['before failure', 'during failure', 'still failing', 'after recovery']);
    const clicks = events
      .filter((e) => e.type === 'click')
      .map((e) => e.payload?.descriptor?.text);
    expect(clicks).toContain('GET fetch');
    // Nothing was dropped, so the report must not claim missing events.
    expect(
      events.some((e) => e.type === 'session-note' && /missing from this recording/.test(e.payload?.text ?? '')),
    ).toBe(false);
  } finally {
    await restoreEventWrites(background);
  }
});

test('the missing-events note counts exactly the events dropped past the cap', async ({
  context,
  background,
  extensionId,
}) => {
  test.setTimeout(90_000);
  const page = await context.newPage();
  await page.goto('/');
  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const panel = await context.newPage();
  await panel.goto(extUrl(extensionId, 'sidepanel.html'));
  await breakEventWrites(background);

  // The writer keeps at most 5000 waiting events (EventWriter's maxPending).
  const cap = 5000;
  const burst = 5100;
  try {
    const started = await dispatch<StartRes>(background, { kind: 'session/start', tabId });
    expect(started.ok).toBe(true);
    const sessionId = started.session!.id;

    // Start from an empty outbox: everything recorded so far is saved.
    const recordedSoFar = async () => {
      const state = await dispatch<StateRes>(background, { kind: 'session/getState' });
      return Object.values(state.session?.counts ?? {}).reduce((sum, n) => sum + n, 0);
    };
    const savedSoFar = async () =>
      (await dispatch<EventsRes>(background, { kind: 'events/get', sessionId })).events.length;
    await expect.poll(async () => (await recordedSoFar()) - (await savedSoFar())).toBe(0);
    const savedBefore = await savedSoFar();

    // From here on only this test's markers are recorded.
    await failWrites(background, true);
    await dispatch(background, { kind: 'marker/add', name: 'trigger' });
    const alert = panel.getByRole('alert');
    await expect(alert).toContainText('Retrying');

    // Record the burst and recover in one synchronous run inside the worker,
    // so no retry can fire (and trim the outbox) in between.
    await background.evaluate(async (count) => {
      const g = globalThis as FailureGlobal & { __srTest: (m: unknown) => Promise<unknown> };
      const pending: Promise<unknown>[] = [];
      for (let i = 0; i < count; i++) pending.push(g.__srTest({ kind: 'marker/add', name: `m${i}` }));
      g.__failEventWrites = false;
      await Promise.all(pending);
    }, burst);

    await expect(alert).toHaveCount(0, { timeout: 15_000 });
    await dispatch(background, { kind: 'session/stop' });

    // Counted on the test side: the trigger marker plus the burst waited.
    const sent = 1 + burst;
    const expectedMissing = sent - cap;
    const { events } = await dispatch<EventsRes>(background, { kind: 'events/get', sessionId });
    const markers = events
      .filter((e) => e.type === 'marker')
      .map((e) => e.payload.name as string);
    const saved = new Set(markers);
    const waited = ['trigger', ...Array.from({ length: burst }, (_, i) => `m${i}`)];
    const missingNames = waited.filter((name) => !saved.has(name));
    const missing = missingNames.length;
    expect(missing).toBeGreaterThanOrEqual(100);
    expect(missing).toBe(expectedMissing);
    // The oldest are dropped: the trigger and the first 100 of the burst.
    expect(missingNames).toEqual(waited.slice(0, expectedMissing));

    const notes = events
      .filter((e) => e.type === 'session-note')
      .map((e) => /^(\d+) recorded events could not be saved/.exec(e.payload?.text ?? ''))
      .filter((m): m is RegExpExecArray => m !== null);
    expect(notes).toHaveLength(1);
    expect(Number(notes[0]?.[1])).toBe(missing);
    // Everything saved before the failure is still there.
    expect(events.length).toBe(savedBefore + (sent - missing) + notes.length);
  } finally {
    await restoreEventWrites(background);
  }
});
