/**
 * Deterministic integrity metadata for exported session bundles.
 *
 * The manifest deliberately excludes itself. Including the manifest's own hash
 * would create a circular value and make the export non-deterministic. A
 * consumer can hash every listed bundle entry and compare it with the recorded
 * value without trusting the human-readable report.
 */

import type { ExportFile } from './bundle';
import { sha256Hex } from '@/lib/util/hash';

export const INTEGRITY_MANIFEST_PATH = 'MANIFEST.json';
export const INTEGRITY_MANIFEST_VERSION = 1;
export const INTEGRITY_HASH_ALGORITHM = 'SHA-256';

export interface IntegrityManifestEntry {
  path: string;
  bytes: number;
  sha256: string;
}

export interface IntegrityManifest {
  format: 'proofline.session-integrity';
  version: typeof INTEGRITY_MANIFEST_VERSION;
  algorithm: typeof INTEGRITY_HASH_ALGORITHM;
  files: IntegrityManifestEntry[];
}

function fileBytes(file: ExportFile): Uint8Array {
  return file.bytes ?? new TextEncoder().encode(file.text ?? '');
}

function assertSafePath(path: string): void {
  if (
    !/^[a-zA-Z0-9_./-]+$/.test(path) ||
    path.startsWith('/') ||
    path.split('/').some((part) => part === '.' || part === '..') ||
    path.startsWith('_')
  ) {
    throw new Error(`Cannot create an integrity manifest for unsafe path: ${path}`);
  }
}

/** Build deterministic hashes for every exported file except MANIFEST.json. */
export async function buildIntegrityManifest(
  files: readonly ExportFile[],
): Promise<IntegrityManifest> {
  const seen = new Set<string>();
  const entries: IntegrityManifestEntry[] = [];

  for (const file of files) {
    assertSafePath(file.path);
    if (seen.has(file.path)) {
      throw new Error(`Cannot create an integrity manifest for duplicate path: ${file.path}`);
    }
    seen.add(file.path);
    if (file.path === INTEGRITY_MANIFEST_PATH) continue;

    const bytes = fileBytes(file);
    entries.push({
      path: file.path,
      bytes: bytes.byteLength,
      sha256: await sha256Hex(bytes),
    });
  }

  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    format: 'proofline.session-integrity',
    version: INTEGRITY_MANIFEST_VERSION,
    algorithm: INTEGRITY_HASH_ALGORITHM,
    files: entries,
  };
}

/** Verify the files covered by a manifest, returning every mismatch. */
export async function verifyIntegrityManifest(
  manifest: IntegrityManifest,
  files: readonly ExportFile[],
): Promise<string[]> {
  if (
    manifest.format !== 'proofline.session-integrity' ||
    manifest.version !== INTEGRITY_MANIFEST_VERSION ||
    manifest.algorithm !== INTEGRITY_HASH_ALGORITHM
  ) {
    return ['manifest: unsupported format'];
  }
  const byPath = new Map(files.map((file) => [file.path, file]));
  const mismatches: string[] = [];
  const listed = new Set<string>();
  for (const entry of manifest.files) {
    listed.add(entry.path);
    const file = byPath.get(entry.path);
    if (!file) {
      mismatches.push(`${entry.path}: missing`);
      continue;
    }
    const bytes = fileBytes(file);
    if (bytes.byteLength !== entry.bytes) {
      mismatches.push(`${entry.path}: size mismatch`);
      continue;
    }
    if ((await sha256Hex(bytes)) !== entry.sha256) {
      mismatches.push(`${entry.path}: hash mismatch`);
    }
  }
  for (const file of files) {
    if (file.path !== INTEGRITY_MANIFEST_PATH && !listed.has(file.path)) {
      mismatches.push(`${file.path}: unexpected`);
    }
  }
  return mismatches;
}
