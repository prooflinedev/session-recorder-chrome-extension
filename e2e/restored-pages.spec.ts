/**
 * Pages Chrome keeps ready in the background (the back/forward cache) were
 * loaded before the recording started, so their content scripts answered
 * `content/hello` with "not recording". A Back navigation restores such a page
 * without reloading it; the recording must still capture what the user does on it.
 * Chrome does not prerender under Playwright, so prerender activation (the same
 * re-sync) is covered by lib/dom/lifecycle.test.ts.
 */
import type { BrowserContext, Page } from '@playwright/test';
import { test, expect, dispatch, tabIdForUrl } from './support';

test.use({ backForwardCache: true });

type StartRes = { ok: boolean; session?: { id: string }; error?: string };
type Ev = { type: string; payload: any };

/** Record whether each `pageshow` restored the document from the back/forward cache. */
async function trackRestores(target: Page | BrowserContext): Promise<void> {
  await target.addInitScript(() => {
    (window as unknown as { __restored: number }).__restored = 0;
    window.addEventListener('pageshow', (e) => {
      if (e.persisted) (window as unknown as { __restored: number }).__restored++;
    });
  });
}

async function restoredCount(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __restored: number }).__restored);
}

async function applyPromo(page: Page): Promise<void> {
  await page.fill('#promo', 'SAVE20');
  await page.click('#apply');
  await expect(page.locator('#promo-status')).toContainText('SAVE20 applied');
  // Let the input debounce flush.
  await page.waitForTimeout(1000);
}

test('records interactions on a page restored from the back/forward cache', async ({
  context,
  background,
}) => {
  const page = await context.newPage();
  await trackRestores(page);
  await page.goto('/checkout.html');
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Demo');

  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<StartRes>(background, { kind: 'session/start', tabId });
  expect(started.ok).toBe(true);
  await page.waitForTimeout(800);

  // A restore fires pageshow, not load.
  await page.goBack({ waitUntil: 'commit' });
  await expect(page.locator('#apply')).toBeVisible();
  // The checkout page must come back from the cache, not from a fresh load.
  expect(await restoredCount(page)).toBe(1);
  // The restored page asks the background before it records again.
  await page.waitForTimeout(500);
  await applyPromo(page);

  await dispatch(background, { kind: 'session/stop' });
  const { events } = await dispatch<{ events: Ev[] }>(background, {
    kind: 'events/get',
    sessionId: started.session!.id,
  });
  // fill() types without clicking, so the only click is Apply.
  expect(events.filter((e) => e.type === 'click').map((e) => e.payload?.descriptor?.id)).toEqual([
    'apply',
  ]);
  expect(events.filter((e) => e.type === 'input').map((e) => e.payload?.value)).toEqual(['SAVE20']);
});

test('a page cached during an earlier recording stays out of the next one', async ({
  context,
  background,
}) => {
  // Tab A is recorded on the checkout page, which is cached when A moves on.
  const pageA = await context.newPage();
  await trackRestores(pageA);
  await pageA.goto('/checkout.html');
  const tabA = await tabIdForUrl(background, 'http://localhost:5319/checkout.html');
  const first = await dispatch<StartRes>(background, { kind: 'session/start', tabId: tabA });
  expect(first.ok).toBe(true);
  await pageA.waitForTimeout(800);
  await pageA.goto('/');
  await dispatch(background, { kind: 'session/stop' });

  // A second recording covers only tab B.
  const pageB = await context.newPage();
  await pageB.goto('/?tab=b');
  const tabB = await tabIdForUrl(background, 'http://localhost:5319/?tab=b');
  const second = await dispatch<StartRes>(background, { kind: 'session/start', tabId: tabB });
  expect(second.ok).toBe(true);
  await pageB.waitForTimeout(800);

  await pageA.goBack({ waitUntil: 'commit' });
  await expect(pageA.locator('#apply')).toBeVisible();
  expect(await restoredCount(pageA)).toBe(1);
  await applyPromo(pageA);

  await dispatch(background, { kind: 'session/stop' });
  const { events } = await dispatch<{ events: Array<Ev & { tabId?: number }> }>(background, {
    kind: 'events/get',
    sessionId: second.session!.id,
  });
  expect(events.filter((e) => e.tabId === tabA).map((e) => e.type)).toEqual([]);
});

