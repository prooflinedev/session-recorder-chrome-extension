import { SessionBuilder } from '../lib/fixtures/session-builder';
import { test, expect, extUrl, seedReport } from './support';

test('reports the stored event total, not the optimistic counts snapshot', async ({
  context, extensionId,
}) => {
  const recording = new SessionBuilder({ id: 'stale-counts' })
    .marker('Checkpoint')
    .note('Follow-up')
    .build();
  expect(recording.events).toHaveLength(2);
  // A failed batched write or a service-worker restart can leave counts ahead
  // of the events actually persisted in IndexedDB.
  recording.session.counts = { marker: 7, 'net-request': 3 };

  const page = await context.newPage();
  await seedReport(page, extensionId, [recording]);
  await page.goto(extUrl(extensionId, 'report.html?session=stale-counts'));

  const meta = page.locator('#bar-meta');
  await expect(meta).toContainText('2 events');
  await expect(meta).not.toContainText('10 events');
});
