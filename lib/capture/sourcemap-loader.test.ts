import { describe, expect, it, vi } from 'vitest';
import type { ConsolePayload, ErrorPayload, SessionEvent } from '@/lib/session/types';
import { DEMO_MAP } from '@/lib/fixtures/demo-sourcemap';
import {
  MAX_SCRIPTS,
  decodeDataUrl,
  loadSourceMap,
  resolveEventStacks,
  sourceMappingUrl,
} from './sourcemap-loader';

const APP = 'https://shop.test/assets/app.min.js';
const MAP_URL = 'https://shop.test/assets/app.min.js.map';
const BUNDLE = '(()=>{function n(e,t){}})();\n//# sourceMappingURL=app.min.js.map\n';

type Route = Record<string, () => Response | Promise<Response>>;

function fakeFetch(routes: Route) {
  return vi.fn(async (url: string, _init?: RequestInit) => {
    const route = routes[url];
    if (!route) return new Response('', { status: 404 });
    return route();
  });
}

const demoRoutes = (): Route => ({
  [APP]: () => new Response(BUNDLE),
  [MAP_URL]: () => new Response(JSON.stringify(DEMO_MAP)),
});

function event(type: 'error' | 'console', payload: ErrorPayload | ConsolePayload, id = 'evt'): SessionEvent {
  return { id, sessionId: 'ses', t: 1, tabId: 1, type, payload, importance: 85 } as SessionEvent;
}

const exceptionStack = [
  `    at n (${APP}:1:75)`,
  `    at r (${APP}:1:154)`,
  `    at <anonymous> (${APP}:1:432)`,
].join('\n');

describe('sourceMappingUrl', () => {
  it.each([
    ['code\n//# sourceMappingURL=app.js.map', 'app.js.map'],
    ['code\n//@ sourceMappingURL=legacy.map\n', 'legacy.map'],
    ['code\n/*# sourceMappingURL=app.css.map */', 'app.css.map'],
    ['//# sourceMappingURL=first.map\ncode\n//# sourceMappingURL=last.map', 'last.map'],
    ['code without a comment', undefined],
  ])('%j -> %j', (script, expected) => {
    expect(sourceMappingUrl(script)).toBe(expected);
  });

  it('ignores comments outside the tail of a large bundle', () => {
    const script = `//# sourceMappingURL=early.map\n${'x'.repeat(10_000)}`;
    expect(sourceMappingUrl(script)).toBeUndefined();
  });
});

describe('decodeDataUrl', () => {
  it('decodes base64 and percent-encoded JSON', () => {
    const json = '{"version":3,"name":"ü"}';
    const base64 = btoa(String.fromCharCode(...new TextEncoder().encode(json)));
    expect(decodeDataUrl(`data:application/json;charset=utf-8;base64,${base64}`)).toBe(json);
    expect(decodeDataUrl(`data:application/json,${encodeURIComponent(json)}`)).toBe(json);
  });

  it('refuses other media types and malformed data', () => {
    expect(decodeDataUrl('data:text/html,<p>')).toBeUndefined();
    expect(decodeDataUrl('data:application/json;base64,%%%')).toBeUndefined();
    expect(decodeDataUrl('https://x.test/a.map')).toBeUndefined();
  });
});

