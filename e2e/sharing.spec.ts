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

test('drafts the issue from the recording when no model is configured', async ({
  context,
  background,
  extensionId,
}) => {
  const page = await context.newPage();
  await page.goto('/?coupon=SPRING&token=demo-secret#form');
  const started = await dispatch<{ ok: boolean; session: { id: string } }>(background, {
    kind: 'session/start',
    tabId: await tabIdForUrl(background, 'http://localhost:5319'),
  });
  expect(started.ok).toBe(true);
  await page.waitForTimeout(800);
  await page.click('#btn-get');
  await page.fill('#f-user', 'ada lovelace');
  await page.press('#f-user', 'Enter');
  const panel = await context.newPage();
  await panel.goto(extUrl(extensionId, 'sidepanel.html'));
  await panel.getByRole('button', { name: 'Annotate', exact: true }).click();
  const host = page.locator('#__session_recorder_point_annotation_host__');
  await expect(host.getByRole('button', { name: 'Turn off annotations' })).toBeVisible();
  // The annotated field still holds the typed value.
  const field = (await page.locator('#f-user').boundingBox())!;
  await page.mouse.click(field.x + field.width / 2, field.y + field.height / 2);
  await host
    .getByLabel('Comment', { exact: true })
    .fill('The username should stay filled after submitting.');
  await host.getByRole('button', { name: 'Add comment', exact: true }).click();
  await expect(host.getByRole('status')).toHaveText('Comment added to the recording.');
  await panel.getByRole('button', { name: 'Annotate', exact: true }).click();
  await dispatch(background, { kind: 'marker/add', name: 'Form forgets the username' });
  await dispatch(background, { kind: 'session/stop' });
  const appId = '12345678-1234-1234-1234-123456789abc';
  const reportUrl = 'https://abc.reports.pages.dev';
  await background.evaluate(
    async ({ appId }) => {
      await chrome.storage.local.set({
        sharingSettings: {
          cloudflare: {
            apiToken: 'cloudflare-private-key',
            accountId: 'a'.repeat(32),
            projectName: 'reports',
            accessAppId: appId,
            teamDomain: 'team.cloudflareaccess.com',
          },
          repository: 'owner/repository',
          githubToken: 'github-private-key',
        },
      });
    },
    { appId },
  );
  const cloudflare: [string, unknown][] = [
    [
      '/pages/projects/reports',
      {
        name: 'reports',
        subdomain: 'reports.pages.dev',
        production_branch: 'main',
        deployment_configs: { preview: { fail_open: false } },
      },
    ],
    [
      `/access/apps/${appId}`,
      { type: 'self_hosted', domain: '*.reports.pages.dev', aud: 'b'.repeat(64) },
    ],
    ['/upload-token', { jwt: 'upload-jwt' }],
    [
      '/deployments',
      {
        id: 'deployment-1',
        url: reportUrl,
        environment: 'preview',
        latest_stage: { name: 'deploy', status: 'success' },
      },
    ],
  ];
  await context.route('https://api.cloudflare.com/client/v4/**', (route) => {
    const url = route.request().url();
    const result = url.includes('/policies?')
      ? [{ decision: 'allow' }]
      : (cloudflare.find(([path]) => url.endsWith(path))?.[1] ?? null);
    return route.fulfill({ json: { success: true, result } });
  });
  await context.route('https://team.cloudflareaccess.com/cdn-cgi/access/certs', (route) =>
    route.fulfill({ json: { keys: [] } }),
  );
  await context.route('https://github.com/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<h1>GitHub issue</h1>' }),
  );
  let filed = '';
  await context.route('https://api.github.com/**', async (route) => {
    if (!fromExtension(route.request())) {
      await fulfillWebsiteRequest(route, ['github-private-key']);
      return;
    }
    if (route.request().method() === 'POST') {
      filed = route.request().postDataJSON().body;
      await route.fulfill({
        status: 201,
        json: { number: 7, html_url: 'https://github.com/owner/repository/issues/7' },
      });
    } else await route.fulfill({ json: { has_issues: true } });
  });
  await page.goto(extUrl(extensionId, `share.html?session=${started.session.id}`));
  const draft = page.getByRole('region', { name: 'Issue draft' });
  await expect(draft.getByText('Drafted from the recording')).toBeVisible();
  await expect(draft.getByRole('heading', { name: 'Steps to reproduce' })).toBeVisible();
  await expect(draft.getByRole('listitem').filter({ hasText: 'Click GET fetch' })).toBeVisible();
  await page.getByRole('button', { name: 'File GitHub issue', exact: true }).click();
  await expect(page.getByRole('link', { name: 'View issue #7' })).toBeVisible();
  const [comments, steps] = filed.split('### Steps to reproduce');
  expect(comments).toContain(
    'The username should stay filled after submitting. (on `username`)',
  );
  expect(comments).toContain('Form forgets the username');
  expect(steps).toContain('1. Open `http://localhost:5319/`');
  expect(steps).toContain('Click `GET fetch`');
  expect(steps).toContain('Type in `username`');
  expect(steps).toContain('Press `Enter` in `username`');
  expect(filed).not.toContain('ada lovelace');
  expect(filed).not.toMatch(/coupon|SPRING|token=|demo-secret|#form/);
  expect(filed.match(/Recorded session/g)).toHaveLength(1);
  expect(filed).toContain(reportUrl);
});
