import { test, expect, extUrl } from './support';

test('new installs choose setup, skip, and resume from Settings', async ({
  context, extensionId, background,
}) => {
  const panel = await context.newPage();
  await panel.goto(extUrl(extensionId, 'sidepanel.html'));
  const welcome = panel.getByRole('heading', { name: 'Welcome to Proofline' });
  const record = panel.getByRole('button', { name: 'Start recording' });
  await expect(welcome).toBeVisible();
  await expect(record).toHaveCount(0);
  await expect(panel.getByText('No recordings yet.')).toHaveCount(0);
  await expect(panel.getByRole('link', { name: 'Connect to Proofline' })).toHaveCount(0);
  for (const colorScheme of ['light', 'dark'] as const) {
    await panel.emulateMedia({ colorScheme });
    await panel.setViewportSize({ width: colorScheme === 'light' ? 320 : 390, height: 640 });
    await expect(panel.getByText('Skip setup for now')).toBeInViewport();
    await panel.screenshot({ path: 'test-results/welcome-' + colorScheme + '.png' });
    await panel.getByRole('button', { name: /Continue in standalone/ }).click();
    await expect(panel.getByRole('status')).toHaveText('0 of 4 completed');
    await expect(panel.getByRole('link', { name: 'Open GitHub settings' })).toBeVisible();
    expect(await panel.locator('main').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await panel.screenshot({ path: 'test-results/standalone-' + colorScheme + '.png' });
    await panel.getByText('Back to welcome').click();
    await expect(welcome).toBeVisible();
  }
  await panel.getByText('Skip setup for now').click();
  await expect(record).toBeVisible();
  await panel.reload();
  await expect(record).toBeVisible();
  const opened = context.waitForEvent('page');
  await panel.getByRole('button', { name: 'Settings' }).click();
  const options = await opened;
  await options.getByRole('button', { name: 'Resume setup' }).click();
  await expect(welcome).toBeVisible();
  await panel.getByRole('button', { name: /Continue in standalone/ }).click();
  await panel.reload();
  await expect(panel.getByText('Set up standalone mode')).toBeVisible();
  const github = context.waitForEvent('page');
  await panel.getByText('Open GitHub settings').click();
  await expect(await github).toHaveURL(extUrl(extensionId, 'options.html#github'));
  await panel.getByText('Skip setup for now').click();
  await expect(record).toBeVisible();
  await options.getByRole('button', { name: 'Resume setup' }).click();
  await expect(panel.getByText('Set up standalone mode')).toBeVisible();
  const repositories = [{ id: '1', repository: 'org/product', token: 'fixture' }];
  await background.evaluate(repositories => chrome.storage.local.set({ sharingSettings: { repositories } }), repositories);
  await expect(panel.getByRole('status')).toHaveText('2 of 4 completed');
  await expect(panel.getByText('Open publishing settings')).toHaveAttribute('href', /#publishing$/);
  await background.evaluate(repositories => chrome.storage.local.set({
    sharingSettings: {
      repositories,
      cloudflare: {
        apiToken: 'fixture', accountId: 'a'.repeat(32), projectName: 'reports',
        accessAppId: '10000000-0000-4000-8000-000000000001', teamDomain: 'org.cloudflareaccess.com',
      },
    },
  }), repositories);
  await expect(record).toBeVisible();
  await panel.reload();
  await expect(record).toBeVisible();
});

test('existing installations without a setup preference keep their dashboard', async ({
  context, extensionId, background,
}) => {
  // Let the fresh profile finish its install write before simulating an existing install.
  await expect.poll(() => background.evaluate(async () =>
    (await chrome.storage.local.get('onboarding')).onboarding?.screen,
  )).toBe('new');
  await background.evaluate(() => chrome.storage.local.remove('onboarding'));
  const panel = await context.newPage();
  await panel.goto(extUrl(extensionId, 'sidepanel.html'));
  await expect(panel.getByRole('button', { name: 'Start recording' })).toBeVisible();
  await expect(panel.getByText('Welcome to Proofline')).toHaveCount(0);
});
