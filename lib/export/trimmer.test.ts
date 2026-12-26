/**
 * Tests for the verbosity trimmer: monotonic size reduction across levels,
 * survival of protected events at every level, and collapse of repeated
 * requests. Built on the synthetic `SessionBuilder` fixture.
 */

import { describe, expect, it } from 'vitest';
import { SessionBuilder } from '@/lib/fixtures/session-builder';
import { isProtected } from '@/lib/session/events';
import type {
  AssetMeta,
  ElementDescriptor,
  EventPayloadMap,
  SessionEvent,
  VerbosityLevel,
} from '@/lib/session/types';
import { renderReport } from './markdown';
import {
  applyLevel,
  coalesceScrolls,
  collapseRepeatedRequests,
  interactionsToTextOnly,
  type TrimContext,
} from './trimmer';

/** Rendered-size proxy: serialized length of the event stream. */
const sizeOf = (events: SessionEvent[]): number =>
  JSON.stringify(events).length;

/** A moderate (<4KB) but valid JSON body so shape-summary can parse it. */
function jsonBody(n: number): string {
  return JSON.stringify({
    items: Array.from({ length: n }, (_, i) => ({
      id: i,
      name: `item-${i}`,
      value: i * 7,
    })),
  });
}

function buildFixture(): {
  events: SessionEvent[];
  ctx: TrimContext;
} {
  const b = new SessionBuilder();

  b.nav('https://app.example.com/dashboard', 'Dashboard');
  b.screenshot('nav');

  // Rich interaction descriptors (stripped at L3).
  b.click('Open orders');
  b.input('search', 'widgets');

  // A settled text selection and its deselection: the selection survives
  // through L2, the cleared marker is dropped at L1+, both are gone at L3.
  b.textSelect('the quarterly revenue figure');
  b.textSelect('', { cleared: true });

  // Static assets + analytics noise → dropped at L1.
  b.net('GET', 'https://cdn.example.com/logo.png', {
    status: 200,
    mime: 'image/png',
  });
  b.net('GET', 'https://cdn.example.com/app.css', {
    status: 200,
    mime: 'text/css',
  });
  b.net('GET', 'https://www.google-analytics.com/collect?v=1', {
    status: 200,
  });

  // A mutating request with a JSON body → truncate/shape/drop across levels.
  b.net('POST', 'https://api.example.com/api/orders', {
    status: 201,
    reqBody: jsonBody(60),
    resBody: jsonBody(60),
    mime: 'application/json',
  });

  // Repeated GETs on the same templated path → collapsed at L2.
  for (const id of [1, 2, 3, 4]) {
    b.net('GET', `https://api.example.com/api/users/${id}`, {
      status: 200,
      resBody: '{"ok":true}',
      mime: 'application/json',
    });
  }

  // Consecutive duplicate console logs → deduped at L1.
  b.consoleLog('log', 'render tick');
  b.consoleLog('log', 'render tick');
  b.consoleLog('log', 'render tick');

  // A run of scrolls → coalesced at L1.
  b.scroll();
  b.scroll();
  b.scroll();
  b.scroll();

  // Plain interaction screenshots → dropped at L1.
  b.screenshot('interaction');
  b.screenshot('interaction');
  // Kept through L2 by annotation/error triggers, dropped at L3 (manifest-only).
  b.screenshot('annotation');
  b.screenshot('error');

  // A video take: the event line survives every level, the file only L0/L1.
  b.video(6000, 12000);

  // Protected signals — must survive every level verbatim.
  b.marker('Checkpoint');
  b.note('remember this step');
  b.error('Boom: something failed');
  b.annotation([{ tool: 'rect' }]);
  b.voice('spoken walkthrough', 1000, 4000);
  b.file('import.csv', 2048);

  const { session, events, assets } = b.build();
  const assetsById = new Map<string, AssetMeta>(
    assets.map((a) => {
      const { blob: _blob, ...meta } = a;
      return [a.id, meta];
    }),
  );
  return { events, ctx: { assetsById, settings: session.settings } };
}

