import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  INTEGRITY_PATH, isEvidencePath, parseIntegrityManifest, prepareIntegrityEntries,
} from '../lib/export/integrity.ts';
import { verifyReport } from './verify-report.mjs';

const digest = async (bytes) => createHash('sha256').update(bytes).digest('hex');
const manifestPath = (root) => join(root, INTEGRITY_PATH);
const screenshot = 'screenshots/001-0004.jpg';
const attachment = 'files/invoice.pdf';
const network = 'network/001-api-body.json';
const cli = fileURLToPath(new URL('./verify-report.mjs', import.meta.url));

function fixture(events = [
  { type: 'screenshot', payload: { assetId: screenshot } },
  { type: 'annotation', payload: { screenshotAssetId: screenshot } },
  { type: 'file-attached', payload: { assetId: attachment } },
  { type: 'net-request', payload: { responseBody: { assetId: network } } },
  { type: 'video-segment', payload: { tStart: 0, tEnd: 1000 } },
  { type: 'voice-segment', payload: { transcript: 'hello' } },
  { type: 'file-captured', payload: { metadataOnly: true, fileName: 'large.csv' } },
  { type: 'net-request', payload: { requestBody: { present: true, text: '{}' } } },
]) {
  return [
    { path: 'report.md', text: 'Checkout: שלום 🌍\n' },
    { path: 'session.json', text: JSON.stringify({ session: {}, events }) },
    { path: 'MANIFEST.md', text: '# Assets\n' },
    { path: 'transcript.json', text: '[]' },
    { path: 'network.har', text: '{}' },
    { path: 'openapi.json', text: '{}' },
    { path: 'report.html', text: '<html>Checkout</html>' },
    { path: screenshot, bytes: Uint8Array.of(0, 255, 127, 10) },
    { path: attachment, bytes: new Uint8Array(0) },
    { path: network, text: '{"ok":true}' },
  ];
}

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'proofline-integrity-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function writeBundle(t, files = fixture()) {
  const root = await directory(t);
  const entries = await prepareIntegrityEntries(files, digest);
  for (const [path, bytes] of entries) {
    const full = join(root, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, bytes);
  }
  return { root, entries };
}

async function editManifest(root, change) {
  const manifest = JSON.parse(await readFile(manifestPath(root), 'utf8'));
  change(manifest);
  await writeFile(manifestPath(root), JSON.stringify(manifest));
}

const run = (root, ...args) => spawnSync(process.execPath,
  [cli, ...args, root], { encoding: 'utf8' });
const codes = (result) => result.issues.map((issue) => issue.code);

