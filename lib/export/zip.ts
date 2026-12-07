/**
 * Zip packaging for export bundles.
 *
 * Wraps fflate's callback-style `zip` in a Promise, prefixes every entry path
 * with the bundle root directory, and hashes the final encoded evidence.
 * Returns the finished archive as a `Uint8Array`. Callers own the file bytes and
 * keep them stable until this promise settles.
 */

import { zip } from 'fflate';
import { sha256Hex } from '@/lib/util/hash';
import { isEvidencePath, prepareIntegrityEntries } from './integrity';
import type { ExportFile } from './bundle';

export async function zipFiles(
  files: ExportFile[],
  rootDir: string,
): Promise<Uint8Array> {
  if (!isEvidencePath(rootDir) || rootDir.includes('/')) {
    throw new Error('Invalid evidence export root directory.');
  }
  const filesWithIntegrity = await prepareIntegrityEntries(files, sha256Hex);
  const entries: Record<string, Uint8Array> = {};
  for (const [path, data] of filesWithIntegrity) {
    entries[`${rootDir}/${path}`] = data;
  }

  return await new Promise<Uint8Array>((resolve, reject) => {
    zip(entries, (err, data) => {
      if (err) reject(err);
      else resolve(data);
    });
  });
}
