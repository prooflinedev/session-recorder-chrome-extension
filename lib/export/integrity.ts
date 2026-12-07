import type { ExportFile } from './bundle';

/** The manifest describes the exact files in one extracted report, not the
 * original recording. It is deliberately unsigned. */
export const INTEGRITY_PATH = 'evidence-integrity.json';

export interface IntegrityFile {
  path: string;
  sizeBytes: number;
  sha256: string;
}

export interface IntegrityManifest {
  schemaVersion: 1;
  algorithm: 'sha256';
  files: IntegrityFile[];
}

export function isWindowsDeviceName(name: string): boolean {
  return /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name);
}

// All existing bundle paths use portable ASCII names. Never interpret an
// arbitrary manifest string as a filesystem path before validating it.
export function isEvidencePath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.length <= 1024 &&
    path.split('/').every((part) =>
      part.length > 0 &&
      part.length <= 255 &&
      !/[^A-Za-z0-9._-]/.test(part) &&
      !part.endsWith('.') &&
      !isWindowsDeviceName(part),
    )
  );
}

const requiredPaths = ['report.md', 'session.json', 'MANIFEST.md', 'transcript.json'];
const isDigest = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 64 && !/[^a-f0-9]/.test(value);

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validatePathSet(paths: ReadonlySet<string>): void {
  // Check both full paths and directory spellings, including on filesystems
  // that fold case. A file cannot also be a directory in an extracted bundle.
  const spellings = new Map([[INTEGRITY_PATH, INTEGRITY_PATH]]);
  for (const path of paths) {
    let part = path;
    while (true) {
      const folded = part.toLowerCase();
      const previous = spellings.get(folded);
      if (previous !== undefined && previous !== part) {
        throw new Error('Case-equivalent evidence integrity manifest paths.');
      }
      if (part !== path && (paths.has(part) || part === INTEGRITY_PATH)) {
        throw new Error('Conflicting evidence integrity manifest paths.');
      }
      spellings.set(folded, part);
      const slash = part.lastIndexOf('/');
      if (slash === -1) break;
      part = part.slice(0, slash);
    }
  }
  if (requiredPaths.some((path) => !paths.has(path))) {
    throw new Error('Evidence integrity manifest is missing a required report file.');
  }
}

/** Reject ambiguous, unsupported or incomplete manifests before reading files. */
export function parseIntegrityManifest(value: unknown): IntegrityManifest {
  if (!object(value) || value.schemaVersion !== 1 || value.algorithm !== 'sha256' || !Array.isArray(value.files)) {
    throw new Error('Unsupported or malformed evidence integrity manifest.');
  }
  const files: IntegrityFile[] = [];
  const seen = new Set<string>();
  for (const entry of value.files as unknown[]) {
    if (!object(entry) || !isEvidencePath(entry.path) || entry.path.toLowerCase() === INTEGRITY_PATH ||
        typeof entry.sizeBytes !== 'number' || !Number.isSafeInteger(entry.sizeBytes) ||
        entry.sizeBytes < 0 || !isDigest(entry.sha256)) {
      throw new Error('Invalid evidence integrity manifest entry.');
    }
    if (seen.has(entry.path)) throw new Error('Duplicate evidence integrity manifest path.');
    seen.add(entry.path);
    files.push({ path: entry.path, sizeBytes: entry.sizeBytes, sha256: entry.sha256 });
  }
  validatePathSet(seen);
  return { schemaVersion: 1, algorithm: 'sha256', files };
}

/** Encode each final file exactly once. Hash the bytes passed to the ZIP writer,
 * after trimming, deduplication and any optional HTML have been applied. */
export async function prepareIntegrityEntries(
  files: readonly ExportFile[],
  digest: (bytes: Uint8Array) => Promise<string>,
): Promise<Map<string, Uint8Array>> {
  const entries = new Map<string, Uint8Array>();
  const enc = new TextEncoder();
  // Validate every path before hashing. A duplicate must not silently overwrite
  // the corresponding ZIP entry. No additional asset-sized copies are needed.
  for (const file of files) {
    if (!isEvidencePath(file.path) || file.path.toLowerCase() === INTEGRITY_PATH || entries.has(file.path)) {
      throw new Error('Invalid, reserved or duplicate evidence export path.');
    }
    entries.set(file.path, file.bytes ?? enc.encode(file.text ?? ''));
  }
  validatePathSet(new Set(entries.keys()));
  const records: IntegrityFile[] = [];
  // Sort the manifest independently of input order for deterministic output.
  // Await sequentially to avoid scheduling a hash for every large video at once.
  for (const path of [...entries.keys()].sort()) {
    const bytes = entries.get(path)!;
    records.push({ path, sizeBytes: bytes.byteLength, sha256: await digest(bytes) });
  }
  const manifest: IntegrityManifest = { schemaVersion: 1, algorithm: 'sha256', files: records };
  entries.set(INTEGRITY_PATH, enc.encode(JSON.stringify(manifest, null, 2) + '\n'));
  return entries;
}

export interface EvidenceReference {
  eventIndex: number;
  field: string;
  path: string;
}

export interface ReferenceIssue {
  eventIndex: number;
  field: string;
  code: 'INVALID_EVENT' | 'INVALID_REFERENCE' | 'UNRESOLVED_REFERENCE';
}

/** Inspect structured references for known exported event types. The trimmer
 * clears optional asset IDs when it omits bytes. An ID left unresolved by
 * bundle assembly is a gap, even when all listed files hash correctly. */
export function visitEvidenceReferences(
  value: unknown,
  paths: ReadonlySet<string>,
  visit: (finding: EvidenceReference | ReferenceIssue) => void,
): void {
  if (!object(value) || !object(value.session) || !Array.isArray(value.events)) {
    throw new Error('Malformed exported session event stream.');
  }
  for (const [eventIndex, event] of (value.events as unknown[]).entries()) {
    if (!object(event) || typeof event.type !== 'string' || event.type.length === 0 || !object(event.payload)) {
      visit({ eventIndex, field: 'event', code: 'INVALID_EVENT' });
      continue;
    }
    const payload = event.payload;
    const check = (field: string, ref: unknown, required = false): void => {
      if (ref === undefined && !required) return;
      if (typeof ref !== 'string' || ref.length === 0) {
        visit({ eventIndex, field, code: 'INVALID_REFERENCE' });
        return;
      }
      // The bundle may deduplicate across event types. Do not infer the target
      // directory from the event type, but require an actual asset path.
      if (!isEvidencePath(ref) || !/^(screenshots|audio|video|files|network)\//.test(ref) || !paths.has(ref)) {
        visit({ eventIndex, field, code: 'UNRESOLVED_REFERENCE' });
        return;
      }
      visit({ eventIndex, field, path: ref });
    };
    switch (event.type) {
      case 'screenshot':
        check('assetId', payload.assetId, true);
        break;
      case 'annotation':
        check('screenshotAssetId', payload.screenshotAssetId);
        break;
      case 'voice-segment':
      case 'video-segment':
      case 'file-captured':
      case 'file-attached':
        check('assetId', payload.assetId);
        break;
      case 'net-request':
        for (const field of ['requestBody', 'responseBody'] as const) {
          const body = payload[field];
          if (body === undefined) continue;
          if (!object(body)) {
            visit({ eventIndex, field, code: 'INVALID_EVENT' });
          } else {
            check(`${field}.assetId`, body.assetId);
          }
        }
        break;
    }
  }
}
