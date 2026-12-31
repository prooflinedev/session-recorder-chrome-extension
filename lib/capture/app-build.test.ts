import { describe, expect, it } from 'vitest';
import { SessionBuilder } from '@/lib/fixtures/session-builder';
import { makeDefaultSettings } from '@/lib/session/settings';
import type { RawEvent } from '@/lib/session/types';
import { REDACTED } from './redaction';
import {
  DEFAULT_BUILD_HEADER_NAMES,
  DEFAULT_BUILD_META_NAMES,
  ISSUE_APP_BUILD_LIMIT,
  appBuildIssueLine,
  appBuildLines,
  type AppBuildResult,
  cleanBuildValue,
  detectAppBuild,
  sanitizeAppBuildEvent,
  sanitizeRawAppBuild,
} from './app-build';

const APP = 'https://app.example.com';

function detect(b: SessionBuilder) {
  const { session, events } = b.build();
  return detectAppBuild(session, events);
}

describe('name lists', () => {
  it('are in the documented order', () => {
    expect(DEFAULT_BUILD_HEADER_NAMES[0]).toBe('x-commit-sha');
    expect(DEFAULT_BUILD_META_NAMES[0]).toBe('app-version');
  });
});

describe('cleanBuildValue', () => {
  it('trims, and rejects empty, over-long and redacted values', () => {
    expect(cleanBuildValue('  1.2.3 ')).toBe('1.2.3');
    expect(cleanBuildValue('   ')).toBeUndefined();
    expect(cleanBuildValue('x'.repeat(200))).toHaveLength(200);
    expect(cleanBuildValue('x'.repeat(201))).toBeUndefined();
    expect(cleanBuildValue(REDACTED)).toBeUndefined();
  });
});

