/**
 * End-to-end verification of the headless Agent-First Keyframe API (`__srAgent`),
 * CDP-contended `captureVisibleTab` fallback, stalled-action + scoped DOM
 * snapshot indexing, untrusted-sender rejection, and `keyframes.json` ZIP export.
 */
import { unzipSync, strFromU8 } from 'fflate';
import type { SessionRecorderAgentApi } from '@/lib/messaging';
import type { KeyframeIndex } from '@/lib/session/types';
import { dispatch, expect, extUrl, tabIdForUrl, test } from './support';

const MODAL_FIXTURE_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Multi-Step Wizard Fixture</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 24px; background: #f4f5f7; }
    .backdrop-nav { margin-bottom: 16px; }
    .modal {
      background: #ffffff;
      border: 2px solid #1f2937;
      border-radius: 10px;
      padding: 20px;
      max-width: 520px;
      box-shadow: 0 12px 32px rgba(0,0,0,0.18);
    }
    .alert {
      color: #b91c1c;
      font-size: 13px;
      margin-top: 8px;
    }
  </style>
</head>
<body>
  <nav class="backdrop-nav">
    <button id="bg-feed-btn" type="button">Background Feed</button>
  </nav>

  <div data-sr-redact>
    <div role="alert">Internal session secret: sk_redact_777</div>
  </div>

  <div id="apply-wizard" class="modal" role="dialog" aria-modal="true">
    <h2 id="step-heading">Step 1 of 2 — Work Authorization</h2>

    <div>
      <label for="candidate-city">City</label>
      <input id="candidate-city" type="text" required />
    </div>

    <div>
      <label for="portal-pin">Portal Password</label>
      <input id="portal-pin" type="password" />
    </div>

    <fieldset>
      <legend>Authorized to work in the United States?</legend>
      <label><input type="radio" name="work_auth" value="yes" /> Yes</label>
      <label><input type="radio" name="work_auth" value="no" /> No</label>
    </fieldset>

    <div id="validation-slot"></div>

    <button id="wizard-next" data-testid="wizard-next" type="button">Next</button>
  </div>

  <script>
    document.getElementById('wizard-next').addEventListener('click', () => {
      const chosen = document.querySelector('input[name="work_auth"]:checked');
      const slot = document.getElementById('validation-slot');
      if (!chosen) {
        slot.innerHTML = '<div id="wizard-alert" class="alert" role="alert">Select work authorization before continuing.</div>';
        return;
      }
      slot.innerHTML = '';
      document.getElementById('step-heading').textContent = 'Step 2 of 2 — Review & Submit';
      document.body.style.background = '#dbeafe';
      document.getElementById('wizard-next').textContent = 'Submit Application';
    });
  </script>
