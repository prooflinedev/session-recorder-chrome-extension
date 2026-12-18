/**
 * Multi-tab following: a noopener popup (no openerTabId, so only
 * webNavigation.onCreatedNavigationTarget can see it) is adopted into the
 * session, and closing it records tab-closed and re-points the session at a
 * live tab. Runs on the degraded path — under Playwright chrome.debugger can
 * never attach — which is exactly why adopt() must not abort on attach failure.
 */
import type { SessionEvent } from '../lib/session/types';
import { test, expect, dispatch, extUrl, tabIdForUrl } from './support';

type StartRes = { ok: boolean; session?: { id: string }; error?: string };
type EventsRes = { events: Array<{ type: string; tabId?: number; payload: any }> };
type StateRes = {
  session: {
    status: string;
    tabs: Array<{
      tabId: number;
      role: string;
      url: string;
      attached: boolean;
      detachedAt?: number;
    }>;
  } | null;
};

test('follows a noopener popup and books it out again on close', async ({
  context,
  background,
}) => {
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Demo');

  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<StartRes>(background, {
    kind: 'session/start',
    tabId,
  });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;
  await page.waitForTimeout(500);

  // Open a second demo page WITHOUT an opener relationship: chrome.tabs.onCreated
  // sees no openerTabId for this tab, so adoption must come from
  // webNavigation.onCreatedNavigationTarget.
  const [popup] = await Promise.all([
    context.waitForEvent('page'),
    page.evaluate(() => {
      window.open(`${location.origin}/?pop=1`, '_blank', 'noopener');
    }),
  ]);
  await popup.waitForLoadState();

  // The popup was adopted: tab-opened recorded, adopted TabInfo registered.
  await expect
    .poll(async () => {
      const { events } = await dispatch<EventsRes>(background, {
        kind: 'events/get',
        sessionId,
      });
      return events.filter((e) => e.type === 'tab-opened').length;
    })
    .toBeGreaterThan(0);

  const mid = await dispatch<StateRes>(background, { kind: 'session/getState' });
  const adopted = mid.session!.tabs.find((t) => t.role === 'adopted');
  expect(adopted).toBeTruthy();
  expect(adopted!.url).toContain('pop=1');
  const adoptedTabId = adopted!.tabId;

  // Interactions in the adopted tab flow into the session (content scripts run
  // there even though the debugger could not attach).
  await popup.waitForTimeout(500);
  await popup.click('h1');
  await expect
    .poll(async () => {
      const { events } = await dispatch<EventsRes>(background, {
        kind: 'events/get',
        sessionId,
      });
      return events.some((e) => e.type === 'click' && e.tabId === adoptedTabId);
    })
    .toBe(true);

  // Close the popup: tab-closed is recorded and the registry books the tab out.
  await popup.close();
  await expect
    .poll(async () => {
      const { events } = await dispatch<EventsRes>(background, {
        kind: 'events/get',
        sessionId,
      });
      return events.some(
        (e) => e.type === 'tab-closed' && e.tabId === adoptedTabId,
      );
    })
    .toBe(true);

  const after = await dispatch<StateRes>(background, { kind: 'session/getState' });
  expect(after.session!.status).toBe('recording');
  const closed = after.session!.tabs.find((t) => t.tabId === adoptedTabId);
  expect(closed!.attached).toBe(false);
  expect(closed!.detachedAt).toBeGreaterThan(0);

  await dispatch(background, { kind: 'session/stop' });
});

test('records a checkout popup that navigates after opening blank', async ({
  context,
  background,
  extensionId,
}) => {
  const page = await context.newPage();
  await page.goto('/');
  const openerTabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<StartRes>(background, {
    kind: 'session/start',
    tabId: openerTabId,
  });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;

  const popupPath = '/?checkout=popup';
  const popupTask = context.waitForEvent('page');
  await page.evaluate((path) => {
    const child = window.open('about:blank', 'checkout');
    if (!child) throw new Error('Checkout popup did not open');
    window.addEventListener('fixture:navigate-checkout', () => {
      child.location.href = path;
    }, { once: true });
  }, popupPath);
  const popup = await popupTask;
  expect(popup.url()).toBe('about:blank');

  await page.evaluate(() =>
    window.dispatchEvent(new Event('fixture:navigate-checkout')),
  );
  await popup.waitForURL((url) => url.search === '?checkout=popup');
  const popupTabId = await tabIdForUrl(background, popup.url());

  const getEvents = async () => {
    const { events } = await dispatch<{ events: SessionEvent[] }>(background, {
      kind: 'events/get',
      sessionId,
    });
    return events;
  };
  const popupOpenEvents = (events: SessionEvent[]) =>
    events.filter((event) => event.type === 'tab-opened' && event.tabId === popupTabId);
  await expect.poll(async () => popupOpenEvents(await getEvents())).toMatchObject([
    { payload: { url: popup.url(), openerTabId } },
  ]);

  const heading = popup.getByRole('heading', { level: 1 });
  await heading.evaluate((element) => {
    element.textContent = 'Confirm checkout';
  });
  await heading.click();
  await expect.poll(async () => (await getEvents()).some(
    (event) => event.type === 'click' && event.tabId === popupTabId
      && event.payload.descriptor.text === 'Confirm checkout',
  )).toBe(true);

  await dispatch(background, { kind: 'session/stop' });
  expect(popupOpenEvents(await getEvents())).toHaveLength(1);
  const report = await context.newPage();
  await report.goto(extUrl(extensionId, `report.html?session=${sessionId}`));
  await expect(report.getByText('Clicked "Confirm checkout"', { exact: true })).toBeVisible();
});

