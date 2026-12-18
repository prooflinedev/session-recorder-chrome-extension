/**
 * End-to-end export pipeline check: fixture session -> trimmer -> markdown ->
 * bundle -> zip. Exercises every export module together with realistic data.
 */
import { describe, it, expect } from 'vitest';
import { unzipSync } from 'fflate';

import { SessionBuilder } from '@/lib/fixtures/session-builder';
import { ConsoleCapturer } from '@/lib/capture/console';
import { PROTECTED_TYPES, scoreEvent } from '@/lib/session/events';
import { makeDefaultSettings } from '@/lib/session/settings';
import { summaryEvidence } from '@/lib/sharing/summary';
import { buildBundle, estimateForLevels } from './bundle';
import { zipFiles } from './zip';
import { refsInLine, resolveEventRef } from './event-ref';
import { formatClock, renderReport } from './markdown';
import { newId } from '@/lib/util/ids';
import type { RawEvent, SessionEvent, VerbosityLevel } from '@/lib/session/types';

function richSession() {
  const b = new SessionBuilder({ name: 'Checkout bug repro' })
    .nav('https://app.example.com/dashboard', 'Dashboard')
    .click('Open cart')
    .screenshot('interaction')
    .net('GET', 'https://api.example.com/cart', { status: 200, resBody: JSON.stringify({ items: [{ id: 1, name: 'Widget', price: 9.99 }, { id: 2, name: 'Gadget', price: 19.99 }], total: 29.98 }), mime: 'application/json' })
    .input('coupon', 'SAVE10')
    .marker('Bug happens here')
    .note('The total does not update after applying the coupon')
    .voice('So I click apply and you can see the total stays the same, that is the bug', 4000, 9000)
    .net('POST', 'https://api.example.com/cart/coupon', { status: 500, reqBody: JSON.stringify({ code: 'SAVE10' }), resBody: JSON.stringify({ error: 'internal error', trace: 'NullPointer at CouponService.apply' }), mime: 'application/json' })
    .consoleLog('error', 'Failed to apply coupon: 500')
    .error('Uncaught TypeError: cannot read property total of undefined')
    .annotation();
  // repeated polling to exercise request collapsing
  for (let i = 0; i < 8; i += 1) {
    b.net('GET', `https://api.example.com/cart/status?poll=${i}`, { status: 200, resBody: JSON.stringify({ ready: false }), mime: 'application/json' });
  }
  // static assets that should be dropped at higher levels
  b.net('GET', 'https://cdn.example.com/logo.png', { status: 200, mime: 'image/png' });
  b.net('GET', 'https://cdn.example.com/app.css', { status: 200, mime: 'text/css' });
  b.scroll().click('Checkout').screenshot('interaction').file('invoice.pdf', 24000);
  return b.build();
}

