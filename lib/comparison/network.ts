/**
 * Network comparison engine: compares HTTP request patterns between two
 * recorded sessions. Differences in request counts, missing endpoints, and
 * failure counts are reported as observations; callers determine whether a
 * change constitutes a regression.
 *
 * Runs in O(n + m) time where n and m are the event-stream lengths.
 */

import type { NetRequestPayload, SessionEvent } from '@/lib/session/types';

// ----------------------------------------------------------------------------
// Output types
// ----------------------------------------------------------------------------

/** Request and failure counts for one endpoint in one session. */
export interface EndpointStats {
  /** Total number of captured requests to this endpoint. */
  count: number;
  /** Requests that failed: HTTP status >= 400 or network-level failure, without double-counting. */
  failCount: number;
  /** Distribution of observed HTTP status codes (excludes network-level failures with no status code). */
  statusCounts: Record<number, number>;
  /** Requests explicitly marked with fromCache=true. */
  cachedCount: number;
  /** Number of requests that contributed to averageDurationMs. */
  timingSampleCount: number;
  /** Average duration in ms of non-failed, non-cached requests with valid timing; null when no eligible samples exist. */
  averageDurationMs: number | null;
}

/** Per-endpoint comparison between baseline and comparison sessions. */
export interface EndpointDiff {
  /** Uppercase HTTP method (e.g. `GET`, `POST`). */
  method: string;
  /** Full recorded URL including query string. */
  url: string;
  baseline: EndpointStats;
  comparison: EndpointStats;
  /** `comparison.count − baseline.count`; negative means fewer requests. */
  countDelta: number;
  /** `comparison.failCount − baseline.failCount`; negative means fewer failures. */
  failDelta: number;
  /** `comparison.averageDurationMs − baseline.averageDurationMs`; null when either side has no eligible timing samples. */
  durationDeltaMs: number | null;
  /** Percentage change from baseline average; null when durationDeltaMs is null or the baseline average is zero. */
  durationDeltaPercent: number | null;
}

/** Result of comparing two sessions' network activity. */
export interface NetworkComparisonResult {
  diffs: EndpointDiff[];
}

// ----------------------------------------------------------------------------
// Internal accumulator (not exported)
// ----------------------------------------------------------------------------

interface EndpointAccumulator {
  count: number;
  failCount: number;
  statusCounts: Record<number, number>;
  cachedCount: number;
  durationSum: number;
  timingSampleCount: number;
}

// ----------------------------------------------------------------------------
// Core logic
// ----------------------------------------------------------------------------

function isFailed(p: NetRequestPayload): boolean {
  return p.failed === true || (typeof p.status === 'number' && p.status >= 400);
}

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

function isValidDuration(d: number | undefined): d is number {
  return typeof d === 'number' && d >= 0 && isFinite(d);
}

function toStats(acc: EndpointAccumulator): EndpointStats {
  return {
    count: acc.count,
    failCount: acc.failCount,
    statusCounts: acc.statusCounts,
    cachedCount: acc.cachedCount,
    timingSampleCount: acc.timingSampleCount,
    averageDurationMs: acc.timingSampleCount > 0 ? acc.durationSum / acc.timingSampleCount : null,
  };
}

function emptyStats(): EndpointStats {
  return {
    count: 0,
    failCount: 0,
    statusCounts: {},
    cachedCount: 0,
    timingSampleCount: 0,
    averageDurationMs: null,
  };
}

function buildEndpointMap(events: readonly SessionEvent[]): Map<string, EndpointStats> {
  const accMap = new Map<string, EndpointAccumulator>();
  for (const event of events) {
    if (event.type !== 'net-request') continue;
    const p = event.payload;
    if (p.websocket === true) continue;
    if (!isHttpUrl(p.url)) continue;

    const key = `${p.method.toUpperCase()} ${p.url}`;
    let acc = accMap.get(key);
    if (!acc) {
      acc = { count: 0, failCount: 0, statusCounts: {}, cachedCount: 0, durationSum: 0, timingSampleCount: 0 };
      accMap.set(key, acc);
    }

    const failed = isFailed(p);
    const cached = p.fromCache === true;

    acc.count++;
    if (failed) acc.failCount++;
    if (cached) acc.cachedCount++;
    if (typeof p.status === 'number') {
      acc.statusCounts[p.status] = (acc.statusCounts[p.status] ?? 0) + 1;
    }

    if (!failed && !cached) {
      const d = p.timing?.durationMs;
      if (isValidDuration(d)) {
        acc.durationSum += d;
        acc.timingSampleCount++;
      }
    }
  }

  const map = new Map<string, EndpointStats>();
  for (const [key, acc] of accMap) {
    map.set(key, toStats(acc));
  }
  return map;
}

/**
 * Compare network request patterns between two sessions.
 *
 * Accepts readonly arrays so callers never need to copy their data.
 * Endpoints are keyed by uppercase HTTP method + full URL (including query
 * string), so `GET /users?page=1` and `GET /users?page=2` are distinct.
 */
export function compareNetwork(
  baseline: readonly SessionEvent[],
  comparison: readonly SessionEvent[],
): NetworkComparisonResult {
  const baselineMap = buildEndpointMap(baseline);
  const comparisonMap = buildEndpointMap(comparison);

  const keys = new Set<string>([...baselineMap.keys(), ...comparisonMap.keys()]);
  const diffs: EndpointDiff[] = [];

  for (const key of keys) {
    const b = baselineMap.get(key) ?? emptyStats();
    const c = comparisonMap.get(key) ?? emptyStats();
    const spaceIdx = key.indexOf(' ');

    let durationDeltaMs: number | null = null;
    let durationDeltaPercent: number | null = null;
    if (b.averageDurationMs !== null && c.averageDurationMs !== null) {
      durationDeltaMs = c.averageDurationMs - b.averageDurationMs;
      if (b.averageDurationMs !== 0) {
        durationDeltaPercent = (durationDeltaMs / b.averageDurationMs) * 100;
      }
    }

    diffs.push({
      method: key.slice(0, spaceIdx),
      url: key.slice(spaceIdx + 1),
      baseline: b,
      comparison: c,
      countDelta: c.count - b.count,
      failDelta: c.failCount - b.failCount,
      durationDeltaMs,
      durationDeltaPercent,
    });
  }

  return { diffs };
}
