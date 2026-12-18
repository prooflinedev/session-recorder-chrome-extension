import { writeFileSync } from 'node:fs';
import { cpus, platform, release, totalmem } from 'node:os';
import { expect, it } from 'vitest';
import { estimateTokens } from '@/lib/export/tokens';
import { applyLevel } from '@/lib/export/trimmer';
import { DIAGNOSTICS_HEADING, selectDiagnostics } from '@/lib/evidence/budget';
import { buildEvidenceGraph } from '@/lib/evidence/graph';
import { prepareSummaryEvents } from '@/lib/evidence/prepare';
import { evidenceChains, rankEvidence } from '@/lib/evidence/retrieve';
import { recordedEvidence } from '@/lib/proofline/ai';
import { SUMMARY_INPUT_LIMIT, summaryEvidence } from '@/lib/sharing/summary';
import { baselineDiagnostics, baselineEvidence } from './baseline';
import { development, graphReview, heldOut, stressRecording, type Fixture } from './fixtures';

const strategies = ['original', 'importance', 'bm25', 'bm25_graph', 'optimized'] as const;
type Strategy = typeof strategies[number];
const mean = (values: number[]) => values.length ? values.reduce((total, value) => total + value, 0) / values.length : null;
const round = (n: number | null) => n === null ? null : Number(n.toFixed(4));
const recall = (ids: string[], labels: Set<string>) => ids.filter((id) => labels.has(id)).length / labels.size;

function measure(fixture: Fixture) {
  const { session, events, assets, relevant, irrelevant } = fixture;
  const trimmed = applyLevel(events, 'L3', { settings: session.settings, assetsById: new Map(assets.map((a) => [a.id, a])) });
  const { graphEvents } = prepareSummaryEvents(session, events);
  const graphStart = performance.now();
  const graph = buildEvidenceGraph(graphEvents, session.id);
  const graphMs = performance.now() - graphStart;
  const baseline = baselineDiagnostics(trimmed);
  const original = baselineEvidence(session, events, assets);
  const managedOriginal = recordedEvidence(original).technical_details ?? '';
  const oldRetained = baseline.ids.filter((_, i) =>
    original.slice(original.lastIndexOf(DIAGNOSTICS_HEADING)).split('\n').includes(baseline.lines[i]!));
  const oldManagedRetained = baseline.ids.filter((_, i) => managedOriginal.split('\n').includes(baseline.lines[i]!));
  const commonContext = summaryEvidence(session, events, assets);
  const boundary = commonContext.lastIndexOf(DIAGNOSTICS_HEADING) + DIAGNOSTICS_HEADING.length + 2;
  expect(commonContext.length).toBeLessThanOrEqual(SUMMARY_INPUT_LIMIT);
  const originalStart = performance.now();
  baselineDiagnostics(trimmed);
  const baselineMs = performance.now() - originalStart;
  let graphRows: ReturnType<typeof rankEvidence> | undefined;
  let graphRetrievalMs = 0;
  return strategies.map((strategy) => {
    let ranked = baseline.ids;
    let retained = oldRetained;
    let managedRetained = oldManagedRetained;
    let context = original;
    let duplicateRate = 0;
    let retrievalMs = baselineMs;
    let selectionMs = 0;
    if (strategy !== 'original') {
      const start = performance.now();
      const rows = strategy === 'optimized' && graphRows ? graphRows : rankEvidence(graph,
        strategy === 'importance' ? 'importance' : strategy === 'bm25' ? 'lexical' : 'graph');
      retrievalMs = strategy === 'optimized' ? graphRetrievalMs : performance.now() - start;
      if (strategy === 'bm25_graph') {
        graphRows = rows;
        graphRetrievalMs = retrievalMs;
      }
      const rawTop = rows.slice(0, 12);
      duplicateRate = rawTop.length ? 1 - new Set(rawTop.map(({ node }) => node.diagnostic)).size / rawTop.length : 0;
      const distinct = new Map<string, string>();
      for (const { node } of rows) if (!distinct.has(node.diagnostic)) distinct.set(node.diagnostic, node.event.id);
      ranked = [...distinct.values()].slice(0, 12);
      const selectionStart = performance.now();
      const selection = selectDiagnostics(rows, 6_000, 12, strategy === 'optimized' ? 750 : 350);
      selectionMs = performance.now() - selectionStart;
      context = commonContext.slice(0, boundary) + selection.text;
      if (strategy === 'optimized') expect(context).toBe(commonContext);
      expect(recordedEvidence(context).technical_details).toBe(context.slice(boundary - DIAGNOSTICS_HEADING.length - 2));
      retained = selection.selected.map(({ node }) => node.event.id);
      managedRetained = retained;
    }
    const labels = new Set(relevant);
    const relevantRank = ranked.findIndex((id) => labels.has(id));
    return {
      strategy,
      recall5: labels.size ? recall(ranked.slice(0, 5), labels) : null,
      recall10: labels.size ? recall(ranked.slice(0, 10), labels) : null,
      precision5: labels.size ? ranked.slice(0, 5).filter((id) => labels.has(id)).length / 5 : null,
      precision10: labels.size ? ranked.slice(0, 10).filter((id) => labels.has(id)).length / 10 : null,
      mrr: labels.size ? relevantRank < 0 ? 0 : 1 / (relevantRank + 1) : null,
      retained: labels.size ? recall(retained, labels) : null,
      managedRetained: labels.size ? recall(managedRetained, labels) : null,
      irrelevantRate: irrelevant.length && retained.length ? retained.filter((id) => irrelevant.includes(id)).length / retained.length : null,
      emptyLabelSelections: labels.size ? null : retained.length,
      duplicateRate,
      contextChars: context.length,
      estimatedTokens: estimateTokens(context),
      graphMs: strategy === 'original' ? 0 : graphMs,
      retrievalMs,
      selectionMs,
    };
  });
}

