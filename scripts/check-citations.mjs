#!/usr/bin/env node
/**
 * Stdlib CLI for the citation ambiguity guard.
 * Usage: node scripts/check-citations.mjs <report.md> <session.json>
 * Exit 1 when a SECOND_GRANULARITY_CLOCK finding fires, 0 when none, 2 on bad input.
 */
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

const ROOT = new URL('../', import.meta.url);
// Node strips TS types natively; teach it the repo's Vite aliases/extensions so
// the CLI can call the same source the tests use, without a new dependency.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/')) {
      const sub = specifier.slice(2);
      return nextResolve(new URL(sub + (/\.[a-z]+$/.test(sub) ? '' : '.ts'), ROOT).href, context);
    }
    if (/^\.\.?\//.test(specifier) && !/\.(ts|mjs|js|json)$/.test(specifier)) {
      return nextResolve(specifier + '.ts', context);
    }
    return nextResolve(specifier, context);
  },
});

const [reportPath, sessionPath] = process.argv.slice(2);
if (!reportPath || !sessionPath) {
  console.error('usage: node scripts/check-citations.mjs <report.md> <session.json>');
  process.exit(2);
}

let report;
let session;
try {
  report = readFileSync(reportPath, 'utf8');
  session = JSON.parse(readFileSync(sessionPath, 'utf8'));
  if (!Array.isArray(session.events)) throw new Error('session.json has no events array');
} catch (e) {
  console.error(`cannot read input: ${e.message}`);
  process.exit(2);
}

const { verifyCitations, CitationInputError } = await import(
  new URL('lib/export/citations.ts', ROOT).href
);

let result;
try {
  const visibleEvents = session.events.map((e, i) => {
    if (e === null || typeof e !== 'object' || Array.isArray(e)) {
      throw new CitationInputError(`session.json event ${i} must be a non-null object`);
    }
    if (typeof e.id !== 'string' || typeof e.t !== 'number') {
      throw new CitationInputError(`session.json event ${i} needs a string id and numeric t`);
    }
    const out = { id: e.id, t: e.t };
    if (typeof e.type === 'string') out.type = e.type;
    const tStart = e.payload?.tStart;
    if (typeof tStart === 'number') out.tStart = tStart;
    // renderReport drops dictated voice; forward the flag so the verifier can too.
    if (e.payload?.dictation === true) out.dictation = true;
    return out;
  });
  result = verifyCitations({ report, visibleEvents });
} catch (e) {
  // Input rejection is exit 2, never confused with a finding's exit 1.
  console.error(`citation input rejected: ${e.name}: ${e.message}`);
  process.exitCode = 2;
}

if (result) {
  console.log('clock     reason       ids');
  for (const c of result.citations) {
    console.log(`${c.clock}  ${c.reason.padEnd(12)}${c.ids.join(', ') || '-'}`);
  }
  const finding = result.findings.find((f) => f.code === 'SECOND_GRANULARITY_CLOCK');
  console.log(finding ? finding.message : 'No SECOND_GRANULARITY_CLOCK finding.');
  process.exitCode = finding ? 1 : 0;
}