describe('detectAppBuild', () => {
  it('returns nothing without events', () => {
    expect(detect(new SessionBuilder())).toEqual([]);
  });

  it('prefers higher priority header names, case-insensitively', () => {
    const r = detect(
      new SessionBuilder()
        .net('GET', `${APP}/a`, { headers: { 'X-Build-Id': 'low' } })
        .net('GET', `${APP}/b`, { headers: { 'X-COMMIT-SHA': 'abc123' } }),
    );
    expect(r).toHaveLength(1);
    expect(r[0]!.signal).toEqual({ source: 'header', name: 'x-commit-sha' });
    expect(r[0]!.values.map((v) => v.value)).toEqual(['abc123']);
    expect(r[0]!.outcome).toBe('single');
  });

  it('ranks meta names by priority', () => {
    const r = detect(
      new SessionBuilder().appBuild('release', 'r1').appBuild('app-version', '2.0'),
    );
    expect(r[0]!.signal).toEqual({ source: 'meta', name: 'app-version' });
  });

  it('ignores third-party domains and other subdomains', () => {
    const r = detect(
      new SessionBuilder()
        .net('GET', 'https://api.example.com/x', { headers: { 'x-git-sha': 'api' } })
        .net('GET', 'https://cdn.other.com/x', { headers: { 'x-git-sha': 'cdn' } }),
    );
    expect(r).toEqual([]);
  });

  it('tracks origins across navigation, in time order', () => {
    const b = new SessionBuilder()
      .net('GET', 'https://www.example.com/x', { headers: { 'x-git-sha': 'before' } })
      .nav('https://www.example.com/home')
      .net('GET', 'https://www.example.com/x', { headers: { 'x-git-sha': 'after' } })
      .spaRoute('https://spa.example.com/r')
      .net('GET', 'https://spa.example.com/x', { headers: { 'x-git-sha': 'spa' } });
    const r = detect(b);
    expect(r.map((x) => x.origin)).toEqual(['https://www.example.com', 'https://spa.example.com']);
    expect(r[0]!.values.map((v) => v.value)).toEqual(['after']);
  });

  it('tracks tab-opened origins per tab', () => {
    const b = new SessionBuilder()
      .tabOpened(2, 'https://two.example.com/')
      .net('GET', 'https://two.example.com/x', { headers: { 'x-git-sha': 't2' }, tabId: 2 })
      .net('GET', 'https://two.example.com/x', { headers: { 'x-git-sha': 't1' }, tabId: 1 });
    const r = detect(b);
    expect(r).toHaveLength(1);
    expect(r[0]!.values.map((v) => v.value)).toEqual(['t2']);
  });

  it('ignores a build header whose URL was redacted and uses the next signal', () => {
    const r = detect(
      new SessionBuilder()
        .net('GET', `${APP}/x`, { headers: { 'x-commit-sha': `https://ci.test/b?token=${REDACTED}` } })
        .net('GET', `${APP}/y`, { headers: { 'x-build-id': 'next' } }),
    );
    expect(r[0]!.signal).toEqual({ source: 'header', name: 'x-build-id' });
  });

  it('ignores responses served from cache', () => {
    const r = detect(
      new SessionBuilder().net('GET', `${APP}/x`, { headers: { 'x-git-sha': 'c' }, fromCache: true }),
    );
    expect(r).toEqual([]);
  });

  it('does not report a meta value and a header value as a change', () => {
    const r = detect(
      new SessionBuilder()
        .appBuild('app-version', '1.0')
        .net('GET', `${APP}/x`, { headers: { 'x-commit-sha': 'abc' } }),
    );
    expect(r[0]!.signal.source).toBe('header');
    expect(r[0]!.outcome).toBe('single');
    expect(r[0]!.values).toHaveLength(1);
  });

  it('does not count repeated equal values as changes', () => {
    const b = new SessionBuilder();
    for (let i = 0; i < 3; i++) b.net('GET', `${APP}/x`, { headers: { 'x-git-sha': 'A' } });
    const r = detect(b);
    expect(r[0]!.outcome).toBe('single');
    expect(r[0]!.values).toHaveLength(1);
  });

  it('reports A→B as changed', () => {
    const r = detect(
      new SessionBuilder()
        .net('GET', `${APP}/1`, { headers: { 'x-git-sha': 'A' } })
        .net('GET', `${APP}/2`, { headers: { 'x-git-sha': 'A' } })
        .net('GET', `${APP}/3`, { headers: { 'x-git-sha': 'B' } }),
    );
    expect(r[0]!.outcome).toBe('changed');
    expect(r[0]!.values.map((v) => v.value)).toEqual(['A', 'B']);
    expect(r[0]!.values[1]!.url).toBe(`${APP}/3`);
    expect(r[0]!.values[1]!.t).toBeGreaterThan(r[0]!.values[0]!.t);
  });

  it('reports A→B→C as changed with three values', () => {
    const b = new SessionBuilder();
    for (const v of ['A', 'B', 'C']) b.appBuild('version', v);
    const r = detect(b);
    expect(r[0]!.outcome).toBe('changed');
    expect(r[0]!.values.map((v) => v.value)).toEqual(['A', 'B', 'C']);
  });

  it('reports A/B/A as multiple', () => {
    const b = new SessionBuilder();
    for (const v of ['A', 'B', 'A']) b.net('GET', `${APP}/x`, { headers: { 'x-git-sha': v } });
    const r = detect(b);
    expect(r[0]!.outcome).toBe('multiple');
    expect(r[0]!.values.map((v) => v.value)).toEqual(['A', 'B']);
  });

  it('reports one result per origin', () => {
    const b = new SessionBuilder()
      .appBuild('version', '1', `${APP}/`)
      .nav('https://other.example.org/')
      .appBuild('version', '9', 'https://other.example.org/');
    const r = detect(b);
    expect(r.map((x) => [x.origin, x.values[0]!.value])).toEqual([
      [APP, '1'],
      ['https://other.example.org', '9'],
    ]);
  });

  it('does not mutate its input', () => {
    const { session, events } = new SessionBuilder()
      .net('GET', `${APP}/x`, { headers: { 'x-git-sha': 'A' } })
      .appBuild('version', ' 2 ')
      .build();
    const before = JSON.stringify({ session, events });
    detectAppBuild(session, events);
    expect(JSON.stringify({ session, events })).toBe(before);
  });
});

describe('sanitizeAppBuildEvent', () => {
  const on = makeDefaultSettings();
  const off = { ...makeDefaultSettings(), redactionEnabled: false };
  const tag = (name: string, value: string, url = `${APP}/`) =>
    ({ source: 'meta', name, value, url }) as const;

  it('rejects unknown names and invalid values', () => {
    expect(sanitizeAppBuildEvent(tag('viewport', '1'), on)).toBeUndefined();
    expect(sanitizeAppBuildEvent(tag('version', '  '), on)).toBeUndefined();
    expect(sanitizeAppBuildEvent(tag('version', REDACTED), off)).toBeUndefined();
  });

  it('trims and keeps a valid tag', () => {
    expect(sanitizeAppBuildEvent(tag('Version', ' 1.0 '), on)).toEqual(tag('version', '1.0'));
  });

  it('drops sensitive names when redaction is on only', () => {
    expect(sanitizeAppBuildEvent(tag('release', 'x'), { ...on, customRedaction: { ...on.customRedaction, bodyKeyPatterns: ['^release$'] } })).toBeUndefined();
    expect(sanitizeAppBuildEvent(tag('release', 'x'), { ...off, customRedaction: { ...off.customRedaction, bodyKeyPatterns: ['^release$'] } })).toEqual(tag('release', 'x'));
  });

  it('redacts URLs inside the value when redaction is on only', () => {
    const v = 'https://ci.example.com/run?token=abc123';
    // Redaction masks the token, and a value carrying the marker is then dropped.
    expect(sanitizeAppBuildEvent(tag('build', v), on)).toBeUndefined();
    expect(sanitizeAppBuildEvent(tag('build', v), off)!.value).toBe(v);
    const clean = 'https://ci.example.com/run?id=7';
    expect(sanitizeAppBuildEvent(tag('build', clean), on)!.value).toBe(clean);
  });
});

