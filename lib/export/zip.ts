/**
 * Zip packaging for export bundles.
 *
 * Wraps fflate's callback-style `zip` in a Promise, prefixes every entry path
 * with the bundle root directory, and encodes text entries via `TextEncoder`.
 * Returns the finished archive as a `Uint8Array`.
 *
 * fflate's async `zip` compresses in Web Workers started from Blob URLs, which
 * never finish in Safari extension pages. There the archive is built on the
 * page's own thread one entry at a time with fflate's streaming `Zip`, storing
 * already-compressed media (JPEG, WebM, MP4, PNG) as is and yielding between
 * entries, so a large recording doesn't freeze the page.
 */

import { Zip, ZipDeflate, ZipPassThrough, zip, type Zippable } from 'fflate';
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
  if (sync) return zipInSteps(files, rootDir);
  const entries = buildZipEntries(files, rootDir, false);
  return await new Promise<Uint8Array>((resolve, reject) => {
    zip(entries, (err, data) => {
      if (err) reject(err);
      else resolve(data);
    });
  });
}

const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function zipInSteps(files: ExportFile[], rootDir: string): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let failure: Error | null = null;
  const archive = new Zip((err, chunk) => {
    if (err) failure = err;
    else chunks.push(chunk);
  });
  const enc = new TextEncoder();
  for (const file of files) {
    const path = `${rootDir}/${file.path}`;
    const data = file.bytes ?? enc.encode(file.text ?? '');
    const entry = STORED.test(file.path) ? new ZipPassThrough(path) : new ZipDeflate(path, { level: 6 });
    archive.add(entry);
    entry.push(data, true);
    if (failure) throw failure;
    await nextTask();
  }
  archive.end();
  if (failure) throw failure;
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
