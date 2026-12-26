/**
 * The live timeline filter: Problems keeps an early exception reachable after
 * routine traffic pushes it out of the ticker, Notes collects the tester's own
 * evidence, and counts update while recording.
 *
 * Problems are fed through the same `capture/event` funnel the capture
 * sources use, so the test does not depend on deep capture attaching.
 */
import { test, expect, dispatch, extUrl, tabIdForUrl } from './support';

type StartRes = { ok: boolean; session?: { id: string } };

function request(status: number, path: string) {
  return {
    type: 'net-request',
    payload: {
      requestId: `req-${path}`,
      method: 'GET',
      url: `http://localhost:5319${path}`,
      status,
      requestHeaders: [],
      responseHeaders: [],
    },
  };
}

test('filters the live timeline to problems and notes', async ({
  context,
  background,
  extensionId,
}) => {
  const demo = await context.newPage();
  await demo.goto('/');
  const tabId = await tabIdForUrl(background, 'http://localhost:5319');

  const panel = await context.newPage();
  await panel.setViewportSize({ width: 390, height: 760 });
  await panel.goto(extUrl(extensionId, 'sidepanel.html'));

  const started = await dispatch<StartRes>(background, { kind: 'session/start', tabId });
  expect(started.ok).toBe(true);

  const tabs = panel.getByRole('tablist', { name: 'Show in timeline' });
  const all = tabs.getByRole('tab', { name: /^All/ });
  const problems = tabs.getByRole('tab', { name: /^Problems/ });
  const notes = tabs.getByRole('tab', { name: /^Notes/ });
  await expect(all).toHaveAttribute('aria-selected', 'true');
  await expect(problems).toHaveText('Problems0');

  // Empty lanes explain what will collect there.
  await problems.click();
  await expect(panel.getByText('No problems yet')).toBeVisible();

  // Problems come from the background's debugger capture, not from pages, so
  // feed them through the dispatcher as the extension does, tagged with the tab.
  const capture = (event: object) =>
    dispatch(background, { kind: 'capture/event', event: { ...event, tabId } });

  await capture({
    type: 'error',
    payload: { message: 'TypeError: cart.total is undefined', origin: 'exception' },
  });
  await capture({ type: 'console', payload: { level: 'error', text: 'Checkout failed' } });
  await capture(request(502, '/api/checkout'));
  await dispatch(background, { kind: 'marker/add', name: 'Total resets here' });
  await dispatch(background, { kind: 'note/add', text: 'Spinner never stops' });
  // Routine traffic, more than the ticker holds.
  for (let i = 0; i < 40; i++) await capture(request(200, `/api/poll/${i}`));

  await expect(problems).toHaveText('Problems3');
  await expect(notes).toHaveText('Notes2');

  const feed = panel.getByRole('tabpanel');
  await expect(feed.getByText('TypeError: cart.total is undefined')).toBeVisible();
  await expect(feed.getByText('Checkout failed')).toBeVisible();
  await expect(feed.getByText('GET /api/checkout')).toBeVisible();
  await expect(feed.getByText('/api/poll/', { exact: false })).toHaveCount(0);
  await panel.screenshot({ path: test.info().outputPath('timeline-problems.png') });

  // The exception has left the ticker, but All still shows the newest traffic.
  await all.click();
  await expect(feed.getByText('TypeError: cart.total is undefined')).toHaveCount(0);
  await expect(feed.getByText('40 network requests', { exact: false })).toHaveCount(0);
  await expect(feed.locator('.tl-netgroup')).toHaveCount(1);

  // Keyboard: arrow keys move selection and focus between filters.
  await all.focus();
  await panel.keyboard.press('ArrowLeft');
  await expect(notes).toBeFocused();
  await expect(notes).toHaveAttribute('aria-selected', 'true');
  await expect(feed.getByText('Total resets here')).toBeVisible();
  await expect(feed.getByText('Spinner never stops')).toBeVisible();
  await expect(feed.getByText('Checkout failed')).toHaveCount(0);

  // Reopening the panel mid-session restores the counts from the background.
  await panel.reload();
  await expect(problems).toHaveText('Problems3');
  await problems.click();
  await expect(feed.getByText('TypeError: cart.total is undefined')).toBeVisible();

  await panel.emulateMedia({ colorScheme: 'dark' });
  await panel.screenshot({ path: test.info().outputPath('timeline-problems-dark.png') });

  await dispatch(background, { kind: 'session/stop' });
});

test('keeps a late transcript out of the next recording', async ({
  context,
  background,
  extensionId,
}) => {
  const demo = await context.newPage();
  await demo.goto('/');
  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const panel = await context.newPage();
  await panel.goto(extUrl(extensionId, 'sidepanel.html'));

  // Hold the provider's answer until the second recording is running.
  await background.evaluate(async () => {
    await chrome.storage.local.set({
      transcription: { provider: 'deepgram', apiKey: 'test-only', model: 'nova-3' },
    });
    const scope = globalThis as unknown as { __requested?: boolean; __release?: () => void };
    const released = new Promise<void>((resolve) => { scope.__release = resolve; });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith('https://api.deepgram.com/')) return realFetch(input, init);
      scope.__requested = true;
      await released;
      return Response.json({
        results: { channels: [{ alternatives: [{ transcript: 'Spoken in recording A', words: [] }] }] },
      });
    };
  });

  const first = await dispatch<StartRes>(background, { kind: 'session/start', tabId });
  await dispatch(background, {
    kind: 'audio/segment',
    sessionId: first.session!.id,
    tStart: 0,
    tEnd: 1000,
    dataUrl: 'data:audio/webm;base64,AAAA',
    mime: 'audio/webm',
  });
  await expect
    .poll(() => background.evaluate(() => (globalThis as unknown as { __requested?: boolean }).__requested))
    .toBe(true);
  await dispatch(background, { kind: 'session/stop' });

  const second = await dispatch<StartRes>(background, { kind: 'session/start', tabId });
  expect(second.ok).toBe(true);
  await dispatch(background, { kind: 'note/add', text: 'Written in recording B' });
  await background.evaluate(() => (globalThis as unknown as { __release: () => void }).__release());

  // The transcript is saved with the recording it was spoken in...
  await expect
    .poll(async () => {
      const { events } = await dispatch<{ events: { type: string; payload: { transcript?: string } }[] }>(
        background,
        { kind: 'events/get', sessionId: first.session!.id },
      );
      return events.find((e) => e.type === 'voice-segment')?.payload.transcript;
    })
    .toBe('Spoken in recording A');

  // ...and neither the live panel nor a reopened one shows it in this recording.
  const notes = panel.getByRole('tab', { name: /^Notes/ });
  const feed = panel.getByRole('tabpanel');
  // A marker sent afterwards proves the panel has processed everything before it.
  await dispatch(background, { kind: 'marker/add', name: 'After the transcript' });
  for (const reopen of [false, true]) {
    if (reopen) await panel.reload();
    await notes.click();
    await expect(feed.getByText('After the transcript')).toBeVisible();
    await expect(feed.getByText('Written in recording B')).toBeVisible();
    await expect(feed.getByText('Spoken in recording A')).toHaveCount(0);
    await expect(notes).toHaveText('Notes2');
  }
  await dispatch(background, { kind: 'session/stop' });
});
