/**
 * The crown-jewel E2E: record a real session against the demo page, then export
 * it through the actual side-panel UI and validate the zip's report.md.
 *
 * Recording is started via the `__srTest` hook with an explicit tab id. This is
 * deterministic and, as a bonus, exercises the graceful DEGRADED path: under
 * Playwright the extension's chrome.debugger cannot attach (Playwright already
 * holds the tab's CDP session), so deep capture (network/console/screenshots) is
 * unavailable — but interaction capture and the whole export pipeline still work,
 * which is exactly what we assert.
 */
import { unzipSync, zipSync, strToU8 } from 'fflate';
import { test, expect, extUrl, dispatch, tabIdForUrl } from './support';

type StartRes = { ok: boolean; session?: { id: string; name: string }; error?: string };
type EventsRes = { events: Array<{ type: string; payload: any }> };

test('records interactions and exports a readable, valid zip', async ({
  context,
  background,
  extensionId,
}) => {
  // 1) Open the demo page and let its content scripts load.
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Demo');

  // 2) Start recording against the demo tab (degraded-mode-safe).
  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<StartRes>(background, {
    kind: 'session/start',
    tabId,
  });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;

  // 3) Give the background a beat to activate the content script.
  await page.waitForTimeout(800);

  // 4) Interact with the page — these flow through the content script → funnel.
  await page.click('#btn-get');
  await page.click('#btn-log');
  await page.fill('#f-user', 'ada lovelace');
  await page.click('#btn-post');
  await page.fill('#f-pass', 'hunter2'); // must be redacted
  // Same-origin request so a net-request is captured deterministically, without
  // depending on the demo page's external endpoints being reachable.
  await page.evaluate(() => fetch(`/probe-${Date.now()}`).catch(() => {}));
  // Let the input debounce (800ms) flush, plus a click to blur.
  await page.waitForTimeout(1000);
  await page.click('#btn-console-error');
  await page.waitForTimeout(400);
  // Select the heading text, let the selection debounce (500ms) settle, then
  // deselect so the single cleared event fires too.
  await page.locator('h1').selectText();
  await page.waitForTimeout(800);
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await page.waitForTimeout(800);

  // 5) Drop a marker via the hook (explicit user signal).
  await dispatch(background, { kind: 'marker/add', name: 'BUG HERE' });

  // 6) Stop.
  await dispatch(background, { kind: 'session/stop' });

  // 7) Assert the captured events look right.
  const { events } = await dispatch<EventsRes>(background, {
    kind: 'events/get',
    sessionId,
  });
  const types = events.map((e) => e.type);
  expect(types).toContain('click');
  expect(types).toContain('marker');

  // Text selection: one settled selection of the heading, then one cleared.
  const selects = events.filter((e) => e.type === 'text-select');
  expect(
    selects.some(
      (e) =>
        e.payload?.cleared === false && String(e.payload?.text ?? '').includes('Demo'),
    ),
  ).toBe(true);
  expect(selects.some((e) => e.payload?.cleared === true)).toBe(true);

  const clickTexts = events
    .filter((e) => e.type === 'click')
    .map((e) => e.payload?.descriptor?.text)
    .filter(Boolean);
  expect(clickTexts).toContain('GET fetch');

  // Password input, if captured, must be redacted (never the raw value).
  const inputs = events.filter((e) => e.type === 'input');
  for (const ev of inputs) {
    if (ev.payload?.redacted) {
      expect(ev.payload.value).not.toContain('hunter2');
    }
  }
  const serialized = JSON.stringify(events);
  expect(serialized).not.toContain('hunter2'); // not in value, text, or anywhere

  // The recorder adapts to its environment: either the debugger attached and we
  // have deep capture (net-request events), or it degraded and left a note.
  // Exactly one must hold — the session is never silently empty of both.
  const hasNet = types.includes('net-request');
  const hasDegradedNote = events.some(
    (e) =>
      e.type === 'session-note' &&
      /Deep capture unavailable/.test(e.payload?.text ?? ''),
  );
  expect(hasNet || hasDegradedNote).toBe(true);

  // 8) Follow the report-first workspace into its full timeline/export tools.
  const workspace = await context.newPage();
  await workspace.goto(extUrl(extensionId, `share.html?session=${sessionId}`));
  const opened = context.waitForEvent('page');
  await workspace.getByRole('link', { name: 'Full timeline' }).click();
  const sp = await opened;
  await expect(sp.getByRole('button', { name: /Download .zip/i })).toBeVisible();

  // All four export levels remain reachable from the full timeline.
  await expect(sp.locator('.r-level')).toHaveCount(4);

  // 9) Capture the real Download-button output by intercepting chrome.downloads.
  await sp.evaluate(() => {
    (window as any).__dl = null;
    chrome.downloads.download = (async (opts: { url: string; filename: string }) => {
      const buf = await fetch(opts.url).then((r) => r.arrayBuffer());
      (window as any).__dl = {
        name: opts.filename,
        bytes: Array.from(new Uint8Array(buf)),
      };
      return 1;
    }) as typeof chrome.downloads.download;
  });

  // Pick the Full (L0) level so bodies/labels are present, then download.
  await sp.getByRole('button', { name: 'Full', exact: true }).click();
  await sp.getByRole('button', { name: /Download .zip/i }).click();
  await sp.waitForFunction(() => (window as any).__dl !== null, undefined, {
    timeout: 20_000,
  });

  const dl = (await sp.evaluate(() => (window as any).__dl)) as {
    name: string;
    bytes: number[];
  };
  expect(dl.name).toMatch(/\.zip$/);

  // 10) Unzip and validate report.md.
  const files = unzipSync(Uint8Array.from(dl.bytes));
  const reportKey = Object.keys(files).find((k) => k.endsWith('/report.md'));
  expect(reportKey, 'zip contains report.md').toBeTruthy();
  const report = new TextDecoder().decode(files[reportKey!]);

  expect(report).toContain('# Session Report');
  expect(report).toContain('GET fetch'); // a click we performed
  expect(report).toContain('BUG HERE'); // our marker
  expect(report).toContain('SELECT'); // the text selection made it to L0
  expect(report).not.toContain('hunter2'); // redaction held
  // session.json is present and valid.
  const jsonKey = Object.keys(files).find((k) => k.endsWith('/session.json'));
  expect(jsonKey).toBeTruthy();
  JSON.parse(new TextDecoder().decode(files[jsonKey!]));

  // Round-trip the actual export from the recorded session.
  const imported = await context.newPage();
  await imported.goto(extUrl(extensionId, 'report.html?import=zip'));
  await imported.getByLabel('Choose report ZIP').setInputFiles({
    name: dl.name,
    mimeType: 'application/zip',
    buffer: Buffer.from(dl.bytes),
  });
  await expect(imported.locator('.r-tl').getByText('BUG HERE', { exact: true })).toBeVisible();
});

