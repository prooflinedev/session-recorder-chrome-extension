/**
 * Tests for the network comparison engine.
 *
 * Uses the synthetic SessionBuilder fixture for realistic event streams and a
 * minimal netEvent() helper for cases the builder does not cover (e.g.
 * network-level failures without an HTTP status code).
 */

import { describe, expect, it } from 'vitest';
import type { NetRequestPayload, SessionEvent } from '@/lib/session/types';
import { SessionBuilder } from '@/lib/fixtures/session-builder';
import { compareNetwork, type EndpointDiff } from './network';

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

/** Build a minimal net-request SessionEvent, allowing low-level control over
 *  failure flags that SessionBuilder.net() does not expose. */
function netEvent(
  method: string,
  url: string,
  opts: {
    status?: number;
    failed?: boolean;
    failureReason?: string;
    websocket?: boolean;
    fromCache?: boolean;
    durationMs?: number;
  } = {},
): SessionEvent {
  const payload: NetRequestPayload = {
    requestId: `req_${method}_${url}`,
    method,
    url,
    requestHeaders: [],
    responseHeaders: [],
    ...(opts.status !== undefined ? { status: opts.status } : {}),
    ...(opts.failed ? { failed: true } : {}),
    ...(opts.failureReason ? { failureReason: opts.failureReason } : {}),
    ...(opts.websocket ? { websocket: true } : {}),
    ...(opts.fromCache ? { fromCache: true } : {}),
    ...(opts.durationMs !== undefined
      ? { timing: { startedAt: 0, durationMs: opts.durationMs } }
      : {}),
  };
  return {
    id: `evt_${method}_${url}`,
    sessionId: 'test-session',
    t: 500,
    tabId: 1,
    type: 'net-request',
    importance: 45,
    payload,
  };
}

/** Find the diff for a specific method + URL, throwing if not present. */
function findDiff(diffs: EndpointDiff[], method: string, url: string): EndpointDiff {
  const target = `${method.toUpperCase()} ${url}`;
  const d = diffs.find((x) => `${x.method} ${x.url}` === target);
  if (!d) throw new Error(`No diff found for ${target}`);
  return d;
}

// ----------------------------------------------------------------------------
// Tests
// ----------------------------------------------------------------------------

