import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CaptureSettings,
  NetRequestPayload,
  RawEvent,
} from '@/lib/session/types';
import { NetworkCapturer, type NetworkDeps } from './network';

const SETTINGS: CaptureSettings = {
  screenshotPolicy: 'key-moments',
  inlineBodyCapBytes: 64 * 1024,
  assetBodyCapBytes: 512 * 1024,
  fileCapBytes: 1024 * 1024,
  redactionEnabled: true,
  customRedaction: { headerNames: [], bodyKeyPatterns: [], urlParamPatterns: [] },
  filterTelemetry: true,
  hoverDwellMs: 0,
  screenshotQuality: 70,
  screenshotDedupThreshold: 4,
  captureApiSpec: false,
};

function makeCapturer(overrides: Partial<NetworkDeps> = {}): {
  cap: NetworkCapturer;
  emitted: RawEvent[];
} {
  const emitted: RawEvent[] = [];
  const deps: NetworkDeps = {
    send: vi.fn(async () => ({})),
    getSettings: () => SETTINGS,
    emit: (raw) => emitted.push(raw),
    storeBodyAsset: vi.fn(async () => 'asset-1'),
    sessionStart: () => 0,
    ...overrides,
  };
  return { cap: new NetworkCapturer(deps), emitted };
}

function payloadOf(raw: RawEvent): NetRequestPayload {
  return raw.payload as NetRequestPayload;
}

describe('NetworkCapturer WebSockets', () => {
  it('emits one net-request with accumulated frames when a still-open socket is flushed', () => {
    const { cap, emitted } = makeCapturer();
    const rid = 'ws-1';

    cap.handle(7, 'Network.webSocketCreated', {
      requestId: rid,
      url: 'wss://app.example.com/api/chat/ws/orchestrator',
      initiator: { type: 'script' },
    });
    cap.handle(7, 'Network.webSocketFrameSent', {
      requestId: rid,
      response: { opcode: 1, payloadData: 'hello from client' },
    });
    cap.handle(7, 'Network.webSocketFrameReceived', {
      requestId: rid,
      response: { opcode: 1, payloadData: 'hi from server' },
    });
    cap.handle(7, 'Network.webSocketFrameReceived', {
      requestId: rid,
      response: { opcode: 2, payloadData: 'AAECAwQF' /* binary base64 */ },
    });

    // Socket never closes; recording stops -> flush.
    expect(emitted).toHaveLength(0);
    cap.flushOpen();

    expect(emitted).toHaveLength(1);
    const p = payloadOf(emitted[0]!);
    expect(emitted[0]!.tabId).toBe(7);
    expect(p.websocket).toBe(true);
    expect(p.url).toBe('wss://app.example.com/api/chat/ws/orchestrator');
    expect(p.wsFrames).toHaveLength(3);
    expect(p.wsFrames![0]).toMatchObject({
      dir: 'sent',
      opcode: 1,
      text: 'hello from client',
    });
    expect(p.wsFrames![1]).toMatchObject({ dir: 'recv', opcode: 1 });
    expect(p.wsFrames![2]).toMatchObject({
      dir: 'recv',
      opcode: 2,
      text: 'AAECAwQF',
    });
  });

  it('does not double-emit: a socket flushed then closed emits exactly once', () => {
    const { cap, emitted } = makeCapturer();
    const rid = 'ws-2';
    cap.handle(3, 'Network.webSocketCreated', {
      requestId: rid,
      url: 'wss://x/y',
    });
    cap.handle(3, 'Network.webSocketFrameReceived', {
      requestId: rid,
      response: { opcode: 1, payloadData: 'frame' },
    });
    cap.flushOpen();
    cap.handle(3, 'Network.webSocketClosed', { requestId: rid });
    expect(emitted).toHaveLength(1);
  });

  it('redacts secrets in text frames', () => {
    const { cap, emitted } = makeCapturer();
    cap.handle(4, 'Network.webSocketCreated', { requestId: 'ws-3', url: 'wss://x/y' });
    cap.handle(4, 'Network.webSocketFrameSent', {
      requestId: 'ws-3',
      response: { opcode: 1, payloadData: '{"token":"WS_SECRET","n":1}' },
    });
    cap.flushOpen();
    const text = payloadOf(emitted[0]!).wsFrames![0]!.text!;
    expect(text).not.toContain('WS_SECRET');
    expect(JSON.parse(text)).toEqual({ token: '«redacted»', n: 1 });
  });

  it('flushOpen leaves in-flight normal requests untouched', () => {
    const { cap, emitted } = makeCapturer();
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: 'req-1',
      request: { method: 'GET', url: 'https://x/data', headers: {} },
      type: 'XHR',
    });
    cap.flushOpen();
    expect(emitted).toHaveLength(0);
  });
});

describe('NetworkCapturer API-spec full-body capture', () => {
  const API_SETTINGS: CaptureSettings = { ...SETTINGS, captureApiSpec: true };
  // Over both the inline cap (64 KB) and the asset cap (512 KB), under 10 MB.
  const bigJson = `{"data":"${'x'.repeat(600 * 1024)}"}`;

  function finishXhr(
    cap: NetworkCapturer,
    url: string,
    opts?: { postData?: string },
  ): void {
    const rid = 'r-api';
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: rid,
      request: {
        method: opts?.postData ? 'POST' : 'GET',
        url,
        headers: { 'content-type': 'application/json' },
        ...(opts?.postData ? { postData: opts.postData } : {}),
      },
      type: 'XHR',
    });
    cap.handle(1, 'Network.responseReceived', {
      requestId: rid,
      response: {
        status: 200,
        headers: { 'content-type': 'application/json' },
        mimeType: 'application/json',
      },
    });
    cap.handle(1, 'Network.loadingFinished', { requestId: rid });
  }

  it('does not store a delayed response body in a new recording after reset', async () => {
    let finishOldBody!: (body: { body: string; base64Encoded: boolean }) => void;
    const send = vi.fn(async () => ({ body: '{"new":true}', base64Encoded: false }))
      .mockImplementationOnce(() => new Promise((resolve) => { finishOldBody = resolve; }));
    const storeBodyAsset = vi.fn(async () => 'asset-old');
    const { cap, emitted } = makeCapturer({
      getSettings: () => ({ ...API_SETTINGS, inlineBodyCapBytes: 16 }),
      send,
      storeBodyAsset,
    });
    finishXhr(cap, 'https://api.example.com/v1/old');
    cap.reset();
    // Reuse even the request ID: membership must identify the old hop itself.
    finishXhr(cap, 'https://api.example.com/v1/new');
    await vi.waitFor(() => expect(emitted).toHaveLength(1));
    finishOldBody({ body: `{"old":"${'x'.repeat(64)}"}`, base64Encoded: false });
    // send() is the only await before the mocked store call. Let its entire
    // continuation settle, including the unguarded path used as the regression.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(storeBodyAsset.mock.calls.length).toBe(0);
    expect(emitted).toHaveLength(1);
    expect(payloadOf(emitted[0]!)).toMatchObject({ url: 'https://api.example.com/v1/new' });
  });

  it('stores the full response body past the normal asset cap when the flag is on', async () => {
    const storeBodyAsset = vi.fn(async () => 'asset-api');
    const { cap, emitted } = makeCapturer({
      getSettings: () => API_SETTINGS,
      send: vi.fn(async () => ({ body: bigJson, base64Encoded: false })),
      storeBodyAsset,
    });
    finishXhr(cap, 'https://api.example.com/v1/users');
    await vi.waitFor(() => expect(emitted).toHaveLength(1));

    const body = payloadOf(emitted[0]!).responseBody!;
    expect(body.truncated).toBe(true);
    expect(body.assetId).toBe('asset-api');
    expect(storeBodyAsset).toHaveBeenCalledWith(
      bigJson,
      'application/json',
      false,
    );
  });

  it('respects the old asset cap for the same body when the flag is off', async () => {
    const storeBodyAsset = vi.fn(async () => 'asset-api');
    const { cap, emitted } = makeCapturer({
      send: vi.fn(async () => ({ body: bigJson, base64Encoded: false })),
      storeBodyAsset,
    });
    finishXhr(cap, 'https://api.example.com/v1/users');
    await vi.waitFor(() => expect(emitted).toHaveLength(1));

    const body = payloadOf(emitted[0]!).responseBody!;
    expect(body.truncated).toBe(true);
    expect(body.assetId).toBeUndefined();
    expect(storeBodyAsset).not.toHaveBeenCalled();
  });

  it('stores an overflowing request body as an asset when the flag is on', async () => {
    const storeBodyAsset = vi.fn(async () => 'asset-req');
    const { cap, emitted } = makeCapturer({
      getSettings: () => API_SETTINGS,
      send: vi.fn(async () => ({ body: '{"ok":true}', base64Encoded: false })),
      storeBodyAsset,
    });
    finishXhr(cap, 'https://api.example.com/v1/users', { postData: bigJson });
    await vi.waitFor(() => expect(emitted).toHaveLength(1));

    const body = payloadOf(emitted[0]!).requestBody!;
    expect(body.truncated).toBe(true);
    expect(body.assetId).toBe('asset-req');
    expect(storeBodyAsset).toHaveBeenCalledWith(
      bigJson,
      'application/json',
      false,
    );
  });

  it('never raises the cap for telemetry endpoints', async () => {
    const storeBodyAsset = vi.fn(async () => 'asset-tel');
    const { cap, emitted } = makeCapturer({
      getSettings: () => API_SETTINGS,
      send: vi.fn(async () => ({ body: bigJson, base64Encoded: false })),
      storeBodyAsset,
    });
    finishXhr(cap, 'https://api.segment.io/v1/batch', { postData: bigJson });
    await vi.waitFor(() => expect(emitted).toHaveLength(1));

    const p = payloadOf(emitted[0]!);
    expect(p.requestBody!.assetId).toBeUndefined();
    expect(p.responseBody!.assetId).toBeUndefined();
    expect(storeBodyAsset).not.toHaveBeenCalled();
  });

  it('never raises the cap for static assets', async () => {
    const storeBodyAsset = vi.fn(async () => 'asset-css');
    const { cap, emitted } = makeCapturer({
      getSettings: () => API_SETTINGS,
      send: vi.fn(async () => ({ body: 'x'.repeat(600 * 1024), base64Encoded: false })),
      storeBodyAsset,
    });
    const rid = 'r-css';
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: rid,
      request: { method: 'GET', url: 'https://cdn.example.com/app.css', headers: {} },
      type: 'Stylesheet',
    });
    cap.handle(1, 'Network.responseReceived', {
      requestId: rid,
      response: { status: 200, headers: { 'content-type': 'text/css' }, mimeType: 'text/css' },
    });
    cap.handle(1, 'Network.loadingFinished', { requestId: rid });
    await vi.waitFor(() => expect(emitted).toHaveLength(1));

    expect(payloadOf(emitted[0]!).responseBody!.assetId).toBeUndefined();
    expect(storeBodyAsset).not.toHaveBeenCalled();
  });
});