test('keeps a value the page clears on Enter, as TodoMVC does', async ({
  context,
  background,
}) => {
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Demo');
  // A field that clears itself on Enter in its own (bubble-phase) handler,
  // before the recorder's input debounce would fire.
  await page.evaluate(() => {
    const field = document.createElement('input');
    field.id = 'f-todo';
    field.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') field.value = '';
    });
    document.body.appendChild(field);
  });

  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<StartRes>(background, {
    kind: 'session/start',
    tabId,
  });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;
  await page.waitForTimeout(800);

  await page.fill('#f-todo', 'buy milk');
  await page.press('#f-todo', 'Enter');
  await page.waitForTimeout(1000);

  await dispatch(background, { kind: 'session/stop' });

  const { events } = await dispatch<{
    events: Array<{ type: string; t: number; payload: any }>;
  }>(background, { kind: 'events/get', sessionId });
  const inputs = events.filter((e) => e.type === 'input');
  expect(inputs.map((e) => e.payload?.value)).toEqual(['buy milk']);
  // Both events can share a millisecond and their storage order varies, so
  // compare timestamps rather than positions.
  const enter = events.find((e) => e.type === 'key' && e.payload?.key === 'Enter');
  expect(enter).toBeTruthy();
  expect(inputs[0]!.t).toBeLessThanOrEqual(enter!.t);
});

