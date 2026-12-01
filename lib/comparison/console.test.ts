/**
 * Tests for the console and runtime error comparison engine.
 *
 * Uses the synthetic SessionBuilder fixture for realistic event streams and
 * minimal consoleErrorEvent() / runtimeErrorEvent() helpers for cases the
 * builder does not expose (e.g. payload.repeat, specific origins).
 */

import { describe, expect, it } from 'vitest';
import type {
  ConsoleLevel,
  ConsolePayload,
  ErrorPayload,
  SessionEvent,
} from '@/lib/session/types';
import { SessionBuilder } from '@/lib/fixtures/session-builder';
import { compareErrors, type ErrorCategory, type ErrorDiff } from './console';

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

function consoleErrorEvent(text: string, opts: { repeat?: number } = {}): SessionEvent {
  const payload: ConsolePayload = {
    level: 'error',
    text,
    ...(opts.repeat !== undefined ? { repeat: opts.repeat } : {}),
  };
  return {
    id: `evt_console_error_${text}`,
    sessionId: 'test-session',
    t: 500,
    tabId: 1,
    type: 'console',
    importance: 85,
    payload,
  };
}

function consoleLevelEvent(level: ConsoleLevel, text: string): SessionEvent {
  const payload: ConsolePayload = { level, text };
  return {
    id: `evt_console_${level}_${text}`,
    sessionId: 'test-session',
    t: 500,
    tabId: 1,
    type: 'console',
    importance: 25,
    payload,
  };
}

function runtimeErrorEvent(
  message: string,
  origin: ErrorPayload['origin'],
  opts: { repeat?: number } = {},
): SessionEvent {
  const payload: ErrorPayload = {
    origin,
    message,
    ...(opts.repeat !== undefined ? { repeat: opts.repeat } : {}),
  };
  return {
    id: `evt_error_${origin}_${message}`,
    sessionId: 'test-session',
    t: 500,
    tabId: 1,
    type: 'error',
    importance: 85,
    payload,
  };
}

function findDiff(
  diffs: ErrorDiff[],
  category: ErrorCategory,
  message: string,
  origin?: ErrorPayload['origin'],
): ErrorDiff {
  const d = diffs.find(
    (x) => x.category === category && x.message === message && x.origin === origin,
  );
  if (!d) {
    throw new Error(
      `No diff found for category=${category} origin=${origin ?? '(none)'} message="${message}"`,
    );
  }
  return d;
}

// ----------------------------------------------------------------------------
// Tests
// ----------------------------------------------------------------------------

