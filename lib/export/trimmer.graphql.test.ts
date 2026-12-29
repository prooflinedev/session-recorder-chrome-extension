/**
 * GraphQL apps send every operation through one endpoint, and a failed
 * operation usually answers HTTP 200 with an `errors` array. Compact and
 * Minimal exports must keep operations apart and keep the failing one.
 */
import { describe, expect, it } from 'vitest';
import { SessionBuilder } from '@/lib/fixtures/session-builder';
import { summaryEvidence } from '@/lib/sharing/summary';
import type {
  AssetMeta,
  NetRequestPayload,
  SessionEvent,
  VerbosityLevel,
} from '@/lib/session/types';
import { renderReport } from './markdown';
import { buildAnchorMap } from './anchor';
import {
  applyLevel,
  collapseRepeatedRequests,
  dropStaticAssets,
  markGraphQL,
  type TrimContext,
} from './trimmer';

const GRAPHQL = 'https://shop.example.com/graphql';

function operation(b: SessionBuilder, name: string, response: unknown): void {
  b.net('POST', GRAPHQL, {
    status: 200,
    reqBody: JSON.stringify({
      operationName: name,
      query: `query ${name} { result { id } }`,
      variables: {},
    }),
    resBody: JSON.stringify(response),
  });
}

/** An operation whose response capture cut before any `errors` could be seen. */
function cutOperation(b: SessionBuilder, name: string): void {
  operation(b, name, null);
  const last = b.build().events.findLast((e) => e.type === 'net-request');
  if (last?.type !== 'net-request') throw new Error('no request was added');
  last.payload.responseBody = {
    present: true,
    truncated: true,
    mime: 'application/json',
    text: '{"data":{"result":{"items":[{"id":1',
  };
}

const CUT_NOTE = 'response cut at capture, GraphQL errors may be missing';

const couponExpired = {
  data: { applyCoupon: null },
  errors: [{ message: 'Coupon expired', path: ['applyCoupon'] }],
};

function build(fill: (b: SessionBuilder) => void) {
  const b = new SessionBuilder();
  b.nav('https://shop.example.com/cart', 'Cart');
  fill(b);
  const { session, events, assets } = b.build();
  const assetsById = new Map<string, AssetMeta>(
    assets.map(({ blob: _blob, ...meta }) => [meta.id, meta]),
  );
  const ctx: TrimContext = { assetsById, settings: session.settings };
  return { session, events, assets: [...assetsById.values()], ctx };
}

/** The checkout page: four operations, one of them failing, then a repeat. */
function checkout() {
  return build((b) => {
    operation(b, 'GetCart', { data: { result: { id: 1 } } });
    operation(b, 'GetUser', { data: { result: { id: 2 } } });
    operation(b, 'ApplyCoupon', couponExpired);
    operation(b, 'GetRecommendations', { data: { result: { id: 3 } } });
    operation(b, 'GetCart', { data: { result: { id: 1 } } });
  });
}

const requests = (events: SessionEvent[]): NetRequestPayload[] =>
  events.flatMap((e) => (e.type === 'net-request' ? [e.payload] : []));

const named = (events: SessionEvent[], name: string) =>
  requests(events).filter((p) => p.graphql?.operations.includes(name));

/** The one request for `name`; fails when it is missing or repeated. */
function single(events: SessionEvent[], name: string): NetRequestPayload {
  const matches = named(events, name);
  expect(matches, name).toHaveLength(1);
  return matches[0] as NetRequestPayload;
}

