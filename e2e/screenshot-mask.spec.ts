/**
 * Screenshot masking: secrets and personal details typed into the page must be
 * unreadable in stored screenshots. A live comment stores a screenshot of the tab even when the
 * debugger cannot attach under Playwright, so it exercises the real capture,
 * the content-script region report and the background masking end to end.
 */
import { test, expect, dispatch, tabIdForUrl } from './support';

type Box = { x: number; y: number; w: number; h: number };

const SECRET = 'sk-live-4242424242424242';

test('blurs secret and personal fields and data-sr-redact regions in screenshots', async ({
  context,
  background,
}) => {
  const page = await context.newPage();
  await page.goto('/');
  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<{ ok: boolean; session: { id: string } }>(background, {
    kind: 'session/start',
    tabId,
  });
  expect(started.ok).toBe(true);
  await page.waitForTimeout(800);

  // A token field (secret by name), username and email fields (personal), an
  // opted-out region, and the same text without the opt-out as a control.
  await page.fill('#f-user', 'ada lovelace');
  await page.fill('#f-email', 'ada@example.com');
  await page.fill('#f-token', SECRET);
  await page.evaluate(() => {
    const panel = (id: string, left: number, redact: boolean) => {
      const el = document.createElement('div');
      if (redact) el.dataset.srRedact = '';
      el.id = id;
      el.textContent = 'Account 4111 1111 1111 1111';
      el.style.cssText = `position:fixed;left:${left}px;bottom:20px;width:320px;height:60px;background:#fff;color:#000;font:24px sans-serif;z-index:9`;
      document.body.append(el);
    };
    panel('account-panel', 20, true);
    panel('control-panel', 380, false);
    (document.activeElement as HTMLElement | null)?.blur();
  });
  await page.locator('#f-token').scrollIntoViewIfNeeded();

  const boxes = await page.evaluate(() => {
    const box = (sel: string) => {
      const r = document.querySelector(sel)!.getBoundingClientRect();
      return { x: r.left, y: r.top, w: r.width, h: r.height };
    };
    return {
      token: box('#f-token'),
      user: box('#f-user'),
      email: box('#f-email'),
      region: box('#account-panel'),
      control: box('#control-panel'),
      viewport: { w: innerWidth, h: innerHeight },
    };
  });

  // Save a live comment; the tab must be frontmost for the visible-tab capture.
  await page.bringToFront();
  const toggled = await dispatch<{ ok: boolean }>(background, {
    kind: 'point-annotation/toggle',
    on: true,
  });
  expect(toggled.ok).toBe(true);
  const saved = await dispatch<{ ok: boolean; error?: string }>(
    background,
    {
      kind: 'point-annotation/save',
      rect: boxes.control,
      text: 'The token field rejects valid keys.',
      viewport: boxes.viewport,
    },
    tabId,
  );
  expect(saved).toEqual({ ok: true });
  await dispatch(background, { kind: 'point-annotation/toggle', on: false });
  await dispatch(background, { kind: 'session/stop' });

  const { events } = await dispatch<{ events: Array<{ type: string; payload: any }> }>(
    background,
    { kind: 'events/get', sessionId: started.session.id },
  );
  const assetId = events.find((e) => e.type === 'annotation')?.payload.screenshotAssetId;
  expect(assetId).toBeTruthy();

  // Read the stored image and measure each box: how many sharp edges it has
  // (text has hundreds, a blur has next to none) and its mean brightness.
  const stats = await background.evaluate(
    async ({ assetId, boxes }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open('session-recorder');
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const asset = await new Promise<{ blob: Blob }>((resolve, reject) => {
        const req = db.transaction('assets').objectStore('assets').get(assetId);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      db.close();
      const bitmap = await createImageBitmap(asset.blob);
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const ctx = canvas.getContext('2d')!;
      ctx.drawImage(bitmap, 0, 0);
      const sx = bitmap.width / boxes.viewport.w;
      const sy = bitmap.height / boxes.viewport.h;
      // Inset a few pixels so JPEG ringing at the edges doesn't count.
      const measure = (b: Box) => {
        const x = Math.round((b.x + 4) * sx);
        const y = Math.round((b.y + 4) * sy);
        const w = Math.max(2, Math.round((b.w - 8) * sx));
        const h = Math.max(1, Math.round((b.h - 8) * sy));
        const { data } = ctx.getImageData(x, y, w, h);
        const lum = (i: number) =>
          0.299 * data[i]! + 0.587 * data[i + 1]! + 0.114 * data[i + 2]!;
        let edges = 0;
        let sum = 0;
        for (let row = 0; row < h; row++) {
          for (let col = 0; col < w; col++) {
            const i = (row * w + col) * 4;
            sum += lum(i);
            if (col > 0 && Math.abs(lum(i) - lum(i - 4)) > 48) edges++;
          }
        }
        return { edges, mean: sum / (w * h) };
      };
      return {
        token: measure(boxes.token),
        user: measure(boxes.user),
        email: measure(boxes.email),
        region: measure(boxes.region),
        control: measure(boxes.control),
      };
    },
    { assetId, boxes },
  );

  // The control text is sharp, so the measure can see text.
  expect(stats.control.edges).toBeGreaterThan(100);
  // Masked areas have no sharp edges left: the text is unreadable.
  for (const key of ['token', 'user', 'email', 'region'] as const) {
    expect(stats[key].edges, key).toBeLessThan(5);
  }
  // A blur, not a black box: the white panel stays light.
  expect(stats.region.mean).toBeGreaterThan(120);

  // The typed secret and personal details never reach any event either.
  const log = JSON.stringify(events);
  expect(log).not.toContain(SECRET);
  expect(log).not.toContain('ada lovelace');
  expect(log).not.toContain('ada@example.com');
});