describe('loadSourceMap', () => {
  it('follows the sourceMappingURL comment relative to the script, without credentials', async () => {
    const fetch = fakeFetch(demoRoutes());
    const map = await loadSourceMap(APP, fetch);
    expect(map?.sources).toContain('src/cart/Cart.ts');
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([APP, MAP_URL]);
    for (const [, init] of fetch.mock.calls) expect(init?.credentials).toBe('omit');
  });

  it('prefers the SourceMap header and does not read the script body', async () => {
    const body = vi.fn(() => BUNDLE);
    const fetch = fakeFetch({
      [APP]: () => {
        const response = new Response(BUNDLE, { headers: { SourceMap: '/maps/app.map' } });
        response.text = async () => body();
        return response;
      },
      'https://shop.test/maps/app.map': () => new Response(JSON.stringify(DEMO_MAP)),
    });
    expect(await loadSourceMap(APP, fetch)).toBeDefined();
    expect(body).not.toHaveBeenCalled();
  });

  it('reads inline data: maps without a second request', async () => {
    const inline = `data:application/json;base64,${btoa(JSON.stringify(DEMO_MAP))}`;
    const fetch = fakeFetch({ [APP]: () => new Response(`code\n//# sourceMappingURL=${inline}`) });
    expect(await loadSourceMap(APP, fetch)).toBeDefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a script without a map comment', { [APP]: () => new Response('code') }],
    ['a missing map', { [APP]: () => new Response(BUNDLE) }],
    ['a failed script request', { [APP]: () => new Response('', { status: 500 }) }],
    ['a map that is not JSON', { ...demoRoutes(), [MAP_URL]: () => new Response('<html>') }],
    ['an oversized map', {
      ...demoRoutes(),
      [MAP_URL]: () => new Response('{}', { headers: { 'Content-Length': String(51 * 1024 * 1024) } }),
    }],
    ['a map URL with another scheme', { [APP]: () => new Response('code\n//# sourceMappingURL=file:///etc/app.map') }],
    ['a network error', { [APP]: () => Promise.reject(new TypeError('Failed to fetch')) }],
  ])('returns undefined for %s', async (_label, routes) => {
    expect(await loadSourceMap(APP, fakeFetch(routes as Route))).toBeUndefined();
  });

  it('never requests redacted or non-http(s) script URLs', async () => {
    const fetch = fakeFetch(demoRoutes());
    expect(await loadSourceMap('https://shop.test/app.js?token=«redacted»', fetch)).toBeUndefined();
    expect(await loadSourceMap('chrome-extension://abc/app.js', fetch)).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('resolveEventStacks', () => {
  it('adds sourceStack to exceptions and console errors and leaves the recorded evidence', async () => {
    const error = event('error', { origin: 'exception', message: 'TypeError: x', stack: exceptionStack }, 'e1');
    const consoleError = event('console', {
      level: 'error',
      text: `Error: stale price\n    at o (${APP}:1:253)\n    at HTMLButtonElement.<anonymous> (${APP}:1:499)`,
    }, 'c1');
    const plain = event('console', { level: 'log', text: 'hello' }, 'c2');

    const updated = await resolveEventStacks([error, consoleError, plain], fakeFetch(demoRoutes()));

    expect(updated.map((e) => e.id)).toEqual(['e1', 'c1']);
    expect((updated[0]!.payload as ErrorPayload).sourceStack).toBe([
      '    at applyCoupon (src/cart/Cart.ts:7:33)',
      '    at handleCheckout (src/checkout/CheckoutButton.ts:4:17)',
      '    at <anonymous> (src/main.ts:4:70)',
    ].join('\n'));
    expect((updated[0]!.payload as ErrorPayload).stack).toBe(exceptionStack);
    expect((updated[1]!.payload as ConsolePayload).sourceStack).toBe([
      '    at handleWarning (src/checkout/CheckoutButton.ts:9:17)',
      '    at HTMLButtonElement.<anonymous> (src/main.ts:5:66)',
    ].join('\n'));
    // Inputs are not mutated.
    expect((error.payload as ErrorPayload).sourceStack).toBeUndefined();
  });

  it('loads each script once however many events name it', async () => {
    const fetch = fakeFetch(demoRoutes());
    const events = [1, 2, 3].map((i) =>
      event('error', { origin: 'exception', message: 'x', stack: exceptionStack }, `e${i}`));
    expect(await resolveEventStacks(events, fetch)).toHaveLength(3);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('makes no request when no event has a mappable stack', async () => {
    const fetch = fakeFetch(demoRoutes());
    const events = [
      event('error', { origin: 'network', message: '500 /api' }),
      event('console', { level: 'error', text: 'no stack' }),
      event('error', { origin: 'exception', message: 'x', stack: exceptionStack, sourceStack: 'done' }),
    ];
    expect(await resolveEventStacks(events, fetch)).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps the recorded stacks when maps do not arrive within the budget', async () => {
    const fetch = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    const started = Date.now();
    const events = [event('error', { origin: 'exception', message: 'x', stack: exceptionStack })];
    expect(await resolveEventStacks(events, fetch, 50)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(fetch.mock.calls[0]![1]?.signal?.aborted).toBe(true);
  });

  it(`looks up at most ${MAX_SCRIPTS} scripts`, async () => {
    const fetch = fakeFetch({});
    const stack = Array.from({ length: MAX_SCRIPTS + 5 }, (_, i) => `    at f (https://x.test/${i}.js:1:1)`).join('\n');
    await resolveEventStacks([event('error', { origin: 'exception', message: 'x', stack })], fetch);
    expect(fetch).toHaveBeenCalledTimes(MAX_SCRIPTS);
  });
});
