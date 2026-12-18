/**
 * URL parameter parsing and validation for the comparison dashboard.
 *
 * Pure function: no DOM access, no IDB, no React — safe to call and test anywhere.
 */

export interface ValidParams {
  valid: true;
  baselineId: string;
  comparisonId: string;
}

export interface InvalidParams {
  valid: false;
  message: string;
}

export type ParamResult = ValidParams | InvalidParams;

/**
 * Parse and validate the `?baseline=&comparison=` query string.
 *
 * Returns `{ valid: true, baselineId, comparisonId }` on success, or
 * `{ valid: false, message }` describing the problem.
 *
 * Accepts the raw `location.search` string (or any URLSearchParams-compatible
 * string) so the caller is not coupled to the DOM.
 */
export function parseComparisonParams(search: string): ParamResult {
  const p = new URLSearchParams(search);
  const baseline = p.get('baseline') ?? '';
  const comparison = p.get('comparison') ?? '';

  if (!baseline || !comparison) {
    return { valid: false, message: 'Invalid comparison link.' };
  }
  if (baseline === comparison) {
    return { valid: false, message: 'Select two different sessions to compare.' };
  }
  return { valid: true, baselineId: baseline, comparisonId: comparison };
}
