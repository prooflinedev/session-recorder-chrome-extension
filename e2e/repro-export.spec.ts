/**
 * Records a checkout flow on the demo store, exports it through the side-panel
 * Download button, then runs the zip's `repro.spec.ts` as its own Playwright
 * test against the same demo server. The generated script must replay every
 * recorded step.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { unzipSync } from 'fflate';
import { test, expect, extUrl, dispatch, tabIdForUrl } from './support';

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('exports a Playwright script that replays the recorded checkout', async ({
  context,
  background,
  extensionId,
}) => {
  const page = await context.newPage();
  await page.goto('/checkout.html');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

  const tabId = await tabIdForUrl(background, 'http://localhost:5319/checkout.html');
  const started = await dispatch<{ ok: boolean; session?: { id: string } }>(
    background,
    {
      kind: 'session/start',
      tabId,
    },
  );
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;
  await page.waitForTimeout(800);

  // The demo's bug: SAVE20 reports success but the total stays $120.00.
  await page.getByLabel('Discount code').fill('SAVE20');
  await page.getByRole('button', { name: 'Apply' }).click();
  await expect(page.locator('#promo-status')).toContainText('SAVE20 applied');
  await dispatch(background, { kind: 'note/add', text: 'Total is still $120.00' });
  await page.getByRole('button', { name: 'Continue to payment' }).click();
  await page.waitForTimeout(400);
  await dispatch(background, { kind: 'session/stop' });

  // Download the Full export through the real side-panel button.
  const workspace = await context.newPage();
  await workspace.goto(extUrl(extensionId, `share.html?session=${sessionId}`));
  const opened = context.waitForEvent('page');
  await workspace.getByRole('link', { name: 'Full timeline' }).click();
  const sp = await opened;
  await sp.evaluate(() => {
    (window as any).__dl = null;
    chrome.downloads.download = (async (opts: { url: string }) => {
      const buf = await fetch(opts.url).then((r) => r.arrayBuffer());
      (window as any).__dl = Array.from(new Uint8Array(buf));
      return 1;
    }) as typeof chrome.downloads.download;
  });
  await sp.getByRole('button', { name: 'Full', exact: true }).click();
  await sp.getByRole('button', { name: /Download .zip/i }).click();
  await sp.waitForFunction(() => (window as any).__dl !== null, undefined, {
    timeout: 20_000,
  });
  const bytes = (await sp.evaluate(() => (window as any).__dl)) as number[];
  const files = unzipSync(Uint8Array.from(bytes));
  const key = Object.keys(files).find((k) => k.endsWith('/repro.spec.ts'));
  expect(key, 'zip contains repro.spec.ts').toBeTruthy();
  const script = new TextDecoder().decode(files[key!]);

  expect(script).toContain('await page.goto(url("/checkout.html"));');
  expect(script).toContain(
    'getByRole("textbox", { name: "Discount code", exact: true }).fill("SAVE20")',
  );
  expect(script).toContain(
    'getByRole("button", { name: "Apply", exact: true }).click()',
  );
  expect(script).toMatch(/Note: Total is still \$120\.00/);
  expect(script.indexOf('Note: Total')).toBeLessThan(
    script.indexOf('Continue to payment'),
  );

  // Run the exported script as a test of its own, in a folder that links the
  // project's dependencies so `@playwright/test` resolves.
  const dir = mkdtempSync(path.join(tmpdir(), 'repro-replay-'));
  symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  writeFileSync(path.join(dir, 'repro.spec.ts'), script);
  writeFileSync(
    path.join(dir, 'playwright.config.mjs'),
    "export default { testDir: '.', testMatch: '**/repro.spec.ts', reporter: 'list', use: { actionTimeout: 10000 } };\n",
  );
  const { stdout } = await run(
    process.execPath,
    [
      path.join(root, 'node_modules', '@playwright', 'test', 'cli.js'),
      'test',
      '--config',
      path.join(dir, 'playwright.config.mjs'),
    ],
    { cwd: dir, env: { ...process.env, REPRO_BASE_URL: 'http://localhost:5319' } },
  ).catch((error: { stdout?: string; stderr?: string }) => {
    throw new Error(
      `repro.spec.ts failed:\n${error.stdout ?? ''}\n${error.stderr ?? ''}`,
    );
  });
  expect(stdout).toContain('1 passed');
});