describe('export pipeline (integration)', () => {
  it('redacts browser diagnostic URLs before they reach storage, exports or summaries', async () => {
    const settings = makeDefaultSettings();
    settings.customRedaction.urlParamPatterns = ['ticket'];
    const fixture = new SessionBuilder({ settings }).build();
    const events: SessionEvent[] = [];
    const capture = new ConsoleCapturer((raw: RawEvent) => {
      events.push({
        ...raw,
        id: `evt_${events.length}`,
        sessionId: fixture.session.id,
        t: events.length * 100,
        importance: scoreEvent(raw),
        protected: PROTECTED_TYPES.has(raw.type),
      } as SessionEvent);
    }, () => settings);
    const url = 'https://api.example.test/data?token=secret-token&ticket=private-ticket&page=2';
    const stackTrace = {
      callFrames: [{ functionName: 'load', url, lineNumber: 5, columnNumber: 9 }],
    };
    capture.handle(1, 'Log.entryAdded', {
      entry: { level: 'error', text: `Access to fetch at '${url}' blocked by CORS policy`, stackTrace },
    });
    capture.handle(1, 'Log.entryAdded', {
      entry: { level: 'warning', text: 'Failed to load resource', url, lineNumber: 7, args: [{ value: url }] },
    });
    capture.handle(1, 'Runtime.consoleAPICalled', {
      type: 'warning', args: [{ value: { requestUrl: url } }], stackTrace,
    });
    capture.handle(1, 'Runtime.exceptionThrown', {
      exceptionDetails: { exception: { description: `Error: Request failed at ${url}` }, stackTrace },
    });
    capture.handle(1, 'Runtime.exceptionThrown', {
      exceptionDetails: { exception: { description: `Error: Request failed\n    at load (${url})` } },
    });
    capture.reset();

    const expectRedacted = (text: string) => {
      expect(text).not.toContain('secret-token');
      expect(text).not.toContain('private-ticket');
      expect(text).toContain('token=«redacted»&ticket=«redacted»&page=2');
    };
    expect(events).toHaveLength(5);
    // The callback is the background's storage boundary, before any exporter.
    expectRedacted(JSON.stringify(events));
    expect(JSON.stringify(events)).toContain('blocked by CORS policy');
    expect(events[0]!.payload).toMatchObject({
      stack: '    at load (https://api.example.test/data?token=«redacted»&ticket=«redacted»&page=2:5:9)',
    });
    expectRedacted(summaryEvidence(fixture.session, events, []));
    for (const level of ['L0', 'L1', 'L2', 'L3'] as VerbosityLevel[]) {
      const files = await buildBundle({ ...fixture, events, level });
      for (const file of ['report.md', 'session.json']) {
        expectRedacted(files.find((entry) => entry.path === file)!.text!);
      }
    }
  });

  it('produces a readable, shrinking report across all levels and a valid zip', async () => {
    const { session, events, assets } = richSession();
    const levels: VerbosityLevel[] = ['L0', 'L1', 'L2', 'L3'];

    const reportSizes: Record<string, number> = {};
    for (const level of levels) {
      const files = await buildBundle({ session, events, assets, level });
      const report = files.find((f) => f.path === 'report.md');
      const sessionJson = files.find((f) => f.path === 'session.json');
      expect(report?.text, `report.md exists at ${level}`).toBeTruthy();
      expect(sessionJson?.text, `session.json exists at ${level}`).toBeTruthy();

      const md = report!.text!;
      reportSizes[level] = md.length;

      // Protected signals must survive at EVERY level.
      expect(md, `${level} keeps marker`).toContain('Bug happens here');
      expect(md, `${level} keeps note`).toContain('does not update');
      expect(md, `${level} keeps transcript`).toContain('that is the bug');
      expect(md, `${level} keeps the error`).toContain('TypeError');
      // session.json must be valid JSON.
      JSON.parse(sessionJson!.text!);

      // Zip round-trips and contains report.md under the root dir.
      const bytes = await zipFiles(files, `session-${level}`);
      const unzipped = unzipSync(bytes);
      const keys = Object.keys(unzipped);
      expect(keys.some((k) => k === `session-${level}/report.md`), `${level} zip has report.md`).toBe(true);
    }

    // Verbosity should reduce size monotonically (L0 >= L1 >= L2 >= L3).
    expect(reportSizes.L0).toBeGreaterThan(reportSizes.L1!);
    expect(reportSizes.L1).toBeGreaterThan(reportSizes.L2!);
    // Minimal must be strictly more aggressive than Compact.
    expect(reportSizes.L2).toBeGreaterThan(reportSizes.L3!);

    // Token estimates should be present and decreasing.
    const meta = assets.map(({ blob, ...m }) => m);
    const estimates = estimateForLevels(events, meta, session);
    expect(estimates.length).toBe(4);
    expect(estimates[0]!.tokens).toBeGreaterThanOrEqual(estimates[3]!.tokens);
  });
});

