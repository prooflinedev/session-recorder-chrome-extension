import { describe, expect, it } from 'vitest';
import { unzipSync, strFromU8 } from 'fflate';
import { buildZipEntries, zipFiles } from './zip';

const files = [
  { path: 'report.md', text: '# Report' },
  { path: 'screenshots/01.jpg', bytes: new Uint8Array([1, 2, 3]) },
];

describe('zipFiles', () => {
  it('produces the same archive contents with the worker and the synchronous path', async () => {
    for (const sync of [false, true]) {
      const out = unzipSync(await zipFiles(files, 'session', { sync }));
      expect(Object.keys(out).sort()).toEqual(['session/report.md', 'session/screenshots/01.jpg']);
      expect(strFromU8(out['session/report.md']!)).toBe('# Report');
      expect([...out['session/screenshots/01.jpg']!]).toEqual([1, 2, 3]);
    }
  });

  it('stores media uncompressed on the synchronous path', () => {
    const entries = buildZipEntries(files, 'r', true);
    expect(Array.isArray(entries['r/screenshots/01.jpg'])).toBe(true);
    expect(Array.isArray(entries['r/report.md'])).toBe(false);
  });
});
