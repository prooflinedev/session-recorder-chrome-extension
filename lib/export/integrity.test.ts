import { describe, expect, it } from 'vitest';

import type { ExportFile } from './bundle';
import {
  buildIntegrityManifest,
  verifyIntegrityManifest,
} from './integrity';

describe('export integrity manifest', () => {
  it('hashes text and binary files in stable path order', async () => {
    const files: ExportFile[] = [
      { path: 'z.bin', bytes: new Uint8Array([0, 1, 255]) },
      { path: 'a.txt', text: 'hello\n' },
    ];

    const manifest = await buildIntegrityManifest(files);

    expect(manifest).toMatchObject({
      format: 'proofline.session-integrity',
      version: 1,
      algorithm: 'SHA-256',
    });
    expect(manifest.files.map((entry) => entry.path)).toEqual(['a.txt', 'z.bin']);
    expect(manifest.files[0]?.bytes).toBe(6);
    expect(manifest.files[0]?.sha256).toBe(
      '5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03',
    );
  });

  it('sorts manifest paths by locale-independent code point order', async () => {
    const files: ExportFile[] = [
      { path: 'b.txt', text: 'lower b' },
      { path: 'A.txt', text: 'upper a' },
      { path: 'a.txt', text: 'lower a' },
      { path: 'B.txt', text: 'upper b' },
    ];

    const manifest = await buildIntegrityManifest(files);

    expect(manifest.files.map((entry) => entry.path)).toEqual([
      'A.txt',
      'B.txt',
      'a.txt',
      'b.txt',
    ]);
  });

  it('verifies unchanged files and reports tampering or removal', async () => {
    const files: ExportFile[] = [
      { path: 'report.md', text: '# Original\n' },
      { path: 'asset.bin', bytes: new Uint8Array([1, 2, 3]) },
    ];
    const manifest = await buildIntegrityManifest(files);
    expect(await verifyIntegrityManifest(manifest, files)).toEqual([]);

    expect(
      await verifyIntegrityManifest(manifest, [
        { path: 'report.md', text: '# Modified\n' },
      ]),
    ).toEqual(['asset.bin: missing', 'report.md: hash mismatch']);

    expect(
      await verifyIntegrityManifest(manifest, [
        ...files,
        { path: 'unexpected.txt', text: 'added later' },
      ]),
    ).toEqual(['unexpected.txt: unexpected']);
  });

  it('does not include the manifest itself and rejects unsafe or duplicate paths', async () => {
    await expect(
      buildIntegrityManifest([{ path: 'MANIFEST.json', text: 'old' }]),
    ).resolves.toMatchObject({ files: [] });
    await expect(
      buildIntegrityManifest([{ path: '../outside.txt', text: 'nope' }]),
    ).rejects.toThrow('unsafe path');
    await expect(
      buildIntegrityManifest([
        { path: 'same.txt', text: 'one' },
        { path: 'same.txt', text: 'two' },
      ]),
    ).rejects.toThrow('duplicate path');
  });
});