test('records each action once across repeated Back and Forward', async ({
  context,
  background,
}) => {
  const page = await context.newPage();
  await trackRestores(page);
  await page.goto('/checkout.html');
  await page.goto('/');

  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<StartRes>(background, { kind: 'session/start', tabId });
  expect(started.ok).toBe(true);
  await page.waitForTimeout(800);

  await page.goBack({ waitUntil: 'commit' });
  await expect(page.locator('#apply')).toBeVisible();
  await page.goForward({ waitUntil: 'commit' });
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Demo');
  await page.goBack({ waitUntil: 'commit' });
  await expect(page.locator('#apply')).toBeVisible();
  expect(await restoredCount(page)).toBe(2);
  // The restored page asks the background before it records again.
  await page.waitForTimeout(500);
  await applyPromo(page);

  await dispatch(background, { kind: 'session/stop' });
  const { events } = await dispatch<{ events: Ev[] }>(background, {
    kind: 'events/get',
    sessionId: started.session!.id,
  });
  expect(events.filter((e) => e.type === 'click').map((e) => e.payload?.descriptor?.id)).toEqual([
    'apply',
  ]);
  expect(events.filter((e) => e.type === 'input').map((e) => e.payload?.value)).toEqual(['SAVE20']);
});

test('a page restored while paused records again after resume', async ({ context, background }) => {
  const page = await context.newPage();
  await trackRestores(page);
  await page.goto('/checkout.html');
  await page.goto('/');

  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<StartRes>(background, { kind: 'session/start', tabId });
  expect(started.ok).toBe(true);
  await page.waitForTimeout(800);

  await dispatch(background, { kind: 'session/pause' });
  await page.goBack({ waitUntil: 'commit' });
  await expect(page.locator('#apply')).toBeVisible();
  expect(await restoredCount(page)).toBe(1);
  // The restored page asks while paused, so it is told "not recording".
  await page.waitForTimeout(500);
  await dispatch(background, { kind: 'session/resume' });
  await page.waitForTimeout(500);
  await applyPromo(page);

  await dispatch(background, { kind: 'session/stop' });
  const { events } = await dispatch<{ events: Ev[] }>(background, {
    kind: 'events/get',
    sessionId: started.session!.id,
  });
  expect(events.filter((e) => e.type === 'click').map((e) => e.payload?.descriptor?.id)).toEqual([
    'apply',
  ]);
  expect(events.filter((e) => e.type === 'input').map((e) => e.payload?.value)).toEqual(['SAVE20']);
});

test('a restored page tracks hovers with the recording dwell', async ({ context, background }) => {
  const page = await context.newPage();
  await trackRestores(page);
  await page.goto('/checkout.html');
  await page.goto('/');

  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<{ ok: boolean; session: { id: string; settings: { hoverDwellMs: number } } }>(
    background,
    { kind: 'session/start', tabId },
  );
  expect(started.session.settings.hoverDwellMs).toBe(700);
  await page.waitForTimeout(800);

  await page.goBack({ waitUntil: 'commit' });
  await expect(page.locator('#apply')).toBeVisible();
  expect(await restoredCount(page)).toBe(1);
  await page.waitForTimeout(500);
  await page.hover('#apply');
  await page.waitForTimeout(1200);

  await dispatch(background, { kind: 'session/stop' });
  const { events } = await dispatch<{ events: Ev[] }>(background, {
    kind: 'events/get',
    sessionId: started.session.id,
  });
  const hovers = events.filter((e) => e.type === 'hover');
  expect(hovers.map((e) => e.payload?.descriptor?.id)).toEqual(['apply']);
  expect(hovers[0]?.payload?.dwellMs).toBe(700);
});

/**
 * Screenshot markup open in tab A while tab B, also recorded, goes Back to a
 * cached page. Only tab A belongs to the markup: tab B must keep recording,
 * whether or not the recording was paused and resumed meanwhile.
 */