describe('sanitizeRawAppBuild', () => {
  const on = makeDefaultSettings();
  const off = { ...makeDefaultSettings(), redactionEnabled: false };
  const raw = (name: string, value: string): RawEvent => ({
    type: 'app-build',
    at: 1,
    tabId: 3,
    payload: { source: 'meta', name, value, url: `${APP}/` },
  });

  it('passes other event types through untouched', () => {
    const e: RawEvent = { type: 'note', at: 1, payload: { text: 'hi' } } as RawEvent;
    expect(sanitizeRawAppBuild(e, on)).toBe(e);
  });

  it('drops invalid names and values', () => {
    expect(sanitizeRawAppBuild(raw('viewport', '1'), on)).toBeUndefined();
    expect(sanitizeRawAppBuild(raw('version', '   '), on)).toBeUndefined();
    expect(sanitizeRawAppBuild(raw('version', 'x'.repeat(201)), off)).toBeUndefined();
  });

  it('keeps a valid tag and its tab', () => {
    expect(sanitizeRawAppBuild(raw('Version', ' 1.0 '), on)).toMatchObject({
      tabId: 3,
      payload: { name: 'version', value: '1.0' },
    });
  });

  it('redacts when on and not when off', () => {
    const v = 'https://ci.example.com/run?token=abc123';
    expect(sanitizeRawAppBuild(raw('build', v), on)).toBeUndefined();
    expect((sanitizeRawAppBuild(raw('build', v), off)!.payload as { value: string }).value).toBe(v);
  });
});

describe('app build limits', () => {
  const clock = (ms: number) => `t${ms}`;
  const result = (n: number, outcome: 'changed' | 'multiple', origin = APP, len = 0): AppBuildResult => ({
    origin,
    signal: { source: 'header', name: 'x-commit-sha' },
    values: Array.from({ length: n }, (_, i) => ({
      value: `v${i + 1}`.padEnd(len, 'x'),
      t: i,
      url: origin,
    })),
    outcome,
  });
  const limit = ISSUE_APP_BUILD_LIMIT;

  it('shows exactly 10 values in full', () => {
    for (const outcome of ['changed', 'multiple'] as const) {
      const [line] = appBuildLines([result(10, outcome)], { clock, limit });
      expect(line).not.toContain('more');
      expect(line).toContain('`v10`');
    }
  });

  it('shows first 5, a count and last 5 for 11 values', () => {
    for (const outcome of ['changed', 'multiple'] as const) {
      const [line] = appBuildLines([result(11, outcome)], { clock, limit });
      expect(line).toContain('`v5`');
      expect(line).toContain('… 1 more …');
      expect(line).not.toContain('`v6`');
      expect(line).toContain('`v7`');
      expect(line).toContain('`v11`');
    }
  });

  it('shows 5 origins and a closing line for 6', () => {
    const results = Array.from({ length: 7 }, (_, i) => result(2, 'changed', `https://o${i}.example.com`));
    const lines = appBuildLines(results.slice(0, 6), { clock, limit });
    expect(lines).toHaveLength(6);
    expect(lines[5]).toBe('1 more origin in the report');
    expect(lines[4]).toContain('o4.example.com');
    expect(appBuildLines(results, { clock, limit })[5]).toBe('2 more origins in the report');
  });

  it('keeps a huge issue line under 20,000 characters', () => {
    const results = Array.from({ length: 6 }, (_, i) =>
      result(1000, i % 2 ? 'changed' : 'multiple', `https://o${i}.example.com`, 200),
    );
    expect(appBuildIssueLine(results, clock)!.length).toBeLessThan(20000);
  });

  it('lists every value without a limit', () => {
    const [line] = appBuildLines([result(50, 'changed')], { clock });
    expect(line).not.toContain('more');
    expect(line).toContain('`v25`');
    expect(line).toContain('`v50`');
  });
});