describe('trimmer', () => {
  it('reduces rendered size at each higher verbosity level', () => {
    const { events, ctx } = buildFixture();
    const levels: VerbosityLevel[] = ['L0', 'L1', 'L2', 'L3'];
    const sizes = levels.map((lvl) => sizeOf(applyLevel(events, lvl, ctx)));
    const [s0, s1, s2, s3] = sizes as [number, number, number, number];

    expect(s1).toBeLessThan(s0);
    expect(s2).toBeLessThan(s1);
    expect(s3).toBeLessThan(s2);
  });

  it('never mutates the input events', () => {
    const { events, ctx } = buildFixture();
    const snapshot = JSON.stringify(events);
    for (const lvl of ['L1', 'L2', 'L3'] as VerbosityLevel[]) {
      applyLevel(events, lvl, ctx);
    }
    expect(JSON.stringify(events)).toBe(snapshot);
  });

  it('keeps every protected event at all levels', () => {
    const { events, ctx } = buildFixture();
    const protectedIds = events.filter(isProtected).map((e) => e.id);
    // Sanity: fixture actually contains protected events.
    expect(protectedIds.length).toBeGreaterThanOrEqual(6);

    for (const lvl of ['L0', 'L1', 'L2', 'L3'] as VerbosityLevel[]) {
      const out = applyLevel(events, lvl, ctx);
      const ids = new Set(out.map((e) => e.id));
      for (const pid of protectedIds) {
        expect(ids.has(pid)).toBe(true);
      }
    }
  });

  it('keeps selections through L2, drops cleared at L1+, drops all at L3', () => {
    const { events, ctx } = buildFixture();
    const selections = (evts: SessionEvent[]) =>
      evts.filter((e) => e.type === 'text-select');

    // Sanity: fixture holds one selection + one cleared marker.
    const all = selections(events);
    expect(all.length).toBe(2);
    expect(all.filter((e) => e.type === 'text-select' && e.payload.cleared).length).toBe(1);

    const l0 = selections(applyLevel(events, 'L0', ctx));
    expect(l0.length).toBe(2);

    for (const lvl of ['L1', 'L2'] as VerbosityLevel[]) {
      const out = selections(applyLevel(events, lvl, ctx));
      expect(out.length).toBe(1);
      const only = out[0];
      expect(only && only.type === 'text-select' && only.payload.cleared).toBe(false);
      expect(
        only && only.type === 'text-select' ? only.payload.text : undefined,
      ).toBe('the quarterly revenue figure');
    }

    expect(selections(applyLevel(events, 'L3', ctx)).length).toBe(0);
  });

  it('text-select events are not protected', () => {
    const { events } = buildFixture();
    for (const e of events) {
      if (e.type === 'text-select') expect(isProtected(e)).toBe(false);
    }
  });

  it('keeps video segments at every level but drops the file at L2+', () => {
    const { events, ctx } = buildFixture();
    const vids = (evts: SessionEvent[]) =>
      evts.filter(
        (e): e is Extract<SessionEvent, { type: 'video-segment' }> =>
          e.type === 'video-segment',
      );
    expect(vids(events).length).toBe(1);

    for (const lvl of ['L0', 'L1'] as VerbosityLevel[]) {
      const out = vids(applyLevel(events, lvl, ctx));
      expect(out.length).toBe(1);
      expect(out[0]?.payload.assetId).toBeTruthy();
    }
    for (const lvl of ['L2', 'L3'] as VerbosityLevel[]) {
      const out = vids(applyLevel(events, lvl, ctx));
      expect(out.length).toBe(1);
      expect(out[0]?.payload.assetId).toBeUndefined();
      // The span survives so the report line still reads correctly.
      expect(out[0]?.payload.tStart).toBe(6000);
      expect(out[0]?.payload.tEnd).toBe(12000);
    }
  });

  it('reduces a JSON body over the L1 cap to a shape summary at L2', () => {
    const body = JSON.stringify({
      items: Array.from({ length: 250 }, (_, id) => ({
        id,
        name: `item-${id}`,
      })),
      total: 250,
    });
    expect(new TextEncoder().encode(body).length).toBeGreaterThan(4 * 1024);

    const b = new SessionBuilder();
    b.net('POST', 'https://api.example.com/api/orders', {
      status: 201,
      reqBody: body,
      resBody: body,
      mime: 'application/json',
    });
    const { session, events, assets } = b.build();
    const ctx: TrimContext = {
      assetsById: new Map(
        assets.map((a) => {
          const { blob: _blob, ...meta } = a;
          return [a.id, meta];
        }),
      ),
      settings: session.settings,
    };
    const payloadAt = (level: VerbosityLevel) => {
      const out = applyLevel(events, level, ctx);
      const net = out.find((e) => e.type === 'net-request');
      if (!net || net.type !== 'net-request')
        throw new Error(`no net-request at ${level}`);
      return net.payload;
    };

    const l1 = payloadAt('L1');
    expect(l1.bodyShape).toBeUndefined();
    expect(l1.responseBody?.truncated).toBe(true);
    expect(new TextEncoder().encode(l1.responseBody?.text ?? '').length).toBeLessThanOrEqual(
      4 * 1024,
    );

    const l2 = payloadAt('L2');
    expect(l2.bodyShape).toEqual({
      request: expect.stringContaining('Array(250)'),
      response: expect.stringContaining('Array(250)'),
    });
    expect(l2.requestBody?.text).toBe('«body reduced to shape summary»');
    expect(l2.responseBody?.text).toBe('«body reduced to shape summary»');
    expect(l2.responseBody?.truncated).toBe(true);
  });

  it('collapses repeated requests into a single marker event', () => {
    const { events, ctx } = buildFixture();

    const isUsersReq = (e: SessionEvent): boolean =>
      e.type === 'net-request' && e.payload.url.includes('/api/users/');

    const before = events.filter(isUsersReq).length;
    expect(before).toBe(4);

    const out = collapseRepeatedRequests()(events, ctx);
    const after = out.filter(isUsersReq).length;
    expect(after).toBeLessThan(before);

    const collapsedMarkers = out.filter(
      (e) => e.type === 'net-request' && e.payload.collapsed !== undefined,
    );
    expect(collapsedMarkers.length).toBe(1);
    const marker = collapsedMarkers[0];
    if (marker && marker.type === 'net-request' && marker.payload.collapsed) {
      expect(marker.payload.collapsed.count).toBeGreaterThan(0);
      expect(Array.isArray(marker.payload.collapsed.statuses)).toBe(true);
    }
  });
});

