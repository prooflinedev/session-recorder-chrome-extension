#!/usr/bin/env node
// Verify an extracted ZIP from a trusted checkout of the recorder. Never run
// scripts shipped by an untrusted report. Requires Node 22.18+.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { INTEGRITY_PATH, parseIntegrityManifest, visitEvidenceReferences } from '../lib/export/integrity.ts';

// Bound the JSON held in memory. Media and all other evidence are streamed.
const MAX_JSON_BYTES = 64 * 1024 * 1024;
const MAX_REPORTED_ISSUES = 100;

class VerificationError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function failure(code) {
  return new VerificationError(code);
}

function indexListedNames(root, paths) {
  const directories = new Map();
  for (const path of paths) {
    let current = root;
    for (const name of path.split('/')) {
      let directory = directories.get(current);
      if (!directory) {
        directory = { listed: new Set(), present: undefined };
        directories.set(current, directory);
      }
      directory.listed.add(name);
      current = join(current, name);
    }
  }
  return directories;
}

async function readListedNames(path, listed) {
  const present = new Set();
  for await (const entry of await opendir(path)) {
    if (listed.has(entry.name)) present.add(entry.name);
    if (present.size === listed.size) break;
  }
  return present;
}

// The supplied root is trusted as a location, not as evidence. Reject symlinks
// and non-regular files inside it. Exact directory-entry spelling also detects
// case-folded or renamed files on case-insensitive filesystems. This assumes a
// stable extracted directory, not an adversary racing filesystem operations.
async function openEvidence(root, path, directories) {
  let current = root;
  const parts = path.split('/'); // path was validated by the manifest parser
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const directory = directories.get(current);
    directory.present ??= await readListedNames(current, directory.listed);
    if (!directory.present.has(part)) throw failure('MISSING_FILE');
    current = join(current, part);
    const stat = await lstat(current);
    const last = i === parts.length - 1;
    if (stat.isSymbolicLink() || (last ? !stat.isFile() : !stat.isDirectory())) {
      throw failure('UNSAFE_FILE');
    }
  }
  // O_NOFOLLOW where available is additional protection for the final entry.
  const handle = await open(current, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await handle.stat()).isFile()) throw failure('UNSAFE_FILE');
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readEvidence(root, path, directories, { expectedSize, capture = false } = {}) {
  const handle = await openEvidence(root, path, directories);
  try {
    const stat = await handle.stat();
    if (expectedSize !== undefined && stat.size !== expectedSize) throw failure('SIZE_MISMATCH');
    if (capture && stat.size > MAX_JSON_BYTES) throw failure('JSON_SIZE_LIMIT');
    const hash = createHash('sha256');
    const chunks = [];
    let size = 0;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      size += chunk.length;
      if (expectedSize !== undefined && size > expectedSize) throw failure('SIZE_MISMATCH');
      if (capture && size > MAX_JSON_BYTES) throw failure('JSON_SIZE_LIMIT');
      hash.update(chunk);
      if (capture) chunks.push(chunk);
    }
    if (expectedSize !== undefined && size !== expectedSize) throw failure('SIZE_MISMATCH');
    return {
      sha256: hash.digest('hex'),
      // Parse session.json from the exact bytes whose digest was verified.
      bytes: capture ? Buffer.concat(chunks, size) : undefined,
    };
  } finally {
    await handle.close();
  }
}

