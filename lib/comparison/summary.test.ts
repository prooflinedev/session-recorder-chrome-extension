/**
 * Tests for the comparison summary aggregator and URL param parser.
 */

import { describe, expect, it } from 'vitest';
import { parseComparisonParams } from './params';
import { computeSummary } from './summary';
import type { NetworkComparisonResult } from './network';
import type { ErrorComparisonResult } from './console';

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

function networkResult(
  diffs: NetworkComparisonResult['diffs'],
): NetworkComparisonResult {
  return { diffs };
}

function errorResult(diffs: ErrorComparisonResult['diffs']): ErrorComparisonResult {
  return { diffs };
}

function endpointDiff(
  baselineCount: number,
  comparisonCount: number,
  baselineFails = 0,
  comparisonFails = 0,
): NetworkComparisonResult['diffs'][number] {
  return {
    method: 'GET',
    url: 'https://api.example.com/v1/items',
    baseline: {
      count: baselineCount,
      failCount: baselineFails,
      statusCounts: {},
      cachedCount: 0,
      timingSampleCount: 0,
      averageDurationMs: null,
    },
    comparison: {
      count: comparisonCount,
      failCount: comparisonFails,
      statusCounts: {},
      cachedCount: 0,
      timingSampleCount: 0,
      averageDurationMs: null,
    },
    countDelta: comparisonCount - baselineCount,
    failDelta: comparisonFails - baselineFails,
    durationDeltaMs: null,
    durationDeltaPercent: null,
  };
}

function errorDiff(
  baselineCount: number,
  comparisonCount: number,
): ErrorComparisonResult['diffs'][number] {
  return {
    category: 'console-error',
    message: 'An error occurred',
    baseline: { count: baselineCount },
    comparison: { count: comparisonCount },
    countDelta: comparisonCount - baselineCount,
  };
}

// ----------------------------------------------------------------------------
// parseComparisonParams
// ----------------------------------------------------------------------------

describe('parseComparisonParams', () => {
  it('returns valid result for well-formed params', () => {
    const result = parseComparisonParams('?baseline=sess_a&comparison=sess_b');
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.baselineId).toBe('sess_a');
      expect(result.comparisonId).toBe('sess_b');
    }
  });

  it('accepts params without leading ?', () => {
    const result = parseComparisonParams('baseline=sess_a&comparison=sess_b');
    expect(result.valid).toBe(true);
  });

  it('returns invalid when baseline param is missing', () => {
    const result = parseComparisonParams('?comparison=sess_b');
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.message).toBe('Invalid comparison link.');
  });

  it('returns invalid when comparison param is missing', () => {
    const result = parseComparisonParams('?baseline=sess_a');
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.message).toBe('Invalid comparison link.');
  });

  it('returns invalid when both params are missing', () => {
    const result = parseComparisonParams('');
    expect(result.valid).toBe(false);
  });

  it('returns invalid when both params are empty strings', () => {
    const result = parseComparisonParams('?baseline=&comparison=');
    expect(result.valid).toBe(false);
  });

  it('returns invalid when baseline and comparison are the same', () => {
    const result = parseComparisonParams('?baseline=sess_a&comparison=sess_a');
    expect(result.valid).toBe(false);
    if (!result.valid) {
      expect(result.message).toBe('Select two different sessions to compare.');
    }
  });

  it('preserves encoded characters in IDs', () => {
    const id = 'sess a+b';
    const encoded = encodeURIComponent(id);
    const result = parseComparisonParams(`?baseline=${encoded}&comparison=sess_b`);
    expect(result.valid).toBe(true);
    if (result.valid) expect(result.baselineId).toBe(id);
  });
});

// ----------------------------------------------------------------------------
// computeSummary
// ----------------------------------------------------------------------------

describe('computeSummary', () => {
  it('returns all zeros for empty results', () => {
    const summary = computeSummary(networkResult([]), errorResult([]));
    expect(summary.baselineTotalRequests).toBe(0);
    expect(summary.comparisonTotalRequests).toBe(0);
    expect(summary.baselineTotalFails).toBe(0);
    expect(summary.comparisonTotalFails).toBe(0);
    expect(summary.baselineTotalErrors).toBe(0);
    expect(summary.comparisonTotalErrors).toBe(0);
    expect(summary.newEndpointCount).toBe(0);
    expect(summary.removedEndpointCount).toBe(0);
    expect(summary.uniqueEndpointCount).toBe(0);
  });

  it('accumulates request counts across all endpoints', () => {
    const summary = computeSummary(
      networkResult([endpointDiff(3, 5), endpointDiff(2, 1)]),
      errorResult([]),
    );
    expect(summary.baselineTotalRequests).toBe(5);
    expect(summary.comparisonTotalRequests).toBe(6);
  });

  it('accumulates failure counts across all endpoints', () => {
    const summary = computeSummary(
      networkResult([endpointDiff(5, 5, 2, 1), endpointDiff(3, 3, 0, 1)]),
      errorResult([]),
    );
    expect(summary.baselineTotalFails).toBe(2);
    expect(summary.comparisonTotalFails).toBe(2);
  });

  it('counts endpoints new in comparison (baseline.count === 0)', () => {
    const summary = computeSummary(
      networkResult([
        endpointDiff(0, 3), // new
        endpointDiff(0, 1), // new
        endpointDiff(2, 2), // unchanged
      ]),
      errorResult([]),
    );
    expect(summary.newEndpointCount).toBe(2);
  });

  it('counts endpoints removed from comparison (comparison.count === 0)', () => {
    const summary = computeSummary(
      networkResult([
        endpointDiff(3, 0), // removed
        endpointDiff(2, 0), // removed
        endpointDiff(1, 1), // present in both
      ]),
      errorResult([]),
    );
    expect(summary.removedEndpointCount).toBe(2);
  });

  it('reports uniqueEndpointCount as total number of diff entries', () => {
    const summary = computeSummary(
      networkResult([endpointDiff(1, 1), endpointDiff(2, 0), endpointDiff(0, 3)]),
      errorResult([]),
    );
    expect(summary.uniqueEndpointCount).toBe(3);
  });

  it('accumulates error occurrence counts', () => {
    const summary = computeSummary(
      networkResult([]),
      errorResult([errorDiff(3, 5), errorDiff(1, 0)]),
    );
    expect(summary.baselineTotalErrors).toBe(4);
    expect(summary.comparisonTotalErrors).toBe(5);
  });

  it('does not mutate network or error comparison inputs', () => {
    const network = networkResult([endpointDiff(1, 2)]);

    const errors = errorResult([errorDiff(2, 5)]);

    const originalNetwork = structuredClone(network);
    const originalErrors = structuredClone(errors);

    computeSummary(network, errors);

    expect(network).toEqual(originalNetwork);
    expect(errors).toEqual(originalErrors);
  });
});