describe('NetworkCapturer binary bodies', () => {
  it('replaces a gzip-encoded response body with a short marker', async () => {
    const gzipGarbage = 'garbage-that-should-not-appear';
    const { cap, emitted } = makeCapturer({
      send: vi.fn(async () => ({ body: gzipGarbage, base64Encoded: false })),
    });
    const rid = 'r-gzip';
    cap.handle(2, 'Network.requestWillBeSent', {
      requestId: rid,
      request: { method: 'GET', url: 'https://x/data', headers: {} },
      type: 'XHR',
    });
    cap.handle(2, 'Network.responseReceived', {
      requestId: rid,
      response: {
        status: 200,
        headers: { 'content-type': 'text/plain', 'content-encoding': 'gzip' },
        mimeType: 'text/plain',
      },
    });
    cap.handle(2, 'Network.loadingFinished', { requestId: rid });
    await vi.waitFor(() => expect(emitted).toHaveLength(1));

    const body = payloadOf(emitted[0]!).responseBody!;
    expect(body.present).toBe(true);
    expect(body.base64).toBe(false);
    expect(body.truncated).toBe(false);
    expect(body.text).toContain('binary body');
    expect(body.text).toContain('gzip');
    expect(body.text).not.toContain('garbage');
    expect(body.originalSize).toBeGreaterThan(0);
  });

  it('replaces a high-non-printable request body with a marker (no binary header)', () => {
    const emitted: RawEvent[] = [];
    const { cap } = makeCapturer({ emit: (raw) => emitted.push(raw) });
    // 10 control chars (0x01) + a short readable tail -> >15% non-printable.
    // content-type is plain text, so ONLY the char-ratio heuristic can flag it.
    const binary = String.fromCharCode(1).repeat(10) + 'marker-text-payload';
    const rid = 'r-bin';
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: rid,
      request: {
        method: 'POST',
        url: 'https://x/ingest',
        headers: { 'content-type': 'text/plain' },
        postData: binary,
      },
      type: 'XHR',
    });
    cap.handle(1, 'Network.loadingFailed', {
      requestId: rid,
      errorText: 'net::ERR',
    });

    expect(emitted).toHaveLength(1);
    const body = payloadOf(emitted[0]!).requestBody!;
    expect(body.text).toContain('binary body');
    expect(body.base64).toBe(false);
    expect(body.text).not.toContain('marker-text-payload');
  });

  it('flags a Latin-1-decoded compressed beacon (C1 control chars) as binary', () => {
    const emitted: RawEvent[] = [];
    const { cap } = makeCapturer({ emit: (raw) => emitted.push(raw) });
    // Simulate a `compression=gzip-js` beacon: high-entropy bytes decoded as
    // Latin-1 — mostly high chars with a healthy fraction of C1 controls
    // (U+0080–U+009F). This has NO C0 control chars, so the old heuristic missed it.
    let beacon = '';
    for (let i = 0; i < 400; i++) {
      // cycle through C1 controls + printable high-Latin, as gzip output does.
      beacon += String.fromCharCode(0x80 + (i % 0x60)); // 0x80..0xDF
    }
    const rid = 'r-beacon';
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: rid,
      request: {
        method: 'POST',
        url: 'https://x/ingest/i/v0/e?compression=gzip-js',
        headers: { 'content-type': 'text/plain' },
        postData: beacon,
      },
      type: 'XHR',
    });
    cap.handle(1, 'Network.loadingFailed', { requestId: rid, errorText: 'x' });

    const body = payloadOf(emitted[0]!).requestBody!;
    expect(body.text).toContain('binary body');
    expect(body.text).not.toContain(beacon.slice(0, 20));
  });

  it('keeps genuinely textual bodies intact (redaction still applies)', () => {
    const emitted: RawEvent[] = [];
    const { cap } = makeCapturer({ emit: (raw) => emitted.push(raw) });
    const rid = 'r-json';
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: rid,
      request: {
        method: 'POST',
        url: 'https://x/api',
        headers: { 'content-type': 'application/json' },
        postData: '{"name":"alice","note":"plain text here"}',
      },
      type: 'XHR',
    });
    cap.handle(1, 'Network.loadingFailed', { requestId: rid, errorText: 'x' });

    const body = payloadOf(emitted[0]!).requestBody!;
    expect(body.text).toContain('plain text here');
    expect(body.text).not.toContain('binary body');
  });
});

