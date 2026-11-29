/**
 * Honest citation verification tests (TDD: written before citations.ts existed).
 *
 * The report clock is second-granularity (markdown.ts formatClock), so a legacy
 * `[mm:ss]` mark can name several events. These tests pin that the guard reports
 * ambiguity with exact event ids and a reason code, and NEVER picks a first
 * match or claims legacy `[mm:ss]` uniquely resolves.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildSampleSession } from '@/lib/fixtures/session-builder';
import type { SessionEvent, VoiceSegmentPayload } from '@/lib/session/types';
import { formatClock, renderReport } from './markdown';
import type { RenderInput } from './markdown';
import {
  CitationInputError,
  MAX_CITATIONS,
  MAX_REPORT_CHARS,
  extractClocks,
  parseClock,
  verifyCitations,
} from './citations';
import type { CitationEvent, CitationReason } from './citations';

const ev = (
  id: string,
  t: number,
  tStart?: number,
  type?: string,
): CitationEvent => ({
  id,
  t,
  ...(tStart === undefined ? {} : { tStart }),
  ...(type === undefined ? {} : { type }),
});

describe('parseClock — inverse of formatClock', () => {
  it('round-trips every clock shape formatClock can emit', () => {
    const ms = [0, 999, 1_000, 42_000, 59_000, 59_999, 60_000, 3_599_000, 3_600_000, 3_661_000, 7_685_000];
    for (const value of ms) {
      const clock = formatClock(value);
      expect(parseClock(clock), `clock ${clock}`).toBe(Math.floor(value / 1000) * 1000);
    }
  });

  it('rejects invalid / non-ASCII seconds and fields', () => {
    expect(parseClock('00:60')).toBe(null);
    expect(parseClock('01:99')).toBe(null);
    expect(parseClock('1:60:00')).toBe(null);
    expect(parseClock('1:00:60')).toBe(null);
    expect(parseClock('1:2')).toBe(null);
    expect(parseClock('-1:00')).toBe(null);
    expect(parseClock('٠٠:٠٧')).toBe(null);
  });
});

describe('verifyCitations — reason codes', () => {
  it('resolves a clock claimed by exactly one visible event', () => {
    const r = verifyCitations({
      report: '^ [00:08] click',
      visibleEvents: [ev('evt_14', 7_000), ev('evt_15', 7_500), ev('evt_16', 8_000)],
    });
    expect(r.citations).toEqual([
      { clock: '00:08', reason: 'resolved' as CitationReason, ids: ['evt_16'] },
    ]);
    expect(r.findings).toEqual([]);
  });

  it('returns ambiguous with the exact candidate ids and the SECOND_GRANULARITY_CLOCK code', () => {
    const r = verifyCitations({
      report: '^ [00:07] click',
      visibleEvents: [ev('evt_b', 7_000), ev('evt_a', 7_500), ev('evt_c', 7_999)],
    });
    expect(r.citations).toEqual([
      { clock: '00:07', reason: 'ambiguous' as CitationReason, ids: ['evt_a', 'evt_b', 'evt_c'] },
    ]);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]!.code).toBe('SECOND_GRANULARITY_CLOCK');
    expect(r.findings[0]!.numerator).toBe(1);
    expect(r.findings[0]!.denominator).toBe(1);
    expect(r.findings[0]!.message).toContain('legacy [mm:ss] citations do not uniquely resolve');
  });

  it('reports a clock with no event at all as missing', () => {
    const r = verifyCitations({
      report: '^ [00:42] citation',
      visibleEvents: [ev('evt_7', 7_000)],
    });
    expect(r.citations).toEqual([
      { clock: '00:42', reason: 'missing' as CitationReason, ids: [] },
    ]);
    expect(r.findings).toEqual([]);
  });

  it('reports a clock whose event exists only in the full set as trimmed-away', () => {
    const r = verifyCitations({
      report: '^ [00:42] citation',
      visibleEvents: [ev('evt_7', 7_000)],
      allEvents: [ev('evt_7', 7_000), ev('evt_42', 42_000)],
    });
    expect(r.citations).toEqual([
      { clock: '00:42', reason: 'trimmed-away' as CitationReason, ids: ['evt_42'] },
    ]);
  });

  it('verdict uses full-stream candidates even when only one is visible', () => {
    // A trimmed second event sharing the clock must not manufacture certainty.
    const r = verifyCitations({
      report: '[00:07] click',
      visibleEvents: [ev('evt_a', 7_000)],
      allEvents: [ev('evt_a', 7_000), ev('evt_b', 7_500)],
    });
    expect(r.citations).toEqual([
      { clock: '00:07', reason: 'ambiguous' as CitationReason, ids: ['evt_a', 'evt_b'] },
    ]);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]!.numerator).toBe(1);
    expect(r.findings[0]!.denominator).toBe(1);
  });

  it('voice clocks follow renderReport: singleton uses t, a run of two uses tStart', () => {
    const fixture = buildSampleSession();
    const voice = (id: string, t: number, tStart: number, tEnd: number): SessionEvent => ({
      id,
      sessionId: fixture.session.id,
      t,
      tabId: 1,
      type: 'voice-segment',
      importance: 0,
      payload: { tStart, tEnd, transcript: 'narration' },
    });
    const render = (events: SessionEvent[]): string =>
      renderReport({
        session: fixture.session,
        events,
        assets: [],
        level: 'L0',
        assetPath: () => undefined,
      });

    const singleReport = render([voice('evt_single', 9_000, 6_000, 11_000)]);
    expect(singleReport).toContain('[00:09]');
    const single = verifyCitations({
      report: singleReport,
      visibleEvents: [ev('evt_single', 9_000, 6_000, 'voice-segment')],
    });
    expect(single.citations).toEqual([
      { clock: '00:09', reason: 'resolved' as CitationReason, ids: ['evt_single'] },
    ]);

    const groupReport = render([
      voice('evt_first', 9_000, 6_000, 11_000),
      voice('evt_second', 10_000, 11_000, 16_000),
    ]);
    expect(groupReport).toContain('[00:06]');
    expect(groupReport).not.toContain('[00:09]');
    const group = verifyCitations({
      report: groupReport,
      visibleEvents: [
        ev('evt_first', 9_000, 6_000, 'voice-segment'),
        ev('evt_second', 10_000, 11_000, 'voice-segment'),
      ],
    });
    expect(group.citations).toEqual([
      { clock: '00:06', reason: 'resolved' as CitationReason, ids: ['evt_first'] },
    ]);
  });

  it('B1 grouped voice anchors only the first member, not later ones', () => {
    const fixture = buildSampleSession();
    const voice = (id: string, t: number, tStart: number, tEnd: number): SessionEvent => ({
      id,
      sessionId: fixture.session.id,
      t,
      tabId: 1,
      type: 'voice-segment',
      importance: 0,
      payload: { tStart, tEnd, transcript: 'narration' },
    });
    const click: SessionEvent = {
      id: 'evt_click',
      sessionId: fixture.session.id,
      t: 11_000,
      tabId: 1,
      type: 'click',
      importance: 0,
      payload: {
        descriptor: { tag: 'button', text: 'Go', selector: 'button#go' },
        modifiers: [],
      },
    };
    const report = renderReport({
      session: fixture.session,
      events: [
        voice('evt_v1', 6_000, 6_000, 11_000),
        voice('evt_v2', 10_000, 11_000, 16_000),
        click,
      ],
      assets: [],
      level: 'L0',
      assetPath: () => undefined,
    });
    expect(report).toContain('[00:06]');
    expect(report).toContain('[00:11] CLICK');
    const r = verifyCitations({
      report,
      visibleEvents: [
        ev('evt_v1', 6_000, 6_000, 'voice-segment'),
        ev('evt_v2', 10_000, 11_000, 'voice-segment'),
        ev('evt_click', 11_000),
      ],
    });
    expect(r.citations).toEqual([
      { clock: '00:06', reason: 'resolved' as CitationReason, ids: ['evt_v1'] },
      { clock: '00:11', reason: 'resolved' as CitationReason, ids: ['evt_click'] },
    ]);
    expect(r.findings).toEqual([]);
  });

  it('B1 video segments are never grouped: both share the click clock', () => {
    const fixture = buildSampleSession();
    const video = (id: string, t: number, tStart: number): SessionEvent => ({
      id,
      sessionId: fixture.session.id,
      t,
      tabId: 1,
      type: 'video-segment',
      importance: 0,
      payload: { tStart, tEnd: tStart + 5_000 },
    });
    const click: SessionEvent = {
      id: 'evt_click',
      sessionId: fixture.session.id,
      t: 10_000,
      tabId: 1,
      type: 'click',
      importance: 0,
      payload: {
        descriptor: { tag: 'button', text: 'Go', selector: 'button#go' },
        modifiers: [],
      },
    };
    const report = renderReport({
      session: fixture.session,
      events: [video('evt_vid1', 9_000, 9_000), video('evt_vid2', 10_000, 10_000), click],
      assets: [],
      level: 'L0',
      assetPath: () => undefined,
    });
    expect(report).toContain('[00:09] 🎬 VIDEO');
    expect(report).toContain('[00:10] 🎬 VIDEO');
    expect(report).toContain('[00:10] CLICK');
    const r = verifyCitations({
      report,
      visibleEvents: [
        ev('evt_vid1', 9_000, 9_000, 'video-segment'),
        ev('evt_vid2', 10_000, 10_000, 'video-segment'),
        ev('evt_click', 10_000),
      ],
    });
    expect(r.citations).toEqual([
      { clock: '00:09', reason: 'resolved' as CitationReason, ids: ['evt_vid1'] },
      { clock: '00:10', reason: 'ambiguous' as CitationReason, ids: ['evt_click', 'evt_vid2'] },
    ]);
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]!.code).toBe('SECOND_GRANULARITY_CLOCK');
    expect(r.findings[0]!.numerator).toBe(1);
    expect(r.findings[0]!.denominator).toBe(2);
  });
});

describe('verifyCitations — real fixture measurement', () => {
  it('measures the documented 12/13 ambiguity on buildSampleSession without fabricating it', () => {
    const fixture = buildSampleSession();
    const input: RenderInput = {
      session: fixture.session,
      events: fixture.events,
      assets: fixture.assets,
      level: 'L0',
      assetPath: () => undefined,
    };
    const report = renderReport(input);

    // Independent expectation derived from fixture timestamps / STEP_MS=500:
    // two events land in the same whole second for all but the first stamp.
    const bins = new Map<string, string[]>();
    for (const e of fixture.events) {
      const key = formatClock(e.t);
      bins.set(key, [...(bins.get(key) ?? []), e.id]);
    }
    const expectedDenominator = bins.size;
    const expectedNumerator = [...bins.values()].filter((ids) => ids.length > 1).length;
    expect(expectedDenominator).toBe(13);
    expect(expectedNumerator).toBe(12);

    const clocks = extractClocks(report);
    expect(clocks).toHaveLength(expectedDenominator);

    const r = verifyCitations({
      report,
      visibleEvents: fixture.events.map((e) => ev(e.id, e.t)),
    });
    expect(r.citations.filter((c) => c.reason === 'ambiguous')).toHaveLength(12);
    const finding = r.findings.find((f) => f.code === 'SECOND_GRANULARITY_CLOCK');
    expect(finding).toBeDefined();
    expect(finding!.numerator).toBe(expectedNumerator);
    expect(finding!.denominator).toBe(expectedDenominator);
    expect(finding!.ambiguityRate).toBeGreaterThan(0.2);
  });
});

describe('verifyCitations — purity and boundaries', () => {
  it('is pure: no input mutation, deterministic results, fresh output arrays', () => {
    const visible = [ev('evt_a', 7_000), ev('evt_b', 7_500)];
    const input = { report: '[00:07] x [00:07] y', visibleEvents: visible };
    const before = JSON.stringify(input);
    const a = verifyCitations(input);
    const b = verifyCitations(input);
    expect(a).toEqual(b);
    expect(JSON.stringify(input)).toBe(before);
    a.citations[0]!.ids.push('tamper');
    expect(b.citations[0]!.ids).not.toContain('tamper');
    expect(extractClocks(input.report)).toEqual(extractClocks(input.report));
  });

  it('does not treat report text as a path', () => {
    const r = verifyCitations({
      report: '[00:07] ../../etc/passwd',
      visibleEvents: [ev('evt_ok', 7_000)],
    });
    expect(r.citations).toHaveLength(1);
    expect(r.citations[0]!.clock).toBe('00:07');
    expect(JSON.stringify(r)).not.toContain('../../etc/passwd');
  });

  it('rejects oversized input with a named error', () => {
    try {
      verifyCitations({ report: 'x'.repeat(MAX_REPORT_CHARS + 1), visibleEvents: [] });
      expect.unreachable('oversized report should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(CitationInputError);
      expect((e as Error).name).toBe('CitationInputError');
    }
  });

  it('bounds the number of matched citations with a named error', () => {
    const many = Array.from({ length: MAX_CITATIONS + 1 }, (_, i) => `[${formatClock(i * 1000)}]`).join(' ');
    try {
      extractClocks(many);
      expect.unreachable('too many citations should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(CitationInputError);
      expect((e as Error).name).toBe('CitationInputError');
    }
  });

  it('survives ReDoS-shaped input without matching junk', () => {
    expect(extractClocks('['.repeat(20_000))).toEqual([]);
    expect(extractClocks('[' + '1'.repeat(50_000) + ':12]')).toEqual([]);
    expect(extractClocks('[00:99] [1' + '2'.repeat(5_000) + ':03]')).toEqual([]);
  });

  it('validates event ids against ^[A-Za-z0-9_-]{1,64}$', () => {
    for (const bad of ['../evil', 'a b', 'x'.repeat(65), 'a/b', '']) {
      try {
        verifyCitations({ report: '[00:07]', visibleEvents: [ev(bad, 7_000)] });
        expect.unreachable(`id ${bad} should have been rejected`);
      } catch (e) {
        expect(e).toBeInstanceOf(CitationInputError);
      }
    }
  });
});

describe('independent security review regressions (F1/F2/F3)', () => {
  it('F1a rejects clock spellings formatClock never emits', () => {
    expect(extractClocks('[60:00]')).toEqual([]);
    expect(extractClocks('[01:00:00]')).toEqual([]);
    expect(extractClocks('[00:07]')).toEqual(['00:07']);
    expect(extractClocks('[1:00:00]')).toEqual(['1:00:00']);
  });

  it('F1b injected non-citing clocks cannot dilute the 12/13 finding', () => {
    const fixture = buildSampleSession();
    const report = renderReport({
      session: fixture.session,
      events: fixture.events,
      assets: fixture.assets,
      level: 'L0',
      assetPath: () => undefined,
    });
    const injected = Array.from({ length: 60 }, (_, i) => `[${formatClock(i * 1000)}]`).join(' ');
    const r = verifyCitations({
      report: `${report}\n${injected}`,
      visibleEvents: fixture.events.map((e) => ev(e.id, e.t)),
    });
    expect(r.citations.filter((c) => c.reason === 'missing')).toHaveLength(47);
    const finding = r.findings.find((f) => f.code === 'SECOND_GRANULARITY_CLOCK');
    expect(finding).toBeDefined();
    expect(finding!.numerator).toBe(12);
    expect(finding!.denominator).toBe(13);
    expect(finding!.ambiguityRate).toBe(12 / 13);
  });

  it('F2 counts total matches, not just distinct clocks', () => {
    const repeated = '[00:07] '.repeat(MAX_CITATIONS + 1);
    expect(repeated.length).toBeLessThan(MAX_REPORT_CHARS);
    try {
      extractClocks(repeated);
      expect.unreachable('repeated matches should have exceeded the cap');
    } catch (e) {
      expect(e).toBeInstanceOf(CitationInputError);
      expect((e as Error).name).toBe('CitationInputError');
    }
    expect(extractClocks('[00:07] '.repeat(MAX_CITATIONS))).toEqual(['00:07']);
  });

  it('F3 verifies 10k same-clock events without quadratic copying', () => {
    const events = Array.from({ length: 10_000 }, (_, i) => ev(`evt_${i}`, 7_000));
    const t0 = performance.now();
    const r = verifyCitations({ report: '[00:07]', visibleEvents: events });
    const elapsed = performance.now() - t0;
    expect(r.citations).toHaveLength(1);
    expect(r.citations[0]!.reason).toBe('ambiguous' as CitationReason);
    expect(r.citations[0]!.ids).toHaveLength(10_000);
    expect(r.citations[0]!.ids[0]).toBe('evt_0');
    expect(r.citations[0]!.ids[9_999]).toBe('evt_9999');
    expect(elapsed).toBeLessThan(400);
  });

  it('H3 CLI reports the 12/13 finding on a rendered fixture and exits 1', () => {
    const fixture = buildSampleSession();
    const report = renderReport({
      session: fixture.session,
      events: fixture.events,
      assets: fixture.assets,
      level: 'L0',
      assetPath: () => undefined,
    });
    const dir = mkdtempSync(join(tmpdir(), 'g9-citations-'));
    try {
      const reportPath = join(dir, 'report.md');
      const sessionPath = join(dir, 'session.json');
      writeFileSync(reportPath, report);
      writeFileSync(
        sessionPath,
        JSON.stringify({ session: fixture.session, events: fixture.events }),
      );
      const cli = fileURLToPath(
        new URL('../../scripts/check-citations.mjs', import.meta.url),
      );
      const run = spawnSync(process.execPath, [cli, reportPath, sessionPath], {
        encoding: 'utf8',
      });
      expect(run.status).toBe(1);
      expect(run.stdout).toContain('SECOND_GRANULARITY_CLOCK: 12/13 (92.3%)');
      expect(run.stdout).toContain('00:07  ambiguous');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('B2 CLI exits 2 with empty stdout for rejected input', () => {
    const cases = [
      { name: 'negative t', report: '[00:07]', events: [{ id: 'evt_bad', t: -1 }] },
      { name: 'bad id', report: '[00:07]', events: [{ id: '../evil', t: 7_000 }] },
      {
        name: 'oversized report',
        report: 'x'.repeat(MAX_REPORT_CHARS + 1),
        events: [{ id: 'evt_ok', t: 7_000 }],
      },
      {
        name: 'too many markers',
        report: '[00:07] '.repeat(MAX_CITATIONS + 1),
        events: [{ id: 'evt_ok', t: 7_000 }],
      },
    ];
    const cli = fileURLToPath(
      new URL('../../scripts/check-citations.mjs', import.meta.url),
    );
    const dir = mkdtempSync(join(tmpdir(), 'g9-citations-bad-'));
    try {
      for (const [i, c] of cases.entries()) {
        const reportPath = join(dir, `report-${i}.md`);
        const sessionPath = join(dir, `session-${i}.json`);
        writeFileSync(reportPath, c.report);
        writeFileSync(sessionPath, JSON.stringify({ events: c.events }));
        const run = spawnSync(process.execPath, [cli, reportPath, sessionPath], {
          encoding: 'utf8',
        });
        expect(run.status, c.name).toBe(2);
        expect(run.stdout, c.name).toBe('');
        expect(run.stderr, c.name).toContain('citation input rejected: CitationInputError');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

/**
 * Render/CLI parity: the verifier must index exactly the clocked lines that
 * renderReport emits. Each test derives the report from renderReport itself.
 */
