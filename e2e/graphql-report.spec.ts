/**
 * The report viewer keeps GraphQL operations apart and shows the one that
 * failed with HTTP 200. Playwright holds the tab's CDP session, so the
 * extension cannot capture network traffic here; the test records a real
 * session, then stores the requests a GraphQL checkout page sends in the
 * extension's own database, as the capture funnel would.
 */
import { test, expect, extUrl, dispatch, tabIdForUrl } from './support';

const GRAPHQL = 'http://localhost:5319/graphql';

function operation(sessionId: string, n: number, name: string, response: unknown) {
  return {
    id: `gql-${n}`,
    sessionId,
    t: 1000 + n * 500,
    type: 'net-request',
    importance: 45,
    payload: {
      requestId: `gql-req-${n}`,
      method: 'POST',
      url: GRAPHQL,
      resourceType: 'Fetch',
      status: 200,
      statusText: 'OK',
      requestHeaders: [{ name: 'content-type', value: 'application/json' }],
      responseHeaders: [{ name: 'content-type', value: 'application/json' }],
      mime: 'application/json',
      requestBody: {
        present: true,
        mime: 'application/json',
        text: JSON.stringify({
          operationName: name,
          query: `query ${name} { result { id } }`,
        }),
      },
      responseBody: {
        present: true,
        mime: 'application/json',
        text: JSON.stringify(response),
      } as { present: boolean; truncated?: boolean; mime: string; text: string },
    },
  };
}

/** An operation whose response capture cut before any `errors` could be seen. */
function cutOperation(sessionId: string, n: number, name: string) {
  const event = operation(sessionId, n, name, null);
  event.payload.responseBody = {
    present: true,
    truncated: true,
    mime: 'application/json',
    text: '{"data":{"result":{"items":[{"id":1',
  };
  return event;
}

test('report keeps GraphQL operations apart and flags a GraphQL error', async ({
  context,
  background,
  extensionId,
}) => {
  const page = await context.newPage();
  await page.goto('/');
  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<{ ok: boolean; session: { id: string } }>(background, {
    kind: 'session/start',
    tabId,
  });
  expect(started.ok).toBe(true);
  const sessionId = started.session.id;
  await page.waitForTimeout(500);
  await dispatch(background, { kind: 'session/stop' });

  const events = [
    operation(sessionId, 1, 'GetCart', { data: { result: { id: 1 } } }),
    operation(sessionId, 2, 'GetUser', { data: { result: { id: 2 } } }),
    operation(sessionId, 3, 'ApplyCoupon', {
      data: { applyCoupon: null },
      errors: [{ message: 'Coupon expired', path: ['applyCoupon'] }],
    }),
    operation(sessionId, 4, 'GetRecommendations', { data: { result: { id: 3 } } }),
    cutOperation(sessionId, 5, 'GetCatalog'),
  ];
  const report = await context.newPage();
  await report.goto(extUrl(extensionId, 'report.html'));
  await report.evaluate(
    (rows) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open('session-recorder', 1);
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction('events', 'readwrite');
          for (const row of rows) tx.objectStore('events').put(row);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        };
      }),
    events,
  );

  // Full (viewer), Compact and Minimal all fold repeated endpoints.
  for (const level of ['L0', 'L2', 'L3']) {
    await report.goto(
      extUrl(extensionId, `report.html?session=${sessionId}&level=${level}`),
    );
    const group = report.locator('.r-netgroup');
    await expect(group.getByText('1 failed')).toBeVisible();
    await group.locator('summary').click();
    for (const name of ['GetCart', 'GetUser', 'ApplyCoupon', 'GetRecommendations', 'GetCatalog']) {
      await expect(
        group.getByText(`POST /graphql (${name})`, { exact: true }),
      ).toBeVisible();
    }
    await expect(group.getByText('similar', { exact: false })).toHaveCount(0);
    const failing = group.locator('.r-net.r-err');
    await expect(failing).toHaveCount(1);
    await expect(failing.getByText('1 GraphQL error')).toBeVisible();
    await expect(failing.getByText(/Coupon expired/)).toBeVisible();
    // A response cut at capture says errors may be missing, but is not a failure.
    const cut = group.getByText('response cut at capture, GraphQL errors may be missing');
    await expect(cut).toHaveCount(1);
    await expect(cut).toBeVisible();
  }
});