describe('GraphQL requests in trimmed exports', () => {
  it('records operations and errors before bodies are reduced', () => {
    const { events, ctx } = checkout();
    const marked = requests(markGraphQL()(events, ctx));
    expect(marked.map((p) => p.graphql)).toEqual([
      { operations: ['GetCart'], errors: 0 },
      { operations: ['GetUser'], errors: 0 },
      { operations: ['ApplyCoupon'], errors: 1 },
      { operations: ['GetRecommendations'], errors: 0 },
      { operations: ['GetCart'], errors: 0 },
    ]);
    // The input stays untouched.
    expect(requests(events).every((p) => p.graphql === undefined)).toBe(true);
  });

  for (const level of ['L2', 'L3'] as VerbosityLevel[]) {
    it(`keeps each operation apart at ${level} and collapses only real repeats`, () => {
      const { events, ctx } = checkout();
      const out = applyLevel(events, level, ctx);
      for (const name of ['GetUser', 'ApplyCoupon', 'GetRecommendations']) {
        expect(single(out, name).collapsed).toBeUndefined();
      }
      const carts = named(out, 'GetCart');
      expect(carts).toHaveLength(2);
      expect(carts[1]?.collapsed).toEqual({
        count: 1,
        statuses: [200],
        note: '1 more POST /graphql (GetCart) request(s) collapsed',
      });
    });
  }

  it('keeps the failing operation and its errors through Minimal', () => {
    const { events, ctx } = checkout();
    const l1 = single(applyLevel(events, 'L1', ctx), 'ApplyCoupon');
    expect(l1.responseBody?.text).toContain('Coupon expired');

    const l3 = single(applyLevel(events, 'L3', ctx), 'ApplyCoupon');
    expect(l3.graphql?.errors).toBe(1);
    // Minimal drops bodies except errors; this one keeps its shape summary.
    expect(l3.bodyShape?.response).toContain('errors');
    expect(l3.bodyShape?.response).toContain('Coupon expired');
    expect(single(applyLevel(events, 'L3', ctx), 'GetUser').bodyShape).toBeUndefined();
  });

  it('reads errors before the 4 KB body cap cuts them off', () => {
    // A large `data` comes first, so the errors start past the 4 KB cap.
    const items = Array.from({ length: 200 }, (_, id) => ({ id, name: `item-${id}` }));
    const { events, ctx } = build((b) => {
      operation(b, 'GetCatalog', { data: { items }, errors: [{ message: 'partial' }] });
      operation(b, 'GetCatalog', { data: { items } });
    });
    const text = requests(events)[0]?.responseBody?.text ?? '';
    expect(text.indexOf('"errors"')).toBeGreaterThan(4 * 1024);

    for (const level of ['L1', 'L2', 'L3'] as VerbosityLevel[]) {
      const out = named(applyLevel(events, level, ctx), 'GetCatalog');
      expect(out, level).toHaveLength(2);
      expect(out.map((p) => p.graphql?.errors), level).toEqual([1, 0]);
      expect(out[0]?.collapsed, level).toBeUndefined();
    }
  });

  it('keeps an earlier record when bodies were reduced since', () => {
    const { events, ctx } = build((b) => operation(b, 'ApplyCoupon', couponExpired));
    const marked = markGraphQL()(events, ctx);
    // A later transform reduced the response, so reading it again finds no errors.
    const reduced = marked.map((e) =>
      e.type === 'net-request'
        ? {
            ...e,
            payload: {
              ...e.payload,
              responseBody: { present: true, text: '{"data":{"applyCoupon":null}}' },
            },
          }
        : e,
    );
    const again = markGraphQL()(reduced, ctx);
    expect(again[1]).toBe(reduced[1]);
    expect(single(again, 'ApplyCoupon').graphql).toEqual({
      operations: ['ApplyCoupon'],
      errors: 1,
    });
  });

  it('copies only the requests it marks and leaves its input unchanged', () => {
    const { events, ctx } = build((b) => {
      operation(b, 'GetCart', { data: {} });
      b.net('GET', 'https://shop.example.com/api/me', { resBody: '{}' });
    });
    const snapshot = JSON.stringify(events);
    const out = markGraphQL()(events, ctx);
    expect(JSON.stringify(events)).toBe(snapshot);
    const marked = (e: SessionEvent | undefined) =>
      e?.type === 'net-request' && e.payload.graphql !== undefined;
    expect(out.filter(marked)).toHaveLength(1);
    out.forEach((e, i) => {
      const before = events[i];
      expect(e === before).toBe(!marked(e));
      // A marked request shares its bodies, the bulk of a GraphQL app's traffic.
      if (marked(e) && e.type === 'net-request' && before?.type === 'net-request') {
        expect(e.payload.requestBody).toBe(before.payload.requestBody);
        expect(e.payload.responseBody).toBe(before.payload.responseBody);
      }
    });
  });

  it('never collapses repeated failing operations', () => {
    const { events, ctx } = build((b) => {
      operation(b, 'ApplyCoupon', couponExpired);
      operation(b, 'ApplyCoupon', couponExpired);
    });
    const out = named(applyLevel(events, 'L2', ctx), 'ApplyCoupon');
    expect(out).toHaveLength(2);
    expect(out.every((p) => p.collapsed === undefined)).toBe(true);
  });

  it('keeps operations apart in the Full report view, which marks before collapsing', () => {
    const { events, ctx } = checkout();
    // The pipeline `trimForLevel` in entrypoints/report/main.ts runs for Full.
    const view = (evts: SessionEvent[]) =>
      requests(collapseRepeatedRequests()(dropStaticAssets()(evts, ctx), ctx));
    const out = view(markGraphQL()(events, ctx));
    expect(out.filter((p) => p.collapsed)).toHaveLength(1);
    expect(out[2]?.collapsed).toBeUndefined();
    expect(out[2]?.responseBody?.text).toContain('Coupon expired');
    // Collapsing reads only the record, so unmarked operations are one endpoint.
    expect(view(events).filter((p) => p.collapsed)).toHaveLength(1);
    expect(view(events)).toHaveLength(2);
  });

  it('does not collapse the same path on different origins', () => {
    const { events, ctx } = build((b) => {
      b.net('GET', 'https://payments.example.com/v1/status', { resBody: '{}' });
      b.net('GET', 'https://shop.example.com/v1/status', { resBody: '{}' });
      b.net('GET', 'https://shop.example.com/v1/status', { resBody: '{}' });
    });
    const out = requests(applyLevel(events, 'L2', ctx));
    expect(out.map((p) => [new URL(p.url).host, p.collapsed?.count])).toEqual([
      ['payments.example.com', undefined],
      ['shop.example.com', undefined],
      ['shop.example.com', 1],
    ]);
  });
});

