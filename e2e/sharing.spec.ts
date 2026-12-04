import {
  test,
  expect,
  extUrl,
  dispatch,
  tabIdForUrl,
  fromExtension,
  fulfillWebsiteRequest,
} from './support';

test('keeps provider credentials separate and restores each provider configuration', async ({
  context,
  background,
  extensionId,
}) => {
  const page = await context.newPage();
  await page.goto(extUrl(extensionId, 'options.html#summaries'));
  await page.getByLabel('Summary provider').selectOption('openai');
  await expect(page.getByLabel('Summary model', { exact: true })).toHaveValue('gpt-6.1-sol');
  await expect(page.getByRole('link', { name: 'Set up AI summaries' })).toHaveAttribute(
    'href', 'https://proofline.sh/help/session-recorder-ai-summaries/',
  );
  await page.getByLabel('Summary API key', { exact: true }).fill('test-openai-key');
  await page.getByLabel('Summary model', { exact: true }).fill('test-model');
  await page.getByLabel('Summary provider').selectOption('compatible');
  await page.getByLabel('API base URL').fill('http://localhost:11434/v1');
  await page.getByLabel('Summary model', { exact: true }).fill('local-model');
  await page
    .getByRole('button', { name: 'Save summary settings', exact: true })
    .click();
  await expect(
    page.getByText('Sharing settings saved.', { exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('API base URL')).toHaveValue(
    'http://localhost:11434/v1',
  );
  await page.getByLabel('Summary provider').selectOption('openai');
  await expect(page.getByLabel('Summary API key', { exact: true })).toHaveValue(
    'test-openai-key',
  );
  await expect(page.getByLabel('Summary model', { exact: true })).toHaveValue('test-model');
  const stored = await background.evaluate(async () =>
    chrome.storage.local.get(['sharingSettings', 'defaultSettings']),
  );
  expect(JSON.stringify(stored.defaultSettings ?? {})).not.toContain('test-openai-key');
  await page.getByRole('link', { name: 'Publishing', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Set up protected publishing' })).toHaveAttribute(
    'href', 'https://proofline.sh/help/session-recorder-cloudflare/',
  );
  await expect(page.locator('.sharing-setup')).toHaveCount(0);
  const tokenLink = new URL(
    (await page
      .getByRole('link', { name: 'Create a preconfigured API token' })
      .getAttribute('href')) as string,
  );
  expect(tokenLink.searchParams.get('permissionGroupKeys')).toContain('page');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({
    path: '/tmp/session-recorder-settings-desktop.png',
    fullPage: true,
    animations: 'disabled',
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(async () => {
    const active = await page.getByRole('link', { name: 'Publishing', exact: true }).boundingBox();
    return !!active && active.x >= 0 && active.x + active.width <= 390;
  }).toBe(true);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
  ).toBe(true);
  await page.screenshot({
    path: '/tmp/session-recorder-settings-mobile.png',
    fullPage: true,
    animations: 'disabled',
  });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  await page.screenshot({ path: '/tmp/session-recorder-settings-mobile-dark.png', fullPage: true, animations: 'disabled' });
});

test('files an issue in one click with an automatic summary and protected report', async ({
  context,
  background,
  extensionId,
}) => {
  const page = await context.newPage();
  await page.goto('/');
  const started = await dispatch<{ ok: boolean; session: { id: string } }>(background, {
    kind: 'session/start',
    tabId: await tabIdForUrl(background, 'http://localhost:5319'),
  });
  expect(started.ok).toBe(true);
  await page.route('**/api/orders', route => route.fulfill({ json: { orderId: null } }));
  await page.evaluate(async () => { await (await fetch('/api/orders')).json(); });

  await dispatch(background, {
    kind: 'marker/add',
    name: 'Checkout unexpectedly returns an error',
  });
  await dispatch(background, { kind: 'session/stop' });
  const sessionId = started.session.id;
  const accountId = 'a'.repeat(32);
  const appId = '12345678-1234-1234-1234-123456789abc';
  const reportUrl = 'https://abc.reports.pages.dev';
  await background.evaluate(
    async ({ accountId, appId }) => {
      await chrome.storage.local.set({
        sharingSettings: {
          cloudflare: {
            apiToken: 'cloudflare-private-key',
            accountId,
            projectName: 'reports',
            accessAppId: appId,
            teamDomain: 'team.cloudflareaccess.com',
          },
          repository: 'owner/repository',
          githubToken: 'github-private-key',
          provider: 'openai',
          models: {
            openai: {
              apiKey: 'model-private-key',
              model: 'test-model',
              baseUrl: 'https://api.openai.com/v1',
            },
          },
        },
      });
    },
    { accountId, appId },
  );
  let deployments = 0;
  const uploaded: string[] = [];
  await context.route('https://api.cloudflare.com/client/v4/**', async (route) => {
    const url = route.request().url();
    let result: unknown;
    if (url.endsWith('/pages/projects/reports'))
      result = {
        name: 'reports',
        subdomain: 'reports.pages.dev',
        production_branch: 'main',
        deployment_configs: { preview: { fail_open: false } },
      };
    else if (url.endsWith(`/access/apps/${appId}`))
      result = {
        type: 'self_hosted',
        domain: '*.reports.pages.dev',
        aud: 'b'.repeat(64),
      };
    else if (url.includes('/policies?')) result = [{ decision: 'allow' }];
    else if (url.endsWith('/upload-token')) result = { jwt: 'upload-jwt' };
    else if (url.endsWith('/pages/assets/upload')) {
      const payload = route.request().postDataJSON() as { value: string }[];
      uploaded.push(
        ...payload.map((file) => Buffer.from(file.value, 'base64').toString('utf8')),
      );
      result = null;
    } else if (url.endsWith('/pages/assets/upsert-hashes')) result = null;
    else if (url.endsWith('/deployments')) {
      deployments++;
      const body = route.request().postData()!;
      expect(body).toContain('crypto.subtle.verify');
      expect(body).not.toContain('cloudflare-private-key');
      result = {
        id: 'deployment-1',
        url: reportUrl,
        environment: 'preview',
        latest_stage: { name: 'deploy', status: 'success' },
      };
    } else throw new Error(`Unexpected Cloudflare request: ${url}`);
    await route.fulfill({ json: { success: true, result } });
  });
  await context.route(
    'https://team.cloudflareaccess.com/cdn-cgi/access/certs',
    (route) => route.fulfill({ json: { keys: [] } }),
  );
  await context.route('https://api.openai.com/v1/chat/completions', async (route) => {
    expect(route.request().headers().authorization).toBe('Bearer model-private-key');
    expect(route.request().postData()).toContain('Checkout unexpectedly');
    await route.fulfill({
      json: {
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                title: 'Checkout shows an error',
                body: '## Summary\nCheckout fails.\n\n## Evidence\nThe user marked the checkout failure.',
              }),
            },
          },
        ],
      },
    });
  });
  await context.route('https://github.com/**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      // Like GitHub's own page, the issue fixture calls the GitHub API without the token.
      body: '<h1>GitHub issue composer test</h1><script>fetch("https://api.github.com/user")</script>',
    }),
  );
  let releaseVerification!: () => void;
  const verificationGate = new Promise<void>((resolve) => {
    releaseVerification = resolve;
  });
  let rejectFirstVerification = true;
  let issues = 0;
  let summaries = 0;
  page.on('request', (request) => {
    if (request.url().includes('/chat/completions')) summaries++;
  });
  await context.route('https://api.github.com/**', async (route) => {
    if (!fromExtension(route.request())) {
      // The opened issue page is GitHub's own; it must never see the stored token.
      await fulfillWebsiteRequest(route, ['github-private-key']);
      return;
    }
    expect(route.request().headers().authorization).toBe('Bearer github-private-key');
    if (route.request().method() === 'POST') {
      issues++;
      const payload = route.request().postDataJSON();
      expect(payload.title).toBe('Checkout shows an error');
      expect(payload.body).toContain('Checkout fails.');
      expect(payload.body).toContain('/orderId:');
      expect(payload.body).toContain('checkout-api.json');
      expect(payload.body).toContain(reportUrl);
      expect(payload.body).toContain('session-recorder:');
      await route.fulfill({
        status: 201,
        json: { number: 42, html_url: 'https://github.com/owner/repository/issues/42' },
      });
    } else if (rejectFirstVerification) {
      rejectFirstVerification = false;
      await verificationGate;
      await route.fulfill({
        status: 403,
        json: { message: 'Resource not accessible by personal access token' },
      });
    } else await route.fulfill({ json: { has_issues: true } });
  });
  await page.goto(extUrl(extensionId, `share.html?session=${sessionId}&level=L2`));
  await expect(page.getByRole('checkbox')).toHaveCount(0);
  await page.getByText('Check an API response against a contract').click();
  const requestSelector = page.getByLabel('Recorded request');
  const option = requestSelector.locator('option').filter({ hasText: '/api/orders' });
  await expect(option).toHaveCount(1);
  await requestSelector.selectOption(await option.getAttribute('value') as string);
  const schema = { type: 'object', properties: { orderId: { type: 'string' } } };
  const contract = {
    openapi: '3.1.0', info: { title: 'Checkout', version: '1' },
    servers: [{ url: 'http://localhost:5319/api' }],
    paths: { '/orders': { get: { responses: { 200: {
      description: 'OK', content: { 'application/json': { schema } },
    } } } } },
  };
  await page.getByLabel('Contract file').setInputFiles({
    name: 'too-large.json', mimeType: 'application/json', buffer: Buffer.alloc(5 * 1024 * 1024 + 1),
  });
  await page.getByRole('button', { name: 'Check response' }).click();
  await expect(page.getByRole('status')).toContainText('5 MiB or smaller');
  await page.getByLabel('Contract file').setInputFiles({
    name: 'checkout-api.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(contract)),
  });
  await page.getByRole('button', { name: 'Check response' }).click();
  await page.getByRole('button', { name: 'Add result to issue draft' }).click();
  await expect(page.getByLabel('Attached contract result')).toContainText('/orderId:');
  await page.reload();
  await expect(page.getByLabel('Attached contract result')).toContainText('checkout-api.json');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({
    path: '/tmp/session-recorder-file-mobile.png',
    fullPage: true,
    animations: 'disabled',
  });
  await page.getByRole('button', { name: 'File GitHub issue', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Checking GitHub connection…');
  await expect(
    page.getByRole('button', { name: 'Cancel', exact: true }),
  ).toBeInViewport();
  await page.screenshot({
    path: '/tmp/session-recorder-filing-progress-mobile.png',
    animations: 'disabled',
  });
  releaseVerification();
  await expect(page.getByRole('alert')).toBeInViewport();
  await page.screenshot({
    path: '/tmp/session-recorder-filing-error-mobile.png',
    fullPage: true,
    animations: 'disabled',
  });
  expect(deployments).toBe(0);
  expect(summaries).toBe(0);
  await page.getByRole('button', { name: 'File GitHub issue', exact: true }).click();
  await expect(page.getByRole('link', { name: 'View issue #42' })).toBeVisible();
  expect(issues).toBe(1);
  expect(summaries).toBe(1);
  expect(uploaded.join('\n')).not.toMatch(
    /cloudflare-private-key|model-private-key|github-private-key/,
  );
  await page.reload();
  await expect(page.getByRole('link', { name: 'View issue #42' })).toBeVisible();
  expect(issues).toBe(1);
  expect(deployments).toBe(1);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.screenshot({
    path: '.impeccable/review/desktop.png',
    fullPage: true,
    animations: 'disabled',
  });
  await page.setViewportSize({ width: 1226, height: 609 });
  await page.screenshot({
    path: '.impeccable/review/user-1226.png',
    fullPage: true,
    animations: 'disabled',
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.screenshot({
    path: '.impeccable/review/desktop-dark.png',
    fullPage: true,
    animations: 'disabled',
  });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
  ).toBe(true);
  await page.screenshot({
    path: '.impeccable/review/mobile.png',
    fullPage: true,
    animations: 'disabled',
  });
});

test('keeps contract evidence and draft edits consistent across share tabs', async ({
  context, background, extensionId,
}) => {
  const app = await context.newPage();
  await app.goto('/');
  const started = await dispatch<{ ok: boolean; session: { id: string } }>(background, {
    kind: 'session/start',
    tabId: await tabIdForUrl(background, 'http://localhost:5319'),
  });
  expect(started.ok).toBe(true);
  await app.route('**/api/orders', route => route.fulfill({ json: { orderId: null } }));
  await app.evaluate(async () => { await (await fetch('/api/orders')).json(); });
  await dispatch(background, { kind: 'session/stop' });
  const sessionId = started.session.id;
  const first = await context.newPage();
  const second = await context.newPage();
  const url = extUrl(extensionId, `share.html?session=${sessionId}`);
  await first.goto(url);
  await second.goto(url);
  const contract = {
    openapi: '3.1.0', info: { title: 'Checkout', version: '1' },
    servers: [{ url: 'http://localhost:5319/api' }],
    paths: { '/orders': { get: { responses: { 200: {
      description: 'OK', content: { 'application/json': {
        schema: { type: 'object', properties: { orderId: { type: 'string' } } },
      } },
    } } } } },
  };
  for (const page of [first, second]) {
    await page.getByText('Check an API response against a contract').click();
    const selector = page.getByLabel('Recorded request');
    const request = selector.locator('option').filter({ hasText: '/api/orders' });
    await expect(request).toHaveCount(1);
    await selector.selectOption(await request.getAttribute('value') as string);
    await page.getByLabel('Contract file').setInputFiles({
      name: 'contract.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(contract)),
    });
    await page.getByRole('button', { name: 'Check response' }).click();
    await expect(page.getByRole('button', { name: 'Add result to issue draft' })).toBeVisible();
  }
  await first.getByRole('button', { name: 'Add result to issue draft' }).click();
  await expect(first.getByLabel('Attached contract result')).toContainText('/orderId:');
  await second.getByLabel('Issue title').fill('Changed in the second tab');
  await expect.poll(async () => {
    const data = await background.evaluate(async id => chrome.storage.local.get(`shareDraft:${id}`), sessionId);
    return data[`shareDraft:${sessionId}`];
  }).toMatchObject({
    draft: { title: 'Changed in the second tab' },
    contractResult: expect.stringContaining('/orderId:'),
  });
  await first.getByRole('button', { name: 'Edit draft' }).click();
  await first.getByLabel('Issue summary · Markdown').fill('Edited in the first tab');
  await expect.poll(async () => {
    const data = await background.evaluate(async id => chrome.storage.local.get(`shareDraft:${id}`), sessionId);
    return data[`shareDraft:${sessionId}`];
  }).toMatchObject({
    draft: { title: 'Changed in the second tab', body: 'Edited in the first tab' },
    contractResult: expect.stringContaining('/orderId:'),
  });
  await second.getByRole('button', { name: 'Add result to issue draft' }).click();
  await expect(second.getByRole('alert')).toContainText('changed in another tab');
  const result = await background.evaluate(async id => chrome.storage.local.get(`shareDraft:${id}`), sessionId);
  expect(result[`shareDraft:${sessionId}`].contractResult).toContain('/orderId:');

  await first.reload();
  await first.getByText('Check an API response against a contract').click();
  const selector = first.getByLabel('Recorded request');
  await selector.selectOption(await selector.locator('option').filter({ hasText: '/api/orders' }).getAttribute('value') as string);
  await first.getByLabel('Contract file').setInputFiles({
    name: 'other.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(contract)),
  });
  await first.getByRole('button', { name: 'Check response' }).click();
  await background.evaluate(async id => {
    const key = `shareDraft:${id}`;
    const saved = (await chrome.storage.local.get(key))[key];
    await chrome.storage.local.set({ [key]: {
      ...saved, attempt: { id: 'pending', repository: 'owner/repo', startedAt: '2026-01-01T00:00:00Z' },
    } });
  }, sessionId);
  await first.getByRole('button', { name: 'Add result to issue draft' }).click();
  await expect(first.getByRole('alert')).toContainText('changed in another tab');
  const saved = await background.evaluate(async id => chrome.storage.local.get(`shareDraft:${id}`), sessionId);
  expect(saved[`shareDraft:${sessionId}`].contractResult).toContain('contract.json');
  expect(saved[`shareDraft:${sessionId}`].attempt.id).toBe('pending');
});