test('keeps tab closures through Stop even when a popup stalls during setup', async ({
  context,
  background,
}) => {
  const page = await context.newPage();
  await page.goto('/');
  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<StartRes>(background, { kind: 'session/start', tabId });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;

  await background.evaluate(() => {
    // Fixture: the popup has not reached document idle, and the media
    // stop handshake is still waiting on the offscreen document.
    chrome.scripting.executeScript = () => new Promise(() => {});
    const mediaStopped = new Promise<void>((resolve) => {
      Object.assign(globalThis, { releaseMediaStop: resolve });
    });
    const teardown = { started: false, release: () => {} };
    const deactivated = new Promise<void>((resolve) => { teardown.release = resolve; });
    Object.assign(globalThis, { teardown });
    const sendToTab = chrome.tabs.sendMessage.bind(chrome.tabs);
    chrome.tabs.sendMessage = ((id: number, message: object) => {
      if ('kind' in message && message.kind === 'content/setActive'
        && 'active' in message && message.active === false) {
        teardown.started = true;
        return deactivated;
      }
      return sendToTab(id, message);
    }) as typeof chrome.tabs.sendMessage;
    chrome.runtime.getContexts = async () => [{
      contextId: 'fixture',
      contextType: chrome.runtime.ContextType.OFFSCREEN_DOCUMENT,
      frameId: -1,
      incognito: false,
      tabId: -1,
      windowId: -1,
    }];
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = ((message: object) => {
      if ('kind' in message && message.kind === 'video/stop') {
        return mediaStopped.then(() => ({ ok: true }));
      }
      return send(message);
    }) as typeof chrome.runtime.sendMessage;
    chrome.offscreen.closeDocument = async () => {};
  });

  const popupTask = context.waitForEvent('page');
  await page.evaluate(() => { window.open('/?checkout=stalled', '_blank'); });
  const popup = await popupTask;
  await popup.waitForURL((url) => url.search === '?checkout=stalled');
  const popupId = await tabIdForUrl(background, popup.url());
  const currentEvents = async () => (await dispatch<{ recentEvents: SessionEvent[] }>(
    background,
    { kind: 'session/getState' },
  )).recentEvents;
  const getState = () => dispatch<StateRes>(background, { kind: 'session/getState' });
  await expect.poll(async () => (await getState()).session?.tabs.some(
    (tab) => tab.tabId === popupId,
  )).toBe(true);

  const stopped = dispatch<{ ok: boolean }>(background, { kind: 'session/stop' });
  try {
    await expect.poll(async () => (await getState()).session?.status).toBe('stopping');
    await page.close();
    await expect.poll(async () => (await currentEvents()).some(
      (event) => event.type === 'tab-closed' && event.tabId === tabId,
    )).toBe(true);
    await background.evaluate(() => {
      const fixture = globalThis as typeof globalThis & { releaseMediaStop: () => void };
      fixture.releaseMediaStop();
    });
    await expect.poll(() => background.evaluate(() => {
      const fixture = globalThis as typeof globalThis & { teardown: { started: boolean } };
      return fixture.teardown.started;
    })).toBe(true);
    await popup.close();
    await expect.poll(async () => (await currentEvents()).some(
      (event) => event.type === 'tab-closed' && event.tabId === popupId,
    )).toBe(true);
  } finally {
    await background.evaluate(() => {
      const fixture = globalThis as typeof globalThis & {
        releaseMediaStop: () => void;
        teardown: { release: () => void };
      };
      fixture.releaseMediaStop();
      fixture.teardown.release();
    });
  }
  await expect.poll(async () => (await getState()).session?.status).toBe('stopped');
  expect(await stopped).toEqual({ ok: true });
  const { events } = await dispatch<{ events: SessionEvent[] }>(background, {
    kind: 'events/get',
    sessionId,
  });
  expect(events).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'tab-opened', tabId: popupId }),
    expect.objectContaining({ type: 'tab-closed', tabId }),
    expect.objectContaining({ type: 'tab-closed', tabId: popupId }),
  ]));
});

/**
 * Closing the tab that opened a popup must not end the recording: the popup
 * is still a recorded tab. Covers a parent closed once the popup has joined,
 * and one closed straight after opening it (OAuth-style hand-off), while the
 * popup is still being adopted, with and without an opener relationship.
 */