</body>
</html>`;

test('__srAgent captures CDP-fallback keyframes, stalled modal DOM alerts, and keyframes.json without stealing tab focus', async ({
  context,
  background,
  extensionId,
}) => {
  const page = await context.newPage();
  const fixtureUrl = 'http://localhost:5319/agent-modal-fixture.html';

  // Active Playwright route interception attaches Fetch/Network over CDP on this
  // tab, exercising Session Recorder's degraded-debugger `captureVisibleTab` fallback.
  await page.route(fixtureUrl, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: MODAL_FIXTURE_HTML,
    });
  });

  await page.goto(fixtureUrl);
  await page.bringToFront();
  const tabId = await tabIdForUrl(background, fixtureUrl);

  // 1) Untrusted content-script / web-tab sender cannot invoke `agent/*`.
  await expect(
    dispatch(background, { kind: 'agent/getKeyframes' }, tabId),
  ).rejects.toThrow(/restricted to extension contexts/i);

  // 2) Start headless agent recording via `globalThis.__srAgent`.
  const started = await background.evaluate(async (targetTabId) => {
    const api = (
      globalThis as unknown as { __srAgent: SessionRecorderAgentApi }
    ).__srAgent;
    return api.start({
      tabId: targetTabId,
      settings: { screenshotPolicy: 'every-interaction' },
    });
  }, tabId);

  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;

  // Give the newly injected content script a beat to activate listeners.
  await page.waitForTimeout(400);

  // 3) Fill normal + sensitive fields, then trigger a stalled `Next` click.
  await page.locator('#candidate-city').fill('Los Angeles, CA');
  await page.locator('#portal-pin').fill('super-secret-pw-99');
  await page.getByTestId('wizard-next').click();
  await expect(page.locator('#wizard-alert')).toHaveText(
    'Select work authorization before continuing.',
  );

  // Allow the 500ms interaction screenshot debounce to capture/fold the DOM state.
  await page.waitForTimeout(750);

  await background.evaluate(async () => {
    const api = (
      globalThis as unknown as { __srAgent: SessionRecorderAgentApi }
    ).__srAgent;
    await api.mark('playbook-stall');
  });

  // 4) Silent stop: must NOT pop open `share.html` or steal focus from `page`.
  const stopped = await background.evaluate(async () => {
    const api = (
      globalThis as unknown as { __srAgent: SessionRecorderAgentApi }
    ).__srAgent;
    return api.stop({ openReportTab: false });
  });
  expect(stopped).toEqual({ ok: true, sessionId });
  await page.waitForTimeout(200);
  expect(
    context.pages().some((p) => p.url().includes('share.html')),
  ).toBe(false);

  // 5) Query surgical problem keyframes with inline JPEG data URLs.
  const problemIndex = (await background.evaluate(async (id) => {
    const api = (
      globalThis as unknown as { __srAgent: SessionRecorderAgentApi }
    ).__srAgent;
    return api.getKeyframes(id, {
      onlyProblems: true,
      includeDataUrls: true,
    });
  }, sessionId)) as KeyframeIndex | null;

  expect(problemIndex).not.toBeNull();
  expect(problemIndex!.schemaVersion).toBe(1);
  expect(problemIndex!.stalledActionCount).toBeGreaterThanOrEqual(1);
  expect(problemIndex!.keyframes.length).toBeGreaterThanOrEqual(1);

  // Never leak password values or [data-sr-redact] text anywhere in keyframes.
  const serialized = JSON.stringify(problemIndex);
  expect(serialized).not.toContain('super-secret-pw-99');
  expect(serialized).not.toContain('sk_redact_777');

  const stalledKf = problemIndex!.keyframes.find((k) =>
    k.reasons.includes('stalled-action'),
  )!;
  expect(stalledKf).toBeTruthy();
  expect(stalledKf.dataUrl).toMatch(/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/);
  expect(stalledKf.domSnapshot?.activeModal).toMatchObject({
    selector: '#apply-wizard',
    heading: 'Step 1 of 2 — Work Authorization',
    role: 'dialog',
  });
  expect(
    stalledKf.domSnapshot?.alerts.some((a) =>
      a.text.includes('Select work authorization before continuing.'),
    ),
  ).toBe(true);

  // Modal-first scoping excludes background page controls (#bg-feed-btn).
  const controlIds = (stalledKf.domSnapshot?.controls ?? []).map(
    (c) => c.descriptor.id ?? c.descriptor.selector,
  );
  expect(controlIds).not.toContain('bg-feed-btn');
  expect(controlIds).toContain('candidate-city');
  expect(controlIds).toContain('wizard-next');

  // 6) Verify exported ZIP bundle includes `keyframes.json`.
  const reportPage = await context.newPage();
  await reportPage.goto(extUrl(extensionId, `report.html?session=${sessionId}`));
  await expect(
    reportPage.getByRole('button', { name: /Download .zip/i }),
  ).toBeVisible();

  await reportPage.evaluate(() => {
    (window as unknown as { __dl?: unknown }).__dl = null;
    chrome.downloads.download = (async (opts: {
      url: string;
      filename: string;
    }) => {
      const buf = await fetch(opts.url).then((r) => r.arrayBuffer());
      (window as unknown as { __dl?: unknown }).__dl = {
        name: opts.filename,
        bytes: Array.from(new Uint8Array(buf)),
      };
      return 1;
    }) as typeof chrome.downloads.download;
  });

  await reportPage.getByRole('button', { name: /Download .zip/i }).click();
  await expect
    .poll(() =>
      reportPage.evaluate(
        () => Boolean((window as unknown as { __dl?: unknown }).__dl),
      ),
    )
    .toBe(true);

  const dl = (await reportPage.evaluate(
    () => (window as unknown as { __dl: { bytes: number[] } }).__dl,
  ))!;
  const unzipped = unzipSync(new Uint8Array(dl.bytes));
  const kfZipKey = Object.keys(unzipped).find((k) =>
    k.endsWith('/keyframes.json'),
  );
  expect(kfZipKey).toBeTruthy();

  const zippedKf = JSON.parse(strFromU8(unzipped[kfZipKey!]!)) as KeyframeIndex;
  expect(zippedKf.schemaVersion).toBe(1);
  expect(zippedKf.stalledActionCount).toBeGreaterThanOrEqual(1);
  await reportPage.close();

  // 7) Cleanup via `__srAgent.deleteSession` leaves zero lingering session data.
  const deleted = await background.evaluate(async (id) => {
    const api = (
      globalThis as unknown as { __srAgent: SessionRecorderAgentApi }
    ).__srAgent;
    await api.deleteSession(id);
    return api.getKeyframes(id);
  }, sessionId);
  expect(deleted).toBeNull();
});