describe('NetworkCapturer failure reasons', () => {
  function failWith(params: Record<string, unknown>): string | undefined {
    const { cap, emitted } = makeCapturer();
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: 'blocked',
      request: { method: 'GET', url: 'https://api.example/data', headers: {} },
    });
    cap.handle(1, 'Network.loadingFailed', { requestId: 'blocked', ...params });
    expect(emitted).toHaveLength(1);
    expect(payloadOf(emitted[0]!).failed).toBe(true);
    return payloadOf(emitted[0]!).failureReason;
  }

  // Payloads as Chromium 158 reports them.
  it.each([
    [
      'a CORS preflight failure',
      {
        errorText: 'net::ERR_FAILED',
        corsErrorStatus: {
          corsError: 'PreflightMissingAllowOriginHeader',
          failedParameter: '',
        },
      },
      'net::ERR_FAILED (CORS: PreflightMissingAllowOriginHeader)',
    ],
    [
      'a CORS failure without its failedParameter',
      {
        errorText: 'net::ERR_FAILED',
        corsErrorStatus: {
          corsError: 'HeaderDisallowedByPreflightResponse',
          failedParameter: 'x-custom',
        },
      },
      'net::ERR_FAILED (CORS: HeaderDisallowedByPreflightResponse)',
    ],
    [
      'a CORP block',
      {
        errorText: 'net::ERR_BLOCKED_BY_RESPONSE.NotSameOrigin',
        blockedReason: 'corp-not-same-origin',
      },
      'net::ERR_BLOCKED_BY_RESPONSE.NotSameOrigin (blocked: corp-not-same-origin)',
    ],
    [
      'a CSP block with empty errorText',
      { errorText: '', blockedReason: 'csp' },
      'blocked: csp',
    ],
    ['an abort', { errorText: 'net::ERR_ABORTED', canceled: true }, 'net::ERR_ABORTED'],
    // Not seen in captures, but the protocol allows them.
    [
      'both a blocked and a CORS reason',
      {
        errorText: 'net::ERR_FAILED',
        blockedReason: 'other',
        corsErrorStatus: { corsError: 'MissingAllowOriginHeader', failedParameter: '' },
      },
      'net::ERR_FAILED (blocked: other; CORS: MissingAllowOriginHeader)',
    ],
    [
      'a reason value it does not know',
      { errorText: 'net::ERR_FAILED', blockedReason: 'some-new-reason' },
      'net::ERR_FAILED (blocked: some-new-reason)',
    ],
    [
      'only errorText when the reasons are malformed',
      { errorText: 'net::ERR_FAILED', blockedReason: 7, corsErrorStatus: 'x' },
      'net::ERR_FAILED',
    ],
  ])('records %s', (_name, params, expected) => {
    expect(failWith(params)).toBe(expected);
  });
});

describe('NetworkCapturer redirects', () => {
  // Chrome reuses one requestId for every hop of a redirect chain; each later hop's
  // requestWillBeSent carries the previous hop's response as `redirectResponse`.
  function header(headers: { name: string; value: string }[], name: string): string | undefined {
    return headers.find((h) => h.name.toLowerCase() === name)?.value;
  }

  it.each(['before', 'after', 'split'])(
    'pairs ExtraInfo with its redirect hop when delivered %s the base events',
    async (order) => {
      const send = vi.fn(async () => ({ body: 'final response', base64Encoded: false }));
      const { cap, emitted } = makeCapturer({ send });
      const info = (kind: 'request' | 'response', hop: string) =>
        cap.handle(1, kind === 'request'
          ? 'Network.requestWillBeSentExtraInfo'
          : 'Network.responseReceivedExtraInfo', {
          requestId: 'ordered',
          headers: { [`X-${kind}-Hop`]: hop },
          ...(kind === 'response' ? { statusCode: hop === 'first' ? 302 : 200 } : {}),
        });
      if (order !== 'after') {
        info('request', 'first');
        info('request', 'final');
      }
      if (order === 'before') {
        info('response', 'first');
        info('response', 'final');
      }
      cap.handle(1, 'Network.requestWillBeSent', {
        requestId: 'ordered',
        request: { method: 'POST', url: 'https://app.example/login', headers: {}, postData: 'name=alice' },
      });
      cap.handle(1, 'Network.requestWillBeSent', {
        requestId: 'ordered',
        request: { method: 'GET', url: 'https://app.example/cached', headers: {} },
        redirectHasExtraInfo: true,
        redirectResponse: { status: 302, headers: { Location: '/cached' } },
      });
      cap.handle(1, 'Network.requestWillBeSent', {
        requestId: 'ordered',
        request: { method: 'GET', url: 'https://app.example/final', headers: {} },
        redirectHasExtraInfo: false,
        redirectResponse: { status: 307, headers: { Location: '/final' } },
      });
      cap.handle(1, 'Network.responseReceived', {
        requestId: 'ordered',
        hasExtraInfo: true,
        response: { status: 200, headers: {}, mimeType: 'text/plain' },
      });
      cap.handle(1, 'Network.loadingFinished', { requestId: 'ordered' });
      // Headers must not delay fetching the body, which CDP can evict.
      expect(send).toHaveBeenCalledWith(1, 'Network.getResponseBody', { requestId: 'ordered' });
      await Promise.resolve();
      await Promise.resolve();
      if (order !== 'before') expect(emitted).toHaveLength(0);
      if (order === 'after') {
        info('request', 'first');
        info('request', 'final');
      }
      if (order !== 'before') {
        info('response', 'first');
        info('response', 'final');
      }
      await vi.waitFor(() => expect(emitted).toHaveLength(3));
      const hops = emitted.map(payloadOf);
      expect(hops.map((p) => [
        p.url, p.status,
        header(p.requestHeaders, 'x-request-hop'),
        header(p.responseHeaders, 'x-response-hop'),
      ])).toEqual([
        ['https://app.example/login', 302, 'first', 'first'],
        ['https://app.example/cached', 307, undefined, undefined],
        ['https://app.example/final', 200, 'final', 'final'],
      ]);
      expect(hops[0]!.requestBody?.text).toBe('name=alice');
      expect(hops[1]!.requestBody).toBeUndefined();
      expect(hops[2]!.requestBody).toBeUndefined();
      expect(hops[2]!.responseBody?.text).toBe('final response');
      expect(header(hops[2]!.responseHeaders, 'location')).toBeUndefined();
    },
  );

  it('keeps available extra headers when a request fails without responseReceived', () => {
    const { cap, emitted } = makeCapturer();
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: 'cors',
      request: { method: 'GET', url: 'https://app.example/blocked', headers: {} },
    });
    cap.handle(1, 'Network.responseReceivedExtraInfo', {
      requestId: 'cors', statusCode: 403, headers: { 'X-Blocked': 'cors' },
    });
    cap.handle(1, 'Network.loadingFailed', { requestId: 'cors', errorText: 'net::ERR_FAILED' });
    expect(emitted).toHaveLength(1);
    expect(payloadOf(emitted[0]!)).toMatchObject({ status: 403, failed: true });
    expect(header(payloadOf(emitted[0]!).responseHeaders, 'x-blocked')).toBe('cors');
  });

  it('drops unpaired extra headers on reset', () => {
    const { cap, emitted } = makeCapturer();
    cap.handle(1, 'Network.requestWillBeSentExtraInfo', {
      requestId: 'reused', headers: { 'X-Old-Session': 'old' },
    });
    cap.reset();
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: 'reused',
      request: { method: 'GET', url: 'https://app.example/new', headers: {} },
    });
    cap.handle(1, 'Network.loadingFailed', { requestId: 'reused', errorText: 'net::ERR_ABORTED' });
    expect(emitted).toHaveLength(1);
    expect(header(payloadOf(emitted[0]!).requestHeaders, 'x-old-session')).toBeUndefined();
  });

  it('emits the 302 hop and the follow-up GET as separate requests', async () => {
    const { cap, emitted } = makeCapturer({
      send: vi.fn(async () => ({ body: '<h1>Dashboard</h1>', base64Encoded: false })),
    });
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: 'nav-1',
      request: {
        method: 'POST',
        url: 'https://app.example.com/login',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        postData: 'username=alice',
      },
      type: 'Document',
    });
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: 'nav-1',
      request: { method: 'GET', url: 'https://app.example.com/dashboard', headers: {} },
      redirectResponse: {
        status: 302,
        statusText: 'Found',
        headers: { Location: '/dashboard' },
        mimeType: 'text/html',
        fromDiskCache: true,
      },
      type: 'Document',
    });
    cap.handle(1, 'Network.responseReceived', {
      requestId: 'nav-1',
      response: { status: 200, headers: { 'Content-Type': 'text/html' }, mimeType: 'text/html' },
      type: 'Document',
    });
    cap.handle(1, 'Network.loadingFinished', { requestId: 'nav-1' });
    await vi.waitFor(() => expect(emitted).toHaveLength(2));

    const [hop1, hop2] = emitted.map(payloadOf);
    expect(hop1).toMatchObject({ method: 'POST', url: 'https://app.example.com/login', status: 302 });
    expect(hop1!.requestBody?.present).toBe(true);
    expect(header(hop1!.responseHeaders, 'location')).toBe('/dashboard');
    expect(hop1).toMatchObject({ mime: 'text/html', fromCache: true });

    expect(hop2).toMatchObject({ method: 'GET', url: 'https://app.example.com/dashboard', status: 200 });
    expect(hop2!.requestBody?.present ?? false).toBe(false);
    expect(header(hop2!.requestHeaders, 'content-type')).toBeUndefined();
    expect(header(hop2!.responseHeaders, 'location')).toBeUndefined();
  });

  it('emits every hop of a multi-redirect chain in order', async () => {
    const { cap, emitted } = makeCapturer();
    const hop = (url: string, redirectStatus?: number) =>
      cap.handle(1, 'Network.requestWillBeSent', {
        requestId: 'nav-2',
        request: { method: 'GET', url, headers: {} },
        ...(redirectStatus ? { redirectResponse: { status: redirectStatus, headers: {} } } : {}),
      });
    hop('https://a.example/old');
    hop('https://a.example/new', 301);
    hop('https://a.example/final', 302);
    cap.handle(1, 'Network.responseReceived', { requestId: 'nav-2', response: { status: 200, headers: {} } });
    cap.handle(1, 'Network.loadingFinished', { requestId: 'nav-2' });
    await vi.waitFor(() => expect(emitted).toHaveLength(3));

    expect(emitted.map(payloadOf).map((p) => [p.url, p.status])).toEqual([
      ['https://a.example/old', 301],
      ['https://a.example/new', 302],
      ['https://a.example/final', 200],
    ]);
  });
  it('keeps hop order when an earlier hop is still storing its request body', async () => {
    let finishStore!: (id: string) => void;
    const storeBodyAsset = vi.fn(
      () => new Promise<string>((resolve) => (finishStore = resolve)),
    );
    const send = vi.fn(async () => ({ body: '{"ok":true}', base64Encoded: false }));
    const { cap, emitted } = makeCapturer({
      getSettings: () => ({ ...SETTINGS, captureApiSpec: true }),
      storeBodyAsset,
      send,
    });
    const json = { 'content-type': 'application/json' };
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: 'nav-3',
      request: {
        method: 'POST',
        url: 'https://api.example.com/v1/upload',
        headers: json,
        postData: `{"data":"${'x'.repeat(100 * 1024)}"}`,
      },
      type: 'XHR',
    });
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: 'nav-3',
      request: { method: 'GET', url: 'https://api.example.com/v1/result', headers: {} },
      redirectResponse: { status: 303, headers: { Location: '/v1/result' } },
      type: 'XHR',
    });
    cap.handle(1, 'Network.responseReceived', {
      requestId: 'nav-3',
      response: { status: 200, headers: json, mimeType: 'application/json' },
    });
    cap.handle(1, 'Network.loadingFinished', { requestId: 'nav-3' });
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    // The GET is done, but must not land ahead of the POST still being stored.
    expect(emitted).toHaveLength(0);

    finishStore('asset-post');
    await vi.waitFor(() => expect(emitted).toHaveLength(2));
    const [hop1, hop2] = emitted.map(payloadOf);
    expect(hop1).toMatchObject({ method: 'POST', status: 303 });
    expect(hop1!.requestBody?.assetId).toBe('asset-post');
    expect(hop2).toMatchObject({ method: 'GET', status: 200 });
  });

  it('drops queued hops when a new recording starts before storage settles', async () => {
    let finishStore!: (id: string) => void;
    const storeBodyAsset = vi.fn(
      () => new Promise<string>((resolve) => (finishStore = resolve)),
    );
    const { cap, emitted } = makeCapturer({
      getSettings: () => ({ ...SETTINGS, captureApiSpec: true }),
      storeBodyAsset,
    });
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: 'nav-4',
      request: {
        method: 'POST',
        url: 'https://api.example.com/v1/upload',
        headers: { 'content-type': 'application/json' },
        postData: `{"data":"${'x'.repeat(100 * 1024)}"}`,
      },
      type: 'XHR',
    });
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: 'nav-4',
      request: { method: 'GET', url: 'https://api.example.com/v1/result', headers: {} },
      redirectResponse: { status: 303, headers: {} },
      type: 'XHR',
    });
    cap.handle(1, 'Network.loadingFailed', { requestId: 'nav-4', errorText: 'net::ERR_ABORTED' });
    expect(storeBodyAsset).toHaveBeenCalled();

    cap.reset(); // next recording starts
    finishStore('asset-old');
    await new Promise((r) => setTimeout(r, 0));
    expect(emitted).toHaveLength(0);
  });
});

