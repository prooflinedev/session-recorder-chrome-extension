import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDefaultSettings } from '@/lib/session/settings';
import type { RawEvent, SessionEvent } from '@/lib/session/types';
import { SessionBuilder } from '@/lib/fixtures/session-builder';
import { applyLevel } from '@/lib/export/trimmer';
import { ConsoleCapturer } from './console';

describe('console evidence identity', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it.each(['tab', 'source'] as const)('keeps identical warnings from different %ss during capture', (difference) => {
    const emitted: RawEvent[] = [];
    const cap = new ConsoleCapturer((event) => emitted.push(event), makeDefaultSettings);
    const log = (tabId: number, url: string) => cap.handle(tabId, 'Runtime.consoleAPICalled', {
      type: 'warning',
      args: [{ type: 'string', value: 'Save failed' }],
      stackTrace: { callFrames: [{ url, lineNumber: 12 }] },
    });
    log(1, 'https://app.example.com/orders.js');
    log(difference === 'tab' ? 2 : 1, difference === 'source'
      ? 'https://app.example.com/profile.js' : 'https://app.example.com/orders.js');
    vi.advanceTimersByTime(1000);
    expect(emitted).toHaveLength(2);
    expect(emitted.map((event) => event.tabId)).toEqual(difference === 'tab' ? [1, 2] : [1, 1]);
    for (const event of emitted) {
      expect(event.type).toBe('console');
      expect(event.payload).not.toHaveProperty('repeat');
    }
  });

  it.each(['tab', 'source'] as const)('keeps different %ss in Standard and Compact exports', (difference) => {
    const { events } = new SessionBuilder()
      .consoleLog('warn', 'Save failed').consoleLog('warn', 'Save failed').build();
    const first = events[0]!;
    const second = events[1]!;
    if (difference === 'tab') second.tabId = (first.tabId ?? 1) + 1;
    else if (second.type === 'console') second.payload.source = 'https://app.example.com/profile.js:12';
    const before = structuredClone(events);
    for (const level of ['L1', 'L2'] as const) {
      const result = applyLevel(events, level, { settings: makeDefaultSettings(), assetsById: new Map() });
      expect(result).toHaveLength(2);
      expect(result.map((event) => event.tabId)).toEqual(events.map((event) => event.tabId));
    }
    expect(events).toEqual(before);
  });

  it('still collapses genuine same-source repeats during capture and export', () => {
    const emitted: RawEvent[] = [];
    const cap = new ConsoleCapturer((event) => emitted.push(event), makeDefaultSettings);
    for (let i = 0; i < 2; i++) cap.handle(1, 'Runtime.consoleAPICalled', {
      type: 'warning', args: [{ type: 'string', value: 'Save failed' }],
      stackTrace: { callFrames: [{ url: 'https://app.example.com/orders.js', lineNumber: 12 }] },
    });
    vi.advanceTimersByTime(1000);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.payload).toMatchObject({ repeat: 2 });
    const { events } = new SessionBuilder()
      .consoleLog('warn', 'Save failed').consoleLog('warn', 'Save failed').build();
    const result: SessionEvent[] = applyLevel(events, 'L1', {
      settings: makeDefaultSettings(), assetsById: new Map(),
    });
    expect(result).toHaveLength(1);
    expect(result[0]!.payload).toMatchObject({ repeat: 2 });
  });
});
