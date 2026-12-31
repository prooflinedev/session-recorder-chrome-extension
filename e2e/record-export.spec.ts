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
import type { Worker } from '@playwright/test';
import { unzipSync } from 'fflate';
import { test, expect, extUrl, dispatch, tabIdForUrl, eventCount } from './support';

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

test('records whether a checkbox was ticked or cleared, under its label', async ({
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

  // Tick "Remember me", then clear it again by clicking its label text. Each
  // change outlasts the 800ms input debounce, so both are recorded.
  await page.check('#f-remember');
  await page.waitForTimeout(1000);
  await page.getByText('Remember me', { exact: true }).click();
  await expect(page.locator('#f-remember')).not.toBeChecked();
  await page.waitForTimeout(1000);
  // A quick double click: the second click flips `checked` back before the
  // recorder flushes the first change, which must still read as ticked.
  await page.click('#f-remember');
  await page.click('#f-remember');
  await expect(page.locator('#f-remember')).not.toBeChecked();
  await page.waitForTimeout(1000);

  await dispatch(background, { kind: 'session/stop' });

  const { events } = await dispatch<EventsRes>(background, {
    kind: 'events/get',
    sessionId,
  });
  const changes = events.filter(
    (e) => e.type === 'input' && e.payload?.descriptor?.id === 'f-remember',
  );
  // The value is "on" every time; only `checked` tells the changes apart.
  expect(changes.map((e) => e.payload?.checked)).toEqual([true, false, true, false]);
  for (const e of changes) {
    expect(e.payload.descriptor.text).toBe('Remember me');
  }
  const boxClick = events.find(
    (e) => e.type === 'click' && e.payload?.descriptor?.id === 'f-remember',
  );
  expect(boxClick?.payload.descriptor.text).toBe('Remember me');

  // The exported report says what happened, in order, by the control's name.
  const workspace = await context.newPage();
  await workspace.goto(extUrl(extensionId, `share.html?session=${sessionId}`));
  const opened = context.waitForEvent('page');
  await workspace.getByRole('link', { name: 'Full timeline' }).click();
  const sp = await opened;
  await sp.evaluate(() => {
    (window as any).__dl = null;
    chrome.downloads.download = (async (opts: { url: string; filename: string }) => {
      const buf = await fetch(opts.url).then((r) => r.arrayBuffer());
      (window as any).__dl = { name: opts.filename, bytes: Array.from(new Uint8Array(buf)) };
      return 1;
    }) as typeof chrome.downloads.download;
  });
  await sp.getByRole('button', { name: 'Full', exact: true }).click();
  await sp.getByRole('button', { name: /Download .zip/i }).click();
  await sp.waitForFunction(() => (window as any).__dl !== null, undefined, {
    timeout: 20_000,
  });
  const dl = (await sp.evaluate(() => (window as any).__dl)) as { bytes: number[] };
  const files = unzipSync(Uint8Array.from(dl.bytes));
  const reportKey = Object.keys(files).find((k) => k.endsWith('/report.md'));
  const report = new TextDecoder().decode(files[reportKey!]);
  const check = report.indexOf('] CHECK "Remember me" (#f-remember');
  const uncheck = report.indexOf('] UNCHECK "Remember me" (#f-remember');
  expect(check).toBeGreaterThan(-1);
  expect(uncheck).toBeGreaterThan(check);
  expect(report).not.toContain('CLICK "on"');
  expect(report).not.toContain('INPUT "on"');
});

test('names a box by its visible label even when ticking it removes the box', async ({
  context,
  background,
}) => {
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Demo');
  // A to-do list that drops an item once it is done, with a separate
  // label[for] that holds a hidden hint.
  await page.evaluate(() => {
    document.body.insertAdjacentHTML(
      'beforeend',
      '<ul id="todos"><li><input type="checkbox" id="todo-milk"></li></ul>' +
        '<label for="todo-milk">Buy milk <span style="display:none">(press x to delete)</span></label>',
    );
    const box = document.getElementById('todo-milk')!;
    box.addEventListener('change', () => box.closest('li')!.remove());
  });

  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<StartRes>(background, {
    kind: 'session/start',
    tabId,
  });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;
  await page.waitForTimeout(800);

  // click(), not check(): check() waits to see the box ticked, and it is gone.
  await page.click('#todo-milk');
  await expect(page.locator('#todo-milk')).toHaveCount(0);
  await page.waitForTimeout(1000);

  await dispatch(background, { kind: 'session/stop' });

  const { events } = await dispatch<EventsRes>(background, {
    kind: 'events/get',
    sessionId,
  });
  const change = events.find(
    (e) => e.type === 'input' && e.payload?.descriptor?.id === 'todo-milk',
  );
  expect(change?.payload.checked).toBe(true);
  expect(change?.payload.descriptor.text).toBe('Buy milk');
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

/** Export the stopped session through the full timeline and return its report.md. */
async function exportReport(
  context: import('@playwright/test').BrowserContext,
  extensionId: string,
  sessionId: string,
): Promise<string> {
  const workspace = await context.newPage();
  await workspace.goto(extUrl(extensionId, `share.html?session=${sessionId}`));
  const opened = context.waitForEvent('page');
  await workspace.getByRole('link', { name: 'Full timeline' }).click();
  const sp = await opened;
  await expect(sp.getByRole('button', { name: /Download .zip/i })).toBeVisible();
  await sp.evaluate(() => {
    (window as any).__dl = null;
    chrome.downloads.download = (async (opts: { url: string; filename: string }) => {
      const buf = await fetch(opts.url).then((r) => r.arrayBuffer());
      (window as any).__dl = { bytes: Array.from(new Uint8Array(buf)) };
      return 1;
    }) as typeof chrome.downloads.download;
  });
  await sp.getByRole('button', { name: 'Full', exact: true }).click();
  await sp.getByRole('button', { name: /Download .zip/i }).click();
  await sp.waitForFunction(() => (window as any).__dl !== null, undefined, { timeout: 20_000 });
  const dl = (await sp.evaluate(() => (window as any).__dl)) as { bytes: number[] };
  const files = unzipSync(Uint8Array.from(dl.bytes));
  const key = Object.keys(files).find((k) => k.endsWith('/report.md'));
  expect(key, 'zip contains report.md').toBeTruthy();
  return new TextDecoder().decode(files[key!]);
}

test('reports the app build from a meta tag and its change on redeploy', async ({
  context,
  background,
  extensionId,
}) => {
  const page = await context.newPage();
  await page.goto('/build.html');
  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<StartRes>(background, { kind: 'session/start', tabId });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;
  await expect.poll(() => eventCount(background, sessionId, 'app-build')).toBe(1);

  await page.click('#next');
  await expect(page).toHaveURL(/build-next\.html$/);
  await expect.poll(() => eventCount(background, sessionId, 'app-build')).toBe(2);
  await dispatch(background, { kind: 'session/stop' });

  const report = await exportReport(context, extensionId, sessionId);
  const header = report.split('\n').find((l) => l.includes('**App build:**'));
  expect(header, 'report header has an App build line').toBeTruthy();
  expect(header).toContain('changed during the recording');
  expect(header).toMatch(/1\.0\.0.*1\.1\.0/);
  expect(header).toContain('app-version');
  expect(report).toMatch(/> 🏷️ \[\d\d:\d\d\] App build `1\.1\.0` first seen/);
});

test('reports the app build from same-origin response headers and ignores third parties', async ({
  context,
  background,
  extensionId,
}) => {
  // Playwright-fulfilled responses still reach the extension's debugger with their headers.
  let hits = 0;
  await context.route('http://localhost:5319/api-build*', (route) =>
    route.fulfill({ status: 200, headers: { 'x-commit-sha': hits++ < 1 ? 'sha-aaa111' : 'sha-bbb222' }, body: 'ok' }),
  );
  await context.route('https://third-party.test/**', (route) =>
    route.fulfill({ status: 200, headers: { 'x-commit-sha': 'sha-third999' }, body: 'ok' }),
  );
  const page = await context.newPage();
  await page.goto('/');
  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<StartRes>(background, { kind: 'session/start', tabId });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;

  await page.evaluate(() => fetch('/api-build?1').then((r) => r.text()));
  await page.evaluate(() => fetch('https://third-party.test/x', { mode: 'no-cors' }).catch(() => {}));
  await page.evaluate(() => fetch('/api-build?2').then((r) => r.text()));
  // Wait until all three responses were recorded with their status (the debugger reports them last).
  await expect
    .poll(async () => {
      const { events } = await dispatch<EventsRes>(background, { kind: 'events/get', sessionId });
      return ['/api-build?1', 'third-party.test/x', '/api-build?2'].filter((u) =>
        events.some((e) => e.type === 'net-request' && e.payload.url.includes(u) && e.payload.status === 200),
      );
    })
    .toHaveLength(3);
  await dispatch(background, { kind: 'session/stop' });

  const report = await exportReport(context, extensionId, sessionId);
  const header = report.split('\n').find((l) => l.includes('**App build:**'));
  expect(header, 'report header has an App build line').toBeTruthy();
  expect(header).toContain('changed during the recording');
  expect(header).toMatch(/sha-aaa111.*sha-bbb222/);
  expect(header).toContain('x-commit-sha');
  expect(report, 'the third-party request was captured').toContain('third-party.test/x');
  expect(report).toMatch(/> 🏷️ \[\d\d:\d\d\] App build `sha-bbb222` first seen/);
  const buildLines = report.split('\n').filter((l) => /App build/.test(l)).join('\n');
  expect(buildLines).not.toContain('sha-third999');
});

async function eventsOf(
  background: Worker,
  sessionId: string,
  type: string,
) {
  const { events } = await dispatch<EventsRes>(background, { kind: 'events/get', sessionId });
  return events.filter((e) => e.type === type);
}

test('keeps reading build headers after a paused move to another origin', async ({
  context,
  background,
  extensionId,
}) => {
  await context.route('http://second-origin.test/**', (route) =>
    route.request().url().includes('/api')
      ? route.fulfill({ status: 200, headers: { 'x-commit-sha': 'sha-paused777' }, body: 'ok' })
      : route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><h1>Second</h1>' }),
  );
  const page = await context.newPage();
  await page.goto('/');
  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<StartRes>(background, { kind: 'session/start', tabId });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;

  await dispatch(background, { kind: 'session/pause' });
  await page.goto('http://second-origin.test/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Second');
  await dispatch(background, { kind: 'session/resume' });

  await page.evaluate(() => fetch('/api').then((r) => r.text()));
  await expect
    .poll(async () =>
      (await eventsOf(background, sessionId, 'net-request')).some(
        (e) => e.payload.url.includes('second-origin.test/api') && e.payload.status === 200,
      ),
    )
    .toBe(true);
  await dispatch(background, { kind: 'session/stop' });

  const report = await exportReport(context, extensionId, sessionId);
  const header = report.split('\n').find((l) => l.includes('**App build:**'));
  expect(header, 'report header has an App build line').toBeTruthy();
  expect(header).toContain('sha-paused777');
});

test('reads the meta tag and records interactions after a paused navigation', async ({
  context,
  background,
  extensionId,
}) => {
  const page = await context.newPage();
  await page.goto('/');
  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<StartRes>(background, { kind: 'session/start', tabId });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;

  await dispatch(background, { kind: 'session/pause' });
  await page.goto('/build.html');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Build demo');
  await dispatch(background, { kind: 'session/resume' });

  await expect.poll(() => eventCount(background, sessionId, 'app-build')).toBe(1);
  await page.locator('h1').click();
  await expect
    .poll(async () => (await eventsOf(background, sessionId, 'click')).length)
    .toBeGreaterThan(0);
  await dispatch(background, { kind: 'session/stop' });

  const report = await exportReport(context, extensionId, sessionId);
  const header = report.split('\n').find((l) => l.includes('**App build:**'));
  expect(header).toContain('1.0.0');
});

test('a plain pause and resume adds no nav event', async ({ context, background }) => {
  const page = await context.newPage();
  await page.goto('/');
  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<StartRes>(background, { kind: 'session/start', tabId });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;

  await dispatch(background, { kind: 'session/pause' });
  await dispatch(background, { kind: 'session/resume' });
  await page.locator('h1').click();
  await expect
    .poll(async () => (await eventsOf(background, sessionId, 'click')).length)
    .toBeGreaterThan(0);
  await dispatch(background, { kind: 'session/stop' }); // flushes buffered events
  expect(await eventCount(background, sessionId, 'nav')).toBe(0);
});

test('a tab that moved and closed while paused adds no nav event', async ({ context, background }) => {
  const page = await context.newPage();
  await page.goto('/');
  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<StartRes>(background, { kind: 'session/start', tabId });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;

  await dispatch(background, { kind: 'session/pause' });
  await page.goto('/build.html');
  await page.close();
  await expect
    .poll(() => background.evaluate((id) => chrome.tabs.get(id).then(() => true, () => false), tabId))
    .toBe(false);
  await dispatch(background, { kind: 'session/resume' });
  await dispatch(background, { kind: 'session/stop' }); // flushes buffered events
  expect(await eventCount(background, sessionId, 'nav')).toBe(0);
});

test('records the new page when an annotation was open before a paused navigation', async ({
  context,
  background,
}) => {
  const page = await context.newPage();
  await page.goto('/');
  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<StartRes>(background, { kind: 'session/start', tabId });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;

  const toggled = await dispatch<{ annotating: boolean }>(background, { kind: 'annotation/toggle' });
  expect(toggled.annotating).toBe(true);
  await dispatch(background, { kind: 'session/pause' });
  await page.goto('/build.html');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Build demo');
  await dispatch(background, { kind: 'session/resume' });

  await expect.poll(() => eventCount(background, sessionId, 'app-build')).toBe(1);
  await page.locator('h1').click();
  await expect.poll(() => eventCount(background, sessionId, 'click')).toBeGreaterThan(0);
  await dispatch(background, { kind: 'session/stop' });
});