test('manifest describes exact UTF-8 and binary bytes, with deterministic sorted paths', async () => {
  const files = fixture();
  const a = await prepareIntegrityEntries(files, digest);
  const b = await prepareIntegrityEntries([...files].reverse(), digest);
  assert.deepEqual(a.get(INTEGRITY_PATH), b.get(INTEGRITY_PATH));
  const manifest = parseIntegrityManifest(JSON.parse(new TextDecoder().decode(a.get(INTEGRITY_PATH))));
  assert.equal(manifest.files.length, files.length);
  assert.deepEqual(manifest.files.map((file) => file.path), [...files.map((file) => file.path)].sort());
  for (const file of manifest.files) {
    const bytes = a.get(file.path);
    assert.equal(file.sizeBytes, bytes.byteLength);
    assert.equal(file.sha256, await digest(bytes));
  }
  assert.equal(manifest.files.find((file) => file.path === attachment).sha256,
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.ok(manifest.files.find((file) => file.path === 'report.md').sizeBytes > files[0].text.length);
});

test('invalid producer paths and duplicates are refused before hashing', async () => {
  for (const path of ['../escape', '/absolute', 'files/../secret', 'files\\x', 'C:/x', 'files//x', 'files/x\n', INTEGRITY_PATH, 'report.md']) {
    let calls = 0;
    await assert.rejects(prepareIntegrityEntries([...fixture(), { path, text: 'bad' }], async (bytes) => {
      calls += 1;
      return digest(bytes);
    }));
    assert.equal(calls, 0, path);
  }
  assert.ok(isEvidencePath('files/Hello-World_2.csv'));
});

test('known-good directory verifies every manifest file and repeated asset reference', async (t) => {
  const { root } = await writeBundle(t);
  const result = await verifyReport(root);
  assert.deepEqual(result, { status: 'VERIFIED', files: { total: 10, verified: 10 },
    references: { evaluated: true, checked: 4, verified: 4 }, issues: [] });
  const command = run(root, '--json');
  assert.equal(command.status, 0, command.stderr);
  assert.deepEqual(JSON.parse(command.stdout), result);
  assert.match(run(root).stdout, /Unsigned manifest/);
});

test('same-size modification is a hash mismatch; missing assets fail references', async (t) => {
  const { root } = await writeBundle(t);
  await writeFile(join(root, screenshot), Uint8Array.of(0, 255, 126, 10));
  await rm(join(root, attachment));
  const result = await verifyReport(root);
  assert.equal(result.status, 'INVALID');
  assert.deepEqual(result.files, { total: 10, verified: 8 });
  assert.deepEqual(result.references, { evaluated: true, checked: 4, verified: 1 });
  assert.ok(result.issues.some((issue) => issue.code === 'HASH_MISMATCH' && issue.path === screenshot));
  assert.ok(result.issues.some((issue) => issue.code === 'MISSING_FILE' && issue.path === attachment));
  assert.equal(result.issues.filter((issue) => issue.code === 'UNVERIFIED_REFERENCE').length, 3);
  assert.equal(run(root, '--json').status, 1);
});

test('size changes are distinguished from same-size hash changes', async (t) => {
  const { root } = await writeBundle(t);
  await writeFile(join(root, 'report.md'), 'shorter');
  assert.ok(codes(await verifyReport(root)).includes('SIZE_MISMATCH'));
});

test('legacy exports remain explicitly unverified, with non-success exit', async (t) => {
  const { root } = await writeBundle(t);
  await rm(manifestPath(root));
  const result = await verifyReport(root);
  assert.equal(result.status, 'UNVERIFIED');
  assert.equal(result.references.evaluated, false);
  assert.equal(run(root, '--json').status, 2);
});

test('missing roots and manifest directories are invalid, not legacy exports', async (t) => {
  const root = await directory(t);
  assert.equal((await verifyReport(join(root, 'missing'))).status, 'INVALID');
  await mkdir(manifestPath(root));
  assert.ok(codes(await verifyReport(root)).includes('UNSAFE_FILE'));
});

test('malformed, unsupported, duplicate, unsafe and conflicting manifest entries fail closed', async (t) => {
  const cases = [
    (m) => { m.schemaVersion = 2; },
    (m) => { m.algorithm = 'md5'; },
    (m) => { m.files = []; },
    (m) => { m.files[0].sha256 = 'a'.repeat(64) + '\n'; },
    (m) => { m.files[0].sizeBytes = -1; },
    (m) => { m.files[0].sizeBytes = Number.MAX_SAFE_INTEGER + 1; },
    (m) => { m.files.push(m.files[0]); },
    (m) => { m.files.push({ ...m.files[0], path: '../outside' }); },
    (m) => { m.files.push({ ...m.files[0], path: INTEGRITY_PATH }); },
    (m) => { m.files.push({ ...m.files[0], path: `${INTEGRITY_PATH}/child` }); },
    (m) => { m.files.push({ ...m.files[0], path: 'report.md/child' }); },
  ];
  for (const mutate of cases) {
    const { root } = await writeBundle(t);
    await editManifest(root, mutate);
    const result = await verifyReport(root);
    assert.deepEqual(result.issues, [{ code: 'INVALID_MANIFEST', path: INTEGRITY_PATH }]);
    assert.equal(result.files.verified, 0);
  }
  const { root } = await writeBundle(t);
  await writeFile(manifestPath(root), '{');
  assert.ok(codes(await verifyReport(root)).includes('INVALID_MANIFEST'));
});

test('unlisted references, raw capture IDs and required screenshot fields fail despite correct file hashes', async (t) => {
  const { root } = await writeBundle(t, fixture([
    { type: 'screenshot', payload: { assetId: 'original_capture_asset_id' } },
    { type: 'screenshot', payload: {} },
    { type: 'file-attached', payload: { assetId: 'files/unlisted.txt' } },
    { type: 'net-request', payload: { responseBody: { assetId: 'report.md' } } },
  ]));
  await writeFile(join(root, 'files/unlisted.txt'), 'not in manifest');
  const result = await verifyReport(root);
  assert.equal(result.status, 'INVALID');
  assert.equal(result.files.total, result.files.verified);
  assert.equal(result.references.checked, 4);
  assert.deepEqual(codes(result), ['UNRESOLVED_REFERENCE', 'INVALID_REFERENCE', 'UNRESOLVED_REFERENCE', 'UNRESOLVED_REFERENCE']);
});

test('optional references removed during trimming, metadata-only files and transcript-only voice are valid', async (t) => {
  const { root } = await writeBundle(t, fixture([
    { type: 'video-segment', payload: {} },
    { type: 'file-captured', payload: { metadataOnly: true } },
    { type: 'voice-segment', payload: { transcript: 'voice' } },
    { type: 'annotation', payload: {} },
    { type: 'net-request', payload: { requestBody: { text: '{}' } } },
    { type: 'note', payload: { text: '../not-a-reference' } },
  ]));
  const result = await verifyReport(root);
  assert.equal(result.status, 'VERIFIED');
  assert.deepEqual(result.references, { evaluated: true, checked: 0, verified: 0 });
});

test('malformed events and invalid optional references fail rather than being skipped', async (t) => {
  const { root } = await writeBundle(t, fixture([
    null, { type: 'net-request', payload: { responseBody: 'not-an-object' } },
    { type: '', payload: {} },
    { type: 'voice-segment', payload: { assetId: null } },
  ]));
  const result = await verifyReport(root);
  assert.equal(result.status, 'INVALID');
  assert.deepEqual(codes(result), ['INVALID_EVENT', 'INVALID_EVENT', 'INVALID_EVENT', 'INVALID_REFERENCE']);
});

test('invalid session JSON, UTF-8 and export envelopes fail even with matching checksums', async (t) => {
  for (const session of [
    { text: '{' },
    { bytes: Uint8Array.of(255) },
    { text: '{}' },
    { text: '{"events":[]}' },
    { text: '{"session":null,"events":[]}' },
  ]) {
    const { root } = await writeBundle(t, fixture().map((file) => file.path === 'session.json' ? { path: file.path, ...session } : file));
    const result = await verifyReport(root);
    assert.equal(result.status, 'INVALID');
    assert.ok(codes(result).includes('INVALID_SESSION'));
    assert.equal(result.references.evaluated, false);
  }
});

test('a session with no exported events has no references to verify', async (t) => {
  const { root } = await writeBundle(t, fixture([]));
  const result = await verifyReport(root);
  assert.equal(result.status, 'VERIFIED');
  assert.deepEqual(result.references, { evaluated: true, checked: 0, verified: 0 });
});

test('long issue lists keep exact counts but cap CLI diagnostics', async (t) => {
  const events = Array.from({ length: 125 }, () => ({ type: 'screenshot', payload: {} }));
  const { root } = await writeBundle(t, fixture(events));
  const command = run(root, '--json');
  assert.equal(command.status, 1, command.stderr);
  const result = JSON.parse(command.stdout);
  assert.equal(result.status, 'INVALID');
  assert.deepEqual(result.references, { evaluated: true, checked: events.length, verified: 0 });
  assert.equal(result.issues.length, 100);
  assert.equal(result.issuesOmitted, 25);
  assert.deepEqual(result.issues.at(-1), { eventIndex: 99, field: 'assetId', code: 'INVALID_REFERENCE' });
  assert.match(run(root).stdout, /Additional issues: 25/);
});

test('a corrupt session is not parsed, even if its JSON would otherwise be valid', async (t) => {
  const { root } = await writeBundle(t);
  await writeFile(join(root, 'session.json'), '{"events":[]}');
  const result = await verifyReport(root);
  assert.equal(result.references.evaluated, false);
  assert.ok(codes(result).includes('SIZE_MISMATCH'));
});

test('symlinks to files, directories, manifest and report root are refused', { skip: process.platform === 'win32' }, async (t) => {
  const outside = await directory(t);
  const { root, entries } = await writeBundle(t);
  await writeFile(join(outside, 'shot.jpg'), entries.get(screenshot));
  await rm(join(root, screenshot));
  await symlink(join(outside, 'shot.jpg'), join(root, screenshot));
  assert.ok((await verifyReport(root)).issues.some((issue) => issue.code === 'UNSAFE_FILE' && issue.path === screenshot));
  await mkdir(join(outside, 'network'));
  await writeFile(join(outside, network), entries.get(network));
  await rm(join(root, 'network'), { recursive: true });
  await symlink(join(outside, 'network'), join(root, 'network'));
  assert.ok((await verifyReport(root)).issues.some((issue) => issue.code === 'UNSAFE_FILE' && issue.path === network));
  await writeFile(join(outside, INTEGRITY_PATH), entries.get(INTEGRITY_PATH));
  await rm(manifestPath(root));
  await symlink(join(outside, INTEGRITY_PATH), manifestPath(root));
  assert.ok(codes(await verifyReport(root)).includes('UNSAFE_FILE'));
  await symlink(root, join(outside, 'linked-root'));
  assert.ok(codes(await verifyReport(join(outside, 'linked-root'))).includes('UNSAFE_ROOT'));
});

test('the JSON size limit applies to both manifest and session data', async (t) => {
  const tooLarge = 64 * 1024 * 1024 + 1;
  const session = await writeBundle(t);
  await truncate(join(session.root, 'session.json'), tooLarge);
  await editManifest(session.root, (manifest) => {
    manifest.files.find((file) => file.path === 'session.json').sizeBytes = tooLarge;
  });
  const result = await verifyReport(session.root);
  assert.equal(result.status, 'INVALID');
  assert.equal(result.references.evaluated, false);
  assert.deepEqual(result.issues, [{ code: 'JSON_SIZE_LIMIT', path: 'session.json' }]);

  const { root } = await writeBundle(t);
  await truncate(manifestPath(root), tooLarge);
  assert.deepEqual((await verifyReport(root)).issues, [{ code: 'JSON_SIZE_LIMIT', path: INTEGRITY_PATH }]);
});

test('a missing manifest entry is not substituted by an extra file', async (t) => {
  const { root } = await writeBundle(t);
  await editManifest(root, (m) => { m.files = m.files.filter((file) => file.path !== 'session.json'); });
  assert.ok(codes(await verifyReport(root)).includes('INVALID_MANIFEST'));
});

test('unlisted files are ignored when listed entries verify', async (t) => {
  const { root } = await writeBundle(t);
  await writeFile(join(root, 'notes.txt'), 'local notes');
  await writeFile(join(root, 'files', 'extra.txt'), 'unlisted attachment');
  const result = await verifyReport(root);
  assert.equal(result.status, 'VERIFIED');
  assert.deepEqual(result.files, { total: 10, verified: 10 });
});

test('CLI usage errors have a distinct exit code', () => {
  const result = spawnSync(process.execPath, [cli], { encoding: 'utf8' });
  assert.equal(result.status, 64);
  assert.match(result.stderr, /Usage:/);
});

test('CLI runs through a symlink to the trusted script', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await directory(t);
  const linkedCli = join(dir, 'verify.mjs');
  await symlink(cli, linkedCli);
  const result = spawnSync(process.execPath, [linkedCli, '--json', dir], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.equal(JSON.parse(result.stdout).status, 'UNVERIFIED');
});

test('directory/file conflicts and missing required paths are rejected before any hashing', async () => {
  for (const files of [
    [...fixture(), { path: 'report.md/child', text: 'conflict' }],
    [...fixture(), { path: `${INTEGRITY_PATH}/child`, text: 'conflict' }],
    fixture().filter((file) => file.path !== 'report.md'),
  ]) {
    let calls = 0;
    await assert.rejects(prepareIntegrityEntries(files, async (bytes) => {
      calls += 1;
      return digest(bytes);
    }));
    assert.equal(calls, 0);
  }
});

test('case-renamed entries are not accepted as the original file', async (t) => {
  const { root, entries } = await writeBundle(t);
  await rm(join(root, attachment));
  await writeFile(join(root, 'files/INVOICE.pdf'), entries.get(attachment));
  const result = await verifyReport(root);
  assert.ok(result.issues.some((issue) => issue.code === 'MISSING_FILE' && issue.path === attachment));
});

test('Web Crypto and the streamed Node verifier agree on a large binary subarray', async (t) => {
  const buffer = new Uint8Array(8 * 1024 * 1024 + 2);
  buffer.fill(17);
  buffer[0] = 123;
  buffer[buffer.length - 1] = 211;
  const files = [...fixture(), { path: 'video/large.webm', bytes: buffer.subarray(1, -1) }];
  const root = await directory(t);
  const entries = await prepareIntegrityEntries(files, async (bytes) =>
    Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex'));
  for (const [path, bytes] of entries) {
    const full = join(root, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, bytes);
  }
  const result = await verifyReport(root);
  assert.equal(result.status, 'VERIFIED');
  assert.equal(result.files.verified, files.length);
});