describe('render/CLI parity regressions (F1-F5)', () => {
  const fixture = buildSampleSession();
  const render = (events: SessionEvent[]): string =>
    renderReport({
      session: fixture.session,
      events,
      assets: [],
      level: 'L0',
      assetPath: () => undefined,
    });
  const voice = (
    id: string,
    t: number,
    payload: {
      tStart?: number;
      tEnd: number;
      transcript: string | null;
      dictation?: boolean;
    },
  ): SessionEvent => ({
    id,
    sessionId: fixture.session.id,
    t,
    tabId: 1,
    type: 'voice-segment',
    importance: 0,
    payload: payload as VoiceSegmentPayload,
  });
  const click = (id: string, t: number): SessionEvent => ({
    id,
    sessionId: fixture.session.id,
    t,
    tabId: 1,
    type: 'click',
    importance: 0,
    payload: {
      descriptor: { tag: 'button', text: 'Go', selector: 'button#go' },
      modifiers: [],
    },
  });
  // Map a SessionEvent to the CitationEvent shape the CLI forwards, including
  // the dictation flag that renderReport uses to drop dictated speech.
  const asCitation = (e: SessionEvent): CitationEvent => {
    const out: CitationEvent = { id: e.id, t: e.t };
    if (e.type !== undefined) out.type = e.type;
    const p = e.payload as { tStart?: number; dictation?: boolean };
    if (typeof p?.tStart === 'number') out.tStart = p.tStart;
    if (p?.dictation === true) out.dictation = true;
    return out;
  };
  const runCli = (report: string, events: SessionEvent[]) => {
    const cli = fileURLToPath(
      new URL('../../scripts/check-citations.mjs', import.meta.url),
    );
    const dir = mkdtempSync(join(tmpdir(), 'g9-citations-parity-'));
    try {
      const reportPath = join(dir, 'report.md');
      const sessionPath = join(dir, 'session.json');
      writeFileSync(reportPath, report);
      writeFileSync(sessionPath, JSON.stringify({ session: fixture.session, events }));
      return spawnSync(process.execPath, [cli, reportPath, sessionPath], {
        encoding: 'utf8',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('F1 dictated speech is invisible: a lone click at 00:08 resolves cleanly and the CLI exits 0', () => {
    const clickEvent = click('evt_click', 8_000);
    const dictated = voice('evt_dict', 8_000, {
      tStart: 8_000,
      tEnd: 12_000,
      transcript: ' dictated comment ',
      dictation: true,
    });
    const events = [clickEvent, dictated];
    const report = render(events);
    expect(report).toContain('[00:08] CLICK');
    expect(report).not.toContain('🎙️'); // renderReport drops dictated voice
    expect(extractClocks(report)).toEqual(['00:08']);

    const r = verifyCitations({ report, visibleEvents: events.map(asCitation) });
    expect(r.citations).toEqual([
      { clock: '00:08', reason: 'resolved' as CitationReason, ids: ['evt_click'] },
    ]);
    expect(r.findings).toEqual([]);

    const run = runCli(report, events);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('00:08  resolved    evt_click');
    expect(run.stdout).toContain('No SECOND_GRANULARITY_CLOCK finding.');
  }, 30_000);

  it('F2 reversed stored order still anchors the voice run at the sorted first member', () => {
    const v1 = voice('evt_v1', 6_000, { tStart: 6_000, tEnd: 11_000, transcript: 'first' });
    const v2 = voice('evt_v2', 10_000, { tStart: 11_000, tEnd: 16_000, transcript: 'second' });
    const events = [v2, v1]; // deliberately reversed stored order
    const report = render(events);
    expect(report).toContain('[00:06]');
    expect(report).not.toContain('[00:11]');

    const r = verifyCitations({ report, visibleEvents: events.map(asCitation) });
    expect(r.citations).toEqual([
      { clock: '00:06', reason: 'resolved' as CitationReason, ids: ['evt_v1'] },
    ]);
    expect(r.findings).toEqual([]);
  });

  it('F3 a later voice member without tStart is still hidden, so it cannot create a false ambiguity', () => {
    const v1 = voice('evt_v1', 6_000, { tStart: 6_000, tEnd: 11_000, transcript: 'first' });
    const v2 = voice('evt_v2', 8_000, { tEnd: 13_000, transcript: 'continued' }); // no tStart
    // Same rendered second (00:08) as v2 but a distinct t, so stable sort keeps
    // the voice run contiguous while the click still collides on clock.
    const clickEvent = click('evt_click', 8_500);
    const events = [v1, v2, clickEvent];
    const report = render(events);
    expect(report).toContain('[00:06]');
    expect(report).toContain('[00:08] CLICK');

    const r = verifyCitations({ report, visibleEvents: events.map(asCitation) });
    expect(r.citations).toEqual([
      { clock: '00:06', reason: 'resolved' as CitationReason, ids: ['evt_v1'] },
      { clock: '00:08', reason: 'resolved' as CitationReason, ids: ['evt_click'] },
    ]);
    expect(r.findings).toEqual([]);
  });

  it('F4 CLI rejects a null/non-object event with exit 2 and empty stdout', () => {
    const cli = fileURLToPath(
      new URL('../../scripts/check-citations.mjs', import.meta.url),
    );
    const dir = mkdtempSync(join(tmpdir(), 'g9-citations-entry-'));
    const badEntries: Array<[string, unknown]> = [
      ['null', null],
      ['number', 42],
      ['string', 'oops'],
      ['array', []], // arrays are objects but not valid event entries
    ];
    try {
      for (const [i, [name, bad]] of badEntries.entries()) {
        const reportPath = join(dir, `report-${i}.md`);
        const sessionPath = join(dir, `session-${i}.json`);
        writeFileSync(reportPath, '[00:07]');
        writeFileSync(
          sessionPath,
          JSON.stringify({ events: [bad, { id: 'evt_ok', t: 7_000 }] }),
        );
        const run = spawnSync(process.execPath, [cli, reportPath, sessionPath], {
          encoding: 'utf8',
        });
        expect(run.status, name).toBe(2);
        expect(run.stdout, name).toBe('');
        expect(run.stderr, name).toContain(
          'citation input rejected: CitationInputError',
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('F5 equal-t voice runs keep stored order: stable sort matches renderReport', () => {
    // All three events share t=6000. renderReport sorts by t only and relies on
    // stable order, so evt_b (tStart 7000, stored first) leads the run at [00:07].
    const vb = voice('evt_b', 6_000, { tStart: 7_000, tEnd: 12_000, transcript: 'b' });
    const va = voice('evt_a', 6_000, { tStart: 6_000, tEnd: 11_000, transcript: 'a' });
    const clickEvent = click('evt_click', 6_000);
    const events = [vb, va, clickEvent];
    const report = render(events);
    expect(report).toContain('[00:07]');
    expect(report).toContain('[00:06] CLICK');
    expect(extractClocks(report)).toEqual(['00:07', '00:06']);

    const r = verifyCitations({ report, visibleEvents: events.map(asCitation) });
    expect(r.citations).toEqual([
      { clock: '00:07', reason: 'resolved' as CitationReason, ids: ['evt_b'] },
      { clock: '00:06', reason: 'resolved' as CitationReason, ids: ['evt_click'] },
    ]);
    expect(r.findings).toEqual([]);

    const run = runCli(report, events);
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('00:07  resolved    evt_b');
    expect(run.stdout).toContain('00:06  resolved    evt_click');
    expect(run.stdout).toContain('No SECOND_GRANULARITY_CLOCK finding.');
  }, 30_000);
});

describe('threshold boundary pin', () => {
  it('1/5 ambiguity (exactly 0.2) fires no finding; the comparison is strict', () => {
    const report = '[00:01] [00:02] [00:03] [00:04] [00:05]';
    const base = [
      ev('evt_a', 1_000),
      ev('evt_b', 1_500), // collides with evt_a at 00:01
      ev('evt_c', 2_000),
      ev('evt_d', 3_000),
      ev('evt_e', 4_000),
      ev('evt_f', 5_000),
    ];
    const atBoundary = verifyCitations({ report, visibleEvents: base });
    expect(atBoundary.ambiguityRate).toBe(0.2);
    expect(atBoundary.citations.filter((c) => c.reason === 'ambiguous')).toHaveLength(1);
    expect(atBoundary.findings).toEqual([]);

    // Prove the threshold is live, not a disabled finding: 2/5 must fire.
    const above = verifyCitations({
      report,
      visibleEvents: [...base, ev('evt_g', 2_700)], // second colliding clock
    });
    expect(above.ambiguityRate).toBe(2 / 5);
    expect(above.findings).toHaveLength(1);
    expect(above.findings[0]!.code).toBe('SECOND_GRANULARITY_CLOCK');
  });
});
