import { describe, it, expect } from 'vitest';

import { SessionBuilder } from '@/lib/fixtures/session-builder';
import type { NetRequestPayload, SessionEvent } from '@/lib/session/types';
import { buildBundle, type ExportFile } from './bundle';
import { buildHar } from './har';

function firstRequest(events: SessionEvent[]): NetRequestPayload {
  const e = events.find((ev) => ev.type === 'net-request');
  return e!.payload as NetRequestPayload;
}

function harFile(files: ExportFile[]): any {
  const file = files.find((f) => f.path === 'network.har');
  return file ? JSON.parse(file.text!) : undefined;
}

describe('buildHar', () => {
  it('returns null when no request was captured', () => {
    const { session, events } = new SessionBuilder().click('Save').build();
    expect(buildHar(session, events)).toBeNull();
  });

  it('maps a captured request to a HAR 1.2 entry', () => {
    const { session, events } = new SessionBuilder()
      .net('POST', 'https://api.example.com/cart/coupon?dry=1&x=a%20b', {
        status: 500,
        reqBody: '{"code":"SAVE10"}',
        resBody: '{"error":"internal"}',
      })
      .build();
    const har = buildHar(session, events) as any;

    expect(har.log.version).toBe('1.2');
    expect(har.log.creator.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(har.log.entries).toHaveLength(1);
    const [entry] = har.log.entries;
    expect(entry.startedDateTime).toBe(
      new Date(firstRequest(events).timing!.startedAt).toISOString(),
    );
    expect(entry.time).toBe(42);
    expect(entry.timings).toEqual({ send: 0, wait: 42, receive: 0 });
    expect(entry.request).toMatchObject({
      method: 'POST',
      url: 'https://api.example.com/cart/coupon?dry=1&x=a%20b',
      queryString: [
        { name: 'dry', value: '1' },
        { name: 'x', value: 'a b' },
      ],
      postData: { mimeType: 'application/json', text: '{"code":"SAVE10"}' },
      bodySize: 17,
    });
    expect(entry.response).toMatchObject({
      status: 500,
      statusText: 'Error',
      content: {
        size: 20,
        mimeType: 'application/json',
        text: '{"error":"internal"}',
      },
    });
    expect(entry.response.content.comment).toBeUndefined();
    expect(entry.comment).toBeUndefined();
  });

  it('keeps binary bodies base64 with their decoded size', () => {
    const { session, events } = new SessionBuilder()
      .net('GET', 'https://cdn.example.com/pixel.png', { mime: 'image/png' })
      .build();
    firstRequest(events).responseBody = {
      present: true,
      mime: 'image/png',
      text: 'AAEC/w==',
      base64: true,
    };
    const har = buildHar(session, events) as any;

    expect(har.log.entries[0].response.content).toEqual({
      size: 4,
      mimeType: 'image/png',
      text: 'AAEC/w==',
      encoding: 'base64',
    });
  });

  it('breaks the duration into the captured phases', () => {
    const { session, events } = new SessionBuilder()
      .net('GET', 'https://api.example.com/orders')
      .build();
    const p = firstRequest(events);
    p.protocol = 'h2';
    p.timing = {
      ...p.timing!,
      durationMs: 180,
      phases: { blocked: 3, dns: 10, connect: 30, ssl: 20, send: 1, wait: 100 },
    };
    const [entry] = (buildHar(session, events) as any).log.entries;

    expect(entry.time).toBe(180);
    expect(entry.timings).toEqual({
      blocked: 3,
      dns: 10,
      connect: 30,
      ssl: 20,
      send: 1,
      wait: 100,
      receive: 36,
    });
    expect(entry.request.httpVersion).toBe('http/2.0');
    expect(entry.response.httpVersion).toBe('http/2.0');
  });

  it('keeps skipped phases at -1 and time equal to the sum of the rest', () => {
    const { session, events } = new SessionBuilder()
      .net('GET', 'https://api.example.com/orders')
      .build();
    const p = firstRequest(events);
    p.protocol = 'http/1.1';
    // Phases that outlast the recorded duration leave nothing for receive.
    p.timing = {
      ...p.timing!,
      durationMs: 40,
      phases: { blocked: 2, dns: -1, connect: -1, ssl: -1, send: 1, wait: 40 },
    };
    const [entry] = (buildHar(session, events) as any).log.entries;

    expect(entry.timings).toEqual({
      blocked: 2,
      dns: -1,
      connect: -1,
      ssl: -1,
      send: 1,
      wait: 40,
      receive: 0,
    });
    expect(entry.time).toBe(43);
    expect(entry.response.httpVersion).toBe('http/1.1');
  });

  it('flags partial bodies and network failures', () => {
    const { session, events } = new SessionBuilder()
      .net('GET', 'https://api.example.com/report')
      .build();
    const p = firstRequest(events);
    delete p.status;
    delete p.statusText;
    p.failed = true;
    p.failureReason = 'net::ERR_CONNECTION_RESET';
    p.responseBody = {
      present: true,
      text: '{"rows":[',
      truncated: true,
      originalSize: 5000,
    };
    const [entry] = (buildHar(session, events) as any).log.entries;

    expect(entry.response.status).toBe(0);
    expect(entry.response._error).toBe('net::ERR_CONNECTION_RESET');
    expect(entry.response.content.size).toBe(5000);
    expect(entry.response.content.comment).toMatch(/cut short/);
  });
});

describe('network.har in the export bundle', () => {
  function session() {
    return new SessionBuilder()
      .net('GET', 'https://api.example.com/dashboard', {
        resBody: '{"widgets":["revenue"]}',
      })
      .net('POST', 'https://api.example.com/cart/coupon', {
        status: 500,
        reqBody: '{"code":"SAVE10"}',
        resBody: '{"error":"NullPointer"}',
      })
      .build();
  }

  it('carries every captured request at Full', async () => {
    const files = await buildBundle({ ...session(), level: 'L0' });
    const entries = harFile(files).log.entries;
    expect(entries.map((e: any) => e.response.status)).toEqual([200, 500]);
    expect(entries[0].response.content.text).toBe('{"widgets":["revenue"]}');
  });

  it('leaves out bodies that the export level drops', async () => {
    const files = await buildBundle({ ...session(), level: 'L3' });
    const report = files.find((f) => f.path === 'report.md')!.text!;
    const har = files.find((f) => f.path === 'network.har')!.text!;
    const statuses = JSON.parse(har).log.entries.map((e: any) => e.response.status);
    expect(statuses).toEqual([200, 500]);
    expect(report).not.toContain('revenue');
    expect(har).not.toContain('revenue');
  });

  it('notes requests that the export level collapsed', async () => {
    const b = new SessionBuilder();
    for (let i = 0; i < 6; i += 1)
      b.net('GET', 'https://api.example.com/status', { resBody: '{"ready":false}' });
    const files = await buildBundle({ ...b.build(), level: 'L2' });
    const entries = harFile(files).log.entries;
    expect(entries.length).toBeLessThan(6);
    expect(entries.some((e: any) => /Shown once for/.test(e.comment))).toBe(true);
  });

  it('names GraphQL operations and flags errors that answered 200', async () => {
    const b = new SessionBuilder();
    const op = (name: string, response: unknown) =>
      b.net('POST', 'https://shop.example.com/graphql', {
        reqBody: JSON.stringify({ operationName: name, query: `query ${name} { x }` }),
        resBody: JSON.stringify(response),
      });
    op('GetCart', { data: { cart: { total: 1 } } });
    op('ApplyCoupon', { data: null, errors: [{ message: 'Coupon expired' }] });
    for (const level of ['L0', 'L2', 'L3'] as const) {
      const entries = harFile(await buildBundle({ ...b.build(), level })).log.entries;
      expect(entries.map((e: any) => e._graphql), level).toEqual([
        { operations: ['GetCart'], errors: 0 },
        { operations: ['ApplyCoupon'], errors: 1 },
      ]);
      expect(entries[1].response.status).toBe(200);
      expect(entries[1].comment).toBe('GraphQL ApplyCoupon returned 1 GraphQL error.');
    }
  });

  it('says when a GraphQL response was cut before its errors could be ruled out', async () => {
    const b = new SessionBuilder().net('POST', 'https://shop.example.com/graphql', {
      reqBody: JSON.stringify({ operationName: 'GetCart', query: 'query GetCart { x }' }),
      resBody: '{"data":{"cart":{"items":[{"id":1',
    });
    const built = b.build();
    for (const e of built.events)
      if (e.type === 'net-request' && e.payload.responseBody)
        e.payload.responseBody.truncated = true;
    for (const level of ['L0', 'L2', 'L3'] as const) {
      const entry = harFile(await buildBundle({ ...built, level })).log.entries[0];
      expect(entry._graphql, level).toEqual({ operations: ['GetCart'], errors: 0, errorsCut: true });
      expect(entry.comment).toBe(
        'GraphQL GetCart: response cut at capture, GraphQL errors may be missing.',
      );
    }
  });

  it('joins the collapse note and the GraphQL note on a collapsed operation', async () => {
    const b = new SessionBuilder();
    for (let i = 0; i < 3; i += 1)
      b.net('POST', 'https://shop.example.com/graphql', {
        reqBody: JSON.stringify({ operationName: 'GetCart', query: 'query GetCart { x }' }),
        resBody: '{"data":{"cart":null}}',
      });
    const entries = harFile(await buildBundle({ ...b.build(), level: 'L2' })).log.entries;
    expect(entries).toHaveLength(2);
    expect(entries[1].comment).toBe(
      'Shown once for 2 similar requests (statuses: 200). GraphQL GetCart.',
    );
  });

  it('is omitted when no request was captured', async () => {
    const quiet = new SessionBuilder().click('Save').build();
    const files = await buildBundle({ ...quiet, level: 'L0' });
    expect(harFile(files)).toBeUndefined();
  });
});
