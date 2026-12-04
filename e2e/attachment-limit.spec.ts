/**
 * An attachment over the recording's file limit is explained instead of
 * failing silently, and a file within the limit still attaches.
 */
import { test, expect, dispatch, extUrl, tabIdForUrl } from './support';

type EventsRes = { events: Array<{ type: string; payload: any }> };

test('explains an attachment over the file limit and attaches a small one', async ({
  background,
  context,
  extensionId,
}) => {
  const demo = await context.newPage();
  await demo.goto('/');
  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const panel = await context.newPage();
  await panel.goto(extUrl(extensionId, 'sidepanel.html'));
  const { session } = await dispatch<{ session: { id: string } }>(background, {
    kind: 'session/start',
    tabId,
  });

  const input = panel.locator('input[type="file"]');
  await input.setInputFiles({
    name: 'screen-recording.mov',
    mimeType: 'video/quicktime',
    buffer: Buffer.alloc(26 * 1024 * 1024),
  });
  await expect(panel.getByRole('alert')).toContainText(
    'screen-recording.mov is 26.0 MB. Files up to 25.0 MB can be attached',
  );

  await panel.getByRole('button', { name: 'Dismiss' }).click();
  await input.setInputFiles({ name: 'steps.txt', mimeType: 'text/plain', buffer: Buffer.from('1. Open cart') });
  await expect
    .poll(async () => {
      const { events } = await dispatch<EventsRes>(background, { kind: 'events/get', sessionId: session.id });
      return events.filter((e) => e.type === 'file-attached').map((e) => e.payload.fileName);
    })
    .toEqual(['steps.txt']);
  await expect(panel.getByRole('alert')).toHaveCount(0);

  await dispatch(background, { kind: 'session/stop' });
});
