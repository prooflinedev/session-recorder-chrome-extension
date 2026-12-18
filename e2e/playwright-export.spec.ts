import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, extUrl, dispatch, tabIdForUrl } from './support';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

type StartRes = { ok: boolean; session?: { id: string }; error?: string };

test('generates and executes a runnable Playwright test against demo/checkout.html', async ({
  context,
  background,
  extensionId,
}) => {
  const page = await context.newPage();
  await page.goto('/checkout.html');
  await expect(page.getByLabel('Discount code')).toBeVisible();

  const tabId = await tabIdForUrl(background, 'http://localhost:5319/checkout.html');
  const started = await dispatch<StartRes>(background, {
    kind: 'session/start',
    tabId,
  });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;

  await page.waitForTimeout(800);
  await page.getByLabel('Discount code').fill('SAVE20');
  await page.waitForTimeout(1000);
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await page.waitForTimeout(300);
  await page.getByRole('button', { name: 'Continue to payment', exact: true }).click();
  await page.waitForTimeout(300);
  await dispatch(background, { kind: 'marker/add', name: 'Discount not reflected' });
  await dispatch(background, { kind: 'session/stop' });

  const report = await context.newPage();
  await report.goto(extUrl(extensionId, `report.html?session=${sessionId}`));
  await expect(report.locator('#playwright')).toBeVisible();

  await report.locator('#playwright').click();
  const panel = report.locator('#pw-panel');
  await expect(panel).toBeVisible();

  const codeText = (await panel.locator('.r-pw__code code').textContent()) ?? '';
  expect(codeText).toContain("import { test, expect } from '@playwright/test';");
  expect(codeText).toContain('await page.goto("http://localhost:5319/checkout.html");');
  expect(codeText).toContain('await page.getByLabel("Discount code").fill("SAVE20");');
  expect(codeText).toContain('await page.getByRole("button", { name: "Apply", exact: true }).click();');
  expect(codeText).toContain('MARKER: Discount not reflected');

  // Verify Copy button succeeds (navigator.clipboard.writeText resolves) and updates label
  const copyBtn = panel.locator('.r-pw__actions button').first();
  await expect(copyBtn).toHaveText('Copy');
  await copyBtn.click();
  await expect(copyBtn).toHaveText('Copied');

  // Verify Download .spec.ts produces the exact generated artifact
  const [download] = await Promise.all([
    report.waitForEvent('download'),
    panel.getByRole('button', { name: 'Download .spec.ts', exact: true }).click(),
  ]);

  const testResultsRoot = path.join(REPO_ROOT, 'test-results');
  mkdirSync(testResultsRoot, { recursive: true });
  const tempDir = mkdtempSync(path.join(testResultsRoot, 'pw-exec-'));

  try {
    const specPath = path.join(tempDir, 'repro.spec.ts');
    await download.saveAs(specPath);
    const downloadedCode = readFileSync(specPath, 'utf8');
    expect(downloadedCode).toBe(codeText);

    const configPath = path.join(tempDir, 'playwright.config.mjs');
    writeFileSync(
      configPath,
      [
        "import { defineConfig } from '@playwright/test';",
        'export default defineConfig({',
        "  testDir: '.',",
        "  testMatch: 'repro.spec.ts',",
        "  projects: [{ name: 'chromium', use: { channel: 'chromium', headless: true } }],",
        '});',
        '',
      ].join('\n'),
      'utf8',
    );

    const playwrightCli = require.resolve('@playwright/test/cli');
    const output = execFileSync(
      process.execPath,
      [playwrightCli, 'test', '--config', configPath],
      { cwd: tempDir, encoding: 'utf8' },
    );
    expect(output).toContain('1 passed');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('redacts sensitive fields in the generated Playwright test without exposing secrets', async ({
  context,
  background,
  extensionId,
}) => {
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.locator('#f-pass')).toBeVisible();

  const tabId = await tabIdForUrl(background, 'http://localhost:5319');
  const started = await dispatch<StartRes>(background, {
    kind: 'session/start',
    tabId,
  });
  expect(started.ok).toBe(true);
  const sessionId = started.session!.id;

  await page.waitForTimeout(800);
  await page.fill('#f-user', 'ada');
  await page.fill('#f-pass', 'hunter2');
  await page.waitForTimeout(1000);
  await page.click('#btn-get');
  await page.waitForTimeout(300);
  await dispatch(background, { kind: 'session/stop' });

  const report = await context.newPage();
  await report.goto(extUrl(extensionId, `report.html?session=${sessionId}`));
  await report.locator('#playwright').click();

  const panel = report.locator('#pw-panel');
  await expect(panel).toBeVisible();
  const codeText = (await panel.locator('.r-pw__code code').textContent()) ?? '';
  expect(codeText).not.toContain('hunter2');
  expect(codeText).not.toContain('«redacted»');
  expect(codeText).toContain('// TODO: supply value for redacted field');
  expect(codeText).toContain('process.env.');
});
