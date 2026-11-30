import { describe, expect, it, vi } from 'vitest';
import { REDACTED } from '@/lib/capture/redaction';
import { makeDefaultSettings } from '@/lib/session/settings';
import type { Asset, EventPayloadMap, EventType, Session, SessionEvent } from '@/lib/session/types';
import { parseReportScope, serializeReportScope, type SelectedReportScope } from './report-scope';
import { buildBundle } from './bundle';
import { prepareReportData, prepareReportFromParams, scopeDraftKey } from './report-data';
import { buildSelectedReportOpenApi, projectSelectedReport } from './selected-report';

const epoch = 1_800_000_000_000;
const session: Session = {
  id: 'recording',
  name: 'Final page title',
  startedAt: epoch,
  endedAt: epoch + 100,
  initialUrl: 'https://private.example/initial',
  tabs: [{ tabId: 1, title: 'Final page', url: 'https://private.example/final', role: 'primary', attached: false, attachedAt: epoch }],
  settings: { ...makeDefaultSettings(), captureApiSpec: true },
  status: 'stopped',
  counts: { note: 100 },
  assetBytes: 12345,
};

function range(startMs: number, endMs: number): SelectedReportScope {
  return { kind: 'range', startMs, endMs };
}

function event<K extends EventType>(id: string, t: number, type: K, payload: EventPayloadMap[K], tabId?: number): SessionEvent {
  return { id, sessionId: session.id, t, type, payload, tabId, importance: 1 } as SessionEvent;
}

function note(id: string, t: number, tabId?: number): SessionEvent {
  return event(id, t, 'note', { text: id }, tabId);
}

function request(id: string, t: number, start?: number, durationMs?: number, assetId = id): SessionEvent {
  return event(id, t, 'net-request', {
    requestId: id, method: 'GET', url: 'https://api.example/' + id, resourceType: 'Fetch',
    requestHeaders: [], responseHeaders: [], status: 200,
    timing: start === undefined ? undefined : { startedAt: epoch + start, durationMs, precision: 'unrounded' },
    responseBody: { present: true, mime: 'application/json', assetId },
  });
}

function voice(id: string, t: number, tStart: number, tEnd: number): SessionEvent {
  return event(id, t, 'voice-segment', {
    tStart, tEnd, transcript: id, assetId: 'audio', transcriptionGeneration: 42,
  });
}

function asset(id: string, kind: Asset['kind']): Asset {
  const blob = new Blob(['{"' + id + '":true}']);
  return { id, sessionId: session.id, kind, mime: 'application/json', blob, size: blob.size };
}

describe('report scope parameters', () => {
  it('round-trips range and defaults empty parameters to full recording', () => {
    const scope = range(0, 100);
    expect(parseReportScope(serializeReportScope(scope, session), session)).toEqual(scope);
    expect(parseReportScope(serializeReportScope({ kind: 'full' }, session), session)).toEqual({ kind: 'full' });
    expect(parseReportScope(new URLSearchParams('sessionId=recording'), session)).toEqual({ kind: 'full' });
  });

  it.each([
    'scope=range', 'startMs=0&endMs=1', 'scope=full&startMs=0&endMs=1',
    'scope=range&startMs=&endMs=1', 'scope=range&startMs=0&endMs=1%0A',
    'scope=range&startMs=0&endMs=NaN', 'scope=range&startMs=0&endMs=Infinity',
    'scope=range&startMs=0&endMs=101', 'scope=range&startMs=-1&endMs=1',
    'scope=range&startMs=1&endMs=1', 'scope=range&startMs=9&endMs=1',
    'scope=range&startMs=0&endMs=1e1', 'scope=range&startMs=0&endMs=2.5',
    'scope=range&startMs=0&startMs=1&endMs=2', 'scope=range&scope=range&startMs=0&endMs=2',
  ])('rejects %s', (query) => {
    expect(() => parseReportScope(new URLSearchParams(query), session)).toThrow(RangeError);
  });
});