describe('NetworkCapturer timing phases', () => {
  // CDP ResourceTiming offsets are ms after requestTime (seconds, monotonic).
  const NEW_CONNECTION = {
    requestTime: 100.002,
    proxyStart: -1,
    proxyEnd: -1,
    dnsStart: 1,
    dnsEnd: 11,
    connectStart: 11,
    connectEnd: 41,
    sslStart: 21,
    sslEnd: 41,
    sendStart: 41.4,
    sendEnd: 42.4,
    receiveHeadersEnd: 142.4,
  };

  async function capture(
    response: Record<string, unknown>,
  ): Promise<NetRequestPayload> {
    const { cap, emitted } = makeCapturer({
      send: vi.fn(async () => ({ body: '{}', base64Encoded: false })),
    });
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: 't-1',
      request: { method: 'GET', url: 'https://api.example.com/orders', headers: {} },
      timestamp: 100,
      wallTime: 1_700_000_000,
      type: 'Fetch',
    });
    cap.handle(1, 'Network.responseReceived', {
      requestId: 't-1',
      response: { status: 200, headers: {}, mimeType: 'application/json', ...response },
      type: 'Fetch',
    });
    cap.handle(1, 'Network.loadingFinished', { requestId: 't-1', timestamp: 100.18 });
    await vi.waitFor(() => expect(emitted).toHaveLength(1));
    return payloadOf(emitted[0]!);
  }

  it('records where the time went on a new connection, and the protocol', async () => {
    const p = await capture({ protocol: 'h2', timing: NEW_CONNECTION });
    expect(p.protocol).toBe('h2');
    expect(p.timing).toEqual({
      startedAt: 1_700_000_000_000,
      durationMs: 180,
      // Queued 2 ms before requestTime, then 1 ms before DNS started.
      phases: { blocked: 3, dns: 10, connect: 30, ssl: 20, send: 1, wait: 100 },
    });
  });

  it('marks phases a reused connection skipped as -1', async () => {
    const p = await capture({
      timing: {
        ...NEW_CONNECTION,
        dnsStart: -1,
        dnsEnd: -1,
        connectStart: -1,
        connectEnd: -1,
        sslStart: -1,
        sslEnd: -1,
      },
    });
    expect(p.timing?.phases).toEqual({
      blocked: 43,
      dns: -1,
      connect: -1,
      ssl: -1,
      send: 1,
      wait: 100,
    });
  });

  it('records no phases when nothing went over the network', async () => {
    const noTiming = await capture({});
    expect(noTiming.timing).toEqual({ startedAt: 1_700_000_000_000, durationMs: 180 });
    expect(noTiming.protocol).toBeUndefined();

    const notSent = await capture({ timing: { ...NEW_CONNECTION, sendStart: -1 } });
    expect(notSent.timing?.phases).toBeUndefined();
  });

  it('keeps the phases of each redirect hop', async () => {
    const { cap, emitted } = makeCapturer();
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: 'r-1',
      request: { method: 'GET', url: 'https://example.com/old', headers: {} },
      timestamp: 50,
    });
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: 'r-1',
      request: { method: 'GET', url: 'https://example.com/new', headers: {} },
      timestamp: 50.2,
      redirectResponse: {
        status: 301,
        headers: {},
        protocol: 'http/1.1',
        timing: { ...NEW_CONNECTION, requestTime: 50 },
      },
    });
    cap.handle(1, 'Network.loadingFailed', {
      requestId: 'r-1',
      errorText: 'net::ERR_ABORTED',
    });
    await vi.waitFor(() => expect(emitted).toHaveLength(2));

    const [hop1, hop2] = emitted.map(payloadOf);
    expect(hop1!.protocol).toBe('http/1.1');
    expect(hop1!.timing).toMatchObject({
      durationMs: 200,
      phases: { blocked: 1, dns: 10, connect: 30, ssl: 20, send: 1, wait: 100 },
    });
    expect(hop2!.protocol).toBeUndefined();
    expect(hop2!.timing?.phases).toBeUndefined();
  });
});