function decodeJson(bytes) {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

function errorCode(error) {
  if (error instanceof VerificationError) return error.code;
  if (error?.code === 'ENOENT') return 'MISSING_FILE';
  if (error?.code === 'ELOOP' || error?.code === 'ENOTDIR') return 'UNSAFE_FILE';
  return 'READ_ERROR';
}

export async function verifyReport(directory) {
  const root = resolve(directory);
  const result = {
    status: 'INVALID',
    files: { total: 0, verified: 0 },
    references: { evaluated: false, checked: 0, verified: 0 },
    issues: [],
  };
  const addIssue = (issue) => {
    if (result.issues.length < MAX_REPORTED_ISSUES) {
      result.issues.push(issue);
    } else {
      result.issuesOmitted = (result.issuesOmitted ?? 0) + 1;
    }
  };
  try {
    const stat = await lstat(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw failure('UNSAFE_ROOT');
  } catch (error) {
    addIssue({ code: errorCode(error) });
    return result;
  }
  const manifestDirectory = indexListedNames(root, [INTEGRITY_PATH]);
  let rawManifest;
  try {
    rawManifest = await readEvidence(root, INTEGRITY_PATH, manifestDirectory, { capture: true });
  } catch (error) {
    const code = errorCode(error);
    if (code === 'MISSING_FILE') result.status = 'UNVERIFIED';
    addIssue({ code, path: INTEGRITY_PATH });
    return result;
  }
  let manifest;
  try {
    manifest = parseIntegrityManifest(decodeJson(rawManifest.bytes));
  } catch {
    addIssue({ code: 'INVALID_MANIFEST', path: INTEGRITY_PATH });
    return result;
  }
  result.files.total = manifest.files.length;
  const paths = new Set(manifest.files.map((file) => file.path));
  const directories = indexListedNames(root, paths);
  const verified = new Set();
  let sessionBytes;
  for (const file of manifest.files) {
    try {
      const evidence = await readEvidence(root, file.path, directories, {
        expectedSize: file.sizeBytes,
        capture: file.path === 'session.json',
      });
      if (evidence.sha256 !== file.sha256) throw failure('HASH_MISMATCH');
      verified.add(file.path);
      if (file.path === 'session.json') sessionBytes = evidence.bytes;
    } catch (error) {
      addIssue({ code: errorCode(error), path: file.path });
    }
  }
  result.files.verified = verified.size;
  if (sessionBytes === undefined) return result;

  try {
    visitEvidenceReferences(decodeJson(sessionBytes), paths, (finding) => {
      if ('code' in finding) {
        if (finding.code !== 'INVALID_EVENT') result.references.checked += 1;
        addIssue(finding);
        return;
      }
      result.references.checked += 1;
      if (verified.has(finding.path)) result.references.verified += 1;
      else addIssue({ code: 'UNVERIFIED_REFERENCE', ...finding });
    });
  } catch {
    addIssue({ code: 'INVALID_SESSION', path: 'session.json' });
    return result;
  }
  result.references.evaluated = true;
  if (result.issues.length === 0) result.status = 'VERIFIED';
  return result;
}

function print(result) {
  console.log(`Evidence verification: ${result.status}`);
  console.log(`Manifest files verified: ${result.files.verified}/${result.files.total}`);
  console.log(result.references.evaluated
    ? `Asset references verified: ${result.references.verified}/${result.references.checked}`
    : 'Asset references: not evaluated');
  for (const issue of result.issues) {
    // Only validated ASCII paths, fixed codes/fields and numeric indexes appear.
    const location = issue.path ?? (issue.eventIndex === undefined ? '' : `event ${issue.eventIndex} (${issue.field})`);
    console.log(`- ${issue.code}${location ? `: ${location}` : ''}`);
  }
  if (result.issuesOmitted) console.log(`Additional issues: ${result.issuesOmitted}`);
  console.log('Unsigned manifest. Verification covers listed bytes and supported asset references. Authenticity and capture completeness require separate evidence.');
}

async function main(args) {
  const json = args.includes('--json');
  const positional = args.filter((arg) => arg !== '--json');
  if (positional.length !== 1 || positional[0].startsWith('-') || args.length > 2) {
    console.error('Usage: node scripts/verify-report.mjs [--json] <extracted-report-directory>');
    return 64;
  }
  const result = await verifyReport(positional[0]);
  if (json) console.log(JSON.stringify(result));
  else print(result);
  return result.status === 'VERIFIED' ? 0 : result.status === 'UNVERIFIED' ? 2 : 1;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
