/**
 * After Stop, the share page asks what should have happened and can copy a
 * packet for a coding agent. The sentence is stored on the session, so the
 * full report shows the same answer.
 */
import { test, expect, extUrl, dispatch, tabIdForUrl } from './support';

type StartRes = { ok: boolean; session?: { id: string }; error?: string };

test('saves the expected outcome and copies an agent packet', async ({
  context,
  background,
  extensionId,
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
  await page.waitForTimeout(800);
  await page.click('#btn-get');
  await page.waitForTimeout(400);

  const sharePromise = context.waitForEvent('page', {
    predicate: (opened) => opened.url().includes('share.html'),
  });
  await dispatch(background, { kind: 'session/stop' });
  const share = await sharePromise;
  await share.waitForLoadState('domcontentloaded');

  const sentence = 'The discount should appear on the total.';
  const field = share.getByLabel('What should have happened?');
  await expect(field).toBeVisible();
  await field.fill(sentence);
  await field.blur();
  await expect(share.locator('.expected__status')).toHaveText('Saved');

  await share.reload();
  await expect(share.getByLabel('What should have happened?')).toHaveValue(sentence);

  await share.evaluate(() => {
    const write = navigator.clipboard.writeText.bind(navigator.clipboard);
    (window as unknown as { __copied: string }).__copied = '';
    navigator.clipboard.writeText = async (text: string) => {
      (window as unknown as { __copied: string }).__copied = text;
      return write(text);
    };
  });
  await share.getByRole('button', { name: 'Copy for the agent' }).click();
  await expect(share.getByRole('button', { name: 'Copied' })).toBeVisible();
  const copied = await share.evaluate(
    () => (window as unknown as { __copied: string }).__copied,
  );
  expect(copied).toContain(sentence);
  expect(copied).toContain('Steps to reproduce:');
  expect(copied).toContain(
    'Screenshots and the full timeline are in the session report.',
  );

  const report = await context.newPage();
  await report.goto(extUrl(extensionId, `report.html?session=${sessionId}`));
  await expect(report.locator('#expected')).toHaveValue(sentence);
});
