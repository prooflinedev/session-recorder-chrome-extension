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
        const [only, ...rest] = named(out, name);
        expect(only?.collapsed).toBeUndefined();
        expect(rest).toEqual([]);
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
    const l1 = named(applyLevel(events, 'L1', ctx), 'ApplyCoupon')[0];
    expect(l1?.responseBody?.text).toContain('Coupon expired');

    const l3 = named(applyLevel(events, 'L3', ctx), 'ApplyCoupon')[0];
    expect(l3?.graphql?.errors).toBe(1);
    // Minimal drops bodies except errors; this one keeps its shape summary.
    expect(l3?.bodyShape?.response).toContain('errors');
    expect(l3?.bodyShape?.response).toContain('Coupon expired');
    const ok = named(applyLevel(events, 'L3', ctx), 'GetUser')[0];
    expect(ok?.bodyShape).toBeUndefined();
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

  it('keeps operations apart on unmarked events, as the Full report view does', () => {
    const { events, ctx } = checkout();
    const out = requests(collapseRepeatedRequests()(events, ctx));
    expect(out.filter((p) => p.collapsed)).toHaveLength(1);
    expect(out[2]?.collapsed).toBeUndefined();
    expect(out[2]?.responseBody?.text).toContain('Coupon expired');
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