describe('projectSelectedReport', () => {
  it('keeps original times and stable chronological order across adjacent ranges', () => {
    const events = [note('before', 9), note('start', 10), note('tie-first', 14),
      note('tie-second', 14), note('boundary', 20), note('last', 29), note('after', 30)];
    expect(projectSelectedReport(session, [events[4]!, ...events.slice(0, 4)], [], range(10, 20)).events).toEqual(events.slice(1, 4));
    expect(projectSelectedReport(session, events, [], range(20, 30)).events).toEqual(events.slice(4, 6));
    expect(projectSelectedReport(session, [], [], range(0, 100))).toMatchObject({
      events: [], assets: [], omissions: [], session: { startingPages: [] },
    });
  });

  it('rejects invalid input at the projection boundary', () => {
    for (const invalid of [range(-1, 10), range(10, 10), range(10, 9), range(0, 101), range(1.5, 10), range(NaN, 10), range(0, Infinity)]) {
      expect(() => projectSelectedReport(session, [], [], invalid)).toThrow(RangeError);
      expect(() => serializeReportScope(invalid, session)).toThrow(RangeError);
    }
    for (const unfinished of [{ ...session, status: 'recording' as const }, { ...session, endedAt: undefined }]) {
      expect(() => projectSelectedReport(unfinished, [], [], range(0, 1))).toThrow(RangeError);
    }
  });

  it('derives per-tab starting context from history through the inclusive boundary', () => {
    const events = [
      event('nav', 1, 'nav', { url: 'https://example.com/old' }, 1),
      event('open', 3, 'tab-opened', { url: 'https://example.com/secondary', title: 'Secondary' }, 2),
      event('unattributed', 9, 'nav', { url: 'https://example.com/unattributed' }),
      event('spa', 10, 'spa-route', { url: 'https://example.com/current?token=secret', method: 'pushState' }, 1),
      note('tab-two', 11, 2), note('tab-three', 12, 3), note('no-tab', 13),
      event('later', 16, 'nav', { url: 'https://example.com/later' }, 3),
    ];
    const result = projectSelectedReport(session, events, [], range(10, 20));
    expect(result.session).toEqual({
      id: session.id, startedAt: epoch, scope: range(10, 20),
      startingPages: [
        { tabId: 1, status: 'recorded', t: 10, url: `https://example.com/current?token=${REDACTED}` },
        { tabId: 2, status: 'recorded', t: 3, url: 'https://example.com/secondary', title: 'Secondary' },
        { tabId: 3, status: 'unknown' },
      ],
    });
    expect(result.events.map(({ id }) => id)).toEqual(['spa', 'tab-two', 'tab-three', 'no-tab', 'later']);
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('selects by span even for late writes, excludes crossing and unknown spans, and strips media', () => {
    const events = [
      request('left', 12, 8, 5), request('legacy', 13, 11), request('right', 16, 15, 6),
      request('bad-timing', 17, 12, -1), voice('crossing-voice', 18, 9, 15),
      event('video', 19, 'video-segment', { assetId: 'video', tStart: 19, tEnd: 30 }),
      request('next', 20, 20, 0), request('exact', 24, 10, 10), voice('transcript', 25, 10, 20),
    ];
    const assets = ['left', 'legacy', 'right', 'next', 'exact'].map((id) => asset(id, 'net-body'));
    assets.push(asset('audio', 'audio'), asset('video', 'video'));
    const result = projectSelectedReport(session, events, assets, range(10, 20));
    expect(result.events.map(({ id, t }) => [id, t])).toEqual([['exact', 24], ['transcript', 25]]);
    expect(result.events[1]?.payload).toEqual({ tStart: 10, tEnd: 20, transcript: 'transcript' });
    expect(result.assets.map(({ id }) => id)).toEqual(['exact']);
    expect(result.omissions).toEqual([
      { eventId: 'left', reason: 'crosses-boundary' }, { eventId: 'legacy', reason: 'unknown-span' },
      { eventId: 'right', reason: 'crosses-boundary' }, { eventId: 'bad-timing', reason: 'unknown-span' },
      { eventId: 'crossing-voice', reason: 'crosses-boundary' }, { eventId: 'video', reason: 'media' },
      { eventId: 'transcript', reason: 'media' },
    ]);
    expect(projectSelectedReport(session, events, assets, range(20, 30)).events.map(({ id }) => id)).toEqual(['next']);
  });

  it('keeps annotation text but requires proof that the entire image capture was in range', () => {
    const annotation = (id: string, screenshotCapture?: { startMs: number; endMs: number }) =>
      event(id, 16, 'annotation', {
        shapes: [{ tool: 'text', text: id, color: '#000', strokeWidth: 1 }],
        viewport: { w: 100, h: 100 }, screenshotAssetId: id, screenshotCapture,
      });
    const events = [
      annotation('unknown'), annotation('early', { startMs: 9, endMs: 11 }),
      annotation('inside', { startMs: 10, endMs: 19 }),
      annotation('edge', { startMs: 19, endMs: 20 }),
    ];
    const assets = events.map(({ id }) => asset(id, 'screenshot'));
    const result = projectSelectedReport(session, events, assets, range(10, 20));
    expect(result.events.map(({ id }) => id)).toEqual(events.map(({ id }) => id));
    expect(result.assets.map(({ id }) => id)).toEqual(['inside']);
    expect(result.omissions.map(({ reason }) => reason)).toEqual([
      'unknown-image-time', 'image-outside-range', 'image-outside-range',
    ]);
  });

  it('does not use a late screenshot event as proof of in-range image capture', () => {
    const payload = { assetId: 'shot', width: 1, height: 1, trigger: 'manual' as const };
    const events = [
      event('legacy-shot', 12, 'screenshot', payload),
      event('early-shot', 13, 'screenshot', { ...payload, capture: { startedAt: epoch + 8, endedAt: epoch + 9 } }),
    ];
    const result = projectSelectedReport(session, events, [asset('shot', 'screenshot')], range(10, 20));
    expect(result.assets).toEqual([]);
    expect(result.omissions.map(({ reason }) => reason)).toEqual(['unknown-image-time', 'image-outside-range']);
  });

  it('preserves fractional request bounds and treats rounded or estimated legacy timing conservatively', () => {
    const legacy = request('legacy-edge', 19, 10, 10);
    const estimated = request('estimated', 18, 12, 4);
    if (legacy.type !== 'net-request' || estimated.type !== 'net-request') throw new Error('Expected requests');
    delete legacy.payload.timing!.precision;
    estimated.payload.timing!.precision = 'estimated-start';
    const result = projectSelectedReport(session, [
      request('outside-span', 12, 2, 3), request('just-over', 14, 10.25, 9.8),
      request('just-inside', 16, 10.25, 9.75), legacy, estimated,
    ], [], range(10, 20));
    expect(result.events.map(({ id }) => id)).toEqual(['just-inside']);
    expect(result.omissions.filter(({ assetId }) => !assetId).map(({ reason }) => reason)).toEqual([
      'outside-span', 'crosses-boundary', 'unknown-span', 'unknown-span',
    ]);
  });

  it('clears unavailable and wrong-kind references without mutating source records', () => {
    const source = {
      session, scope: range(10, 20),
      events: [
        event('file', 10, 'file-attached', { assetId: 'wrong', fileName: 'example', mime: 'text/plain', size: 1 }),
        request('missing', 11, 11, 0),
        event('screenshot', 12, 'screenshot', { assetId: 'shot', width: 1, height: 1, trigger: 'manual', capture: { startedAt: epoch + 10, endedAt: epoch + 11 } }),
        event('broken', 13, 'screenshot', { assetId: 'missing-shot', width: 1, height: 1, trigger: 'manual' }),
        note('nested', 14),
        event('wrong-kind', 15, 'file-attached', { assetId: 'json', fileName: 'bad', mime: 'application/json', size: 1 }),
      ],
      assets: [{ ...asset('wrong', 'file'), mime: 'audio/webm' }, asset('shot', 'screenshot'), asset('unused', 'file'), asset('json', 'net-body')],
    };
    const snapshot = structuredClone(source);
    const result = projectSelectedReport(source.session, source.events, source.assets, source.scope);
    expect(result.assets.map(({ id }) => id)).toEqual(['shot']);
    expect(result.events.map(({ id }) => id)).toEqual(['file', 'missing', 'screenshot', 'nested', 'wrong-kind']);
    expect(result.omissions).toContainEqual({ eventId: 'wrong-kind', assetId: 'json', reason: 'asset-unavailable' });
    expect(result.events[0]?.payload).toMatchObject({ assetId: undefined, metadataOnly: true });
    expect(result.events[1]?.payload).toMatchObject({ responseBody: { assetId: undefined } });
    const nested = result.events[3];
    if (nested?.type === 'note') nested.payload.text = 'modified output';
    result.assets[0]!.size = 0;
    result.session.scope.endMs = 19;
    expect(source).toEqual(snapshot);
  });

  it('only reads eligible API body blobs when opted in and marks the document partial', async () => {
    const events = [request('outside', 11, 9, 4), request('inside', 15, 12, 3)];
    const outside = asset('outside', 'net-body');
    const inside = asset('inside', 'net-body');
    const outsideRead = vi.spyOn(outside.blob, 'text');
    const insideRead = vi.spyOn(inside.blob, 'text');
    const assets = [outside, inside];
    const scope = range(10, 20);
    const disabled = { ...session, settings: { ...session.settings, captureApiSpec: false } };
    expect(await buildSelectedReportOpenApi(projectSelectedReport(disabled, events, assets, scope))).toBeNull();
    expect(insideRead).not.toHaveBeenCalled();
    const compiled = await buildSelectedReportOpenApi(projectSelectedReport(session, events, assets, scope));
    expect(insideRead).toHaveBeenCalledOnce();
    expect(outsideRead).not.toHaveBeenCalled();
    expect(compiled?.spec).toMatchObject({ info: { description: expect.stringContaining('Partial observed API description') } });
    expect(compiled?.spec).toMatchObject({
      paths: { '/inside': { get: { responses: { '200': { content: {
        'application/json': { schema: { properties: { inside: { type: 'boolean' } } } },
      } } } } } },
    });
    expect(JSON.stringify(compiled)).not.toContain('outside');
    const noStatus = request('no-status', 15, 12, 3);
    if (noStatus.type !== 'net-request') throw new Error('Expected network fixture');
    delete noStatus.payload.status;
    const unused = asset('no-status', 'net-body');
    const skippedRead = vi.spyOn(unused.blob, 'text');
    await buildSelectedReportOpenApi(projectSelectedReport(session, [noStatus], [unused], scope));
    expect(skippedRead).not.toHaveBeenCalled();
    expect(await buildSelectedReportOpenApi(projectSelectedReport(session, events, assets, range(30, 40)))).toBeNull();
  });
});

describe('selected bundle contract', () => {
  it('exports inline evidence when a retained response blob cannot be read', async () => {
    const body = asset('broken-body', 'net-body');
    vi.spyOn(body.blob, 'arrayBuffer').mockRejectedValue(new Error('Blob unavailable'));
    vi.spyOn(body.blob, 'text').mockRejectedValue(new Error('Blob unavailable'));
    const response = request('broken-body', 15, 12, 2);
    if (response.type !== 'net-request') throw new Error('Expected request fixture');
    response.payload.responseBody!.text = '{"fallback":true}';
    const bundle = await buildBundle({ ...prepareReportData(session, [response], [body], range(10, 20)), level: 'L0' });
    const json = JSON.parse(bundle.find(({ path }) => path === 'session.json')!.text!);
    expect(json.events[0].payload.responseBody.assetId).toBeUndefined();
    expect(json.session.omissions).toContainEqual({ eventId: 'broken-body', assetId: 'broken-body', reason: 'asset-unavailable' });
    const spec = JSON.parse(bundle.find(({ path }) => path === 'openapi.json')!.text!);
    expect(spec.info.description).toContain('Stored bodies could not be read');
    expect(spec.paths['/broken-body'].get.responses['200'].content['application/json'].schema.properties.fallback.type).toBe('boolean');
  });
  it('carries one projection into the envelope, manifest, HAR and partial OpenAPI', async () => {
    const events = [
      event('history', 2, 'nav', { url: 'https://example.com/prior' }, 1),
      note('visible-marker', 10, 1),
      request('unselected', 12, 8, 6),
      request('observed', 15, 10, 5),
      voice('eligible-transcript', 16, 11, 14),
      note('after-range', 20, 1),
    ];
    const assets = [asset('unselected', 'net-body'), asset('observed', 'net-body'), asset('audio', 'audio')];
    const bundle = await buildBundle({ ...prepareReportData(session, events, assets, range(10, 20)), level: 'L0' });
    const texts = Object.fromEntries(bundle.map(({ path, text }) => [path, text ?? '']));
    const stored = JSON.parse(texts['session.json']!);
    expect(Object.keys(stored.session).sort()).toEqual(['id', 'omissions', 'scope', 'startedAt', 'startingPages']);
    expect(stored.events.map(({ id }: { id: string }) => id)).toEqual(['visible-marker', 'observed', 'eligible-transcript']);
    expect(texts['report.md']).toContain('Starting page context');
    expect(texts['MANIFEST.md']).toContain('Selected range: 10–20 ms');
    expect(texts['network.har']).toContain('/observed');
    expect(texts['openapi.json']).toContain('Partial observed API description');
    const minimal = await buildBundle({ ...prepareReportData(session, events, assets, range(10, 20)), level: 'L3' });
    const schema = JSON.parse(minimal.find(({ path }) => path === 'openapi.json')!.text!);
    expect(schema.paths['/observed'].get.responses['200'].content['application/json'].schema.properties)
      .toEqual({ observed: { type: 'boolean' } });
    const disabled = { ...session, settings: { ...session.settings, captureApiSpec: false } };
    const withoutApi = await buildBundle({ ...prepareReportData(disabled, events, assets, range(10, 20)), level: 'L3' });
    expect(withoutApi.some(({ path }) => path === 'openapi.json')).toBe(false);
    expect(texts['transcript.json']).toContain('eligible-transcript');
    expect(JSON.stringify(texts)).not.toMatch(/after-range|private\.example|Final page|\/unselected/);
    expect(bundle.map(({ path }) => path).some((path) => /^(audio|video)\//.test(path))).toBe(false);
  });

  it('isolates legacy and adjacent draft keys and rejects empty selected handoffs', () => {
    expect(scopeDraftKey(session, { kind: 'full' })).toBe('shareDraft:recording');
    expect(scopeDraftKey(session, range(0, 100))).toBe('shareDraft:recording:range:0:100');
    expect(scopeDraftKey(session, range(0, 10))).not.toBe(scopeDraftKey(session, range(10, 20)));
    expect(() => prepareReportFromParams(session, [], [], serializeReportScope(range(10, 20), session))).toThrow('no eligible evidence');
  });
});