describe('GraphQL requests in reports', () => {
  it('names the operation and its errors in report.md', () => {
    const { session, events, assets, ctx } = checkout();
    for (const level of ['L0', 'L2'] as VerbosityLevel[]) {
      const md = renderReport({
        session,
        events: applyLevel(events, level, ctx),
        assets,
        level,
        assetPath: () => undefined,
      });
      expect(md).toMatch(/🌐 200 POST \/graphql \(ApplyCoupon\) ⚠ 1 GraphQL error$/m);
      expect(md).toMatch(/🌐 200 POST \/graphql \(GetUser\)$/m);
      // The network index at the end names them too.
      expect(md).toMatch(
        /^- \[\d\d:\d\d\] 200 POST https:\/\/shop\.example\.com\/graphql \(ApplyCoupon\) ⚠ 1 GraphQL error$/m,
      );
    }
  });

  it('says when a response was cut before its errors could be ruled out', () => {
    const { session, events, assets, ctx } = build((b) => {
      cutOperation(b, 'GetCatalog');
      operation(b, 'GetUser', { data: { result: { id: 2 } } });
    });
    for (const level of ['L0', 'L1', 'L2', 'L3'] as VerbosityLevel[]) {
      const md = renderReport({
        session,
        events: applyLevel(events, level, ctx),
        assets,
        level,
        assetPath: () => undefined,
      });
      const lines = md.split('\n').filter((l) => l.includes('/graphql (GetCatalog)'));
      // The timeline and the network index both say it, and neither calls it an error.
      expect(lines, level).toHaveLength(2);
      for (const line of lines) expect(line).toMatch(new RegExp(`\\(GetCatalog\\) — ${CUT_NOTE}$`));
      expect(md).toMatch(/🌐 200 POST \/graphql \(GetUser\)$/m);
    }
  });

  it('keeps the cut note on a collapsed marker when any request behind it was cut', () => {
    const { session, events, assets, ctx } = build((b) => {
      operation(b, 'GetCatalog', { data: { result: { id: 1 } } });
      operation(b, 'GetCatalog', { data: { result: { id: 1 } } });
      cutOperation(b, 'GetCatalog');
    });
    const out = named(applyLevel(events, 'L2', ctx), 'GetCatalog');
    expect(out.map((p) => [p.collapsed?.count, p.graphql?.errorsCut])).toEqual([
      [undefined, undefined],
      [2, true],
    ]);
    const md = renderReport({
      session,
      events: applyLevel(events, 'L2', ctx),
      assets,
      level: 'L2',
      assetPath: () => undefined,
    });
    expect(md).toContain(`🌐 200 POST /graphql (GetCatalog) — ${CUT_NOTE}\n> (×2 similar…)`);
  });

  it('gives the AI summary the failing operation as a diagnostic', () => {
    const { session, events, assets } = checkout();
    const evidence = summaryEvidence(session, events, assets);
    expect(evidence).toContain(
      'POST https://shop.example.com/graphql (GraphQL ApplyCoupon): 200 with 1 GraphQL error',
    );
    expect(evidence).not.toContain('(GraphQL GetUser)');
  });

  it('anchors narration to a GraphQL error', () => {
    // Navigation (t=500) and the request (t=1000) rank alike; the nearer one wins.
    const { events } = build((b) => {
      operation(b, 'ApplyCoupon', couponExpired);
      b.voice('the coupon does not apply', 1000, 1400);
    });
    const voice = events.find((e) => e.type === 'voice-segment');
    expect(buildAnchorMap(events).get(voice?.id ?? '')).toBe(
      'as GraphQL ApplyCoupon returned 1 GraphQL error',
    );
  });
});
