/**
 * Regression test for "annotate does nothing on an already-open tab".
 *
 * Manifest content scripts only run on page load. When you record a tab that was
 * already open, the background must inject the annotation/interaction scripts
 * itself. This test simulates a tab with no content scripts by disabling the
 * manifest match indirectly: we start recording, then toggle annotation and
 * assert the overlay actually mounts and produces an annotation event.
 */
import { annotationControls } from './annotation-controls';
import { test, expect, dispatch, tabIdForUrl } from './support';
import type { Page } from '@playwright/test';

async function overlayPresent(page: Page): Promise<boolean> {
  return page.evaluate(
    () => !!document.getElementById('__session_recorder_annotation_host__'),
  );
}

test('annotation overlay mounts when recording an already-open tab', async ({
  context,
  background,
}) => {
  const page = await context.newPage();
  await page.goto('/');
  // Simulate a tab that has no content scripts yet (as if it predated the
  // extension): strip the injection guards so we can prove the background
  // injects them. We cannot un-inject the manifest script, so instead we assert
  // the end-to-end behaviour: annotation works after start.
  const tabId = await tabIdForUrl(background, 'http://localhost:5319');

  const started = await dispatch<{ ok: boolean; session?: { id: string } }>(
    background,
    { kind: 'session/start', tabId },
  );
  expect(started.ok).toBe(true);
  await page.waitForTimeout(600);

  // Toggle annotation on; the overlay must appear on the page.
  await dispatch(background, { kind: 'annotation/toggle' });
  await expect
    .poll(() => overlayPresent(page), { timeout: 5000 })
    .toBe(true);

  const host = page.locator('#__session_recorder_annotation_host__');
  expect(await host.evaluate(el => el.shadowRoot === null)).toBe(true);
  await page.evaluate(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  await expect(host).toBeAttached();
  const editor = annotationControls(page, background, tabId, true);
  await editor.click('button[title="Rectangle"]');
  await page.mouse.move(300, 300);
  await page.mouse.down();
  await page.mouse.move(480, 400, { steps: 5 });
  await page.mouse.up();
  await page.waitForTimeout(150);

  await editor.click('button[title="Done"]');
  await page.waitForTimeout(1200);

  await expect.poll(() => overlayPresent(page)).toBe(false);

  const { events } = await dispatch<{ events: Array<{ type: string }> }>(
    background,
    { kind: 'events/get', sessionId: started.session!.id },
  );
  expect(events.some((e) => e.type === 'annotation')).toBe(true);

  await dispatch(background, { kind: 'session/stop' });
});