/** One event with a chosen payload, for shapes `SessionBuilder` cannot make. */
function event<T extends SessionEvent['type']>(
  type: T,
  payload: EventPayloadMap[T],
  t = 1000,
  tabId = 1,
): SessionEvent {
  return {
    id: `evt_${type}_${t}`,
    sessionId: 'sess_fixture',
    t,
    tabId,
    type,
    importance: 1,
    payload,
  } as SessionEvent;
}

/** Trim `events` to `level` and render the report a user would export. */
function reportAt(events: SessionEvent[], level: VerbosityLevel): string {
  const { session } = new SessionBuilder().build();
  const ctx: TrimContext = { assetsById: new Map(), settings: session.settings };
  return renderReport({
    session,
    events: applyLevel(events, level, ctx),
    assets: [],
    level,
    assetPath: () => undefined,
  });
}

describe('coalesceScrolls', () => {
  const { ctx } = buildFixture();
  const scroll = (
    t: number,
    fromY: number,
    toY: number,
    container?: string,
    tabId?: number,
  ): SessionEvent =>
    event(
      'scroll',
      {
        from: { x: 0, y: fromY },
        to: { x: 0, y: toY },
        ...(container !== undefined ? { container } : {}),
      },
      t,
      tabId,
    );

  it('reports a page scroll and a panel scroll separately at L1', () => {
    const md = reportAt(
      [scroll(1000, 0, 900, 'window'), scroll(2000, 0, 40, '#chat')],
      'L1',
    );
    expect(md).toContain('SCROLL (0,0) → (0,900) [window');
    expect(md).toContain('SCROLL (0,0) → (0,40) [#chat');
  });

  it('merges a run in one container from its first to its last position', () => {
    const events = [
      scroll(1000, 0, 100, '#chat'),
      scroll(2000, 100, 250, '#chat'),
      scroll(3000, 250, 400, '#chat'),
    ];
    const snapshot = structuredClone(events);

    const out = coalesceScrolls()(events, ctx);

    expect(out.map((e) => e.payload)).toEqual([
      { from: { x: 0, y: 0 }, to: { x: 0, y: 400 }, container: '#chat' },
    ]);
    expect(events).toEqual(snapshot);
  });

  it('treats a missing container as the window', () => {
    const out = coalesceScrolls()(
      [scroll(1000, 0, 100), scroll(2000, 100, 200, 'window')],
      ctx,
    );
    expect(out).toHaveLength(1);
  });

  it('keeps scrolls in different tabs apart', () => {
    const out = coalesceScrolls()(
      [scroll(1000, 0, 100, 'window', 1), scroll(2000, 0, 200, 'window', 2)],
      ctx,
    );
    expect(out).toHaveLength(2);
  });
});

