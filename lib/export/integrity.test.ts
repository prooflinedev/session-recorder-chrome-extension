import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { SessionBuilder } from '@/lib/fixtures/session-builder';
import { makeDefaultSettings } from '@/lib/session/settings';
import type { SessionEvent } from '@/lib/session/types';
import { buildBundle, buildZipBundle } from './bundle';
import { INTEGRITY_PATH, parseIntegrityManifest } from './integrity';
import { zipFiles } from './zip';

function fixture() {
  const settings = { ...makeDefaultSettings(), captureApiSpec: true };
  const source = new SessionBuilder({ settings, name: 'Checkout evidence' })
    .nav('https://app.example.com/checkout')
    .screenshot('nav')
    .annotation() // byte-identical to the screenshot, so both refs deduplicate
    .net('GET', 'https://api.example.com/cart', {
      status: 200,
      resBody: '{"total":10}',
    })
    .net('POST', 'https://api.example.com/checkout', {
      status: 500,
      reqBody: '{"coupon":"SAVE10"}',
      resBody: '{"error":"checkout failed"}',
    })
    .voice('The total is wrong', 1000, 2000)
    .video(2000, 4000)
    .file('invoice.pdf', 24)
    .build();
  const body = new Blob(['{"error":"checkout failed","detail":"full body"}'], { type: 'application/json' });
  source.assets.push({
    id: 'asset_full_response',
    sessionId: source.session.id,
    kind: 'net-body',
    mime: 'application/json',
    size: body.size,
    blob: body,
  });
  const request = source.events.find((event) => event.type === 'net-request' && event.payload.status === 500);
  if (request?.type !== 'net-request' || !request.payload.responseBody) throw new Error('Missing fixture request');
  request.payload.responseBody.assetId = 'asset_full_response';
  return source;
}