for (const { name, features, closeAt } of [
  { name: 'noopener popup, parent closed after it joined', features: 'noopener', closeAt: 'joined' },
  { name: 'noopener popup, parent closed while it is joining', features: 'noopener', closeAt: 'opening' },
  { name: 'opener popup, parent closed while it is joining', features: '', closeAt: 'opening' },
] as const) {
  test(`keeps recording in the popup when its parent closes (${name})`, async ({ context, background }) => {
    const page = await context.newPage();
    await page.goto('/');
    const started = await dispatch<StartRes>(background, {
      kind: 'session/start',
      tabId: await tabIdForUrl(background, 'http://localhost:5319'),
    });
    expect(started.ok).toBe(true);
    const sessionId = started.session!.id;
    await page.waitForTimeout(500);
    const events = async () =>
      (await dispatch<EventsRes>(background, { kind: 'events/get', sessionId })).events;

    const [popup] = await Promise.all([
      context.waitForEvent('page'),
      page.evaluate((f) => {
        window.open(`${location.origin}/?pop=1`, '_blank', f);
      }, features),
    ]);
    if (closeAt === 'joined') {
      await expect.poll(async () => (await events()).some((e) => e.type === 'tab-opened')).toBe(true);
    }
    await page.close();

    await popup.waitForLoadState();
    await expect.poll(async () => (await events()).some((e) => e.type === 'tab-opened')).toBe(true);
    await popup.waitForTimeout(500);
    const state = await dispatch<StateRes>(background, { kind: 'session/getState' });
    expect(state.session?.status).toBe('recording');
    const adopted = state.session!.tabs.find((t) => t.role === 'adopted')!;
    expect(adopted.url).toContain('pop=1');
    expect(
      (await events()).some(
        (e) => e.type === 'session-note' && e.payload.text === 'Recording ended because every recorded tab was closed.',
      ),
    ).toBe(false);

    // Still capturing, in the popup.
    await popup.click('h1');
    await expect
      .poll(async () => (await events()).some((e) => e.type === 'click' && e.tabId === adopted.tabId))
      .toBe(true);

    // Closing the popup too leaves nothing recorded: now it ends.
    await popup.close();
    await expect
      .poll(async () =>
        (await events()).some(
          (e) => e.type === 'session-note' && e.payload.text === 'Recording ended because every recorded tab was closed.',
        ),
      )
      .toBe(true);
  });
}

test('keeps recording while a blank popup loads its page after its parent closed', async ({ context, background }) => {
  const page = await context.newPage();
  await page.goto('/');
  const started = await dispatch<StartRes>(background, {
    kind: 'session/start',
    tabId: await tabIdForUrl(background, 'http://localhost:5319'),
  });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;
  await page.waitForTimeout(500);
  const events = async () =>
    (await dispatch<EventsRes>(background, { kind: 'events/get', sessionId })).events;
  const ended = async () =>
    (await events()).some(
      (e) => e.type === 'session-note' && e.payload.text === 'Recording ended because every recorded tab was closed.',
    );

  // A sign-in or checkout window: opened blank, its page loads later.
  const [popup] = await Promise.all([
    context.waitForEvent('page'),
    page.evaluate(() => {
      window.open('', '_blank');
    }),
  ]);
  await page.close();
  await popup.waitForTimeout(1000);
  expect(await ended()).toBe(false);
  expect((await dispatch<StateRes>(background, { kind: 'session/getState' })).session?.status).toBe('recording');

  await popup.goto('/?signin=1');
  await expect.poll(async () => (await events()).some((e) => e.type === 'tab-opened')).toBe(true);
  await popup.waitForTimeout(500);
  await popup.click('h1');
  const state = await dispatch<StateRes>(background, { kind: 'session/getState' });
  const adopted = state.session!.tabs.find((t) => t.role === 'adopted')!;
  expect(adopted.url).toContain('signin=1');
  await expect
    .poll(async () => (await events()).some((e) => e.type === 'click' && e.tabId === adopted.tabId))
    .toBe(true);

  await popup.close();
  await expect.poll(ended).toBe(true);
});

test('ends the recording when a blank popup closes without loading a page after its parent closed', async ({
  context,
  background,
}) => {
  const page = await context.newPage();
  await page.goto('/');
  const started = await dispatch<StartRes>(background, {
    kind: 'session/start',
    tabId: await tabIdForUrl(background, 'http://localhost:5319'),
  });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;
  await page.waitForTimeout(500);

  const [popup] = await Promise.all([
    context.waitForEvent('page'),
    page.evaluate(() => {
      window.open('', '_blank');
    }),
  ]);
  await page.close();
  await popup.waitForTimeout(500);
  await popup.close();
  await expect
    .poll(async () =>
      (await dispatch<EventsRes>(background, { kind: 'events/get', sessionId })).events.some(
        (e) => e.type === 'session-note' && e.payload.text === 'Recording ended because every recorded tab was closed.',
      ),
    )
    .toBe(true);
});