describe('compareNetwork', () => {
  it('returns empty diffs for two empty sessions', () => {
    const { diffs } = compareNetwork([], []);
    expect(diffs).toHaveLength(0);
  });

  it('returns zero deltas for identical sessions', () => {
    const { events } = new SessionBuilder()
      .net('GET', 'https://api.example.com/v1/users', { status: 200 })
      .net('POST', 'https://api.example.com/v1/orders', { status: 201 })
      .build();

    const { diffs } = compareNetwork(events, events);

    expect(diffs).toHaveLength(2);
    for (const diff of diffs) {
      expect(diff.countDelta).toBe(0);
      expect(diff.failDelta).toBe(0);
    }
  });

  it('detects an increased request count', () => {
    const url = 'https://api.example.com/v1/items';
    const baseline = [netEvent('GET', url), netEvent('GET', url)];
    const comparison = [
      netEvent('GET', url),
      netEvent('GET', url),
      netEvent('GET', url),
    ];

    const { diffs } = compareNetwork(baseline, comparison);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.baseline.count).toBe(2);
    expect(diff.comparison.count).toBe(3);
    expect(diff.countDelta).toBe(1);
  });

  it('detects a decreased request count', () => {
    const url = 'https://api.example.com/v1/items';
    const baseline = [netEvent('GET', url), netEvent('GET', url), netEvent('GET', url)];
    const comparison = [netEvent('GET', url)];

    const { diffs } = compareNetwork(baseline, comparison);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.baseline.count).toBe(3);
    expect(diff.comparison.count).toBe(1);
    expect(diff.countDelta).toBe(-2);
  });

  it('identifies a newly observed endpoint', () => {
    const existingUrl = 'https://api.example.com/v1/users';
    const newUrl = 'https://api.example.com/v1/orders';
    const baseline = [netEvent('GET', existingUrl)];
    const comparison = [netEvent('GET', existingUrl), netEvent('GET', newUrl)];

    const { diffs } = compareNetwork(baseline, comparison);
    const newDiff = findDiff(diffs, 'GET', newUrl);

    expect(newDiff.baseline.count).toBe(0);
    expect(newDiff.comparison.count).toBe(1);
    expect(newDiff.countDelta).toBe(1);
  });

  it('identifies a removed endpoint', () => {
    const existingUrl = 'https://api.example.com/v1/users';
    const removedUrl = 'https://api.example.com/v1/legacy';
    const baseline = [netEvent('GET', existingUrl), netEvent('GET', removedUrl)];
    const comparison = [netEvent('GET', existingUrl)];

    const { diffs } = compareNetwork(baseline, comparison);
    const removedDiff = findDiff(diffs, 'GET', removedUrl);

    expect(removedDiff.baseline.count).toBe(1);
    expect(removedDiff.comparison.count).toBe(0);
    expect(removedDiff.countDelta).toBe(-1);
  });

  it('counts HTTP failures via status >= 400', () => {
    const url = 'https://api.example.com/v1/users';
    const { events: baseline } = new SessionBuilder()
      .net('GET', url, { status: 200 })
      .net('GET', url, { status: 500 })
      .build();
    const { events: comparison } = new SessionBuilder()
      .net('GET', url, { status: 200 })
      .net('GET', url, { status: 404 })
      .net('GET', url, { status: 503 })
      .build();

    const { diffs } = compareNetwork(baseline, comparison);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.baseline.failCount).toBe(1);
    expect(diff.comparison.failCount).toBe(2);
    expect(diff.failDelta).toBe(1);
  });

  it('counts network failures without an HTTP status code', () => {
    const url = 'https://api.example.com/v1/users';
    const baseline = [netEvent('GET', url, { status: 200 })];
    const comparison = [
      netEvent('GET', url, { status: 200 }),
      netEvent('GET', url, {
        failed: true,
        failureReason: 'net::ERR_CONNECTION_REFUSED',
      }),
    ];

    const { diffs } = compareNetwork(baseline, comparison);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.baseline.failCount).toBe(0);
    expect(diff.comparison.failCount).toBe(1);
    expect(diff.failDelta).toBe(1);
  });

  it('does not double-count a request with both failed=true and status >= 400', () => {
    const url = 'https://api.example.com/v1/users';
    const events = [netEvent('GET', url, { failed: true, status: 500 })];

    const { diffs } = compareNetwork(events, []);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.baseline.count).toBe(1);
    expect(diff.baseline.failCount).toBe(1);
  });

  it('treats the same URL with different HTTP methods as distinct endpoints', () => {
    const url = 'https://api.example.com/v1/users';
    const baseline = [netEvent('GET', url), netEvent('POST', url)];
    const comparison = [netEvent('GET', url)];

    const { diffs } = compareNetwork(baseline, comparison);

    const getDiff = findDiff(diffs, 'GET', url);
    const postDiff = findDiff(diffs, 'POST', url);

    expect(getDiff.countDelta).toBe(0);
    expect(postDiff.baseline.count).toBe(1);
    expect(postDiff.comparison.count).toBe(0);
    expect(postDiff.countDelta).toBe(-1);
  });

  it('normalizes HTTP method casing so lowercase and uppercase inputs map to the same endpoint', () => {
    const url = 'https://api.example.com/v1/users';
    // netEvent does NOT normalize the method; the engine must.
    const baseline = [netEvent('get', url), netEvent('GET', url)];
    const comparison = [netEvent('Get', url)];

    const { diffs } = compareNetwork(baseline, comparison);

    expect(diffs).toHaveLength(1);
    const diff = findDiff(diffs, 'GET', url);
    expect(diff.baseline.count).toBe(2);
    expect(diff.comparison.count).toBe(1);
  });

  it('treats the same base URL with different query parameters as distinct endpoints', () => {
    const url1 = 'https://api.example.com/v1/users?page=1';
    const url2 = 'https://api.example.com/v1/users?page=2';
    const baseline = [netEvent('GET', url1)];
    const comparison = [netEvent('GET', url2)];

    const { diffs } = compareNetwork(baseline, comparison);

    expect(diffs).toHaveLength(2);
    const diff1 = findDiff(diffs, 'GET', url1);
    const diff2 = findDiff(diffs, 'GET', url2);

    expect(diff1.baseline.count).toBe(1);
    expect(diff1.comparison.count).toBe(0);
    expect(diff2.baseline.count).toBe(0);
    expect(diff2.comparison.count).toBe(1);
  });

  it('excludes WebSocket requests', () => {
    const wsUrl = 'wss://app.example.com/ws';
    const httpUrl = 'https://api.example.com/v1/users';
    const events = [
      netEvent('GET', wsUrl, { websocket: true }),
      netEvent('GET', httpUrl),
    ];

    const { diffs } = compareNetwork(events, events);

    expect(diffs).toHaveLength(1);
    expect(diffs[0]!.url).toBe(httpUrl);
  });

  it('excludes an HTTP(S) request when only the websocket flag is set', () => {
    // URL alone passes the scheme check; exclusion must come from websocket=true.
    const url = 'https://api.example.com/chat';
    const events = [
      netEvent('GET', url, { websocket: true }),
      netEvent('GET', 'https://api.example.com/v1/users'),
    ];

    const { diffs } = compareNetwork(events, events);

    expect(diffs).toHaveLength(1);
    expect(diffs[0]!.url).toBe('https://api.example.com/v1/users');
  });

  it('accepts HTTP(S) URLs with a mixed-case scheme', () => {
    const events = [
      netEvent('GET', 'HTTPS://api.example.com/v1/users'),
      netEvent('GET', 'HTTP://api.example.com/v1/items'),
    ];

    const { diffs } = compareNetwork(events, []);

    expect(diffs).toHaveLength(2);
  });

  it('excludes non-HTTP(S) URLs', () => {
    const events = [
      netEvent('GET', 'ftp://files.example.com/data.csv'),
      netEvent('GET', 'chrome-extension://abc123/popup.html'),
      netEvent('GET', 'data:text/plain,hello'),
      netEvent('GET', 'https://api.example.com/v1/users'),
    ];

    const { diffs } = compareNetwork(events, []);

    expect(diffs).toHaveLength(1);
    expect(diffs[0]!.url).toBe('https://api.example.com/v1/users');
  });

  it('ignores non-network events', () => {
    const { events } = new SessionBuilder()
      .click('Submit')
      .nav('https://app.example.com/dashboard')
      .consoleLog('error', 'something went wrong')
      .net('GET', 'https://api.example.com/v1/users', { status: 200 })
      .build();

    const { diffs } = compareNetwork(events, []);

    expect(diffs).toHaveLength(1);
    expect(diffs[0]!.url).toBe('https://api.example.com/v1/users');
    expect(diffs[0]!.method).toBe('GET');
  });

  it('compares two realistic SessionBuilder sessions end-to-end', () => {
    const jobUrl = 'https://api.example.com/v1/jobs/job_42';
    const importUrl = 'https://api.example.com/v1/contacts/import';
    const contactsUrl = 'https://api.example.com/v1/contacts?page=1';

    const { events: baseline } = new SessionBuilder({ id: 'sess_a' })
      .net('GET', contactsUrl, { status: 200 })
      .net('POST', importUrl, { status: 200 })
      .net('GET', jobUrl, { status: 200 })
      .build();

    // Comparison: import regressed to 500, job endpoint polled one extra time.
    const { events: comparison } = new SessionBuilder({ id: 'sess_b' })
      .net('GET', contactsUrl, { status: 200 })
      .net('POST', importUrl, { status: 500 })
      .net('GET', jobUrl, { status: 200 })
      .net('GET', jobUrl, { status: 200 })
      .build();

    const { diffs } = compareNetwork(baseline, comparison);

    const importDiff = findDiff(diffs, 'POST', importUrl);
    expect(importDiff.baseline.failCount).toBe(0);
    expect(importDiff.comparison.failCount).toBe(1);
    expect(importDiff.failDelta).toBe(1);
    expect(importDiff.countDelta).toBe(0);

    const jobDiff = findDiff(diffs, 'GET', jobUrl);
    expect(jobDiff.countDelta).toBe(1);
    expect(jobDiff.failDelta).toBe(0);

    const contactsDiff = findDiff(diffs, 'GET', contactsUrl);
    expect(contactsDiff.countDelta).toBe(0);
    expect(contactsDiff.failDelta).toBe(0);
  });

  it('verifies a bug fix where a 500 response becomes 200 in the comparison session', () => {
    const url = 'https://api.example.com/v1/payments';
    const { events: baseline } = new SessionBuilder()
      .net('POST', url, { status: 500 })
      .build();
    const { events: comparison } = new SessionBuilder()
      .net('POST', url, { status: 200 })
      .build();

    const { diffs } = compareNetwork(baseline, comparison);
    const diff = findDiff(diffs, 'POST', url);

    expect(diff.countDelta).toBe(0);
    expect(diff.failDelta).toBe(-1);
  });

  // --------------------------------------------------------------------------
  // Phase 2: HTTP status distribution
  // --------------------------------------------------------------------------

  it('tracks HTTP status code distribution', () => {
    const url = 'https://api.example.com/v1/users';
    const events = [
      netEvent('GET', url, { status: 200 }),
      netEvent('GET', url, { status: 200 }),
      netEvent('GET', url, { status: 404 }),
    ];

    const { diffs } = compareNetwork(events, []);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.baseline.statusCounts).toEqual({ 200: 2, 404: 1 });
  });

  it('does not record a status code for network-level failures without an HTTP status', () => {
    const url = 'https://api.example.com/v1/users';
    const events = [
      netEvent('GET', url, {
        failed: true,
        failureReason: 'net::ERR_CONNECTION_REFUSED',
      }),
    ];

    const { diffs } = compareNetwork(events, []);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.baseline.statusCounts).toEqual({});
  });

  // --------------------------------------------------------------------------
  // Phase 2: Cached request counts
  // --------------------------------------------------------------------------

  it('counts cached requests and retains them in total request statistics', () => {
    const url = 'https://api.example.com/v1/items';
    const events = [
      netEvent('GET', url, { status: 200 }),
      netEvent('GET', url, { status: 200, fromCache: true }),
      netEvent('GET', url, { status: 200, fromCache: true }),
    ];

    const { diffs } = compareNetwork(events, []);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.baseline.count).toBe(3);
    expect(diff.baseline.cachedCount).toBe(2);
  });

  // --------------------------------------------------------------------------
  // Phase 2: Average duration — single sample
  // --------------------------------------------------------------------------

  it('computes averageDurationMs from a single timing sample', () => {
    const url = 'https://api.example.com/v1/users';
    const events = [netEvent('GET', url, { status: 200, durationMs: 120 })];

    const { diffs } = compareNetwork(events, []);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.baseline.averageDurationMs).toBe(120);
    expect(diff.baseline.timingSampleCount).toBe(1);
  });

  it('averages multiple timing samples correctly', () => {
    const url = 'https://api.example.com/v1/items';
    const events = [
      netEvent('GET', url, { status: 200, durationMs: 100 }),
      netEvent('GET', url, { status: 200, durationMs: 300 }),
    ];

    const { diffs } = compareNetwork(events, []);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.baseline.averageDurationMs).toBe(200);
    expect(diff.baseline.timingSampleCount).toBe(2);
  });

  // --------------------------------------------------------------------------
  // Phase 2: Missing and invalid timing values
  // --------------------------------------------------------------------------

  it('returns null averageDurationMs when no timing data is present', () => {
    const url = 'https://api.example.com/v1/users';
    const events = [netEvent('GET', url, { status: 200 })];

    const { diffs } = compareNetwork(events, []);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.baseline.averageDurationMs).toBeNull();
    expect(diff.baseline.timingSampleCount).toBe(0);
  });

  it('ignores negative durations', () => {
    const url = 'https://api.example.com/v1/users';
    const events = [netEvent('GET', url, { status: 200, durationMs: -1 })];

    const { diffs } = compareNetwork(events, []);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.baseline.averageDurationMs).toBeNull();
    expect(diff.baseline.timingSampleCount).toBe(0);
  });

  it('ignores NaN durations', () => {
    const url = 'https://api.example.com/v1/users';
    const events = [netEvent('GET', url, { status: 200, durationMs: NaN })];

    const { diffs } = compareNetwork(events, []);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.baseline.averageDurationMs).toBeNull();
    expect(diff.baseline.timingSampleCount).toBe(0);
  });

  it('ignores infinite durations', () => {
    const url = 'https://api.example.com/v1/users';
    const events = [netEvent('GET', url, { status: 200, durationMs: Infinity })];

    const { diffs } = compareNetwork(events, []);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.baseline.averageDurationMs).toBeNull();
    expect(diff.baseline.timingSampleCount).toBe(0);
  });

  it('treats zero millisecond duration as a valid timing sample', () => {
    const url = 'https://api.example.com/v1/users';
    const events = [netEvent('GET', url, { status: 200, durationMs: 0 })];

    const { diffs } = compareNetwork(events, []);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.baseline.averageDurationMs).toBe(0);
    expect(diff.baseline.timingSampleCount).toBe(1);
  });

  // --------------------------------------------------------------------------
  // Phase 2: Exclusion from timing
  // --------------------------------------------------------------------------

  it('excludes failed requests from timing calculations but retains them in counts', () => {
    const url = 'https://api.example.com/v1/users';
    const events = [
      netEvent('GET', url, { status: 200, durationMs: 100 }),
      netEvent('GET', url, { status: 500, durationMs: 50 }),
    ];

    const { diffs } = compareNetwork(events, []);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.baseline.count).toBe(2);
    expect(diff.baseline.failCount).toBe(1);
    expect(diff.baseline.averageDurationMs).toBe(100);
    expect(diff.baseline.timingSampleCount).toBe(1);
  });

  it('excludes network-level failures from timing calculations', () => {
    const url = 'https://api.example.com/v1/users';

    const events = [
      netEvent('GET', url, {
        status: 200,
        durationMs: 100,
      }),
      netEvent('GET', url, {
        failed: true,
        durationMs: 500,
      }),
    ];

    const { diffs } = compareNetwork(events, []);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.baseline.count).toBe(2);
    expect(diff.baseline.failCount).toBe(1);
    expect(diff.baseline.averageDurationMs).toBe(100);
    expect(diff.baseline.timingSampleCount).toBe(1);
  });

  it('excludes cached requests from timing calculations but retains them in counts', () => {
    const url = 'https://api.example.com/v1/items';
    const events = [
      netEvent('GET', url, { status: 200, durationMs: 100 }),
      netEvent('GET', url, { status: 200, durationMs: 10, fromCache: true }),
    ];

    const { diffs } = compareNetwork(events, []);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.baseline.count).toBe(2);
    expect(diff.baseline.cachedCount).toBe(1);
    expect(diff.baseline.averageDurationMs).toBe(100);
    expect(diff.baseline.timingSampleCount).toBe(1);
  });

  // --------------------------------------------------------------------------
  // Phase 2: Duration deltas
  // --------------------------------------------------------------------------

  it('reports increased average duration', () => {
    const url = 'https://api.example.com/v1/users';
    const baseline = [netEvent('GET', url, { status: 200, durationMs: 100 })];
    const comparison = [netEvent('GET', url, { status: 200, durationMs: 200 })];

    const { diffs } = compareNetwork(baseline, comparison);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.baseline.averageDurationMs).toBe(100);
    expect(diff.comparison.averageDurationMs).toBe(200);
    expect(diff.durationDeltaMs).toBe(100);
    expect(diff.durationDeltaPercent).toBe(100);
  });

  it('reports decreased average duration', () => {
    const url = 'https://api.example.com/v1/users';
    const baseline = [netEvent('GET', url, { status: 200, durationMs: 200 })];
    const comparison = [netEvent('GET', url, { status: 200, durationMs: 100 })];

    const { diffs } = compareNetwork(baseline, comparison);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.durationDeltaMs).toBe(-100);
    expect(diff.durationDeltaPercent).toBe(-50);
  });

  it('reports zero delta for unchanged average duration', () => {
    const url = 'https://api.example.com/v1/users';
    const baseline = [netEvent('GET', url, { status: 200, durationMs: 150 })];
    const comparison = [netEvent('GET', url, { status: 200, durationMs: 150 })];

    const { diffs } = compareNetwork(baseline, comparison);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.durationDeltaMs).toBe(0);
    expect(diff.durationDeltaPercent).toBe(0);
  });

  // --------------------------------------------------------------------------
  // Phase 2: Missing endpoint and null propagation
  // --------------------------------------------------------------------------

  it('returns null durationDeltaMs when the baseline endpoint is absent', () => {
    const url = 'https://api.example.com/v1/new-endpoint';
    const comparison = [netEvent('GET', url, { status: 200, durationMs: 100 })];

    const { diffs } = compareNetwork([], comparison);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.baseline.averageDurationMs).toBeNull();
    expect(diff.durationDeltaMs).toBeNull();
    expect(diff.durationDeltaPercent).toBeNull();
  });

  it('returns null durationDeltaMs when the comparison endpoint is absent', () => {
    const url = 'https://api.example.com/v1/removed-endpoint';
    const baseline = [netEvent('GET', url, { status: 200, durationMs: 100 })];

    const { diffs } = compareNetwork(baseline, []);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.comparison.averageDurationMs).toBeNull();
    expect(diff.durationDeltaMs).toBeNull();
    expect(diff.durationDeltaPercent).toBeNull();
  });

  it('returns null durationDeltaMs when neither session has timing samples', () => {
    const url = 'https://api.example.com/v1/users';
    const baseline = [netEvent('GET', url, { status: 200 })];
    const comparison = [netEvent('GET', url, { status: 200 })];

    const { diffs } = compareNetwork(baseline, comparison);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.durationDeltaMs).toBeNull();
    expect(diff.durationDeltaPercent).toBeNull();
  });

  // --------------------------------------------------------------------------
  // Phase 2: Zero baseline average
  // --------------------------------------------------------------------------

  it('returns null durationDeltaPercent when the baseline average is zero', () => {
    const url = 'https://api.example.com/v1/users';
    const baseline = [netEvent('GET', url, { status: 200, durationMs: 0 })];
    const comparison = [netEvent('GET', url, { status: 200, durationMs: 100 })];

    const { diffs } = compareNetwork(baseline, comparison);
    const diff = findDiff(diffs, 'GET', url);

    expect(diff.durationDeltaMs).toBe(100);
    expect(diff.durationDeltaPercent).toBeNull();
  });
});