describe('NetworkCapturer unfinished responses', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function sendRequestAndResponse(
    cap: NetworkCapturer,
    tabId: number,
    requestId: string,
    opts: {
      url?: string;
      status: number;
      hasExtraInfo?: boolean;
      reqHeaders?: Record<string, string>;
      respHeaders?: Record<string, string>;
      postData?: string;
      method?: string;
      type?: string;
    },
  ): void {
    cap.handle(tabId, 'Network.requestWillBeSent', {
      requestId,
      request: {
        method: opts.method ?? (opts.postData ? 'POST' : 'GET'),
        url: opts.url ?? `https://api.example.com/${requestId}`,
        headers: opts.reqHeaders ?? {},
        ...(opts.postData !== undefined ? { postData: opts.postData } : {}),
      },
      type: opts.type ?? 'Fetch',
      wallTime: Date.now() / 1000,
    });
    cap.handle(tabId, 'Network.responseReceived', {
      requestId,
      hasExtraInfo: opts.hasExtraInfo ?? false,
      response: {
        status: opts.status,
        headers: opts.respHeaders ?? { 'content-type': 'application/json' },
        mimeType: 'application/json',
      },
      type: opts.type ?? 'Fetch',
    });
  }

  it('emits an unfinished >=400 response 5s after responseReceived with response time, no body fetch, no failed flag, and no duration', () => {
    const send = vi.fn(async () => ({ body: 'should-not-read', base64Encoded: false }));
    const { cap, emitted } = makeCapturer({ send });
    const responseAt = Date.now();
    sendRequestAndResponse(cap, 1, 'err-500', { status: 500 });

    vi.advanceTimersByTime(4_999);
    expect(emitted).toHaveLength(0);

    vi.advanceTimersByTime(1);
    expect(emitted).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
    expect(emitted[0]!.at).toBe(responseAt);
    expect(emitted[0]!.tabId).toBe(1);
    const p = payloadOf(emitted[0]!);
    expect(p.status).toBe(500);
    expect(p.responseBody).toEqual({ present: false });
    expect(p.failed).toBeUndefined();
    expect(p.timing?.durationMs).toBeUndefined();
  });

  it('keeps the normal path when loadingFinished arrives just before the 5s timer', async () => {
    const send = vi.fn(async () => ({ body: '{"err":"boom"}', base64Encoded: false }));
    const { cap, emitted } = makeCapturer({ send });
    sendRequestAndResponse(cap, 1, 'err-normal', { status: 400 });

    vi.advanceTimersByTime(4_900);
    expect(emitted).toHaveLength(0);

    cap.handle(1, 'Network.loadingFinished', { requestId: 'err-normal' });
    await vi.runAllTimersAsync();

    expect(send).toHaveBeenCalledTimes(1);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.at).toBeUndefined();
    expect(payloadOf(emitted[0]!).responseBody).toMatchObject({
      present: true,
      text: '{"err":"boom"}',
    });
  });

  it('extends the 5s error timer on Network.dataReceived while keeping original response at', () => {
    const { cap, emitted } = makeCapturer();
    const responseAt = Date.now();
    sendRequestAndResponse(cap, 1, 'err-slow', { status: 503 });

    vi.advanceTimersByTime(3_000);
    cap.handle(1, 'Network.dataReceived', { requestId: 'err-slow', dataLength: 128 });
    vi.advanceTimersByTime(4_999);
    expect(emitted).toHaveLength(0);

    vi.advanceTimersByTime(1);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.at).toBe(responseAt);
    expect(payloadOf(emitted[0]!).responseBody).toEqual({ present: false });
  });

  it('ignores late loadingFinished, loadingFailed, dataReceived, responseReceived and ExtraInfo after timer emit', () => {
    const send = vi.fn(async () => ({ body: 'late', base64Encoded: false }));
    const { cap, emitted } = makeCapturer({ send });
    sendRequestAndResponse(cap, 1, 'err-late', { status: 500, hasExtraInfo: true });

    vi.advanceTimersByTime(5_000);
    expect(emitted).toHaveLength(1);

    cap.handle(1, 'Network.dataReceived', { requestId: 'err-late', dataLength: 10 });
    cap.handle(1, 'Network.requestWillBeSentExtraInfo', {
      requestId: 'err-late',
      headers: { 'X-Late': '1' },
    });
    cap.handle(1, 'Network.responseReceivedExtraInfo', {
      requestId: 'err-late',
      statusCode: 500,
      headers: { 'X-Late': '1' },
    });
    cap.handle(1, 'Network.responseReceived', {
      requestId: 'err-late',
      hasExtraInfo: false,
      response: { status: 500, headers: {} },
    });
    cap.handle(1, 'Network.loadingFinished', { requestId: 'err-late' });
    cap.handle(1, 'Network.loadingFailed', { requestId: 'err-late', errorText: 'net::ERR_ABORTED' });

    vi.advanceTimersByTime(10_000);
    cap.flushOpen();
    expect(emitted).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
  });

  it('does not use a timer for non-error responses and flushes them on stop', () => {
    const send = vi.fn(async () => ({ body: 'ok', base64Encoded: false }));
    const { cap, emitted } = makeCapturer({ send });
    const responseAt = Date.now();
    sendRequestAndResponse(cap, 1, 'ok-200', { status: 200 });

    vi.advanceTimersByTime(60_000);
    expect(emitted).toHaveLength(0);

    cap.flushPendingErrors();
    expect(emitted).toHaveLength(0);

    cap.flushOpen();
    expect(emitted).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
    expect(emitted[0]!.at).toBe(responseAt);
    expect(payloadOf(emitted[0]!)).toMatchObject({
      status: 200,
      responseBody: { present: false },
    });
    expect(payloadOf(emitted[0]!).failed).toBeUndefined();
    expect(payloadOf(emitted[0]!).timing?.durationMs).toBeUndefined();
  });

  it('flushes pending error responses immediately before pause', () => {
    let paused = false;
    const { cap, emitted } = makeCapturer({ isPaused: () => paused });
    const responseAt = Date.now();
    sendRequestAndResponse(cap, 1, 'err-before-pause', { status: 500 });

    vi.advanceTimersByTime(1_000);
    cap.flushPendingErrors();
    paused = true;

    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.at).toBe(responseAt);
    expect(payloadOf(emitted[0]!).responseBody).toEqual({ present: false });
  });

  it('never records unfinished responses that arrive while paused, but keeps normal completion after resume', async () => {
    let paused = false;
    const send = vi.fn(async () => ({ body: 'normal-body', base64Encoded: false }));
    const { cap, emitted } = makeCapturer({ send, isPaused: () => paused });
    paused = true;
    sendRequestAndResponse(cap, 1, 'paused-unfinished-err', { status: 500 });
    sendRequestAndResponse(cap, 1, 'paused-unfinished-ok', { status: 200 });

    vi.advanceTimersByTime(10_000);
    expect(emitted).toHaveLength(0);

    paused = false;
    vi.advanceTimersByTime(10_000);
    cap.flushOpen();
    expect(emitted).toHaveLength(0);

    // Normal completion after resume behaves as on main (not blocked by receivedWhilePaused).
    paused = true;
    sendRequestAndResponse(cap, 1, 'paused-normal-after-resume', { status: 200 });
    paused = false;
    cap.handle(1, 'Network.loadingFinished', { requestId: 'paused-normal-after-resume' });
    await vi.runAllTimersAsync();

    expect(send).toHaveBeenCalledWith(1, 'Network.getResponseBody', {
      requestId: 'paused-normal-after-resume',
    });
    expect(emitted).toHaveLength(1);
    expect(payloadOf(emitted[0]!)).toMatchObject({
      requestId: 'paused-normal-after-resume',
      status: 200,
      responseBody: { present: true, text: 'normal-body' },
    });
  });

  it('flushes completed requests blocked on missing ExtraInfo at stop and detach, keeping body, duration, failure and response time', async () => {
    const send = vi.fn(async () => ({ body: '{"saved":true}', base64Encoded: false }));
    const { cap, emitted } = makeCapturer({ send });

    const okAt = Date.now();
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: 'done-missing-extra',
      request: { method: 'GET', url: 'https://api.example.com/done', headers: {} },
      timestamp: 10,
      wallTime: okAt / 1000,
    });
    cap.handle(1, 'Network.responseReceived', {
      requestId: 'done-missing-extra',
      hasExtraInfo: true,
      response: { status: 200, headers: { 'content-type': 'application/json' }, mimeType: 'application/json' },
    });
    cap.handle(1, 'Network.loadingFinished', { requestId: 'done-missing-extra', timestamp: 10.25 });

    vi.advanceTimersByTime(500);
    const failAt = Date.now();
    cap.handle(2, 'Network.requestWillBeSent', {
      requestId: 'fail-missing-extra',
      request: { method: 'GET', url: 'https://api.example.com/fail', headers: {} },
    });
    cap.handle(2, 'Network.responseReceived', {
      requestId: 'fail-missing-extra',
      hasExtraInfo: true,
      response: { status: 500, headers: {} },
    });
    cap.handle(2, 'Network.loadingFailed', {
      requestId: 'fail-missing-extra',
      errorText: 'net::ERR_FAILED',
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(emitted).toHaveLength(0);

    cap.flushTab(2);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.at).toBe(failAt);
    expect(payloadOf(emitted[0]!)).toMatchObject({
      requestId: 'fail-missing-extra',
      failed: true,
      failureReason: 'net::ERR_FAILED',
    });

    cap.flushOpen();
    expect(emitted).toHaveLength(2);
    expect(emitted[1]!.at).toBe(okAt);
    expect(payloadOf(emitted[1]!)).toMatchObject({
      requestId: 'done-missing-extra',
      status: 200,
      responseBody: { present: true, text: '{"saved":true}' },
      timing: { durationMs: 250 },
    });
  });

  it('never applies queued ExtraInfo to a hop with hasExtraInfo === false when flushing', () => {
    const { cap, emitted } = makeCapturer();
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: 'redir-extra',
      request: { method: 'GET', url: 'https://api.example.com/first', headers: {} },
    });
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: 'redir-extra',
      request: { method: 'GET', url: 'https://api.example.com/cached-hop', headers: {} },
      redirectHasExtraInfo: true,
      redirectResponse: { status: 302, headers: { Location: '/cached-hop' } },
    });
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: 'redir-extra',
      request: { method: 'GET', url: 'https://api.example.com/final-hop', headers: {} },
      redirectHasExtraInfo: false,
      redirectResponse: { status: 307, headers: { Location: '/final-hop' } },
    });
    cap.handle(1, 'Network.responseReceived', {
      requestId: 'redir-extra',
      hasExtraInfo: true,
      response: { status: 500, headers: {} },
    });
    // responseExtraInfo never arrives, so drainHttp stalls at hop 1 leaving
    // both queued request ExtraInfo entries (for hop 1 and hop 3) unconsumed.
    cap.handle(1, 'Network.requestWillBeSentExtraInfo', {
      requestId: 'redir-extra',
      headers: { 'X-Hop': 'first' },
    });
    cap.handle(1, 'Network.requestWillBeSentExtraInfo', {
      requestId: 'redir-extra',
      headers: { 'X-Hop': 'final' },
    });

    vi.advanceTimersByTime(5_000);
    expect(emitted).toHaveLength(3);
    const [hop1, hop2, hop3] = emitted.map(payloadOf);
    expect(hop1!.requestHeaders.find((h) => h.name.toLowerCase() === 'x-hop')?.value).toBe('first');
    expect(hop2!.requestHeaders.find((h) => h.name.toLowerCase() === 'x-hop')).toBeUndefined();
    expect(hop3!.requestHeaders.find((h) => h.name.toLowerCase() === 'x-hop')?.value).toBe('final');
  });

  it('records a redirect chain ending in an unread error in hop order', () => {
    const { cap, emitted } = makeCapturer();
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: 'redir-err',
      request: { method: 'POST', url: 'https://api.example.com/start', headers: {} },
    });
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: 'redir-err',
      request: { method: 'GET', url: 'https://api.example.com/end', headers: {} },
      redirectHasExtraInfo: true,
      redirectResponse: { status: 302, headers: { Location: '/end' } },
    });
    const finalResponseAt = Date.now();
    cap.handle(1, 'Network.responseReceived', {
      requestId: 'redir-err',
      hasExtraInfo: true,
      response: { status: 502, headers: {} },
    });

    vi.advanceTimersByTime(5_000);
    expect(emitted).toHaveLength(2);
    expect(payloadOf(emitted[0]!)).toMatchObject({
      method: 'POST',
      url: 'https://api.example.com/start',
      status: 302,
    });
    expect(payloadOf(emitted[1]!)).toMatchObject({
      method: 'GET',
      url: 'https://api.example.com/end',
      status: 502,
      responseBody: { present: false },
    });
    expect(emitted[1]!.at).toBe(finalResponseAt);
  });

  it('stamps a blocked redirect hop with its redirect arrival time so it does not trail the final hop', () => {
    const { cap, emitted } = makeCapturer();
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: 'redir-at',
      request: { method: 'GET', url: 'https://api.example.com/old', headers: {} },
    });
    const redirectAt = Date.now();
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: 'redir-at',
      request: { method: 'GET', url: 'https://api.example.com/new', headers: {} },
      redirectHasExtraInfo: true,
      redirectResponse: { status: 302, headers: { Location: '/new' } },
    });
    vi.advanceTimersByTime(250);
    const finalResponseAt = Date.now();
    cap.handle(1, 'Network.responseReceived', {
      requestId: 'redir-at',
      hasExtraInfo: true,
      response: { status: 500, headers: {} },
    });

    vi.advanceTimersByTime(5_000);
    expect(emitted).toHaveLength(2);
    expect(emitted[0]!.at).toBe(redirectAt);
    expect(emitted[1]!.at).toBe(finalResponseAt);
    expect(emitted[0]!.at).toBeLessThanOrEqual(emitted[1]!.at!);
  });

  it('flushes only the detaching tab and leaves another tab untouched', () => {
    const { cap, emitted } = makeCapturer();
    const t0 = Date.now();
    sendRequestAndResponse(cap, 1, 'tab1-ok', { status: 200 });
    sendRequestAndResponse(cap, 2, 'tab2-err', { status: 500 });

    vi.advanceTimersByTime(2_000);
    cap.flushTab(1);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.tabId).toBe(1);
    expect(emitted[0]!.at).toBe(t0);

    vi.advanceTimersByTime(2_999);
    expect(emitted).toHaveLength(1);

    vi.advanceTimersByTime(1);
    expect(emitted).toHaveLength(2);
    expect(emitted[1]!.tabId).toBe(2);
    expect(emitted[1]!.at).toBe(t0);
  });

  it('does not wait for missing ExtraInfo at stop or detach', () => {
    const { cap, emitted } = makeCapturer();
    sendRequestAndResponse(cap, 1, 'missing-extra-stop', { status: 200, hasExtraInfo: true });
    sendRequestAndResponse(cap, 2, 'missing-extra-detach', { status: 200, hasExtraInfo: true });

    cap.flushTab(2);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.tabId).toBe(2);
    expect(payloadOf(emitted[0]!).responseBody).toEqual({ present: false });

    cap.flushOpen();
    expect(emitted).toHaveLength(2);
    expect(emitted[1]!.tabId).toBe(1);
    expect(payloadOf(emitted[1]!).responseBody).toEqual({ present: false });
  });

  it('leaves requests with no response untouched on flushTab and flushPendingErrors', () => {
    const { cap, emitted } = makeCapturer();
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId: 'no-resp',
      request: { method: 'GET', url: 'https://api.example.com/hanging', headers: {} },
    });
    cap.flushTab(1);
    cap.flushPendingErrors();
    cap.flushOpen();
    expect(emitted).toHaveLength(0);
  });

  it('clears all pending timers on reset and preserves external pause state', () => {
    let paused = true;
    const { cap, emitted } = makeCapturer({ isPaused: () => paused });
    paused = false;
    sendRequestAndResponse(cap, 1, 'old-err', { status: 500 });
    paused = true;
    cap.reset();

    vi.advanceTimersByTime(10_000);
    cap.flushOpen();
    expect(emitted).toHaveLength(0);

    // External pause state survives reset (e.g. rehydrate() sets paused then resets).
    sendRequestAndResponse(cap, 1, 'still-paused-err', { status: 500 });
    vi.advanceTimersByTime(5_000);
    expect(emitted).toHaveLength(0);

    paused = false;
    sendRequestAndResponse(cap, 1, 'new-err', { status: 500 });
    vi.advanceTimersByTime(5_000);
    expect(emitted).toHaveLength(1);
    expect(payloadOf(emitted[0]!).url).toContain('new-err');
  });

  it('continues flushing remaining requests if one record throws', () => {
    let calls = 0;
    const { cap, emitted } = makeCapturer({
      getSettings: () => {
        calls += 1;
        if (calls === 1) throw new Error('settings exploded');
        return SETTINGS;
      },
    });
    sendRequestAndResponse(cap, 1, 'bad-req', { status: 200 });
    sendRequestAndResponse(cap, 1, 'good-req', { status: 200 });

    cap.flushOpen();
    expect(emitted).toHaveLength(1);
    expect(payloadOf(emitted[0]!).requestId).toBe('good-req');
  });

  it('redacts secrets in URL, headers, and request body when flushing unfinished responses', () => {
    const { cap, emitted } = makeCapturer();
    sendRequestAndResponse(cap, 1, 'secret-req', {
      status: 500,
      url: 'https://api.example.com/pay?token=SUPER_SECRET_TOKEN&ok=1',
      reqHeaders: { Authorization: 'Bearer HEADER_SECRET', 'content-type': 'application/json' },
      postData: '{"password":"BODY_SECRET","user":"alice"}',
    });

    vi.advanceTimersByTime(5_000);
    expect(emitted).toHaveLength(1);
    const p = payloadOf(emitted[0]!);
    expect(p.url).not.toContain('SUPER_SECRET_TOKEN');
    expect(p.url).toContain('ok=1');
    expect(p.requestHeaders.find((h) => h.name.toLowerCase() === 'authorization')?.value).toBe('«redacted»');
    expect(p.requestBody?.text).not.toContain('BODY_SECRET');
    expect(p.responseBody).toEqual({ present: false });
  });

  it('waitForEmits waits for an unfinished response storing an API-spec request body', async () => {
    let finishStore!: (id: string) => void;
    const storeBodyAsset = vi.fn(
      () => new Promise<string>((resolve) => (finishStore = resolve)),
    );
    const { cap, emitted } = makeCapturer({
      getSettings: () => ({ ...SETTINGS, captureApiSpec: true }),
      storeBodyAsset,
    });
    sendRequestAndResponse(cap, 1, 'api-unfinished', {
      status: 200,
      reqHeaders: { 'content-type': 'application/json' },
      postData: `{"data":"${'x'.repeat(100 * 1024)}"}`,
      type: 'XHR',
    });
    cap.flushOpen();
    expect(emitted).toHaveLength(0);

    let done = false;
    const waiting = cap.waitForEmits().then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);

    finishStore('asset-unfinished-req');
    await waiting;
    expect(done).toBe(true);
    expect(emitted).toHaveLength(1);
    expect(payloadOf(emitted[0]!)).toMatchObject({
      status: 200,
      requestBody: { assetId: 'asset-unfinished-req' },
      responseBody: { present: false },
    });
  });
});

