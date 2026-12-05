import { createHash } from 'node:crypto';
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
      expect(payload.body).toContain('Expected "string"');
      expect(payload.body).toContain('Instance type "null"');
      expect(payload.body).toContain('checkout-api.json, SHA-256 ' + createHash('sha256').update(JSON.stringify(contract)).digest('hex'));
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
    servers: [{ url: '/api' }],
    paths: { '/orders': { get: { responses: { 200: {
      description: 'OK', content: { 'application/json': { schema } },
    } } } } },
  };
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = async function () {
      const bytes = await read.call(this);
      if (this.name === 'stale.json') {
        (globalThis as any).staleReadStarted = true;
        await new Promise<void>(resolve => { (globalThis as any).releaseStaleRead = resolve; });
        (globalThis as any).staleReadFinished = true;
      }
      return bytes;
    };
    const parse = JSON.parse;
    JSON.parse = ((text: string, reviver?: (this: any, key: string, value: any) => any) => {
      if (text.includes('stale-contract-marker')) (globalThis as any).staleParsed = true;
      return parse(text, reviver);
    }) as typeof JSON.parse;
  });
  await page.getByLabel('Contract file').setInputFiles({
    name: 'stale.json', mimeType: 'application/json', buffer: Buffer.from('{"stale-contract-marker":true}'),
  });
  await page.getByRole('button', { name: 'Check response' }).click();
  await page.waitForFunction(() => (globalThis as any).staleReadStarted);
  await page.getByLabel('Contract file').setInputFiles({
    name: 'too-large.json', mimeType: 'application/json', buffer: Buffer.alloc(5 * 1024 * 1024 + 1),
  });
  await page.evaluate(() => (globalThis as any).releaseStaleRead());
  await page.waitForFunction(() => (globalThis as any).staleReadFinished);
  await page.waitForTimeout(100);
  expect(await page.evaluate(() => !!(globalThis as any).staleParsed)).toBe(false);
  await page.getByRole('button', { name: 'Check response' }).click();
  await expect(page.getByRole('status')).toContainText('5 MiB or smaller');
  await page.getByLabel('Contract file').setInputFiles({
    name: 'invalid-utf8.json', mimeType: 'application/json',
    buffer: Buffer.concat([Buffer.from('{"bad'), Buffer.from([0xff]), Buffer.from('":true}')]),
  });
  await page.getByRole('button', { name: 'Check response' }).click();
  await expect(page.getByRole('status')).toContainText(/encoded|encoding|UTF-8/i);
  await page.getByLabel('Contract file').setInputFiles({
    name: 'checkout-api.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(contract)),
  });
  await page.getByRole('button', { name: 'Check response' }).click();
  await expect(page.getByRole('button', { name: 'Add result to issue draft' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Use this contract for http://localhost:5319' }).click();
  await page.evaluate(() => {
    const storage = chrome.storage.local;
    const save = storage.set.bind(storage);
    let fail = true;
    storage.set = async items => {
      if (fail && Object.entries(items).some(([key, value]) =>
        key.startsWith('shareDraft:') && !!(value as { contractResult?: string }).contractResult)) {
        fail = false;
        throw new Error('test attachment failure');
      }
      return save(items);
    };
  });
  await page.getByRole('button', { name: 'Add result to issue draft' }).click();
  await expect(page.getByRole('alert')).toContainText('Could not save this draft locally');
  await page.getByRole('button', { name: 'File GitHub issue', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('An edit was not saved');
  expect(issues).toBe(0);
  expect(summaries).toBe(0);
  await page.getByRole('button', { name: 'Retry saving' }).click();
  await expect(page.getByLabel('Attached contract result')).toContainText('/orderId:');
  await expect(page.getByLabel('Attached contract result')).toContainText('Expected "string"');
  await expect(page.getByLabel('Attached contract result')).toContainText('Instance type "null"');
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
  const draftKey = `shareDraft:${sessionId}`;
  // Pause the first write after it has taken its snapshot.
  await first.evaluate(key => {
    const storage = chrome.storage.local;
    const write = storage.set.bind(storage);
    storage.set = async items => {
      if (key in items) {
        storage.set = write;
        await new Promise<void>(resolve => { (globalThis as any).releaseAttachmentWrite = resolve; });
      }
      return write(items);
    };
  }, draftKey);
  const add = first.getByRole('button', { name: 'Add result to issue draft' });
  await add.click();
  await first.waitForFunction(() => !!(globalThis as any).releaseAttachmentWrite);
  await add.click();
  await first.evaluate(() => (globalThis as any).releaseAttachmentWrite());
  await expect(first.getByLabel('Attached contract result')).toContainText('/orderId:');
  await expect(first.getByRole('alert')).toHaveCount(0);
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
  await first.evaluate(async key => {
    await new Promise<void>(resolve => {
      void navigator.locks.request(key, async () => {
        await new Promise<void>(release => {
          (globalThis as any).releaseDraftLock = release;
          resolve();
        });
      });
    });
  }, draftKey);
  await second.getByLabel('Issue title').fill('My pending title');
  await background.evaluate(async key => {
    const saved = (await chrome.storage.local.get(key))[key];
    await chrome.storage.local.set({ [key]: { ...saved, draft: { ...saved.draft, title: 'Title changed elsewhere' } } });
  }, draftKey);
  await first.evaluate(() => (globalThis as any).releaseDraftLock());
  await expect(second.getByRole('alert')).toContainText('draft changed in another tab');
  await expect(second.getByLabel('Issue title')).toHaveValue('My pending title');
  await second.getByRole('button', { name: 'Retry saving' }).click();
  await expect.poll(async () => {
    const data = await background.evaluate(async key => chrome.storage.local.get(key), draftKey);
    return data[draftKey].draft.title;
  }).toBe('My pending title');
  await expect(second.getByLabel('Attached contract result')).toContainText('contract.json');
  await first.evaluate(async key => {
    await new Promise<void>(resolve => {
      void navigator.locks.request(key, async () => {
        await new Promise<void>(release => {
          (globalThis as any).releaseDraftLock = release;
          resolve();
        });
      });
    });
  }, draftKey);
  await second.getByRole('button', { name: 'Add result to issue draft' }).click();
  await second.getByRole('button', { name: 'Edit draft' }).click();
  await second.getByLabel('Issue summary · Markdown').fill('Queued behind the conflict');
  await background.evaluate(async key => {
    const saved = (await chrome.storage.local.get(key))[key];
    await chrome.storage.local.set({ [key]: { ...saved, contractResult: 'Changed in another tab' } });
  }, draftKey);
  await first.evaluate(() => (globalThis as any).releaseDraftLock());
  await expect(second.getByRole('alert')).toContainText('changed in another tab');
  await expect(second.getByLabel('Issue summary · Markdown')).toHaveValue('Queued behind the conflict');
  await expect.poll(async () => {
    const data = await background.evaluate(async id => chrome.storage.local.get(`shareDraft:${id}`), sessionId);
    return data[`shareDraft:${sessionId}`].draft.body;
  }).toBe('Queued behind the conflict');
  const result = await background.evaluate(async id => chrome.storage.local.get(`shareDraft:${id}`), sessionId);
  expect(result[`shareDraft:${sessionId}`].contractResult).toBe('Changed in another tab');
  await expect(second.getByLabel('Attached contract result')).toContainText('Changed in another tab');
  await expect(second.getByLabel('Issue title')).toHaveValue('My pending title');

  await expect(second.getByRole('button', { name: 'Retry saving' })).toHaveCount(0);
  await background.evaluate(async key => {
    const saved = (await chrome.storage.local.get(key))[key];
    await chrome.storage.local.set({ [key]: { ...saved, publication: {
      level: 'L2', destination: { accountId: 'a', projectName: 'p' },
      deployment: { id: 'd', url: 'https://test.pages.dev', latest_stage: { name: 'deploy', status: 'success' } },
    } } });
  }, draftKey);
  await second.evaluate(() => {
    navigator.clipboard.writeText = async body => { (globalThis as any).copiedBody = body; };
  });
  await second.getByText('Report options').click();
  await second.getByRole('button', { name: 'Copy issue Markdown' }).click();
  await expect.poll(() => second.evaluate(() => (globalThis as any).copiedBody)).toContain('Changed in another tab');
  expect(await second.evaluate(() => (globalThis as any).copiedBody)).not.toContain('contract.json');

  await first.reload();
  await first.getByText('Check an API response against a contract').click();
  const selector = first.getByLabel('Recorded request');
  await selector.selectOption(await selector.locator('option').filter({ hasText: '/api/orders' }).getAttribute('value') as string);
  await first.getByLabel('Contract file').setInputFiles({
    name: 'other.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(contract)),
  });
  await first.getByRole('button', { name: 'Check response' }).click();
  await second.evaluate(async key => {
    await new Promise<void>(resolve => {
      void navigator.locks.request(key, async () => {
        await new Promise<void>(release => {
          (globalThis as any).releaseDraftLock = release;
          resolve();
        });
      });
    });
  }, draftKey);
  await first.getByRole('button', { name: 'Add result to issue draft' }).click();
  await first.getByLabel('Issue title').fill('Must never replace the filed title');
  await background.evaluate(async id => {
    const key = `shareDraft:${id}`;
    const saved = (await chrome.storage.local.get(key))[key];
    await chrome.storage.local.set({ [key]: {
      ...saved, attempt: { id: 'pending', repository: 'owner/repo', startedAt: '2026-01-01T00:00:00Z' },
    } });
  }, sessionId);
  await second.evaluate(() => (globalThis as any).releaseDraftLock());
  await expect(first.getByRole('alert')).toContainText('changed in another tab');
  await expect(first.getByRole('button', { name: 'Check GitHub issue' })).toBeVisible();
  const saved = await background.evaluate(async id => chrome.storage.local.get(`shareDraft:${id}`), sessionId);
  expect(saved[`shareDraft:${sessionId}`].contractResult).toBe('Changed in another tab');
  expect(saved[`shareDraft:${sessionId}`].attempt.id).toBe('pending');
  expect(saved[`shareDraft:${sessionId}`].draft.title).toBe('My pending title');
  await first.getByText('Recover local text from before filing').click();
  await expect(first.getByLabel('Unsaved text from before filing')).toHaveValue(/Must never replace the filed title/);
  await expect(first.getByRole('button', { name: 'Retry saving' })).toHaveCount(0);
  await expect(first.getByLabel('Issue title')).toBeDisabled();
});

test('keeps failed draft edits and blocks filing until they are saved', async ({
  context, background, extensionId,
}) => {
  const app = await context.newPage();
  await app.goto('/');
  const started = await dispatch<{ ok: boolean; session: { id: string } }>(background, {
    kind: 'session/start',
    tabId: await tabIdForUrl(background, 'http://localhost:5319'),
  });
  expect(started.ok).toBe(true);
  await dispatch(background, { kind: 'session/stop' });
  const page = await context.newPage();
  await page.goto(extUrl(extensionId, `share.html?session=${started.session.id}`));
  await expect(page.getByLabel('Issue title')).toBeVisible();
  await page.evaluate(() => {
    const storage = chrome.storage.local;
    const save = storage.set.bind(storage);
    let fail = true;
    storage.set = async items => {
      if (fail && Object.keys(items).some(key => key.startsWith('shareDraft:'))) {
        fail = false;
        throw new Error('test storage failure');
      }
      return save(items);
    };
  });
  await page.getByLabel('Issue title').fill('Title retained after failure');
  await expect(page.getByRole('alert')).toContainText('Could not save this draft locally');
  await expect(page.getByLabel('Issue title')).toHaveValue('Title retained after failure');
  await page.getByRole('button', { name: 'File GitHub issue' }).click();
  await expect(page.getByRole('alert')).toContainText('An edit was not saved');
  await page.getByRole('button', { name: 'Edit draft' }).click();
  await page.getByLabel('Issue summary · Markdown').fill('Second edit');
  await expect.poll(async () => {
    const key = `shareDraft:${started.session.id}`;
    return (await background.evaluate(async k => chrome.storage.local.get(k), key))[key];
  }).toMatchObject({ draft: { title: 'Title retained after failure', body: 'Second edit' } });
  await page.reload();
  await expect(page.getByLabel('Issue title')).toHaveValue('Title retained after failure');
  await page.getByRole('button', { name: 'Edit draft' }).click();
  await expect(page.getByLabel('Issue summary · Markdown')).toHaveValue('Second edit');
});

test('cancels summary lock waits and keeps newer cross-tab edits', async ({
  context, background, extensionId,
}) => {
  const app = await context.newPage();
  await app.goto('/');
  const started = await dispatch<{ ok: boolean; session: { id: string } }>(background, {
    kind: 'session/start',
    tabId: await tabIdForUrl(background, 'http://localhost:5319'),
  });
  expect(started.ok).toBe(true);
  await dispatch(background, { kind: 'marker/add', name: 'Test finding' });
  await dispatch(background, { kind: 'session/stop' });
  await background.evaluate(async () => {
    await chrome.storage.local.set({ sharingSettings: {
      provider: 'openai',
      models: { openai: { apiKey: 'test-key', model: 'test-model', baseUrl: 'https://api.openai.com/v1' } },
    } });
  });
  const first = await context.newPage();
  const second = await context.newPage();
  const url = extUrl(extensionId, `share.html?session=${started.session.id}`);
  // Deliver this one change only through the final storage read. Otherwise
  // the live listener can satisfy the conflict-refresh assertion on its own.
  await first.addInitScript(() => {
    const event = chrome.storage.onChanged;
    const add = event.addListener.bind(event);
    event.addListener = listener => add((changes, area) => {
      const hidden = Object.values(changes).some(change =>
        change.newValue?.draft?.title === 'Changed while generating');
      if (!hidden) listener(changes, area);
    });
  });
  await first.goto(url);
  await second.goto(url);
  await first.getByText('Report options').click();
  const regenerate = first.getByRole('button', { name: 'Regenerate summary' });
  await expect(regenerate).toBeEnabled();
  let requests = 0;
  let releaseResponse!: () => void;
  let requestReceived!: () => void;
  const received = new Promise<void>(resolve => { requestReceived = resolve; });
  const responseGate = new Promise<void>(resolve => { releaseResponse = resolve; });
  await context.route('https://api.openai.com/v1/chat/completions', async route => {
    requests++;
    requestReceived();
    await responseGate;
    await route.fulfill({ json: { choices: [{ finish_reason: 'stop', message: {
      content: JSON.stringify({ title: 'Generated title', body: 'Generated body' }),
    } }] } });
  });
  const key = `shareDraft:${started.session.id}`;
  await second.evaluate(async draftKey => {
    await new Promise<void>(resolve => {
      void navigator.locks.request(draftKey, async () => {
        await new Promise<void>(release => {
          (globalThis as any).releaseDraftLock = release;
          resolve();
        });
      });
    });
  }, key);
  await regenerate.click();
  await first.getByRole('button', { name: 'Cancel' }).click();
  await expect(first.getByRole('alert')).toContainText('Cancelled');
  expect(requests).toBe(0);
  await second.evaluate(() => (globalThis as any).releaseDraftLock());

  await regenerate.click();
  await received;
  await second.getByLabel('Issue title').fill('Changed while generating');
  await expect.poll(async () => {
    const data = await background.evaluate(async draftKey => chrome.storage.local.get(draftKey), key);
    return data[key]?.draft.title;
  }).toBe('Changed while generating');
  await expect(first.getByLabel('Issue title')).not.toHaveValue('Changed while generating');
  releaseResponse();
  await expect(first.getByRole('alert')).toContainText('saved draft changed');
  await expect(first.getByLabel('Issue title')).toHaveValue('Changed while generating');
  expect(requests).toBe(1);

  let modelReady!: () => void;
  let releaseModel!: () => void;
  const ready = new Promise<void>(resolve => { modelReady = resolve; });
  const gate = new Promise<void>(resolve => { releaseModel = resolve; });
  await context.route('https://api.openai.com/v1/chat/completions', async route => {
    modelReady();
    await gate;
    await route.fulfill({ json: { choices: [{ finish_reason: 'stop', message: {
      content: JSON.stringify({ title: 'Cancelled title', body: 'Cancelled body' }),
    } }] } });
  }, { times: 1 });
  await regenerate.click();
  await ready;
  await second.evaluate(async key => {
    await new Promise<void>(held => { void navigator.locks.request(key, async () => {
      await new Promise<void>(release => { (globalThis as any).releaseDraftLock = release; held(); });
    }); });
  }, key);
  releaseModel();
  await first.waitForFunction(async key => (await navigator.locks.query()).pending?.some(lock => lock.name === key), key);
  await first.getByRole('button', { name: 'Cancel' }).click();
  await expect(first.getByRole('alert')).toContainText('Cancelled');
  await second.evaluate(() => (globalThis as any).releaseDraftLock());
  expect(await background.evaluate(async key => (await chrome.storage.local.get(key))[key].draft.title, key)).toBe('Changed while generating');

  await first.evaluate(() => {
    const storage = chrome.storage.local;
    const write = storage.set.bind(storage);
    storage.set = async items => {
      if (Object.keys(items).some(k => k.startsWith('shareDraft:'))) {
        storage.set = write;
        throw new Error('Injected summary storage failure');
      }
      return write(items);
    };
  });
  await regenerate.click();
  await expect(first.getByRole('alert')).toContainText('Summary generated but not saved');
  await expect(first.getByLabel('Issue title')).toHaveValue('Generated title');
  await first.getByRole('button', { name: 'Retry saving' }).click();
  await expect.poll(() => background.evaluate(async key => (await chrome.storage.local.get(key))[key], key))
    .toMatchObject({ draftSource: 'generated', draft: { title: 'Generated title', body: 'Generated body' } });
  await expect(first.getByRole('alert')).toHaveCount(0);
  await background.evaluate(async draftKey => {
    const saved = (await chrome.storage.local.get(draftKey))[draftKey];
    await chrome.storage.local.set({ [draftKey]: { ...saved, publication: {
      level: 'L2', destination: { accountId: 'a', projectName: 'p', accessAppId: 'i', teamDomain: 'team' },
      deployment: { id: 'd', environment: 'preview', url: 'https://test.pages.dev', latest_stage: { name: 'deploy', status: 'success' } },
    } } });
  }, key);
  await expect(first.getByRole('combobox', { name: 'Report detail', exact: true })).toHaveValue('L2');

  await first.getByRole('button', { name: 'Unpublish report…' }).click();
  await expect(first.getByRole('button', { name: 'Delete deployment' })).toBeVisible();
  await background.evaluate(async draftKey => {
    const saved = (await chrome.storage.local.get(draftKey))[draftKey];
    saved.publication.deployment.id = 'replacement';
    await chrome.storage.local.set({ [draftKey]: saved });
  }, key);
  await expect(first.getByRole('button', { name: 'Delete deployment' })).toHaveCount(0);

  await background.evaluate(async draftKey => {
    const saved = (await chrome.storage.local.get(draftKey))[draftKey];
    await chrome.storage.local.set({ [draftKey]: {
      ...saved, attempt: { id: 'pending', repository: 'owner/repo', startedAt: '2026-01-01T00:00:00Z' },
    } });
  }, key);
  await expect(regenerate).toBeDisabled();
  expect(requests).toBe(2);
});

test('refuses an oversized response asset before decoding it', async ({
  context, background, extensionId,
}) => {
  const app = await context.newPage();
  await app.goto('/');
  const started = await dispatch<{ ok: boolean; session: { id: string } }>(background, {
    kind: 'session/start',
    tabId: await tabIdForUrl(background, 'http://localhost:5319'),
  });
  expect(started.ok).toBe(true);
  await app.route('**/api/large', route => route.fulfill({ json: { ok: true } }));
  await app.evaluate(async () => { await (await fetch('/api/large')).json(); });
  await dispatch(background, { kind: 'session/stop' });
  const sessionId = started.session.id;
  await background.evaluate(async id => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('session-recorder');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const events = await new Promise<any[]>((resolve, reject) => {
        const request = db.transaction('events').objectStore('events').getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const event = events.find(e => e.sessionId === id && e.type === 'net-request' && e.payload.url.endsWith('/api/large'));
      if (!event) throw new Error('Request was not recorded.');
      event.payload.responseBody = { present: true, truncated: true, assetId: 'large-body', mime: 'application/json' };
      const transaction = db.transaction(['events', 'assets'], 'readwrite');
      transaction.objectStore('events').put(event);
      const blob = new Blob([new Uint8Array(5 * 1024 * 1024 + 1)], { type: 'application/json' });
      transaction.objectStore('assets').put({ id: 'large-body', sessionId: id, kind: 'net-body',
        mime: 'application/json', size: blob.size, blob });
      await new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
      });
    } finally { db.close(); }
  }, sessionId);
  const page = await context.newPage();
  await page.goto(extUrl(extensionId, `share.html?session=${sessionId}`));
  await page.getByText('Check an API response against a contract').click();
  const request = page.getByLabel('Recorded request').locator('option').filter({ hasText: '/api/large' });
  await page.getByLabel('Recorded request').selectOption(await request.getAttribute('value') as string);
  await page.getByLabel('Contract file').setInputFiles({
    name: 'contract.json', mimeType: 'application/json', buffer: Buffer.from('{}'),
  });
  await page.evaluate(() => {
    const original = Blob.prototype.text;
    Blob.prototype.text = function () {
      if (this.size > 5 * 1024 * 1024) throw new Error('The oversized asset was decoded');
      return original.call(this);
    };
  });
  await page.getByRole('button', { name: 'Check response' }).click();
  await expect(page.getByRole('status')).toContainText('5 MiB byte limit');
});