describe('interactionsToTextOnly', () => {
  const { ctx } = buildFixture();
  const click = (descriptor: ElementDescriptor): SessionEvent =>
    event('click', { descriptor, modifiers: [] });

  it('still names controls that have no text at L3', () => {
    const md = reportAt(
      [
        click({ tag: 'button', ariaLabel: 'Delete account', selector: '#del' }),
        event(
          'input',
          {
            descriptor: { tag: 'input', ariaLabel: 'Select row', selector: '#row' },
            value: 'on',
            redacted: false,
            inputType: 'checkbox',
            checked: true,
          },
          2000,
        ),
        click({ tag: 'button', name: 'save', selector: '#save' }),
      ],
      'L3',
    );
    expect(md).toContain('CLICK "Delete account" (button');
    expect(md).toContain('CHECK "Select row" (input');
    expect(md).toContain('CLICK "save" (button');
  });

  it('shows the text, not the aria-label, when a control has both', () => {
    const md = reportAt(
      [click({ tag: 'button', text: 'Delete', ariaLabel: 'Delete account' })],
      'L3',
    );
    expect(md).toContain('CLICK "Delete" (button');
    expect(md).not.toContain('Delete account');
  });

  it('anchors narration to the field name, as L2 does, not its contents', () => {
    const events = [
      event('input', {
        descriptor: { tag: 'input', ariaLabel: 'City', text: 'Pune' },
        value: 'Pune',
        redacted: false,
      }),
      event('voice-segment', { transcript: 'my home town', tStart: 1000, tEnd: 2000 }),
    ];
    expect(reportAt(events, 'L2')).toContain('typing in "City"');
    expect(reportAt(events, 'L3')).toContain('typing in "City"');
  });

  it('drops every non-name field without mutating the input', () => {
    const events = [
      click({
        tag: 'button',
        id: 'del',
        role: 'button',
        ariaLabel: 'Delete account',
        selector: '#del',
        rect: { x: 1, y: 2, w: 3, h: 4 },
      }),
    ];
    const snapshot = structuredClone(events);

    const out = interactionsToTextOnly()(events, ctx);

    expect(out[0]?.payload).toEqual({
      descriptor: { tag: 'button', ariaLabel: 'Delete account' },
      modifiers: [],
    });
    expect(events).toEqual(snapshot);
  });
});