describe('NetworkCapturer paused redirects', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function header(
    headers: { name: string; value: string }[],
    name: string,
  ): string | undefined {
    return headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value;
  }

  function startHop(
    cap: NetworkCapturer,
    requestId: string,
    url: string,
    redirect?: { status: number; redirectHasExtraInfo: boolean },
  ): void {
    cap.handle(1, 'Network.requestWillBeSent', {
      requestId,
      request: { method: 'GET', url, headers: {} },
      ...(redirect
        ? {
            redirectHasExtraInfo: redirect.redirectHasExtraInfo,
            redirectResponse: { status: redirect.status, headers: { Location: url } },
          }
        : {}),
    });
  }

  function finalResponse(
    cap: NetworkCapturer,
    requestId: string,
    status: number,
    hasExtraInfo = false,
  ): void {
    cap.handle(1, 'Network.responseReceived', {
      requestId,
      hasExtraInfo,
      response: { status, headers: {} },
    });
  }

  function extraInfo(
    cap: NetworkCapturer,
    requestId: string,
    hop: string,
    statusCode: number,
  ): void {
    cap.handle(1, 'Network.requestWillBeSentExtraInfo', {
      requestId,
      headers: { 'X-Req-Hop': hop },
    });
    cap.handle(1, 'Network.responseReceivedExtraInfo', {
      requestId,
      statusCode,
      headers: { 'X-Resp-Hop': hop },
    });
  }

  function flush(cap: NetworkCapturer, how: 'stop' | 'detach'): void {
    if (how === 'stop') cap.flushOpen();
    else cap.flushTab(1);
  }

  it.each(['stop', 'detach'] as const)(
    'emits nothing on %s when the whole redirect chain arrived during a pause',
    (how) => {
      let paused = true;
      const { cap, emitted } = makeCapturer({ isPaused: () => paused });

      startHop(cap, 'r-paused-all', 'https://app.example/start');
      startHop(cap, 'r-paused-all', 'https://app.example/final', {
        status: 302,
        redirectHasExtraInfo: true,
      });
      finalResponse(cap, 'r-paused-all', 200, true);
      paused = false;
      flush(cap, how);

      expect(emitted).toHaveLength(0);
    },
  );

  it.each(['stop', 'detach'] as const)(
    'emits only the active 200 with its own headers on %s after a paused 302',
    (how) => {
      let paused = true;
      const { cap, emitted } = makeCapturer({ isPaused: () => paused });

      startHop(cap, 'r-p302-a200', 'https://app.example/start');
      startHop(cap, 'r-p302-a200', 'https://app.example/final', {
        status: 302,
        redirectHasExtraInfo: true,
      });
      // Queue request ExtraInfo for both hops while withholding responseExtraInfo
      // so drainHttp stalls at hop 1 and flushChain must consume hop 1's header without leaking it.
      cap.handle(1, 'Network.requestWillBeSentExtraInfo', {
        requestId: 'r-p302-a200',
        headers: { 'X-Req-Hop': 'hop1-paused' },
      });
      cap.handle(1, 'Network.requestWillBeSentExtraInfo', {
        requestId: 'r-p302-a200',
        headers: { 'X-Req-Hop': 'hop2-active' },
      });
      paused = false;
      finalResponse(cap, 'r-p302-a200', 200, true);
      flush(cap, how);

      expect(emitted).toHaveLength(1);
      const p = payloadOf(emitted[0]!);
      expect(p).toMatchObject({ url: 'https://app.example/final', status: 200 });
      expect(header(p.requestHeaders, 'x-req-hop')).toBe('hop2-active');
      expect(header(p.responseHeaders, 'x-resp-hop')).toBeUndefined();
    },
  );

  it.each(['stop', 'detach'] as const)(
    'emits only the active 302 with its own headers on %s before a paused 200',
    (how) => {
      let paused = false;
      const { cap, emitted } = makeCapturer({ isPaused: () => paused });

      startHop(cap, 'r-a302-p200', 'https://app.example/start');
      startHop(cap, 'r-a302-p200', 'https://app.example/final', {
        status: 302,
        redirectHasExtraInfo: true,
      });
      cap.handle(1, 'Network.requestWillBeSentExtraInfo', {
        requestId: 'r-a302-p200',
        headers: { 'X-Req-Hop': 'hop1-active' },
      });
      cap.handle(1, 'Network.requestWillBeSentExtraInfo', {
        requestId: 'r-a302-p200',
        headers: { 'X-Req-Hop': 'hop2-paused' },
      });
      paused = true;
      finalResponse(cap, 'r-a302-p200', 200, true);
      flush(cap, how);

      expect(emitted).toHaveLength(1);
      const p = payloadOf(emitted[0]!);
      expect(p).toMatchObject({ url: 'https://app.example/start', status: 302 });
      expect(header(p.requestHeaders, 'x-req-hop')).toBe('hop1-active');
      expect(header(p.responseHeaders, 'x-resp-hop')).toBeUndefined();
    },
  );

  it('emits only the active unread 500 with its own headers on timer after a paused 302', () => {
    let paused = true;
    const { cap, emitted } = makeCapturer({ isPaused: () => paused });

    startHop(cap, 'r-p302-a500', 'https://app.example/start');
    startHop(cap, 'r-p302-a500', 'https://app.example/err', {
      status: 302,
      redirectHasExtraInfo: true,
    });
    // Queue request ExtraInfo for both hops while withholding responseExtraInfo so
    // flushChain runs on the 5s timer and must consume hop 1's pair without leaking it.
    cap.handle(1, 'Network.requestWillBeSentExtraInfo', {
      requestId: 'r-p302-a500',
      headers: { 'X-Req-Hop': 'hop1-paused' },
    });
    cap.handle(1, 'Network.requestWillBeSentExtraInfo', {
      requestId: 'r-p302-a500',
      headers: { 'X-Req-Hop': 'hop2-active-500' },
    });

    paused = false;
    finalResponse(cap, 'r-p302-a500', 500, true);

    vi.advanceTimersByTime(4_999);
    expect(emitted).toHaveLength(0);
    vi.advanceTimersByTime(1);

    expect(emitted).toHaveLength(1);
    const p = payloadOf(emitted[0]!);
    expect(p).toMatchObject({
      url: 'https://app.example/err',
      status: 500,
      responseBody: { present: false },
    });
    expect(header(p.requestHeaders, 'x-req-hop')).toBe('hop2-active-500');
    expect(header(p.responseHeaders, 'x-resp-hop')).toBeUndefined();
  });

  it('records a paused redirect chain normally when it finishes after resume', async () => {
    let paused = true;
    const send = vi.fn(async () => ({ body: 'final body', base64Encoded: false }));
    const { cap, emitted } = makeCapturer({ send, isPaused: () => paused });

    startHop(cap, 'r-normal-redir', 'https://app.example/start');
    startHop(cap, 'r-normal-redir', 'https://app.example/final', {
      status: 302,
      redirectHasExtraInfo: true,
    });
    finalResponse(cap, 'r-normal-redir', 200, true);

    paused = false;
    extraInfo(cap, 'r-normal-redir', 'first', 302);
    extraInfo(cap, 'r-normal-redir', 'final', 200);
    cap.handle(1, 'Network.loadingFinished', { requestId: 'r-normal-redir' });
    await vi.runAllTimersAsync();

    expect(emitted).toHaveLength(2);
    expect(emitted[0]!.at).toBeUndefined();
    expect(emitted[1]!.at).toBeUndefined();
    const [hop1, hop2] = emitted.map(payloadOf);
    expect(hop1).toMatchObject({ url: 'https://app.example/start', status: 302 });
    expect(header(hop1!.requestHeaders, 'x-req-hop')).toBe('first');
    expect(header(hop1!.responseHeaders, 'x-resp-hop')).toBe('first');
    expect(hop2).toMatchObject({
      url: 'https://app.example/final',
      status: 200,
      responseBody: { present: true, text: 'final body' },
    });
    expect(header(hop2!.requestHeaders, 'x-req-hop')).toBe('final');
    expect(header(hop2!.responseHeaders, 'x-resp-hop')).toBe('final');
  });

  it.each(['stop', 'detach', 'resume-stop'] as const)(
    'emits nothing on %s when a redirected request fails during a pause without a response',
    (end) => {
      let paused = true;
      const { cap, emitted } = makeCapturer({ isPaused: () => paused });

      startHop(cap, 'r-paused-fail', 'https://app.example/a');
      startHop(cap, 'r-paused-fail', 'https://app.example/b', {
        status: 302,
        redirectHasExtraInfo: true,
      });
      cap.handle(1, 'Network.loadingFailed', {
        requestId: 'r-paused-fail',
        errorText: 'net::ERR_FAILED',
      });
      if (end === 'resume-stop') paused = false;
      flush(cap, end === 'detach' ? 'detach' : 'stop');

      expect(emitted).toHaveLength(0);
    },
  );

  it('emits only the active 302 when the redirected request fails during a pause', () => {
    let paused = false;
    const { cap, emitted } = makeCapturer({ isPaused: () => paused });

    startHop(cap, 'r-active-302-paused-fail', 'https://app.example/a');
    startHop(cap, 'r-active-302-paused-fail', 'https://app.example/b', {
      status: 302,
      redirectHasExtraInfo: true,
    });
    paused = true;
    cap.handle(1, 'Network.loadingFailed', {
      requestId: 'r-active-302-paused-fail',
      errorText: 'net::ERR_FAILED',
    });
    cap.flushOpen();

    expect(emitted).toHaveLength(1);
    expect(payloadOf(emitted[0]!)).toMatchObject({
      url: 'https://app.example/a',
      status: 302,
    });
  });

  it.each([false, true])(
    'emits active 302 and active failure with the failure time after waiting a minute (pause before stop: %s)',
    (pauseBeforeStop) => {
      let paused = false;
      const { cap, emitted } = makeCapturer({ isPaused: () => paused });

      startHop(cap, 'r-active-fail-at', 'https://app.example/a');
      const redirectAt = Date.now();
      startHop(cap, 'r-active-fail-at', 'https://app.example/b', {
        status: 302,
        redirectHasExtraInfo: true,
      });
      vi.advanceTimersByTime(500);
      const failAt = Date.now();
      cap.handle(1, 'Network.loadingFailed', {
        requestId: 'r-active-fail-at',
        errorText: 'net::ERR_FAILED',
      });
      vi.advanceTimersByTime(60_000);
      if (pauseBeforeStop) {
        cap.flushPendingErrors();
        paused = true;
      }
      cap.flushOpen();

      expect(emitted).toHaveLength(2);
      expect(emitted[0]!.at).toBe(redirectAt);
      expect(emitted[1]!.at).toBe(failAt);
      if (pauseBeforeStop) {
        expect(emitted[0]!.fromFlush).toBe(true);
        expect(emitted[1]!.fromFlush).toBe(true);
      }
      expect(payloadOf(emitted[0]!)).toMatchObject({
        url: 'https://app.example/a',
        status: 302,
      });
      expect(payloadOf(emitted[1]!)).toMatchObject({
        url: 'https://app.example/b',
        failed: true,
        failureReason: 'net::ERR_FAILED',
      });
    },
  );
});

