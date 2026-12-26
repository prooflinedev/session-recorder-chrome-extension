/**
 * Check that documented sharing limits still match the code that enforces them.
 * Stdlib only. Parses the literals where they live; no source refactor.
 *
 * Usage: node scripts/check-doc-claims.mjs [--root <repo>]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BYTE_UNITS = { MB: 1024 * 1024, MiB: 1024 * 1024 };
// A product of integer factors; `_` is a JS digit separator inside a factor.
const PRODUCT = String.raw`\d+(?:_\d+)*(?:\s*\*\s*\d+(?:_\d+)*)*`;

const CLAIMS = [
  {
    id: 'summary-input-limit',
    doc: 'docs/sharing.md',
    docPattern: /at most ([\d,]+) characters/g,
    source: 'lib/sharing/summary.ts',
    sourcePattern: /SUMMARY_INPUT_LIMIT\s*=\s*([\d_]+)/g,
  },
  {
    id: 'attachment-limit',
    doc: 'docs/sharing.md',
    docPattern: /Each attachment is limited to ([\d.]+) MB/g,
    docUnit: 'MB',
    source: 'lib/proofline/reports.ts',
    sourcePattern: new RegExp(`bytes\\.length\\s*>\\s*(${PRODUCT})`, 'g'),
  },
  {
    id: 'pages-file-limit',
    doc: 'docs/sharing.md',
    docPattern: /each file must be at most ([\d.]+) MiB/gi,
    docUnit: 'MiB',
    source: 'lib/sharing/cloudflare.ts',
    sourcePattern: new RegExp(`PAGES_FILE_LIMIT\\s*=\\s*(${PRODUCT})`, 'g'),
  },
  {
    id: 'pages-bundle-files',
    doc: 'docs/sharing.md',
    docPattern: /bundle at most ([\d,]+) files/g,
    source: 'lib/sharing/cloudflare.ts',
    sourcePattern: /files\.length\s*>\s*([\d_]+)/g,
  },
];

function numeric(raw, unit) {
  const product = raw
    .replace(/\s/g, '')
    .split('*')
    .map((factor) => Number(factor.replace(/[,_]/g, '')))
    .reduce((total, factor) => total * factor, 1);
  return product * (BYTE_UNITS[unit] ?? 1);
}

// Only reject malformed comma grouping; comma-free numbers (including decimals) are fine.
function wellGrouped(raw) {
  return !raw.includes(',') || /^\d{1,3}(?:,\d{3})+$/.test(raw);
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

function read(root, file) {
  const target = path.join(root, file);
  if (!fs.existsSync(target)) return null;
  return fs.readFileSync(target, 'utf8');
}

export function checkDocClaims(root) {
  const violations = [];
  for (const claim of CLAIMS) {
    const docText = read(root, claim.doc);
    const sourceText = read(root, claim.source);
    if (docText === null || sourceText === null) {
      violations.push({ id: claim.id, detail: `missing file: ${claim.doc} or ${claim.source}` });
      continue;
    }
    const docMatches = [...docText.matchAll(claim.docPattern)];
    const sourceMatches = [...sourceText.matchAll(claim.sourcePattern)];
    if (docMatches.length !== 1 || sourceMatches.length !== 1) {
      violations.push({
        id: claim.id,
        detail: `expected one documented phrase and one source expression, found ${docMatches.length} and ${sourceMatches.length}`,
      });
      continue;
    }
    if (!wellGrouped(docMatches[0][1])) {
      violations.push({
        id: claim.id,
        detail: `malformed number in ${claim.doc}: ${docMatches[0][1]}`,
      });
      continue;
    }
    const docValue = numeric(docMatches[0][1], claim.docUnit);
    const sourceValue = numeric(sourceMatches[0][1]);
    if (docValue !== sourceValue) {
      const where = `${claim.doc}:${lineOf(docText, docMatches[0].index)} vs ${claim.source}:${lineOf(sourceText, sourceMatches[0].index)}`;
      violations.push({ id: claim.id, detail: `${where}: ${docValue} != ${sourceValue}` });
    }
  }
  return violations;
}

function main(argv) {
  let root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== '--root') {
      console.error(`check-doc-claims: unknown argument: ${argv[i]}`);
      return 2;
    }
    if (!argv[i + 1] || argv[i + 1].startsWith('--')) {
      console.error('check-doc-claims: --root requires a directory');
      return 2;
    }
    root = path.resolve(argv[i + 1]);
    i += 1;
  }
  const violations = checkDocClaims(root);
  for (const claim of CLAIMS) {
    const hit = violations.find((v) => v.id === claim.id);
    console.log(hit ? `${claim.id}: FAIL — ${hit.detail}` : `${claim.id}: ok`);
  }
  return violations.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
