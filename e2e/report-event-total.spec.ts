import { SessionBuilder } from '../lib/fixtures/session-builder';
import { test, expect, extUrl, seedReport } from './support';

test('reports stored events when the counts snapshot overstates them', async ({
  context, extensionId,
}) => {
  const recording = new SessionBuilder({ id: 'stale-over' })
    .marker('Checkpoint')
    .note('Follow-up')
    .build();
  expect(recording.events).toHaveLength(2);
  // A failed batched write or a service-worker restart can leave counts ahead
  // of the events actually persisted in IndexedDB.
  recording.session.counts = { marker: 7, 'net-request': 3 };

  const page = await context.newPage();
  await seedReport(page, extensionId, [recording]);
  await page.goto(extUrl(extensionId, 'report.html?session=stale-over'));

  await expect(page.locator('#bar-meta')).toHaveText(/· 2 events$/);
});

test('reports stored events when the counts snapshot understates them', async ({
  context, extensionId,
}) => {
  const recording = new SessionBuilder({ id: 'stale-under' })
    .marker('Checkpoint')
    .note('Follow-up')
    .build();
  recording.session.counts = { marker: 1 };

  const page = await context.newPage();
  await seedReport(page, extensionId, [recording]);
  await page.goto(extUrl(extensionId, 'report.html?session=stale-under'));

  await expect(page.locator('#bar-meta')).toHaveText(/· 2 events$/);
});

test('reports zero stored events when the counts snapshot is nonzero', async ({
  context, extensionId,
}) => {
  const recording = new SessionBuilder({ id: 'stale-empty' }).build();
  expect(recording.events).toHaveLength(0);
  recording.session.counts = { marker: 5 };

  const page = await context.newPage();
  await seedReport(page, extensionId, [recording]);
  await page.goto(extUrl(extensionId, 'report.html?session=stale-empty'));

  await expect(page.locator('#bar-meta')).toHaveText(/· 0 events$/);
});

test('reports the stored total when counts agree with the events', async ({
  context, extensionId,
}) => {
  const recording = new SessionBuilder({ id: 'consistent' })
    .marker('Checkpoint')
    .note('Follow-up')
    .build();
  expect(recording.session.counts).toEqual({ marker: 1, note: 1 });

  const page = await context.newPage();
  await seedReport(page, extensionId, [recording]);
  await page.goto(extUrl(extensionId, 'report.html?session=consistent'));

  await expect(page.locator('#bar-meta')).toHaveText(/· 2 events$/);
});