describe('export pipeline OpenAPI compilation (captureApiSpec)', () => {
  function apiSpecSession() {
    const settings = { ...makeDefaultSettings(), captureApiSpec: true };
    const b = new SessionBuilder({ name: 'API walkthrough', settings })
      .nav('https://app.example.com/dashboard', 'Dashboard')
      .net('POST', 'https://api.example.com/api/users', {
        status: 200,
        reqBody: '{"name":"Ada"}',
        resBody: '{"id":1,"name":"Ada"}',
      })
      .net('GET', 'https://api.example.com/api/users/1', {
        status: 200,
        resBody: '{"id":1,"name":"Ada"}',
      })
      .net('GET', 'https://cdn.example.com/logo.png', { status: 200, mime: 'image/png' });
    return b.build();
  }

  it('adds a valid openapi.json at every level and mentions it in report.md', async () => {
    const { session, events, assets } = apiSpecSession();
    for (const level of ['L0', 'L3'] as VerbosityLevel[]) {
      const files = await buildBundle({ session, events, assets, level });
      const openapi = files.find((f) => f.path === 'openapi.json');
      expect(openapi?.text, `openapi.json exists at ${level}`).toBeTruthy();
      const spec = JSON.parse(openapi!.text!) as Record<string, any>;
      expect(spec.openapi).toBe('3.1.0');
      // Compiled from UNTRIMMED events: bodies stripped at L3 must not starve it.
      expect(spec.paths['/api/users'].post.responses['200']).toBeTruthy();
      expect(spec.paths['/api/users/{userId}'].get).toBeTruthy();
      expect(spec.paths['/logo.png']).toBeUndefined();

      const report = files.find((f) => f.path === 'report.md');
      expect(report!.text).toContain('openapi.json');
    }
  });

  it('resolves full stored bodies from net-body assets when inline text is truncated', async () => {
    const { session, events, assets } = apiSpecSession();
    const full = '{"id":1,"name":"Ada","email":"ada@example.com"}';
    assets.push({
      id: 'asset_full',
      sessionId: session.id,
      kind: 'net-body',
      mime: 'application/json',
      size: full.length,
      blob: new Blob([full], { type: 'application/json' }),
    });
    const net = events.find(
      (e) => e.type === 'net-request' && e.payload.method === 'GET' && e.payload.url.includes('/api/users/1'),
    ) as Extract<(typeof events)[number], { type: 'net-request' }>;
    net.payload.responseBody = {
      present: true,
      mime: 'application/json',
      text: '{"id":1,"na',
      truncated: true,
      originalSize: full.length,
      assetId: 'asset_full',
    };

    const files = await buildBundle({ session, events, assets, level: 'L0' });
    const spec = JSON.parse(files.find((f) => f.path === 'openapi.json')!.text!) as Record<string, any>;
    const schema = spec.paths['/api/users/{userId}'].get.responses['200'].content['application/json'].schema;
    expect(Object.keys(schema.properties).sort()).toEqual(['email', 'id', 'name']);
  });

  it('omits openapi.json when the setting is off or there is no API traffic', async () => {
    // Flag off: same traffic, no spec, no report mention.
    const off = richSession();
    expect(off.session.settings.captureApiSpec).toBe(false);
    const offFiles = await buildBundle({ ...off, level: 'L0' });
    expect(offFiles.find((f) => f.path === 'openapi.json')).toBeUndefined();
    expect(offFiles.find((f) => f.path === 'report.md')!.text).not.toContain('openapi.json');

    // Flag on but no API requests: no spec either.
    const settings = { ...makeDefaultSettings(), captureApiSpec: true };
    const quiet = new SessionBuilder({ name: 'No API', settings })
      .nav('https://app.example.com/', 'Home')
      .click('About')
      .build();
    const quietFiles = await buildBundle({ ...quiet, level: 'L0' });
    expect(quietFiles.find((f) => f.path === 'openapi.json')).toBeUndefined();
  });
});

