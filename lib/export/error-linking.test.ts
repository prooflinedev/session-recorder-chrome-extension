import { describe, expect, it } from 'vitest';
import { SessionBuilder } from '@/lib/fixtures/session-builder';
import { applyLevel, dedupErrors } from './trimmer';
import type { TrimContext } from './trimmer';
import { renderReport } from './markdown';
import { summaryEvidence } from '@/lib/sharing/summary';
import { makeDefaultSettings } from '@/lib/session/settings';
import type { NetBody, NetRequestPayload, SessionEvent } from '@/lib/session/types';

function makeBody(text: string, mime = 'application/json'): NetBody {
  return {
    present: true,
    text,
    mime,
    originalSize: text.length,
    truncated: false,
  };
}

function makeErrorEvent(
  id: string,
  t: number,
  sessionId: string,
  message: string,
  origin: 'exception' | 'console' | 'network' | 'log' = 'network',
  linkedRequestId?: string,
): Extract<SessionEvent, { type: 'error' }> {
  return {
    id,
    sessionId,
    t,
    tabId: 1,
    type: 'error',
    importance: 70,
    payload: {
      message,
      origin,
      ...(linkedRequestId !== undefined ? { linkedRequestId } : {}),
    },
  };
}

function makeContext(): TrimContext {
  return {
    settings: makeDefaultSettings(),
    assetsById: new Map(),
  };
}

function makeNetEvent(
  id: string,
  t: number,
  sessionId: string,
  method: string,
  url: string,
  overrides: Partial<NetRequestPayload> = {},
): Extract<SessionEvent, { type: 'net-request' }> {
  return {
    id,
    sessionId,
    t,
    tabId: 1,
    type: 'net-request',
    importance: 2,
    payload: {
      requestId: id,
      method,
      url,
      requestHeaders: [],
      responseHeaders: [],
      ...overrides,
    },
  };
}