describe('NetworkCapturer responses without a known start', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([200, 500])(
    'does not emit a duplicate empty-URL record when a %i responseReceived repeats after finish',
    async (status) => {
      const { cap, emitted } = makeCapturer({
        send: vi.fn(async () => ({ body: 'ok', base64Encoded: false })),
      });
      const rid = `repeat-${status}`;
      cap.handle(1, 'Network.requestWillBeSent', {
        requestId: rid,
        request: { method: 'POST', url: `https://app.example/${rid}`, headers: {} },
      });
      const responseEvent = {
        requestId: rid,
        hasExtraInfo: false,
        response: { status, headers: {} },
      };
      cap.handle(1, 'Network.responseReceived', responseEvent);
      cap.handle(1, 'Network.loadingFinished', { requestId: rid });
      await vi.runAllTimersAsync();
      expect(emitted).toHaveLength(1);

      cap.handle(1, 'Network.responseReceived', responseEvent);
      vi.advanceTimersByTime(5_000);
      cap.flushOpen();

      expect(emitted).toHaveLength(1);
      expect(payloadOf(emitted[0]!)).toMatchObject({
        method: 'POST',
        url: `https://app.example/${rid}`,
        status,
      });
    },
  );

  it('skips a 500 response whose start was never seen after 5 seconds and on stop', () => {
    const { cap, emitted } = makeCapturer();
    cap.handle(1, 'Network.responseReceived', {
      requestId: 'orphan-500',
      hasExtraInfo: false,
      response: { status: 500, headers: {} },
    });

    vi.advanceTimersByTime(5_000);
    expect(emitted).toHaveLength(0);

    cap.flushOpen();
    expect(emitted).toHaveLength(0);
  });
});