for (const pause of [false, true]) {
  test(`markup in one tab leaves a restored page in another recording${pause ? ' after pause and resume' : ''}`, async ({
    context,
    background,
  }) => {
    await trackRestores(context);
    const pageA = await context.newPage();
    await pageA.goto('/');
    const tabA = await tabIdForUrl(background, 'http://localhost:5319');
    const started = await dispatch<StartRes>(background, { kind: 'session/start', tabId: tabA });
    expect(started.ok).toBe(true);
    await pageA.waitForTimeout(500);

    // Tab B is followed into the recording and caches its checkout page.
    const [pageB] = await Promise.all([
      context.waitForEvent('page'),
      pageA.evaluate(() => {
        window.open(`${location.origin}/checkout.html?tab=b`, '_blank', 'noopener');
      }),
    ]);
    await pageB.waitForLoadState();
    await expect
      .poll(async () => {
        const state = await dispatch<{ session: { tabs: Array<{ url?: string }> } | null }>(background, {
          kind: 'session/getState',
        });
        return state.session?.tabs.some((t) => t.url?.includes('tab=b')) ?? false;
      })
      .toBe(true);
    await pageB.waitForTimeout(500);
    await pageB.goto('/?tab=b');
    await expect(pageB.getByRole('heading', { level: 1 })).toContainText('Demo');

    // Open the screenshot markup in tab A.
    await pageA.bringToFront();
    expect(await dispatch<{ annotating: boolean }>(background, { kind: 'annotation/toggle' })).toMatchObject({
      annotating: true,
    });

    if (pause) await dispatch(background, { kind: 'session/pause' });
    await pageB.goBack({ waitUntil: 'commit' });
    await expect(pageB.locator('#apply')).toBeVisible();
    expect(await restoredCount(pageB)).toBe(1);
    await pageB.waitForTimeout(500);
    if (pause) {
      await dispatch(background, { kind: 'session/resume' });
      await pageB.waitForTimeout(500);
    }
    await applyPromo(pageB);

    await dispatch(background, { kind: 'session/stop' });
    const { events } = await dispatch<{ events: Array<Ev & { tabId?: number }> }>(background, {
      kind: 'events/get',
      sessionId: started.session!.id,
    });
    const fromB = events.filter((e) => e.tabId !== tabA);
    expect(fromB.filter((e) => e.type === 'click').map((e) => e.payload?.descriptor?.id)).toEqual(['apply']);
    expect(fromB.filter((e) => e.type === 'input').map((e) => e.payload?.value)).toEqual(['SAVE20']);
  });
}

test('comment mode in one recording does not stick to an unrecorded restored page', async ({
  context,
  background,
}) => {
  await trackRestores(context);
  // Tab B is not recorded yet; its checkout page is cached.
  const pageB = await context.newPage();
  await pageB.goto('/checkout.html?tab=b');
  await pageB.goto('/?tab=b');

  // Tab A records with comment mode on while tab B goes Back.
  const pageA = await context.newPage();
  await pageA.goto('/?tab=a');
  const tabA = await tabIdForUrl(background, 'http://localhost:5319/?tab=a');
  const first = await dispatch<StartRes>(background, { kind: 'session/start', tabId: tabA });
  expect(first.ok).toBe(true);
  await pageA.waitForTimeout(500);
  await dispatch(background, { kind: 'point-annotation/toggle', on: true });
  await pageB.goBack({ waitUntil: 'commit' });
  await expect(pageB.locator('#apply')).toBeVisible();
  expect(await restoredCount(pageB)).toBe(1);
  await pageB.waitForTimeout(500);
  await dispatch(background, { kind: 'session/stop' });

  // A later recording of tab B captures what the user does there.
  const tabB = await tabIdForUrl(background, 'http://localhost:5319/checkout.html?tab=b');
  const second = await dispatch<StartRes>(background, { kind: 'session/start', tabId: tabB });
  expect(second.ok).toBe(true);
  await pageB.waitForTimeout(800);
  await applyPromo(pageB);

  await dispatch(background, { kind: 'session/stop' });
  const { events } = await dispatch<{ events: Ev[] }>(background, {
    kind: 'events/get',
    sessionId: second.session!.id,
  });
  expect(events.filter((e) => e.type === 'click').map((e) => e.payload?.descriptor?.id)).toEqual([
    'apply',
  ]);
  expect(events.filter((e) => e.type === 'input').map((e) => e.payload?.value)).toEqual(['SAVE20']);
});

