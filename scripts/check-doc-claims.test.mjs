import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { checkDocClaims } from './check-doc-claims.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SOURCES = {
  'docs/sharing.md': [
    'Each attachment is limited to 25 MB. Upload and issue request identifiers are saved.',
    '**File GitHub issue** sends at most 60,000 characters of compact text evidence directly.',
    'Keep the share tab open. Each file must be at most 25 MiB and the bundle at most 20,000 files.',
  ].join('\n'),
  'lib/sharing/summary.ts': 'export const SUMMARY_INPUT_LIMIT = 60_000;\n',
  'lib/proofline/reports.ts': 'if (bytes.length > 25 * 1024 * 1024) throw new Error("25 MB");\n',
  'lib/sharing/cloudflare.ts': [
    'export const PAGES_FILE_LIMIT = 25 * 1024 * 1024;',
    'if (files.length > 20_000) throw new Error("20,000 files");',
  ].join('\n'),
};

function fixture(t, mutate = () => {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'g10-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = structuredClone(SOURCES);
  mutate(files);
  for (const [name, text] of Object.entries(files)) {
    const target = path.join(root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  }
  return root;
}

const ids = (violations) => violations.map((v) => v.id);

test('the real tree has no doc/source claim violations', () => {
  assert.deepEqual(checkDocClaims(repoRoot), []);
});

test('a changed documented number is reported with both values', (t) => {
  const root = fixture(t, (files) => {
    files['docs/sharing.md'] = files['docs/sharing.md'].replace('60,000', '61,000');
  });
  const violations = checkDocClaims(root);
  assert.deepEqual(ids(violations), ['summary-input-limit']);
  assert.match(violations[0].detail, /61000/);
  assert.match(violations[0].detail, /60000/);
});

test('a changed source literal is reported', (t) => {
  const root = fixture(t, (files) => {
    files['lib/sharing/cloudflare.ts'] = files['lib/sharing/cloudflare.ts']
      .replace('files.length > 20_000', 'files.length > 21_000');
  });
  assert.deepEqual(ids(checkDocClaims(root)), ['pages-bundle-files']);
});

test('comma, underscore, MB, MiB and byte expressions normalise to one value', (t) => {
  assert.deepEqual(checkDocClaims(fixture(t)), []);
});

test('a source factor with digit separators is fully captured, so an inflated limit is reported', (t) => {
  const root = fixture(t, (files) => {
    files['lib/sharing/cloudflare.ts'] = files['lib/sharing/cloudflare.ts'].replace(
      'PAGES_FILE_LIMIT = 25 * 1024 * 1024;',
      'PAGES_FILE_LIMIT = 25 * 1024 * 1024_000;',
    );
  });
  assert.deepEqual(ids(checkDocClaims(root)), ['pages-file-limit']);
});

test('a truthful underscore-grouped factor expression is not reported', (t) => {
  const root = fixture(t, (files) => {
    files['lib/sharing/cloudflare.ts'] = files['lib/sharing/cloudflare.ts'].replace(
      'PAGES_FILE_LIMIT = 25 * 1024 * 1024;',
      'PAGES_FILE_LIMIT = 25 * 1_024 * 1_024;',
    );
  });
  assert.deepEqual(checkDocClaims(root), []);
});

test('a configurable capture file cap drifting from the upload limit is not a violation', (t) => {
  const root = fixture(t, (files) => {
    files['lib/session/settings.ts'] = 'fileCapBytes: 10 * 1024 * 1024,\n';
  });
  assert.deepEqual(checkDocClaims(root), []);
});

test('malformed comma grouping in a documented number fails closed', (t) => {
  const root = fixture(t, (files) => {
    files['docs/sharing.md'] = files['docs/sharing.md'].replace('60,000', '6,0,0,0,0');
  });
  const violations = checkDocClaims(root);
  assert.deepEqual(ids(violations), ['summary-input-limit']);
  assert.match(violations[0].detail, /malformed number/);
});

test('a missing or duplicated doc phrase fails closed', (t) => {
  const missing = fixture(t, (files) => {
    files['docs/sharing.md'] = files['docs/sharing.md'].replace(
      'sends at most 60,000 characters of compact text evidence directly.', '',
    );
  });
  assert.deepEqual(ids(checkDocClaims(missing)), ['summary-input-limit']);

  const duplicate = fixture(t, (files) => {
    files['docs/sharing.md'] += '\nSends at most 60,000 characters again.\n';
  });
  assert.deepEqual(ids(checkDocClaims(duplicate)), ['summary-input-limit']);
});

test('CLI exits 0 on a consistent tree and 1 on a drifted tree', (t) => {
  const script = path.join(repoRoot, 'scripts', 'check-doc-claims.mjs');
  const good = spawnSync(process.execPath, [script, '--root', fixture(t)], { encoding: 'utf8' });
  assert.equal(good.status, 0, good.stdout + good.stderr);
  assert.match(good.stdout, /summary-input-limit: ok/);

  const bad = fixture(t, (files) => {
    files['docs/sharing.md'] = files['docs/sharing.md'].replace('60,000', '61,000');
  });
  const drifted = spawnSync(process.execPath, [script, '--root', bad], { encoding: 'utf8' });
  assert.equal(drifted.status, 1);
  assert.match(drifted.stdout, /summary-input-limit: FAIL/);
});

test('CLI rejects unknown arguments and a missing --root value', (t) => {
  const script = path.join(repoRoot, 'scripts', 'check-doc-claims.mjs');
  const root = fixture(t);
  const ok = spawnSync(process.execPath, [script, '--root', root], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);

  for (const arg of ['--nope', 'junk']) {
    const result = spawnSync(process.execPath, [script, arg], { encoding: 'utf8' });
    assert.notEqual(result.status, 0, `${arg} was silently ignored`);
    assert.match(result.stderr, new RegExp(`unknown argument: ${arg}`));
  }

  const missingValue = spawnSync(process.execPath, [script, '--root'], { encoding: 'utf8' });
  assert.notEqual(missingValue.status, 0);
  assert.match(missingValue.stderr, /--root requires a directory/);
});
