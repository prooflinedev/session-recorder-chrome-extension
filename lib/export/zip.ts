/**
 * Zip packaging for export bundles.
 *
 * Wraps fflate's callback-style `zip` in a Promise, prefixes every entry path
 * with the bundle root directory, and encodes text entries via `TextEncoder`.
 * Returns the finished archive as a `Uint8Array`.
 *
 * fflate's async `zip` compresses in Web Workers started from Blob URLs, which
 * never finish in Safari extension pages. There the archive is built with
 * `zipSync`, storing already-compressed media (JPEG, WebM, MP4, PNG) as is so
 * the page stays responsive.
 */

import { zip, zipSync, type Zippable } from 'fflate';
import { capabilities } from '@/lib/platform';
import type { ExportFile } from './bundle';

const STORED = /\.(jpe?g|png|gif|webp|webm|m4a|mp4|ogg|zip|gz)$/i;

export function buildZipEntries(files: ExportFile[], rootDir: string, storeMedia: boolean): Zippable {
  const enc = new TextEncoder();
  const entries: Zippable = {};
  for (const file of files) {
    const path = `${rootDir}/${file.path}`;
    const data = file.bytes ?? enc.encode(file.text ?? '');
    entries[path] = storeMedia && STORED.test(file.path) ? [data, { level: 0 }] : data;
  }
  return entries;
}

export async function zipFiles(
  files: ExportFile[],
  rootDir: string,
  { sync = !capabilities.workerZip() }: { sync?: boolean } = {},
): Promise<Uint8Array> {
  if (sync) return zipSync(buildZipEntries(files, rootDir, true));
  const entries = buildZipEntries(files, rootDir, false);
  return await new Promise<Uint8Array>((resolve, reject) => {
    zip(entries, (err, data) => {
      if (err) reject(err);
      else resolve(data);
    });
  });
}