function evaluate(fixtures: Fixture[]) {
  const measurements = fixtures.flatMap(measure);
  return Object.fromEntries(strategies.map((strategy) => {
    const results = measurements.filter((row) => row.strategy === strategy);
    const keys = Object.keys(results[0]!).filter((key) => key !== 'strategy') as (Exclude<keyof typeof results[number], 'strategy'>)[];
    return [strategy, Object.fromEntries(keys.map((key) => [key, round(mean(results.flatMap((result) => result[key] ?? [])))]))];
  }));
}

function stress(size: number) {
  const { session, events, assets } = stressRecording(size);
  const { graphEvents } = prepareSummaryEvents(session, events);
  const timings = { graph: [] as number[], retrieval: [] as number[], selection: [] as number[], originalContext: [] as number[], newContext: [] as number[] };
  for (let run = -2; run < 7; run++) {
    let start = performance.now();
    const graph = buildEvidenceGraph(graphEvents, session.id);
    const graphMs = performance.now() - start;
    start = performance.now();
    const ranked = rankEvidence(graph);
    const retrieval = performance.now() - start;
    start = performance.now();
    selectDiagnostics(ranked);
    const selection = performance.now() - start;
    start = performance.now();
    baselineEvidence(session, events, assets);
    const originalContext = performance.now() - start;
    start = performance.now();
    const context = summaryEvidence(session, events, assets);
    const newContext = performance.now() - start;
    expect(context).toContain('InvoiceFinalizer cannot resolve ledger');
    expect(context.length).toBeLessThanOrEqual(SUMMARY_INPUT_LIMIT);
    if (run < 0) continue;
    timings.graph.push(graphMs);
    timings.retrieval.push(retrieval);
    timings.selection.push(selection);
    timings.originalContext.push(originalContext);
    timings.newContext.push(newContext);
  }
  return {
    size,
    ms: Object.fromEntries(Object.entries(timings).map(([key, values]) => {
      values.sort((a, b) => a - b);
      return [key, { median: round(values[3]!), p95: round(values[6]!) }];
    })),
  };
}

it('evaluates labelled evidence and measures interactive context preparation', () => {
  expect(development).toHaveLength(8);
  expect(heldOut).toHaveLength(22);
  for (const fixture of [...development, ...heldOut, ...graphReview]) {
    const graph = buildEvidenceGraph(fixture.events, fixture.session.id);
    for (const [source, target, provenance] of fixture.relationships) {
      expect(graph.outgoing.get(`evt_${source}`)?.some((edge) => edge.targetId === `evt_${target}` && edge.provenance === provenance),
        fixture.name).toBe(true);
    }
  }
  // Warm the ablations on development data before timing held-out fixtures.
  const developmentResults = evaluate(development);
  const heldOutResults = evaluate(heldOut);
  const result = {
    environment: { node: process.version, system: `${platform()} ${release()} ${process.arch}`, cpu: cpus()[0]?.model, memoryBytes: totalmem() },
    configuration: { development: development.length, heldOut: heldOut.length, maxGroups: 12, diagnosticBudget: 6000, stressWarmups: 2, stressSamples: 7 },
    development: developmentResults,
    heldOut: heldOutResults,
    graphReview: evaluate(graphReview),
    stress: [100, 1_000, 10_000, 50_000].map(stress),
    processPeakRssKiB: process.resourceUsage().maxRSS,
  };
  if (process.env.SHOW_EVIDENCE_CHAINS === '1') {
    const fixture = graphReview[1]!;
    const graph = buildEvidenceGraph(prepareSummaryEvents(fixture.session, fixture.events).graphEvents, fixture.session.id);
    const middle = development[0]!;
    const diagnostics = (context: string) => context.slice(context.lastIndexOf(DIAGNOSTICS_HEADING));
    process.stdout.write(JSON.stringify({
      scenario: fixture.name,
      chains: evidenceChains(rankEvidence(graph)),
      middleRecording: {
        original: diagnostics(baselineEvidence(middle.session, middle.events, middle.assets)),
        new: diagnostics(summaryEvidence(middle.session, middle.events, middle.assets)),
      },
    }, null, 2) + '\n');
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (process.env.WRITE_EVIDENCE_BENCHMARK === '1') {
    writeFileSync(new URL('./review-results.json', import.meta.url), JSON.stringify(result, null, 2) + '\n');
  }
}, 120_000);
