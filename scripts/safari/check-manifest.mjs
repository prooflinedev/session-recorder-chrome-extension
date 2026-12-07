#!/usr/bin/env node
/**
 * Checks the Safari build's manifest for what Safari rejects or ignores:
 * Chrome-only permissions and keys, a description over 112 characters, and a
 * missing page hook. Run after `pnpm build:safari`, or pass --build.
 */
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const dir = path.join(root, '.output/safari-mv3');
if (process.argv.includes('--build')) execSync(`${process.env.PNPM || 'pnpm'} build:safari`, { cwd: root, stdio: 'inherit' });

const manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
const problems = [];
const CHROME_ONLY_PERMISSIONS = ['sidePanel', 'debugger', 'offscreen', 'tabCapture', 'downloads'];
for (const p of manifest.permissions ?? []) {
  if (CHROME_ONLY_PERMISSIONS.includes(p)) problems.push(`permission "${p}" does not exist in Safari`);
}
for (const key of ['side_panel', 'minimum_chrome_version', 'externally_connectable']) {
  if (key in manifest) problems.push(`key "${key}" is not supported in Safari`);
}
for (const cs of manifest.content_scripts ?? []) {
  if ('match_about_blank' in cs) problems.push('content_scripts.match_about_blank is not supported in Safari');
}
if ((manifest.description ?? '').length > 112) problems.push(`description is ${manifest.description.length} characters; Safari allows 112`);
if (!manifest.browser_specific_settings?.safari?.strict_min_version) problems.push('browser_specific_settings.safari.strict_min_version is missing');
if (!existsSync(path.join(dir, 'page-hook.js'))) problems.push('page-hook.js is missing from the build');

if (problems.length) {
  console.error(`Safari manifest check failed:\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
console.log(`Safari manifest OK (${manifest.name} ${manifest.version})`);