describe('report.md event refs (stable citation anchors)', () => {
  // Real-looking ids (`evt_<nanoid>`), as recorded by the extension.
  function recordedSession() {
    const s = richSession();
    return { ...s, events: s.events.map((e) => ({ ...e, id: newId('evt') })) };
  }

  async function exportAt(input: ReturnType<typeof recordedSession>, level: VerbosityLevel) {
    const files = await buildBundle({ ...input, level });
    const md = files.find((f) => f.path === 'report.md')!.text!;
    const exported = (JSON.parse(files.find((f) => f.path === 'session.json')!.text!) as {
      events: SessionEvent[];
    }).events;
    const cited = md.split('\n').flatMap((line) => refsInLine(line).map((ref) => ({ ref, line })));
    return { md, exported, cited };
  }

  it('every ref in a trimmed export resolves to exactly the event on its line', async () => {
    const input = recordedSession();
    const recordingIds = input.events.map((e) => e.id);

    for (const level of ['L0', 'L1', 'L2', 'L3'] as VerbosityLevel[]) {
      const { exported, cited } = await exportAt(input, level);
      const exportedIds = exported.map((e) => e.id);
      const byId = new Map(exported.map((e) => [e.id, e]));
      expect(cited.length, `${level} has refs`).toBeGreaterThan(0);

      const seen = new Set<string>();
      for (const { ref, line } of cited) {
        const hit = resolveEventRef(ref, exportedIds, recordingIds);
        expect(hit.status, `${level} ^${ref}`).toBe('resolved');
        expect(hit.candidates).toHaveLength(1);
        const id = hit.candidates[0]!;
        // No event is cited from two places.
        expect(seen.has(id), `${level} ^${ref} cited once`).toBe(false);
        seen.add(id);
        // The ref sits on the line that renders that event.
        const e = byId.get(id)!;
        const t = e.type === 'voice-segment' ? (e.payload.tStart ?? e.t) : e.t;
        expect(line, `${level} ^${ref} line`).toContain(`[${formatClock(t)}]`);
      }
      // Every exported event with a timeline line carries a ref.
      const silent = exported.filter((e) => !seen.has(e.id)).map((e) => e.type);
      expect(silent.every((type) => type === 'annotation-start'), `${level}: ${silent}`).toBe(true);
    }
  });

  it('keeps an event\'s ref across levels and reports trimmed-out citations', async () => {
    const input = recordedSession();
    const recordingIds = input.events.map((e) => e.id);
    const full = await exportAt(input, 'L0');
    const minimal = await exportAt(input, 'L3');
    const minimalIds = minimal.exported.map((e) => e.id);

    const refOf = (x: typeof full) =>
      new Map(x.cited.map(({ ref }) => [resolveEventRef(ref, x.exported.map((e) => e.id)).candidates[0]!, ref]));
    const fullRefs = refOf(full);
    for (const [id, ref] of refOf(minimal)) expect(fullRefs.get(id)).toBe(ref);

    // A citation copied from the L0 report, for an event that L3 dropped.
    const dropped = full.cited.find(({ ref }) =>
      !minimalIds.includes(resolveEventRef(ref, full.exported.map((e) => e.id)).candidates[0]!),
    );
    expect(dropped, 'L3 trims something L0 keeps').toBeTruthy();
    expect(resolveEventRef(dropped!.ref, minimalIds, recordingIds).status).toBe('trimmed-away');
    // The export alone cannot tell a trimmed event from an invented one.
    expect(resolveEventRef(dropped!.ref, minimalIds).status).toBe('missing');
  });

  it('makes refs unique across the recording, not just the export', async () => {
    const input = recordedSession();
    // A kept event and a dropped event whose ids share a long prefix.
    const kept = input.events.find((e) => e.type === 'error')!;
    const dropped = input.events.find(
      (e) => e.type === 'net-request' && e.payload.url.endsWith('/logo.png'),
    )!;
    kept.id = 'evt_Collide00Akeptxxxxxx';
    dropped.id = 'evt_Collide00Bdroppedxxx';

    const { exported, cited } = await exportAt(input, 'L3');
    expect(exported.some((e) => e.id === dropped.id), 'L3 drops the static asset').toBe(false);
    // Unique within this export, "Collid" would do; the ref is longer because
    // the recording also holds the dropped id.
    const ref = cited.map((c) => c.ref).find((r) => kept.id.includes(r));
    expect(ref).toBe('Collide00A');
    expect(resolveEventRef('Collid', exported.map((e) => e.id), input.events.map((e) => e.id)))
      .toMatchObject({ status: 'ambiguous', candidates: [kept.id, dropped.id] });
  });

  it('turns second-granularity collisions into unique citations', async () => {
    const { md, exported, cited } = await exportAt(recordedSession(), 'L0');
    // The human clock is still there and still collides (events are 500 ms apart)...
    const byClock = new Map<string, number>();
    for (const e of exported) {
      const clock = formatClock(e.t);
      byClock.set(clock, (byClock.get(clock) ?? 0) + 1);
    }
    expect([...byClock.values()].some((n) => n > 1)).toBe(true);
    expect(md).toMatch(/\[\d\d:\d\d\]/);
    // ...but no ref is shared or ambiguous.
    const ids = exported.map((e) => e.id);
    expect(new Set(cited.map((c) => c.ref)).size).toBe(cited.length);
    for (const { ref } of cited) expect(resolveEventRef(ref, ids).status).toBe('resolved');
  });

  it('leaves report.md without refs when rendered outside the bundle', () => {
    const { session, events } = recordedSession();
    const md = renderReport({ session, events, assets: [], level: 'L0', assetPath: () => undefined });
    expect(md.split('\n').flatMap(refsInLine)).toEqual([]);
  });
});