test('records a value once, before the Tab that leaves the field', async ({
  context,
  background,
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

  // Tab flushes the pending input, then blurs the field, which fires `change`.
  await page.fill('#f-user', 'ada');
  await page.press('#f-user', 'Tab');
  await page.waitForTimeout(1000);

  await dispatch(background, { kind: 'session/stop' });

  const { events } = await dispatch<{
    events: Array<{ type: string; t: number; payload: any }>;
  }>(background, { kind: 'events/get', sessionId });
  const inputs = events.filter((e) => e.type === 'input');
  expect(inputs.map((e) => e.payload?.value)).toEqual(['ada']);
  const tab = events.find((e) => e.type === 'key' && e.payload?.key === 'Tab');
  expect(tab).toBeTruthy();
  expect(inputs[0]!.t).toBeLessThanOrEqual(tab!.t);
});

test('never records secrets typed into key, code, PIN and phrase fields', async ({
  context,
  background,
}) => {
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Demo');
  // One field per kind of secret hint; each is filled with a unique marker.
  const fields = [
    '<input id="s-api-camel" name="apiKey">',
    '<input id="s-api-snake" name="api_key">',
    '<label>API key <input id="s-api-label"></label>',
    '<input id="s-secret-aria" aria-label="Secret key">',
    '<input id="s-otp" autocomplete="one-time-code">',
    '<input id="s-pin" name="pin">',
    '<input id="s-mnemonic" name="mnemonic">',
  ];
  await page.evaluate((html) => {
    const form = document.createElement('div');
    form.innerHTML = html.join('');
    document.body.appendChild(form);
  }, fields);
  const ids = fields.map((html) => /id="([^"]+)"/.exec(html)![1]!);

  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<StartRes>(background, {
    kind: 'session/start',
    tabId,
  });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;
  await page.waitForTimeout(800);

  for (const id of ids) {
    await page.fill(`#${id}`, `leak-${id}`);
    await page.press(`#${id}`, 'Enter');
  }
  await page.waitForTimeout(1000);

  await dispatch(background, { kind: 'session/stop' });

  const { events } = await dispatch<EventsRes>(background, {
    kind: 'events/get',
    sessionId,
  });
  const inputs = events.filter((e) => e.type === 'input');
  expect(inputs).toHaveLength(ids.length);
  for (const ev of inputs) {
    expect(ev.payload?.redacted).toBe(true);
    expect(ev.payload?.value).toBe('«redacted»');
  }
  expect(JSON.stringify(events)).not.toContain('leak-');
});

