/**
 * Console and runtime error comparison engine: compares error signals between
 * two recorded sessions. Differences in occurrence counts, newly observed
 * errors, and resolved errors are reported as observations; callers determine
 * whether a change constitutes a regression.
 *
 * Two event types contribute errors:
 *   - `console` events with `level = 'error'`  → category `console-error`
 *   - `error` events (any origin)               → category `runtime-error`
 *
 * Errors are grouped by category + origin (where applicable) + exact message.
 * The `payload.repeat` field is respected: a single stored event whose capturer
 * coalesced N identical occurrences contributes N to the count, not 1.
 *
 * Runs in O(n + m) time where n and m are the event-stream lengths.
 */

import type { SessionEvent } from '@/lib/session/types';

// ----------------------------------------------------------------------------
// Output types
// ----------------------------------------------------------------------------

/**
 * Which event type produced this error entry.
 *   `console-error` — a `console` event with `level='error'`
 *   `runtime-error` — an `error` event (exception, log-level error, etc.)
 */
export type ErrorCategory = 'console-error' | 'runtime-error';

/** Occurrence count for one unique error in one session. */
export interface ErrorStats {
  /** Total occurrences, summing payload.repeat across matching events. */
  count: number;
}

/** Per-error comparison between baseline and comparison sessions. */
export interface ErrorDiff {
  category: ErrorCategory;
  /**
   * `ErrorPayload.origin` — present only for `runtime-error` entries.
   * Absent for `console-error` entries, which have no origin concept.
   */
  origin?: string;
  /** Exact recorded message text. */
  message: string;
  baseline: ErrorStats;
  comparison: ErrorStats;
  /** `comparison.count − baseline.count`; negative means fewer occurrences. */
  countDelta: number;
}

/** Result of comparing two sessions' error signals. */
export interface ErrorComparisonResult {
  diffs: ErrorDiff[];
}

// ----------------------------------------------------------------------------
// Internal types
// ----------------------------------------------------------------------------

interface ErrorEntry {
  category: ErrorCategory;
  origin?: string;
  message: string;
}

// ----------------------------------------------------------------------------
// Core logic
// ----------------------------------------------------------------------------

/** NUL-separated key; NUL never appears in captured message text. */
function makeKey(entry: ErrorEntry): string {
  return `${entry.category}\0${entry.origin ?? ''}\0${entry.message}`;
}

function buildErrorMap(events: readonly SessionEvent[]): Map<string, { entry: ErrorEntry; count: number }> {
  const map = new Map<string, { entry: ErrorEntry; count: number }>();

  for (const event of events) {
    let entry: ErrorEntry;
    let occurrences: number;

    if (event.type === 'console') {
      if (event.payload.level !== 'error') continue;
      entry = { category: 'console-error', message: event.payload.text };
      occurrences = event.payload.repeat ?? 1;
    } else if (event.type === 'error') {
      entry = {
        category: 'runtime-error',
        origin: event.payload.origin,
        message: event.payload.message,
      };
      occurrences = event.payload.repeat ?? 1;
    } else {
      continue;
    }

    const key = makeKey(entry);
    const existing = map.get(key);
    if (existing) {
      existing.count += occurrences;
    } else {
      map.set(key, { entry, count: occurrences });
    }
  }

  return map;
}

/**
 * Compare console and runtime errors between two sessions.
 *
 * Accepts readonly arrays so callers never need to copy their data.
 * Each unique (category, origin, message) triple produces one `ErrorDiff`.
 */
export function compareErrors(
  baseline: readonly SessionEvent[],
  comparison: readonly SessionEvent[],
): ErrorComparisonResult {
  const baselineMap = buildErrorMap(baseline);
  const comparisonMap = buildErrorMap(comparison);

  const keys = new Set<string>([...baselineMap.keys(), ...comparisonMap.keys()]);
  const diffs: ErrorDiff[] = [];

  for (const key of keys) {
    const b = baselineMap.get(key);
    const c = comparisonMap.get(key);
    const { entry } = (b ?? c)!;

    const baselineCount = b?.count ?? 0;
    const comparisonCount = c?.count ?? 0;

    const diff: ErrorDiff = {
      category: entry.category,
      message: entry.message,
      baseline: { count: baselineCount },
      comparison: { count: comparisonCount },
      countDelta: comparisonCount - baselineCount,
    };
    if (entry.origin !== undefined) diff.origin = entry.origin;
    diffs.push(diff);
  }

  return { diffs };
}