describe('error-request linking across trimmer, markdown, and summary', () => {
  it('preserves full request and response bodies for failing and error-linked requests at L1-L3', () => {
    const bigReq = JSON.stringify({ query: 'mutation Checkout { submit }', pad: 'a'.repeat(5000) });
    const bigRes = JSON.stringify({ error: 'Card declined', detail: 'b'.repeat(5000) });
    const okBigBody = JSON.stringify({ ok: true, pad: 'c'.repeat(5000) });
    const okJsonBody = JSON.stringify({ ok: true, items: [{ id: 1, name: 'Pack' }] });

    const b = new SessionBuilder();
    const base = b.build();
    const sid = base.session.id;

    b.error('GraphQL MutationError: permission denied', {
      origin: 'console',
      linkedRequestId: 'req-gql-200',
    }).error('Analytics beacon rejected', {
      origin: 'log',
      linkedRequestId: 'req-linked-telemetry',
    });

    const fixture = b.build();
    const events: SessionEvent[] = [
      makeNetEvent('n1', 100, sid, 'POST', 'https://api.example.com/items-big', {
        requestId: 'req-ok-big',
        status: 200,
        requestBody: makeBody(okBigBody),
        responseBody: makeBody(okBigBody),
      }),
      makeNetEvent('n1b', 150, sid, 'POST', 'https://api.example.com/items', {
        requestId: 'req-ok-json',
        status: 200,
        requestBody: makeBody(okJsonBody),
        responseBody: makeBody(okJsonBody),
      }),
      makeNetEvent('n2', 200, sid, 'POST', 'https://api.example.com/checkout', {
        requestId: 'req-500',
        status: 500,
        requestBody: makeBody(bigReq),
        responseBody: makeBody(bigRes),
      }),
      makeNetEvent('n3', 300, sid, 'POST', 'https://api.example.com/graphql', {
        requestId: 'req-gql-200',
        status: 200,
        requestBody: makeBody(bigReq),
        responseBody: makeBody(bigRes),
      }),
      makeNetEvent('n4', 400, sid, 'POST', 'https://api.example.com/graphql', {
        requestId: 'req-gql-200-repeat-1',
        status: 200,
        requestBody: makeBody(okBigBody),
      }),
      makeNetEvent('n5', 500, sid, 'POST', 'https://api.example.com/graphql', {
        requestId: 'req-gql-200-repeat-2',
        status: 200,
        requestBody: makeBody(okBigBody),
      }),
      makeNetEvent('n6', 600, sid, 'POST', 'https://www.google-analytics.com/g/collect?v=2', {
        requestId: 'req-linked-telemetry',
        status: 200,
        resourceType: 'ping',
        responseBody: makeBody('beacon failure info', 'text/plain'),
      }),
      ...fixture.events.map((e, idx) => ({ ...e, t: 700 + idx * 50 })),
    ];

    for (const level of ['L1', 'L2', 'L3'] as const) {
      const trimmed = applyLevel(events, level, makeContext());
      const byId = new Map(
        trimmed
          .filter((e): e is Extract<SessionEvent, { type: 'net-request' }> => e.type === 'net-request')
          .map((e) => [e.payload.requestId, e]),
      );

      // Failing 500 request must retain full >4KB bodies and never get shape-summarized.
      const net500 = byId.get('req-500')!;
      expect(net500).toBeDefined();
      expect(net500.payload.requestBody?.text).toBe(bigReq);
      expect(net500.payload.responseBody?.text).toBe(bigRes);
      expect(net500.payload.bodyShape).toBeUndefined();

      // HTTP 200 error-linked GraphQL request must stay standalone and keep full bodies.
      const netGql = byId.get('req-gql-200')!;
      expect(netGql).toBeDefined();
      expect(netGql.payload.requestBody?.text).toBe(bigReq);
      expect(netGql.payload.responseBody?.text).toBe(bigRes);
      expect(netGql.payload.collapsed).toBeUndefined();

      // Error-linked telemetry asset must NOT be dropped by dropStaticAssets.
      const netTelemetry = byId.get('req-linked-telemetry');
      expect(netTelemetry).toBeDefined();
      expect(netTelemetry?.payload.responseBody?.text).toBe('beacon failure info');

      // Normal healthy 200 requests MUST still be trimmed appropriately per level.
      const netOkBig = byId.get('req-ok-big')!;
      const netOkJson = byId.get('req-ok-json')!;
      expect(netOkBig).toBeDefined();
      expect(netOkJson).toBeDefined();
      if (level === 'L1') {
        expect(netOkBig.payload.responseBody?.truncated).toBe(true);
      } else if (level === 'L2') {
        expect(netOkJson.payload.bodyShape?.response).toBeDefined();
        expect(netOkJson.payload.responseBody?.text).not.toBe(okJsonBody);
      } else {
        expect(netOkBig.payload.responseBody?.text).toBeUndefined();
        expect(netOkJson.payload.responseBody?.text).toBeUndefined();
        expect(netOkJson.payload.bodyShape).toBeUndefined();
      }
    }
  });

  it('correlates unlinked CORS / Failed to fetch errors inside applyLevel before L3 trimming', () => {
    const bigRes = JSON.stringify({ message: 'Origin not allowed', pad: 'z'.repeat(5000) });
    const b = new SessionBuilder();
    b.error(
      "Access to fetch at 'https://api.other.com/profile?token=[REDACTED]' from origin 'https://app.example.com' has been blocked by CORS policy",
      { origin: 'log' },
    );

    const fixture = b.build();
    const events: SessionEvent[] = [
      makeNetEvent('n1', 100, fixture.session.id, 'GET', 'https://api.other.com/profile?token=secret123', {
        requestId: 'req-cors',
        failed: true,
        failureReason: 'net::ERR_FAILED',
        resourceType: 'fetch',
        responseBody: makeBody(bigRes),
      }),
      ...fixture.events.map((e) => ({ ...e, t: 150 })),
    ];

    const l3 = applyLevel(events, 'L3', makeContext());
    const errEvent = l3.find((e) => e.type === 'error') as Extract<SessionEvent, { type: 'error' }>;
    const corsNet = l3.find((e) => e.type === 'net-request') as Extract<SessionEvent, { type: 'net-request' }>;

    expect(errEvent.payload.linkedRequestId).toBe('req-cors');
    expect(corsNet.payload.responseBody?.text).toBe(bigRes);
  });

  it('does not collapse consecutive errors when they link to different requestIds', () => {
    const events: SessionEvent[] = [
      makeErrorEvent('e1', 100, 's1', 'Request failed with status 500', 'network', 'r-1'),
      makeErrorEvent('e2', 200, 's1', 'Request failed with status 500', 'network', 'r-2'),
      makeErrorEvent('e3', 300, 's1', 'Generic timeout', 'network'),
      makeErrorEvent('e4', 400, 's1', 'Generic timeout', 'network'),
    ];

    const out = dedupErrors()(events, makeContext());
    const errors = out.filter((e): e is Extract<SessionEvent, { type: 'error' }> => e.type === 'error');

    expect(errors).toHaveLength(3);
    expect(errors[0]!.payload.linkedRequestId).toBe('r-1');
    expect(errors[1]!.payload.linkedRequestId).toBe('r-2');
    expect(errors[2]!.payload.repeat).toBe(2);
  });

  it('cross-links errors and requests in markdown report and strips query strings in summaryEvidence', () => {
    const b = new SessionBuilder();
    b.error('Server responded 500', {
      origin: 'network',
      linkedRequestId: 'req-1',
    });

    const fixture = b.build();
    const events: SessionEvent[] = [
      makeNetEvent('n1', 500, fixture.session.id, 'POST', 'https://api.example.com/checkout?token=topsecret', {
        requestId: 'req-1',
        status: 500,
      }),
      ...fixture.events.map((e) => ({ ...e, t: 1000 })),
    ];

    const md = renderReport({
      session: fixture.session,
      events,
      assets: [],
      level: 'L2',
      assetPath: () => undefined,
    });

    expect(md).toContain('- Linked request:');
    expect(md).toContain('`500 POST /checkout?token=topsecret` (`req-1`)');
    expect(md).toContain('- Request ID: `req-1` (linked from error at [00:01])');

    const evidence = summaryEvidence(fixture.session, events, []);
    expect(evidence).toContain('Server responded 500 [500 POST https://api.example.com/checkout]');
    expect(evidence).not.toContain('topsecret');
  });
});