test('opens exported evidence offline in a fresh profile', async ({ context, extensionId }) => {
  const imagePath = 'screenshots/001-0001.jpg';
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aR6kAAAAASUVORK5CYII=',
    'base64',
  );
  const manifest = strToU8(JSON.stringify({
    session: { name: 'Shipping quote failure', startedAt: 0, endedAt: 2000, tabs: [] },
    events: [
      { type: 'note', t: 100, payload: { text: 'Expected a shipping estimate' } },
      { type: 'net-request', t: 700, payload: { method: 'GET', url: 'https://example.test/shipping-quote', status: 503 } },
      { type: 'annotation', t: 1000, payload: { shapes: [{ text: 'Shipping button' }], screenshotAssetId: imagePath } },
    ],
  }));
  const archiveWithoutImage = zipSync({ 'shipping-quote/session.json': manifest });
  const archive = zipSync({
    'shipping-quote/session.json': manifest,
    [`shipping-quote/${imagePath}`]: image,
  });

  const externalRequests: string[] = [];
  await context.route(/^https?:/, async (route) => {
    externalRequests.push(route.request().url());
    await route.abort();
  });
  const panel = await context.newPage();
  await panel.goto(extUrl(extensionId, 'sidepanel.html'));
  await expect(panel.getByText('No recordings yet.')).toBeVisible();
  const opened = context.waitForEvent('page');
  await panel.getByRole('button', { name: 'Open report ZIP' }).click();
  const report = await opened;
  const picker = report.getByLabel('Choose report ZIP');
  const selectZip = (buffer: Buffer) => picker.setInputFiles({
    name: 'report.zip',
    mimeType: 'application/zip',
    buffer,
  });

  await selectZip(Buffer.from('invalid ZIP'));
  await expect(report.getByRole('status')).toContainText('ZIP');
  await selectZip(Buffer.from(archive));
  await expect(report.getByRole('heading', { name: 'Shipping quote failure' })).toBeVisible();
  await expect(report.locator('.r-tl').getByText('Expected a shipping estimate')).toBeVisible();
  await expect(report.getByText('GET /shipping-quote')).toBeVisible();
  await expect(report.getByText('503', { exact: true })).toBeVisible();
  await expect.poll(() => report.getByRole('img', { name: 'annotation' })
    .evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
  await expect(report.getByRole('button', { name: 'Download .zip' })).toBeHidden();
  await expect(report.getByRole('button', { name: 'Share & create issue' })).toBeHidden();
  await expect(report.locator('.r-level')).toHaveCount(0);

  await selectZip(Buffer.from(archiveWithoutImage));
  await expect(report.getByRole('img', { name: 'annotation' })).toHaveCount(0);
  await expect(report.getByText('Annotation', { exact: false }).first()).toBeVisible();
  await panel.reload();
  await expect(panel.getByText('No recordings yet.')).toBeVisible();
  expect(externalRequests).toEqual([]);
});

test('paginates imported requests, including requests in collapsed groups', async ({ context, extensionId }) => {
  const manifest = strToU8(JSON.stringify({
    session: { name: 'Long report', startedAt: 0, endedAt: 5000, tabs: [] },
    events: Array.from({ length: 252 }, (_, index) => ({
      type: 'net-request',
      t: index,
      payload: { method: 'GET', url: 'https://example.test/quote/' + index },
    })),
  }));
  const report = await context.newPage();
  await report.setViewportSize({ width: 320, height: 700 });
  await report.goto(extUrl(extensionId, 'report.html?import=zip'));
  await report.getByLabel('Choose report ZIP').setInputFiles({
    name: 'long-report.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from(zipSync({ 'long-report/session.json': manifest })),
  });

  await expect(report.locator('.r-netgroup__list .r-net')).toHaveCount(250);
  const picker = report.getByLabel('Choose report ZIP');
  await expect(picker).toBeInViewport({ ratio: 1 });
  expect(await report.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  const next = report.getByRole('button', { name: 'Next page' });
  const previous = report.getByRole('button', { name: 'Previous page' });
  await expect(previous).toBeDisabled();
  await next.click();
  await expect(report.getByText('GET /quote/250', { exact: true })).toBeVisible();
  await expect(report.getByText('GET /quote/251', { exact: true })).toBeVisible();
  await expect(next).toBeDisabled();
  await previous.click();
  await expect(report.locator('.r-netgroup__list .r-net')).toHaveCount(250);
});

test('starts each imported timeline page at the top', async ({ context, extensionId }) => {
  const manifest = strToU8(JSON.stringify({
    session: { name: 'Long notes', startedAt: 0, endedAt: 5000, tabs: [] },
    events: Array.from({ length: 500 }, (_, index) => ({
      type: 'note', t: index, payload: { text: 'Note ' + index },
    })),
  }));
  const report = await context.newPage();
  await report.goto(extUrl(extensionId, 'report.html?import=zip'));
  await report.getByLabel('Choose report ZIP').setInputFiles({
    name: 'notes.zip',
    mimeType: 'application/zip',
    buffer: Buffer.from(zipSync({ 'notes/session.json': manifest })),
  });
  const next = report.getByRole('button', { name: 'Next page' });
  await expect(next).toBeEnabled();

  await report.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await expect.poll(() => report.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await next.click();
  await expect(report.getByText('Note 250', { exact: true })).toBeInViewport();
});