function decode(bytes: Uint8Array | undefined): unknown {
  expect(bytes).toBeDefined();
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function withExtractedReport(
  archive: Record<string, Uint8Array>,
  root: string,
  check: (directory: string) => Promise<void>,
): Promise<void> {
  const temp = await mkdtemp(join(tmpdir(), 'session-recorder-'));
  try {
    for (const [path, bytes] of Object.entries(archive)) {
      const target = join(temp, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, bytes);
    }
    await check(join(temp, root));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

function verify(directory: string, exitCode: number) {
  const script = fileURLToPath(new URL('../../scripts/verify-report.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script, '--json', directory], {
    encoding: 'utf8',
  });
  expect(result.status, result.stderr).toBe(exitCode);
  return JSON.parse(result.stdout);
}

describe('ZIP evidence integrity', () => {
  it.each(['L0', 'L1', 'L2', 'L3'] as const)(
    'covers every actual archive entry and surviving asset reference at %s',
    async (level) => {
      const source = fixture();
      const files = await buildZipBundle({ ...source, level });
      // Exercise an optional file supplied after bundle assembly.
      files.push({ path: 'report.html', text: '<p>שלום — checkout</p>' });
      const root = 'checkout-evidence';
      const archive = unzipSync(await zipFiles(files, root));
      const manifest = parseIntegrityManifest(decode(archive[`${root}/${INTEGRITY_PATH}`]));
      const paths = new Set(manifest.files.map((file) => file.path));
      expect([...paths].sort()).toEqual(
        Object.keys(archive)
          .filter((path) => path !== `${root}/${INTEGRITY_PATH}`)
          .map((path) => path.slice(root.length + 1))
          .sort(),
      );
      expect(paths.has('report.html')).toBe(true);
      expect(paths.has('network.har')).toBe(true);
      expect(paths.has('openapi.json')).toBe(true);
      expect(paths.has('files/invoice.pdf')).toBe(true);
      expect([...paths].some((path) => path.startsWith('network/'))).toBe(true);
      // An independent Node hash checks the final decompressed ZIP bytes, not
      // the same hash implementation that generated the manifest.
      for (const file of manifest.files) {
        const bytes = archive[`${root}/${file.path}`]!;
        expect(file.sizeBytes).toBe(bytes.byteLength);
        expect(file.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
      }
      const { events } = decode(archive[`${root}/session.json`]) as { events: SessionEvent[] };
      const annotation = events.find((event) => event.type === 'annotation');
      expect(annotation?.payload.screenshotAssetId).toBeDefined();
      const video = [...paths].some((path) => path.startsWith('video/'));
      expect(video).toBe(level === 'L0' || level === 'L1');
      if (level === 'L0') {
        const shot = events.find((event) => event.type === 'screenshot');
        expect(shot?.payload.assetId).toBe(annotation?.payload.screenshotAssetId);
        expect([...paths].filter((path) => path.startsWith('screenshots/'))).toHaveLength(1);
      }
      // Repackaging does not mutate the caller's list or add a second manifest.
      expect(files.some((file) => file.path === INTEGRITY_PATH)).toBe(false);

      await withExtractedReport(archive, root, async (directory) => {
        expect(verify(directory, 0)).toMatchObject({
          status: 'VERIFIED',
          files: { total: paths.size, verified: paths.size },
        });
        if (level !== 'L0') return;
        const screenshot = [...paths].find((path) => path.startsWith('screenshots/'))!;
        const changed = archive[`${root}/${screenshot}`]!.slice();
        changed[0] = changed[0]! ^ 1;
        await writeFile(join(directory, screenshot), changed);
        await rm(join(directory, 'files/invoice.pdf'));
        expect(verify(directory, 1).issues).toEqual(expect.arrayContaining([
          expect.objectContaining({ code: 'HASH_MISMATCH', path: screenshot }),
          expect.objectContaining({ code: 'MISSING_FILE', path: 'files/invoice.pdf' }),
          expect.objectContaining({ code: 'UNVERIFIED_REFERENCE', path: screenshot }),
        ]));
      });
    },
  );

  it('rejects archive-root traversal, duplicate paths and a preexisting manifest', async () => {
    const files = await buildBundle({ ...fixture(), level: 'L0' });
    await expect(zipFiles(files, '../escape')).rejects.toThrow(/root directory/);
    await expect(zipFiles([...files, files[0]!], 'checkout')).rejects.toThrow(/duplicate/);
    await expect(zipFiles([...files, { path: INTEGRITY_PATH, text: '{}' }], 'checkout')).rejects.toThrow(/reserved/);
  });

  it.each([
    { name: 'case-equivalent files', paths: ['files/Budget.pdf', 'files/budget.pdf'] },
    { name: 'case-equivalent directories', paths: ['files/a.txt', 'Files/b.txt'] },
    { name: 'file and directory conflicts', paths: ['files/A', 'files/a/body.txt'] },
    { name: 'manifest aliases', paths: ['Evidence-Integrity.json'] },
    { name: 'manifest as a directory', paths: ['evidence-integrity.json/entry.txt'] },
    { name: 'device names', paths: ['files/CON.txt'] },
    { name: 'trailing dots', paths: ['files/notes.'] },
    { name: 'oversized components', paths: [`files/${'a'.repeat(256)}.txt`] },
  ])('rejects ambiguous extraction paths with $name', async ({ paths }) => {
    const files = await buildBundle({ ...fixture(), level: 'L0' });
    const entries = paths.map((path) => ({ path, text: 'test' }));
    await expect(zipFiles([...files, ...entries], 'checkout')).rejects.toThrow();
    expect(() => parseIntegrityManifest({
      schemaVersion: 1,
      algorithm: 'sha256',
      files: [...files, ...entries].map(({ path }) => ({ path, sizeBytes: 1, sha256: 'a'.repeat(64) })),
    })).toThrow();
  });

  it('assigns portable ZIP paths to distinct attachments without changing regular bundle paths', async () => {
    const source = new SessionBuilder()
      .file('Invoice.pdf', 10)
      .file('invoice.pdf', 11)
      .file('AUX.txt', 12)
      .file('notes.csv.', 13)
      .file(`${'B'.repeat(255)}.pdf`, 14)
      .file(`${'b'.repeat(255)}.pdf`, 15)
      .build();
    const input = { ...source, level: 'L0' } as const;
    const hosted = await buildBundle(input);
    expect(hosted.map(({ path }) => path)).toContain('files/AUX.txt');
    expect(hosted.map(({ path }) => path)).toContain('files/invoice.pdf');

    const bundle = await buildZipBundle(input);
    const root = 'attachments';
    const archive = unzipSync(await zipFiles(bundle, root));
    const manifest = parseIntegrityManifest(decode(archive[`${root}/${INTEGRITY_PATH}`]));
    const paths = manifest.files.map(({ path }) => path).filter((path) => path.startsWith('files/'));
    expect(paths).toHaveLength(6);
    expect(paths).toEqual(expect.arrayContaining([
      'files/Invoice.pdf', 'files/invoice-2.pdf', 'files/_AUX.txt', 'files/notes.csv',
    ]));
    expect(paths.filter((path) => /^files\/b+(-2)?\.pdf$/i.test(path))).toHaveLength(2);
    expect(paths.every((path) => path.slice('files/'.length).length <= 180)).toBe(true);
    await withExtractedReport(archive, root, async (directory) => {
      expect(verify(directory, 0).references).toMatchObject({ checked: 6, verified: 6 });
    });
  });

  it('preserves an incomplete capture for diagnosis, while reporting unresolved evidence', async () => {
    const source = fixture();
    // Remove the screenshot AND its byte-identical annotation asset to model
    // a capture/storage gap before export. The report must still be exportable.
    const assets = source.assets.filter((asset) => asset.kind !== 'screenshot');
    const files = await buildZipBundle({ ...source, assets, level: 'L0' });
    const root = 'incomplete-capture';
    const archive = unzipSync(await zipFiles(files, root));
    const manifest = parseIntegrityManifest(decode(archive[`${root}/${INTEGRITY_PATH}`]));
    await withExtractedReport(archive, root, async (directory) => {
      const result = verify(directory, 1);
      expect(result.files.verified).toBe(manifest.files.length);
      expect(result.issues.filter((issue: { code: string }) => issue.code === 'UNRESOLVED_REFERENCE')).toHaveLength(2);
    });
  });
});
