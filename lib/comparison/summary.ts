/**
 * Aggregates per-endpoint and per-error diff arrays into a single summary
 * object for the comparison dashboard overview section.
 *
 * All inputs are pre-computed by compareNetwork / compareErrors, so no
 * event iteration happens here. The comparison engines remain the single
 * source of truth for counts.
 */

import type { NetworkComparisonResult } from './network';
import type { ErrorComparisonResult } from './console';

export interface ComparisonSummary {
  /** Total requests captured in the baseline session. */
  baselineTotalRequests: number;
  /** Total requests captured in the comparison session. */
  comparisonTotalRequests: number;
  /** Failed requests in the baseline session. */
  baselineTotalFails: number;
  /** Failed requests in the comparison session. */
  comparisonTotalFails: number;
  /** Total error occurrences (summing payload.repeat) in the baseline. */
  baselineTotalErrors: number;
  /** Total error occurrences (summing payload.repeat) in the comparison. */
  comparisonTotalErrors: number;
  /** Endpoints present in comparison but absent from baseline (count was 0). */
  newEndpointCount: number;
  /** Endpoints present in baseline but absent from comparison (count was 0). */
  removedEndpointCount: number;
  /** Total unique endpoints observed across both sessions. */
  uniqueEndpointCount: number;
}

/**
 * Derive summary totals from comparison engine results.
 *
 * Accepts readonly inputs; never mutates them.
 */
export function computeSummary(
  network: NetworkComparisonResult,
  errors: ErrorComparisonResult,
): ComparisonSummary {
  let baselineTotalRequests = 0;
  let comparisonTotalRequests = 0;
  let baselineTotalFails = 0;
  let comparisonTotalFails = 0;
  let newEndpointCount = 0;
  let removedEndpointCount = 0;

  for (const diff of network.diffs) {
    baselineTotalRequests += diff.baseline.count;
    comparisonTotalRequests += diff.comparison.count;
    baselineTotalFails += diff.baseline.failCount;
    comparisonTotalFails += diff.comparison.failCount;
    if (diff.baseline.count === 0) newEndpointCount++;
    if (diff.comparison.count === 0) removedEndpointCount++;
  }

  let baselineTotalErrors = 0;
  let comparisonTotalErrors = 0;
  for (const diff of errors.diffs) {
    baselineTotalErrors += diff.baseline.count;
    comparisonTotalErrors += diff.comparison.count;
  }

  return {
    baselineTotalRequests,
    comparisonTotalRequests,
    baselineTotalFails,
    comparisonTotalFails,
    baselineTotalErrors,
    comparisonTotalErrors,
    newEndpointCount,
    removedEndpointCount,
    uniqueEndpointCount: network.diffs.length,
  };
}
