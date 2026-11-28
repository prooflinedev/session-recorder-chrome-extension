import { describe, expect, it } from 'vitest';
import type { ErrorPayload, NetRequestPayload, SessionEvent } from '@/lib/session/types';
import {
  correlateErrorRequests,
  isAnomalousRequest,
  resolveLinkedRequest,
} from './error-correlation';

function makeNetEvent(
  id: string,
  t: number,
  overrides: Partial<NetRequestPayload> = {},
  tabId = 1,
): Extract<SessionEvent, { type: 'net-request' }> {
  return {
    id,
    sessionId: 'sess-1',
    t,
    type: 'net-request',
    tabId,
    importance: 2,
    payload: {
      requestId: `req-${id}`,
      method: 'GET',
      url: 'https://api.example.com/items',
      requestHeaders: [],
      responseHeaders: [],
      ...overrides,
    },
  };
}

function makeErrorEvent(
  id: string,
  t: number,
  overrides: Partial<ErrorPayload> = {},
  tabId = 1,
): Extract<SessionEvent, { type: 'error' }> {
  return {
    id,
    sessionId: 'sess-1',
    t,
    type: 'error',
    tabId,
    importance: 3,
    payload: {
      message: 'Something went wrong',
      origin: 'exception',
      ...overrides,
    },
  };
}

describe('isAnomalousRequest', () => {
  it('detects transport failures and 4xx/5xx HTTP statuses', () => {
    expect(isAnomalousRequest({ failed: true })).toBe(true);
    expect(isAnomalousRequest({ status: 400 })).toBe(true);
    expect(isAnomalousRequest({ status: 503 })).toBe(true);
    expect(isAnomalousRequest({ status: 200 })).toBe(false);
    expect(isAnomalousRequest({ status: 304 })).toBe(false);
    expect(isAnomalousRequest({})).toBe(false);
  });
});

describe('resolveLinkedRequest', () => {
  it('returns undefined when linkedRequestId is absent or only on another tab', () => {
    const net = makeNetEvent('1', 1000, { requestId: 'r1', status: 500 }, 2);
    const errNoLink = makeErrorEvent('e1', 1100, {}, 1);
    const errWrongTab = makeErrorEvent('e2', 1100, { linkedRequestId: 'r1' }, 1);

    expect(resolveLinkedRequest(errNoLink, [net])).toBeUndefined();
    expect(resolveLinkedRequest(errWrongTab, [net])).toBeUndefined();
  });

  it('picks the matching URL or anomalous hop across a redirect chain', () => {
    const hop1 = makeNetEvent('1', 1000, {
      requestId: 'r1',
      url: 'https://api.example.com/old',
      status: 302,
    });
    const hop2 = makeNetEvent('2', 1050, {
      requestId: 'r1',
      url: 'https://api.example.com/new',
      status: 500,
    });

    const errByUrl = makeErrorEvent('e1', 1100, {
      linkedRequestId: 'r1',
      origin: 'network',
      message: 'Failed loading https://api.example.com/old',
    });
    expect(resolveLinkedRequest(errByUrl, [hop1, hop2])?.id).toBe('1');

    const errNoUrl = makeErrorEvent('e2', 1100, {
      linkedRequestId: 'r1',
      origin: 'exception',
      message: 'TypeError: Failed to fetch',
    });
    expect(resolveLinkedRequest(errNoUrl, [hop1, hop2])?.id).toBe('2');
  });
});

describe('correlateErrorRequests', () => {
  it('never mutates input events or overwrites an existing linkedRequestId', () => {
    const net = makeNetEvent('1', 1000, {
      requestId: 'cdp-req-1',
      url: 'https://api.example.com/orders',
      status: 500,
    });
    const otherNet = makeNetEvent('2', 1010, {
      requestId: 'other-req',
      url: 'https://api.example.com/other',
      status: 500,
    });
    const err = makeErrorEvent('e1', 1020, {
      origin: 'network',
      linkedRequestId: 'cdp-req-1',
      message: 'Failed https://api.example.com/other',
    });

    const input: SessionEvent[] = [net, otherNet, err];
    const out = correlateErrorRequests(input);

    expect((out[2] as typeof err).payload.linkedRequestId).toBe('cdp-req-1');
    expect(err.payload.linkedRequestId).toBe('cdp-req-1');
  });

  it('links CORS console log entries with redacted query strings to the failed request, not the origin document', () => {
    const docReq = makeNetEvent('1', 900, {
      requestId: 'doc-req',
      url: 'https://app.example.com/',
      status: 200,
      resourceType: 'document',
    });
    const corsReq = makeNetEvent('2', 1000, {
      requestId: 'cors-req',
      url: 'https://api.example.com/v1/profile?token=***',
      failed: true,
      failureReason: 'net::ERR_FAILED',
      resourceType: 'fetch',
    });
    const corsErr = makeErrorEvent('e1', 1030, {
      origin: 'log',
      message:
        "Access to fetch at 'https://api.example.com/v1/profile?token=[REDACTED]' from origin 'https://app.example.com' has been blocked by CORS policy: No 'Access-Control-Allow-Origin' header.",
    });

    const out = correlateErrorRequests([docReq, corsReq, corsErr]);
    expect((out[2] as typeof corsErr).payload.linkedRequestId).toBe('cors-req');
  });

  it('links an unambiguous Failed to fetch rejection within window and respects tab boundaries', () => {
    const failedOtherTab = makeNetEvent(
      '1',
      1000,
      { requestId: 'other-tab-req', failed: true, failureReason: 'net::ERR_ABORTED' },
      2,
    );
    const failedSameTab = makeNetEvent(
      '2',
      1050,
      { requestId: 'same-tab-req', failed: true, failureReason: 'net::ERR_EMPTY_RESPONSE' },
      1,
    );
    const rejection = makeErrorEvent(
      'e1',
      1200,
      { origin: 'exception', message: 'TypeError: Failed to fetch' },
      1,
    );

    const out = correlateErrorRequests([failedOtherTab, failedSameTab, rejection]);
    expect((out[2] as typeof rejection).payload.linkedRequestId).toBe('same-tab-req');
  });

  it('does not guess when multiple distinct requests fail near Failed to fetch', () => {
    const f1 = makeNetEvent('1', 1000, { requestId: 'r1', failed: true });
    const f2 = makeNetEvent('2', 1050, { requestId: 'r2', failed: true });
    const rejection = makeErrorEvent('e1', 1200, {
      origin: 'exception',
      message: 'TypeError: Failed to fetch',
    });

    const out = correlateErrorRequests([f1, f2, rejection]);
    expect((out[2] as typeof rejection).payload.linkedRequestId).toBeUndefined();
  });

  it('ignores healthy passive resources and stack URLs', () => {
    const scriptReq = makeNetEvent('1', 1000, {
      requestId: 'script-req',
      url: 'https://app.example.com/bundle.js',
      status: 200,
      resourceType: 'script',
    });
    const jsErr = makeErrorEvent('e1', 1020, {
      origin: 'exception',
      message: 'Cannot read properties of undefined loading https://app.example.com/bundle.js',
      stack: 'TypeError\n    at init (https://app.example.com/bundle.js:10:5)',
    });

    const out = correlateErrorRequests([scriptReq, jsErr]);
    expect((out[1] as typeof jsErr).payload.linkedRequestId).toBeUndefined();
  });
});