/**
 * Screenshot markup belongs to the page that opened it. Going Back in that same
 * tab ends the markup, and the restored page records, whether or not the
 * recording was paused and resumed meanwhile.
 */
for (const pause of [false, true]) {
  test(`going Back from open markup records on the restored page${pause ? ' after pause and resume' : ''}`, async ({
    context,
    background,
  }) => {
    const page = await context.newPage();
    await trackRestores(page);
    await page.goto('/checkout.html');
    await page.goto('/');

    const tabId = await tabIdForUrl(background, 'http://localhost:5319');
    const started = await dispatch<StartRes>(background, { kind: 'session/start', tabId });
    expect(started.ok).toBe(true);
    await page.waitForTimeout(500);
    expect(await dispatch<{ annotating: boolean }>(background, { kind: 'annotation/toggle' })).toMatchObject({
      annotating: true,
    });

    if (pause) await dispatch(background, { kind: 'session/pause' });
    await page.goBack({ waitUntil: 'commit' });
    await expect(page.locator('#apply')).toBeVisible();
    expect(await restoredCount(page)).toBe(1);
    await page.waitForTimeout(500);
    if (pause) {
      await dispatch(background, { kind: 'session/resume' });
      await page.waitForTimeout(500);
    }
    const state = await dispatch<{ annotating?: boolean }>(background, { kind: 'session/getState' });
    expect(state.annotating ?? false).toBe(false);
    await applyPromo(page);

    await dispatch(background, { kind: 'session/stop' });
    const { events } = await dispatch<{ events: Ev[] }>(background, {
      kind: 'events/get',
      sessionId: started.session!.id,
    });
    expect(events.filter((e) => e.type === 'click').map((e) => e.payload?.descriptor?.id)).toEqual(['apply']);
    expect(events.filter((e) => e.type === 'input').map((e) => e.payload?.value)).toEqual(['SAVE20']);
  });
}

test('going Back while markup is still opening records on the restored page', async ({ context, background }) => {
  const page = await context.newPage();
  await trackRestores(page);
  await page.goto('/checkout.html');
  await page.goto('/');

  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<StartRes>(background, { kind: 'session/start', tabId });
  expect(started.ok).toBe(true);
  await page.waitForTimeout(500);

  // Hold the message that opens the markup until the tab has gone Back, as a
  // slow screenshot does.
  await background.evaluate(() => {
    const send = chrome.tabs.sendMessage as (...args: unknown[]) => Promise<unknown>;
    const released = new Promise<void>((resolve) => {
      (globalThis as unknown as { __releaseMarkup: () => void }).__releaseMarkup = resolve;
    });
    chrome.tabs.sendMessage = (async (...args: unknown[]) => {
      if ((args[1] as { kind?: string }).kind === 'content/annotate') {
        (globalThis as unknown as { __markupHeld: boolean }).__markupHeld = true;
        await released;
      }
      return send(...args);
    }) as typeof chrome.tabs.sendMessage;
  });
  const opening = dispatch(background, { kind: 'annotation/toggle' });
  await expect.poll(() => background.evaluate(() => '__markupHeld' in globalThis)).toBe(true);

  await page.goBack({ waitUntil: 'commit' });
  await expect(page.locator('#apply')).toBeVisible();
  expect(await restoredCount(page)).toBe(1);
  await page.waitForTimeout(500);
  await background.evaluate(() => (globalThis as unknown as { __releaseMarkup: () => void }).__releaseMarkup());
  await opening;
  const state = await dispatch<{ annotating?: boolean }>(background, { kind: 'session/getState' });
  expect(state.annotating ?? false).toBe(false);
  await applyPromo(page);

  await dispatch(background, { kind: 'session/stop' });
  const { events } = await dispatch<{ events: Ev[] }>(background, {
    kind: 'events/get',
    sessionId: started.session!.id,
  });
  expect(events.filter((e) => e.type === 'click').map((e) => e.payload?.descriptor?.id)).toEqual(['apply']);
  expect(events.filter((e) => e.type === 'input').map((e) => e.payload?.value)).toEqual(['SAVE20']);
});