describe('compareErrors', () => {
  it('returns empty diffs for two empty sessions', () => {
    const { diffs } = compareErrors([], []);
    expect(diffs).toHaveLength(0);
  });

  it('returns zero deltas for identical sessions', () => {
    const events = [
      consoleErrorEvent('Something went wrong'),
      runtimeErrorEvent('TypeError: Cannot read property', 'exception'),
    ];

    const { diffs } = compareErrors(events, events);

    expect(diffs).toHaveLength(2);
    for (const diff of diffs) {
      expect(diff.countDelta).toBe(0);
    }
  });

  // --------------------------------------------------------------------------
  // Newly observed and no longer observed
  // --------------------------------------------------------------------------

  it('identifies a newly observed console error', () => {
    const msg = 'Failed to load resource';

    const { diffs } = compareErrors([], [consoleErrorEvent(msg)]);
    const diff = findDiff(diffs, 'console-error', msg);

    expect(diff.baseline.count).toBe(0);
    expect(diff.comparison.count).toBe(1);
    expect(diff.countDelta).toBe(1);
  });

  it('identifies a console error no longer observed', () => {
    const msg = 'Network request failed';

    const { diffs } = compareErrors([consoleErrorEvent(msg)], []);
    const diff = findDiff(diffs, 'console-error', msg);

    expect(diff.baseline.count).toBe(1);
    expect(diff.comparison.count).toBe(0);
    expect(diff.countDelta).toBe(-1);
  });

  it('identifies a newly observed runtime error', () => {
    const msg = 'TypeError: Cannot read property of undefined';

    const { diffs } = compareErrors([], [runtimeErrorEvent(msg, 'exception')]);
    const diff = findDiff(diffs, 'runtime-error', msg, 'exception');

    expect(diff.baseline.count).toBe(0);
    expect(diff.comparison.count).toBe(1);
    expect(diff.countDelta).toBe(1);
  });

  it('identifies a runtime error no longer observed', () => {
    const msg = 'ReferenceError: x is not defined';

    const { diffs } = compareErrors([runtimeErrorEvent(msg, 'exception')], []);
    const diff = findDiff(diffs, 'runtime-error', msg, 'exception');

    expect(diff.baseline.count).toBe(1);
    expect(diff.comparison.count).toBe(0);
    expect(diff.countDelta).toBe(-1);
  });

  // --------------------------------------------------------------------------
  // Increased and decreased occurrences
  // --------------------------------------------------------------------------

  it('detects an increased console error occurrence count', () => {
    const msg = 'Unhandled promise rejection';
    const baseline = [consoleErrorEvent(msg)];
    const comparison = [
      consoleErrorEvent(msg),
      consoleErrorEvent(msg),
      consoleErrorEvent(msg),
    ];

    const { diffs } = compareErrors(baseline, comparison);
    const diff = findDiff(diffs, 'console-error', msg);

    expect(diff.baseline.count).toBe(1);
    expect(diff.comparison.count).toBe(3);
    expect(diff.countDelta).toBe(2);
  });

  it('detects a decreased console error occurrence count', () => {
    const msg = 'Unhandled promise rejection';
    const baseline = [
      consoleErrorEvent(msg),
      consoleErrorEvent(msg),
      consoleErrorEvent(msg),
    ];
    const comparison = [consoleErrorEvent(msg)];

    const { diffs } = compareErrors(baseline, comparison);
    const diff = findDiff(diffs, 'console-error', msg);

    expect(diff.baseline.count).toBe(3);
    expect(diff.comparison.count).toBe(1);
    expect(diff.countDelta).toBe(-2);
  });

  it('detects an increased runtime error occurrence count', () => {
    const msg = 'SyntaxError: Unexpected token';
    const baseline = [runtimeErrorEvent(msg, 'exception')];
    const comparison = [
      runtimeErrorEvent(msg, 'exception'),
      runtimeErrorEvent(msg, 'exception'),
    ];

    const { diffs } = compareErrors(baseline, comparison);
    const diff = findDiff(diffs, 'runtime-error', msg, 'exception');

    expect(diff.countDelta).toBe(1);
  });

  // --------------------------------------------------------------------------
  // Multiple identical events
  // --------------------------------------------------------------------------

  it('accumulates counts across multiple events for the same console error', () => {
    const msg = 'API call failed';
    const events = [
      consoleErrorEvent(msg),
      consoleErrorEvent(msg),
      consoleErrorEvent(msg),
    ];

    const { diffs } = compareErrors(events, []);

    expect(diffs).toHaveLength(1);
    expect(diffs[0]!.baseline.count).toBe(3);
  });

  it('accumulates counts across multiple events for the same runtime error', () => {
    const msg = 'Script load failed';
    const events = [
      runtimeErrorEvent(msg, 'exception'),
      runtimeErrorEvent(msg, 'exception'),
    ];

    const { diffs } = compareErrors(events, []);

    expect(diffs).toHaveLength(1);
    expect(diffs[0]!.baseline.count).toBe(2);
  });

  // --------------------------------------------------------------------------
  // repeat field
  // --------------------------------------------------------------------------

  it('respects payload.repeat for coalesced console error events', () => {
    const msg = 'Connection timeout';
    // A single stored event represents 5 occurrences (capturer coalesced them).
    const { diffs } = compareErrors([consoleErrorEvent(msg, { repeat: 5 })], []);
    const diff = findDiff(diffs, 'console-error', msg);

    expect(diff.baseline.count).toBe(5);
  });

  it('respects payload.repeat for runtime error events set by the trimmer', () => {
    const msg = 'TypeError: null is not an object';
    const { diffs } = compareErrors(
      [runtimeErrorEvent(msg, 'exception', { repeat: 3 })],
      [],
    );
    const diff = findDiff(diffs, 'runtime-error', msg, 'exception');

    expect(diff.baseline.count).toBe(3);
  });

  it('defaults to 1 occurrence when repeat is absent', () => {
    const msg = 'Script error';
    const { diffs } = compareErrors([consoleErrorEvent(msg)], []);
    const diff = findDiff(diffs, 'console-error', msg);

    expect(diff.baseline.count).toBe(1);
  });

  // --------------------------------------------------------------------------
  // Mixed coalesced and non-coalesced events
  // --------------------------------------------------------------------------

  it('does not mutate input events or their payloads', () => {
    const baseline = [consoleErrorEvent('test error', { repeat: 2 })];

    const comparison = [consoleErrorEvent('test error', { repeat: 5 })];

    const originalBaseline = structuredClone(baseline);
    const originalComparison = structuredClone(comparison);

    compareErrors(baseline, comparison);

    expect(baseline).toEqual(originalBaseline);
    expect(comparison).toEqual(originalComparison);
  });

  it('reports zero delta when totals match across different coalescing strategies', () => {
    const msg = 'Validation failed';
    // Baseline: 2 separate events (1 each); comparison: 1 coalesced event (repeat=2).
    const baseline = [consoleErrorEvent(msg), consoleErrorEvent(msg)];
    const comparison = [consoleErrorEvent(msg, { repeat: 2 })];

    const { diffs } = compareErrors(baseline, comparison);
    const diff = findDiff(diffs, 'console-error', msg);

    expect(diff.countDelta).toBe(0);
    expect(diff.baseline.count).toBe(2);
    expect(diff.comparison.count).toBe(2);
  });

  // --------------------------------------------------------------------------
  // Grouping: origin and category
  // --------------------------------------------------------------------------

  it('treats the same message with different origins as distinct entries', () => {
    const msg = 'Script load failed';
    const baseline = [
      runtimeErrorEvent(msg, 'exception'),
      runtimeErrorEvent(msg, 'log'),
    ];

    const { diffs } = compareErrors(baseline, []);

    expect(diffs).toHaveLength(2);
    const exceptionDiff = findDiff(diffs, 'runtime-error', msg, 'exception');
    const logDiff = findDiff(diffs, 'runtime-error', msg, 'log');
    expect(exceptionDiff.baseline.count).toBe(1);
    expect(logDiff.baseline.count).toBe(1);
  });

  it('treats the same message in console-error and runtime-error as distinct entries', () => {
    const msg = 'An error occurred';
    const baseline = [consoleErrorEvent(msg), runtimeErrorEvent(msg, 'exception')];

    const { diffs } = compareErrors(baseline, []);

    expect(diffs).toHaveLength(2);
    const consoleDiff = findDiff(diffs, 'console-error', msg);
    const runtimeDiff = findDiff(diffs, 'runtime-error', msg, 'exception');
    expect(consoleDiff.origin).toBeUndefined();
    expect(runtimeDiff.origin).toBe('exception');
  });

  it('groups multiple occurrences of the same message+origin into one entry', () => {
    const msg = 'Fetch failed';
    const baseline = [
      runtimeErrorEvent(msg, 'exception'),
      runtimeErrorEvent(msg, 'exception'),
    ];

    const { diffs } = compareErrors(baseline, []);

    expect(diffs).toHaveLength(1);
    expect(diffs[0]!.baseline.count).toBe(2);
  });

  // --------------------------------------------------------------------------
  // Warning and informational log exclusion
  // --------------------------------------------------------------------------

  it('ignores console events that are not level=error', () => {
    const events: SessionEvent[] = [
      consoleLevelEvent('log', 'Starting import'),
      consoleLevelEvent('warn', 'Deprecated API used'),
      consoleLevelEvent('info', 'Request completed'),
      consoleLevelEvent('debug', 'Cache miss'),
      consoleLevelEvent('trace', 'Entering function'),
      consoleErrorEvent('This should be counted'),
    ];

    const { diffs } = compareErrors(events, []);

    expect(diffs).toHaveLength(1);
    expect(diffs[0]!.category).toBe('console-error');
    expect(diffs[0]!.message).toBe('This should be counted');
  });

  // --------------------------------------------------------------------------
  // Unrelated event exclusion
  // --------------------------------------------------------------------------

  it('ignores non-console and non-error event types', () => {
    const { events } = new SessionBuilder()
      .click('Submit')
      .nav('https://app.example.com/dashboard')
      .net('GET', 'https://api.example.com/v1/users', { status: 200 })
      .consoleLog('log', 'page loaded')
      .consoleLog('warn', 'slow response')
      .build();

    const { diffs } = compareErrors(events, []);

    expect(diffs).toHaveLength(0);
  });

  // --------------------------------------------------------------------------
  // Input event immutability
  // --------------------------------------------------------------------------

  it('does not mutate the input event arrays', () => {
    const events = [consoleErrorEvent('test error')];
    const originalLength = events.length;
    const originalEvent = events[0];

    compareErrors(events, events);

    expect(events).toHaveLength(originalLength);
    expect(events[0]).toBe(originalEvent);
  });

  // --------------------------------------------------------------------------
  // End-to-end with SessionBuilder
  // --------------------------------------------------------------------------

  it('compares two realistic SessionBuilder sessions end-to-end', () => {
    const consoleMsg = 'Failed to send import notification (500)';
    const runtimeMsg =
      'TypeError: Cannot read properties of undefined (reading "email")';

    // Baseline: one console error, one runtime error.
    const { events: baseline } = new SessionBuilder({ id: 'sess_a' })
      .net('POST', 'https://api.example.com/v1/contacts/import', { status: 500 })
      .consoleLog('error', consoleMsg)
      .error(runtimeMsg)
      .build();

    // Comparison: the console error appears twice, runtime error resolved.
    const { events: comparison } = new SessionBuilder({ id: 'sess_b' })
      .net('POST', 'https://api.example.com/v1/contacts/import', { status: 500 })
      .consoleLog('error', consoleMsg)
      .consoleLog('error', consoleMsg)
      .build();

    const { diffs } = compareErrors(baseline, comparison);

    const consoleDiff = findDiff(diffs, 'console-error', consoleMsg);
    expect(consoleDiff.baseline.count).toBe(1);
    expect(consoleDiff.comparison.count).toBe(2);
    expect(consoleDiff.countDelta).toBe(1);

    const runtimeDiff = findDiff(diffs, 'runtime-error', runtimeMsg, 'exception');
    expect(runtimeDiff.baseline.count).toBe(1);
    expect(runtimeDiff.comparison.count).toBe(0);
    expect(runtimeDiff.countDelta).toBe(-1);
  });
});
