import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BroadcastMessage } from '@/lib/messaging';
import { FEED_HIGHLIGHT_LIMIT, feedEvents } from './live-feed';
import type { NetRequestPayload, SessionEvent } from './types';

type DebuggerEventFn = (
  source: chrome.debugger.Debuggee,
  method: string,
  params?: object,
) => void;
type BroadcastListenerFn = (msg: unknown) => void;

const harness = vi.hoisted(() => ({
  savedEvents: [] as SessionEvent[],
  appendedEvents: [] as SessionEvent[],
  assets: new Map<string, { id: string; blob: Blob; mime: string }>(),
  broadcasts: [] as BroadcastMessage[],
  broadcastListeners: [] as BroadcastListenerFn[],
  debuggerListeners: [] as DebuggerEventFn[],
  screenshotEvents: [] as SessionEvent[],
  writerFlushDelayMs: 0,
  videoStopDelayMs: 0,
  putAssetImpl: null as null | ((asset: { id: string; blob: Blob; mime: string }) => Promise<void>),
  transcribeImpl: null as null | (() => Promise<{ text: string; words: [] }>),
}));

vi.mock('wxt/utils/define-background', () => ({
  defineBackground: (fn: () => void) => {
    fn();
    return {};
  },
}));

vi.mock('@/lib/storage', () => ({
  EventWriter: class {
    add(event: SessionEvent): void {
      harness.savedEvents.push(event);
    }
    async flush(): Promise<void> {
      if (harness.writerFlushDelayMs > 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, harness.writerFlushDelayMs));
      }
    }
    dispose(): void {}
  },
  appendEvents: vi.fn(async (events: SessionEvent[]) => {
    harness.appendedEvents.push(...events);
  }),
  createSession: vi.fn(async () => {}),
  updateSession: vi.fn(async () => {}),
  deleteSession: vi.fn(async () => {}),
  getSession: vi.fn(async () => undefined),
  listSessions: vi.fn(async () => []),
  getEvents: vi.fn(async () => [...harness.savedEvents]),
  putAsset: vi.fn(async (asset: { id: string; blob: Blob; mime: string }) => {
    if (harness.putAssetImpl) return harness.putAssetImpl(asset);
    harness.assets.set(asset.id, asset);
  }),
  getAsset: vi.fn(async (id: string) => harness.assets.get(id)),
  getAssetsMeta: vi.fn(async () => []),
  storageEstimate: vi.fn(async () => ({ usage: 0, quota: 0 })),
}));

vi.mock('@/lib/capture/screenshots', () => ({
  ScreenshotScheduler: class {
    reset(): void {}
    onEvent(event: SessionEvent): void {
      harness.screenshotEvents.push(event);
    }
    async capture(): Promise<void> {}
  },
}));

vi.mock('@/lib/capture/multitab', () => ({
  MultiTabTracker: class {
    start(): void {}
    stop(): void {}
  },
}));

vi.mock('@/lib/sharing/session-title', () => ({
  nameRecordedSession: vi.fn(async () => null),
}));

vi.mock('@/lib/transcription', () => ({
  transcribe: vi.fn(() => {
    if (harness.transcribeImpl) return harness.transcribeImpl();
    return Promise.resolve({ text: 'ok', words: [] });
  }),
}));

function installChromeStub(storageData: Record<string, unknown> = {}): void {
  const noop = () => {};
  const event = () => ({ addListener: noop, removeListener: noop });
  const stub = {
    storage: {
      local: {
        setAccessLevel: vi.fn(async () => {}),
        get: vi.fn(async (keys?: string | string[]) => {
          if (!keys) return { ...storageData };
          if (typeof keys === 'string') {
            return keys in storageData ? { [keys]: storageData[keys] } : {};
          }
          const out: Record<string, unknown> = {};
          for (const k of keys) if (k in storageData) out[k] = storageData[k];
          return out;
        }),
        set: vi.fn(async (items: Record<string, unknown>) => {
          Object.assign(storageData, items);
        }),
      },
    },
    debugger: {
      onEvent: {
        addListener: (fn: DebuggerEventFn) => harness.debuggerListeners.push(fn),
        removeListener: noop,
      },
      onDetach: event(),
      attach: vi.fn((_target: unknown, _ver: string, cb?: () => void) => cb?.()),
      detach: vi.fn((_target: unknown, cb?: () => void) => cb?.()),
      sendCommand: vi.fn((_target: unknown, _method: string, _params: unknown, cb?: (res?: unknown) => void) =>
        cb?.({}),
      ),
    },
    runtime: {
      onMessage: {
        addListener: (fn: BroadcastListenerFn) => harness.broadcastListeners.push(fn),
        removeListener: (fn: BroadcastListenerFn) => {
          const i = harness.broadcastListeners.indexOf(fn);
          if (i >= 0) harness.broadcastListeners.splice(i, 1);
        },
      },
      onStartup: event(),
      onInstalled: event(),
      sendMessage: vi.fn(async (msg: unknown) => {
        const record = msg as Record<string, unknown>;
        if (record && record.__sr_broadcast__) {
          harness.broadcasts.push(msg as BroadcastMessage);
          for (const listener of harness.broadcastListeners) listener(msg);
          return undefined;
        }
        if (record && record.__sr_offscreen__) {
          if (record.kind === 'video/stop' && harness.videoStopDelayMs > 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, harness.videoStopDelayMs));
          }
          return { ok: true };
        }
        const dispatch = (globalThis as Record<string, unknown>).__srTest as Dispatch | undefined;
        return dispatch ? dispatch(record) : undefined;
      }),
      getURL: (p: string) => `chrome-extension://test/${p}`,
      getContexts: vi.fn(async () => (harness.videoStopDelayMs > 0 ? [{}] : [])),
      ContextType: { OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT' },
    },
    offscreen: { closeDocument: vi.fn(async () => {}) },
    commands: { onCommand: event() },
    alarms: { onAlarm: event(), create: noop, clear: noop },
    action: { onClicked: event() },
    tabs: {
      get: vi.fn(async (tabId: number) => ({
        id: tabId,
        url: 'https://shop.test/',
        title: 'Shop',
      })),
      query: vi.fn(async () => []),
      create: vi.fn(async () => ({})),
      sendMessage: vi.fn(async () => {}),
    },
    webNavigation: {
      onCommitted: event(),
      onHistoryStateUpdated: event(),
      onReferenceFragmentUpdated: event(),
    },
    scripting: { executeScript: vi.fn(async () => []) },
  };
  vi.stubGlobal('chrome', stub);
}

type Dispatch = <T = unknown>(
  msg: Record<string, unknown>,
  senderTabId?: number,
) => Promise<T>;

async function bootOrchestrator(
  storageData: Record<string, unknown> = {},
  settings?: Record<string, unknown>,
) {
  harness.savedEvents = [];
  harness.appendedEvents = [];
  harness.assets.clear();
  harness.broadcasts = [];
  harness.broadcastListeners = [];
  harness.debuggerListeners = [];
  harness.screenshotEvents = [];
  harness.writerFlushDelayMs = 0;
  harness.videoStopDelayMs = 0;
  harness.putAssetImpl = null;
  harness.transcribeImpl = null;
  installChromeStub(storageData);
  vi.resetModules();
  await import('../../entrypoints/background');
  const { useSidepanel } = await import('../../entrypoints/sidepanel/store');
  const dispatch = (globalThis as Record<string, unknown>).__srTest as Dispatch;
  const emitCdp = (method: string, params: Record<string, unknown>) => {
    for (const fn of harness.debuggerListeners) fn({ tabId: 1 }, method, params);
  };
  await useSidepanel.getState().init();
  await dispatch({ kind: 'session/start', tabId: 1, ...(settings ? { settings } : {}) });
  return { dispatch, emitCdp, useSidepanel };
}

function unreadResponse(
  emitCdp: (method: string, params: Record<string, unknown>) => void,
  requestId: string,
  status: number,
): void {
  emitCdp('Network.requestWillBeSent', {
    requestId,
    request: { method: 'GET', url: `https://shop.test/${requestId}`, headers: {} },
    type: 'Fetch',
  });
  emitCdp('Network.responseReceived', {
    requestId,
    hasExtraInfo: false,
    response: { status, headers: {} },
    type: 'Fetch',
  });
}

function failedResponse(
  emitCdp: (method: string, params: Record<string, unknown>) => void,
  requestId: string,
  status: number,
): void {
  unreadResponse(emitCdp, requestId, status);
  emitCdp('Network.loadingFailed', { requestId, errorText: 'net::ERR_FAILED' });
}

function netRequests(): Array<Extract<SessionEvent, { type: 'net-request' }>> {
  return harness.savedEvents.filter(
    (e): e is Extract<SessionEvent, { type: 'net-request' }> => e.type === 'net-request',
  );
}

describe('Orchestrator pause boundary without clock comparisons', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps an unread 200 and drops a paused 204 with a 0 ms gap on a frozen clock', async () => {
    const { dispatch, emitCdp } = await bootOrchestrator();

    unreadResponse(emitCdp, 'pre-200', 200);
    await dispatch({ kind: 'session/pause' });
    unreadResponse(emitCdp, 'paused-204', 204);
    await dispatch({ kind: 'session/stop' });

    const saved = netRequests();
    expect(saved.map((e) => (e.payload as NetRequestPayload).requestId)).toEqual(['pre-200']);
    // Internal flush marker must not leak onto the persisted SessionEvent.
    expect(Object.keys(saved[0]!).sort()).toEqual([
      'id',
      'importance',
      'payload',
      'protected',
      'sessionId',
      't',
      'tabId',
      'type',
    ]);
  });

  it('keeps an unread 200 and drops a paused 204 with a 1 ms gap', async () => {
    const { dispatch, emitCdp } = await bootOrchestrator();

    unreadResponse(emitCdp, 'pre-200', 200);
    vi.advanceTimersByTime(1);
    await dispatch({ kind: 'session/pause' });
    vi.advanceTimersByTime(1);
    unreadResponse(emitCdp, 'paused-204', 204);
    await dispatch({ kind: 'session/resume' });
    await dispatch({ kind: 'session/stop' });

    expect(netRequests().map((e) => e.payload.requestId)).toEqual(['pre-200']);
  });

  it('drops responses first received during pause (both 200 and 500)', async () => {
    const { dispatch, emitCdp } = await bootOrchestrator();

    await dispatch({ kind: 'session/pause' });
    unreadResponse(emitCdp, 'paused-200', 200);
    unreadResponse(emitCdp, 'paused-500', 500);
    vi.advanceTimersByTime(10_000);
    await dispatch({ kind: 'session/resume' });
    vi.advanceTimersByTime(10_000);
    await dispatch({ kind: 'session/stop' });

    expect(netRequests()).toHaveLength(0);
  });

  it('handles several pause cycles on a frozen clock and stop while paused', async () => {
    const { dispatch, emitCdp } = await bootOrchestrator();

    unreadResponse(emitCdp, 'cycle1-ok', 200);
    await dispatch({ kind: 'session/pause' });
    unreadResponse(emitCdp, 'cycle1-paused', 204);
    await dispatch({ kind: 'session/resume' });

    unreadResponse(emitCdp, 'cycle2-ok', 200);
    unreadResponse(emitCdp, 'cycle2-err', 500);
    await dispatch({ kind: 'session/pause' });
    unreadResponse(emitCdp, 'cycle2-paused-err', 500);
    // Stop directly while still paused, at the exact same timestamp.
    await dispatch({ kind: 'session/stop' });

    expect(netRequests().map((e) => e.payload.requestId).sort()).toEqual([
      'cycle1-ok',
      'cycle2-err',
      'cycle2-ok',
    ]);
    for (const ev of netRequests()) {
      expect(Object.keys(ev).sort()).toEqual([
        'id',
        'importance',
        'payload',
        'protected',
        'sessionId',
        't',
        'tabId',
        'type',
      ]);
    }
  });
});

describe('Orchestrator and side panel feed parity', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([99, 100, 105])(
    'keeps background and panel totals at %i + 1 when an older unread 500 arrives late',
    async (newerCount) => {
      const { dispatch, emitCdp, useSidepanel } = await bootOrchestrator();

      unreadResponse(emitCdp, 'older-500', 500);
      vi.advanceTimersByTime(100);
      for (let i = 0; i < newerCount; i++) {
        failedResponse(emitCdp, `newer-${i}`, 500);
        vi.advanceTimersByTime(10);
      }

      // Trigger older-500's 5s inactivity timer.
      vi.advanceTimersByTime(5_000);

      const state = await dispatch<{ feed: ReturnType<typeof useSidepanel.getState>['feed'] }>({
        kind: 'session/getState',
      });
      const panelFeed = useSidepanel.getState().feed;

      expect(state.feed.tally.problem).toBe(newerCount + 1);
      expect(feedEvents(state.feed, 'problem')).toHaveLength(
        Math.min(newerCount + 1, FEED_HIGHLIGHT_LIMIT),
      );
      if (newerCount < FEED_HIGHLIGHT_LIMIT) {
        expect(feedEvents(state.feed, 'problem')[0]!.payload).toMatchObject({
          requestId: 'older-500',
        });
      }
      expect(panelFeed).toEqual(state.feed);
    },
  );

  it('ignores a late updateFeedEvent for an evicted voice segment on both background and panel', async () => {
    let finishTranscription!: (res: { text: string; words: [] }) => void;
    const storageData = {
      transcription: { provider: 'deepgram', apiKey: 'test-key' },
    };
    const { dispatch, useSidepanel } = await bootOrchestrator(storageData);
    harness.transcribeImpl = () =>
      new Promise((resolve) => {
        finishTranscription = resolve;
      });
    const origFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('audio', { status: 200 })),
    );

    try {
      const started = await dispatch<{ session: { id: string } }>({ kind: 'session/getState' });
      await dispatch({
        kind: 'audio/segment',
        sessionId: started.session.id,
        tStart: 0,
        tEnd: 500,
        dataUrl: 'data:audio/webm;base64,AAAA',
        mime: 'audio/webm',
      });
      for (let i = 0; i < FEED_HIGHLIGHT_LIMIT; i++) {
        vi.advanceTimersByTime(10);
        await dispatch({ kind: 'note/add', text: `note-${i}` });
      }

      for (let i = 0; i < 20 && !finishTranscription; i++) await Promise.resolve();
      expect(finishTranscription).toBeTypeOf('function');
      finishTranscription({ text: 'late transcript', words: [] });
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(harness.appendedEvents.some((e) => e.type === 'voice-segment')).toBe(true);

      const state = await dispatch<{ feed: ReturnType<typeof useSidepanel.getState>['feed'] }>({
        kind: 'session/getState',
      });
      const panelFeed = useSidepanel.getState().feed;

      const lastTick = harness.broadcasts.filter((b) => b.kind === 'event/tick').at(-1);
      expect(lastTick).toMatchObject({
        kind: 'event/tick',
        event: { type: 'voice-segment' },
        update: true,
      });
      expect(state.feed.tally.note).toBe(FEED_HIGHLIGHT_LIMIT + 1);
      expect(panelFeed).toEqual(state.feed);
    } finally {
      vi.stubGlobal('fetch', origFetch);
    }
  });
});

describe('Orchestrator single pause rule', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('A: saves nothing when a POST is sent during a pause and its 200 arrives after resume', async () => {
    const { dispatch, emitCdp } = await bootOrchestrator();

    await dispatch({ kind: 'session/pause' });
    emitCdp('Network.requestWillBeSent', {
      requestId: 'paused-post',
      request: {
        method: 'POST',
        url: 'https://shop.test/secret',
        headers: { 'x-secret': 'top-secret' },
        postData: '{"token":"abc"}',
      },
      type: 'Fetch',
    });
    await dispatch({ kind: 'session/resume' });
    emitCdp('Network.responseReceived', {
      requestId: 'paused-post',
      hasExtraInfo: false,
      response: { status: 200, headers: {} },
      type: 'Fetch',
    });
    await dispatch({ kind: 'session/stop' });

    expect(netRequests()).toHaveLength(0);
  });

  it.each(['extraInfo', 'loadingFinished', 'loadingFailed'] as const)(
    'B: saves nothing on stop when %s arrives during a pause for a pre-pause 200 waiting on ExtraInfo',
    async (duringPause) => {
      const { dispatch, emitCdp } = await bootOrchestrator();
      const rid = `pre-200-${duringPause}`;

      emitCdp('Network.requestWillBeSent', {
        requestId: rid,
        request: { method: 'GET', url: `https://shop.test/${rid}`, headers: {} },
        type: 'Fetch',
      });
      emitCdp('Network.responseReceived', {
        requestId: rid,
        hasExtraInfo: true,
        response: { status: 200, headers: {} },
        type: 'Fetch',
      });

      await dispatch({ kind: 'session/pause' });
      if (duringPause === 'extraInfo') {
        emitCdp('Network.requestWillBeSentExtraInfo', {
          requestId: rid,
          headers: { 'x-req': '1' },
        });
        emitCdp('Network.responseReceivedExtraInfo', {
          requestId: rid,
          statusCode: 200,
          headers: { 'x-resp': '1' },
        });
      } else if (duringPause === 'loadingFinished') {
        emitCdp('Network.loadingFinished', { requestId: rid });
        for (let i = 0; i < 10; i++) await Promise.resolve();
      } else {
        emitCdp('Network.loadingFailed', { requestId: rid, errorText: 'net::ERR_FAILED' });
      }
      await dispatch({ kind: 'session/stop' });

      expect(netRequests()).toHaveLength(0);
    },
  );

  it('control: saves an unread 200 on stop when only dataReceived arrives during the pause', async () => {
    const { dispatch, emitCdp } = await bootOrchestrator();

    unreadResponse(emitCdp, 'pre-200-data', 200);
    await dispatch({ kind: 'session/pause' });
    emitCdp('Network.dataReceived', { requestId: 'pre-200-data', dataLength: 64 });
    await dispatch({ kind: 'session/stop' });

    expect(netRequests().map((e) => e.payload.requestId)).toEqual(['pre-200-data']);
  });

  it('control: saves an unread 500 during a 6 second pause with its response arrival time', async () => {
    const { dispatch, emitCdp } = await bootOrchestrator();

    vi.advanceTimersByTime(123);
    unreadResponse(emitCdp, 'pre-500-pause', 500);
    await dispatch({ kind: 'session/pause' });
    vi.advanceTimersByTime(6_000);

    const saved = netRequests();
    expect(saved).toHaveLength(1);
    expect(saved[0]!.payload.requestId).toBe('pre-500-pause');
    expect(saved[0]!.t).toBe(123);
  });

  it('C: does not call the screenshot scheduler for a timer-flushed 500, but still calls it for a normal 500', async () => {
    const { emitCdp } = await bootOrchestrator({}, { screenshotPolicy: 'key-moments' });

    unreadResponse(emitCdp, 'timer-500', 500);
    vi.advanceTimersByTime(5_000);

    expect(netRequests().map((e) => e.payload.requestId)).toEqual(['timer-500']);
    expect(harness.screenshotEvents).toHaveLength(0);

    unreadResponse(emitCdp, 'normal-500', 500);
    emitCdp('Network.loadingFinished', { requestId: 'normal-500' });
    for (let i = 0; i < 10; i++) await Promise.resolve();

    const saved = netRequests();
    expect(saved.map((e) => e.payload.requestId)).toEqual(['timer-500', 'normal-500']);
    expect(harness.screenshotEvents).toHaveLength(1);
    expect(harness.screenshotEvents[0]!.id).toBe(saved[1]!.id);
  });
});

describe('Orchestrator stop without waiting', () => {
  const largeBody = `{"data":"${'x'.repeat(70 * 1024)}"}`;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function sendLargePost(
    emitCdp: (method: string, params: Record<string, unknown>) => void,
    requestId: string,
    opts: { status?: number; finish?: boolean } = {},
  ): void {
    emitCdp('Network.requestWillBeSent', {
      requestId,
      request: {
        method: 'POST',
        url: `https://shop.test/api/${requestId}`,
        headers: { 'content-type': 'application/json' },
        postData: largeBody,
      },
      type: 'XHR',
    });
    emitCdp('Network.responseReceived', {
      requestId,
      hasExtraInfo: false,
      response: {
        status: opts.status ?? 200,
        headers: { 'content-type': 'application/json' },
        mimeType: 'application/json',
      },
      type: 'XHR',
    });
    if (opts.finish) {
      emitCdp('Network.loadingFinished', { requestId });
    }
  }

  it('does not record console, exception, failed request or click arriving after Stop while a body write is still running', async () => {
    const { dispatch, emitCdp } = await bootOrchestrator(
      {},
      { captureApiSpec: true, inlineBodyCapBytes: 65536 },
    );
    harness.putAssetImpl = (asset) =>
      new Promise<void>((resolve) => {
        setTimeout(() => {
          harness.assets.set(asset.id, asset);
          resolve();
        }, 3_000);
      });

    sendLargePost(emitCdp, 'slow-finish-3s', { finish: true });
    // Let onLoadingFinished finish getResponseBody and start the 3s request-body write.
    for (let i = 0; i < 10; i++) await Promise.resolve();

    const stopping = dispatch({ kind: 'session/stop' });
    await vi.advanceTimersByTimeAsync(1_000);

    emitCdp('Runtime.consoleAPICalled', {
      type: 'error',
      args: [{ type: 'string', value: 'post-stop-console' }],
    });
    emitCdp('Runtime.exceptionThrown', {
      exceptionDetails: { text: 'post-stop-exception' },
    });
    emitCdp('Network.requestWillBeSent', {
      requestId: 'post-stop-req',
      request: { method: 'GET', url: 'https://shop.test/api/post-stop-req', headers: {} },
      type: 'Fetch',
    });
    emitCdp('Network.loadingFailed', {
      requestId: 'post-stop-req',
      errorText: 'net::ERR_FAILED',
    });
    await dispatch(
      {
        kind: 'capture/event',
        event: {
          type: 'click',
          payload: { descriptor: { tag: 'button' }, modifiers: [] },
        },
      },
      1,
    );

    // Let the 3s write and any 1s console coalescing timer settle.
    await vi.advanceTimersByTimeAsync(3_000);
    await stopping;

    expect(harness.savedEvents.filter((e) => e.type === 'console')).toHaveLength(0);
    expect(harness.savedEvents.filter((e) => e.type === 'error')).toHaveLength(0);
    expect(harness.savedEvents.filter((e) => e.type === 'click')).toHaveLength(0);
    expect(
      netRequests().filter((e) => e.payload.requestId === 'post-stop-req'),
    ).toHaveLength(0);
  });

  it('stops within 100 ms with an unread 500 large body even when storage never settles, keeping the truncated inline body', async () => {
    const { dispatch, emitCdp } = await bootOrchestrator(
      {},
      { captureApiSpec: true, inlineBodyCapBytes: 65536 },
    );
    let putCalls = 0;
    harness.putAssetImpl = () => {
      putCalls += 1;
      return new Promise<void>(() => {});
    };

    sendLargePost(emitCdp, 'unread-70kb-500', { status: 500 });
    let stopDone = false;
    const stopping = dispatch({ kind: 'session/stop' }).then(() => {
      stopDone = true;
    });
    await vi.advanceTimersByTimeAsync(100);

    expect(stopDone).toBe(true);
    await stopping;
    expect(putCalls).toBe(0);

    const saved = netRequests();
    expect(saved).toHaveLength(1);
    expect(saved[0]!.payload.requestId).toBe('unread-70kb-500');
    expect(saved[0]!.payload.requestBody).toMatchObject({
      present: true,
      truncated: true,
    });
    expect(saved[0]!.payload.requestBody?.assetId).toBeUndefined();

    harness.putAssetImpl = null;
    const restarted = await dispatch<{ ok: boolean }>({ kind: 'session/start', tabId: 1 });
    expect(restarted.ok).toBe(true);
  });

  it('saves a normally finished large POST with its assetId when storage completes before Stop', async () => {
    const { dispatch, emitCdp } = await bootOrchestrator(
      {},
      { captureApiSpec: true, inlineBodyCapBytes: 65536 },
    );

    sendLargePost(emitCdp, 'normal-70kb', { finish: true });
    for (let i = 0; i < 20; i++) await Promise.resolve();

    await dispatch({ kind: 'session/stop' });

    const saved = netRequests();
    expect(saved).toHaveLength(1);
    expect(saved[0]!.payload.requestId).toBe('normal-70kb');
    expect(saved[0]!.payload.requestBody?.truncated).toBe(true);
    expect(saved[0]!.payload.requestBody?.assetId).toBeTruthy();
  });
});

describe('Orchestrator events after Stop', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('drops new page activity and late response of an unfinished pre-stop request while video/stop waits', async () => {
    const { dispatch, emitCdp } = await bootOrchestrator();

    unreadResponse(emitCdp, 'pre-unread-200', 200);
    emitCdp('Network.requestWillBeSent', {
      requestId: 'pre-no-resp',
      request: { method: 'GET', url: 'https://shop.test/pre-no-resp', headers: {} },
      type: 'Fetch',
    });

    harness.videoStopDelayMs = 1_000;
    const stopping = dispatch({ kind: 'session/stop' });
    await vi.advanceTimersByTimeAsync(500);

    unreadResponse(emitCdp, 'post-unread-200', 200);
    failedResponse(emitCdp, 'post-failed', 500);
    emitCdp('Network.responseReceived', {
      requestId: 'pre-no-resp',
      hasExtraInfo: false,
      response: { status: 200, headers: {} },
      type: 'Fetch',
    });
    emitCdp('Runtime.consoleAPICalled', {
      type: 'error',
      args: [{ type: 'string', value: 'post-console' }],
    });
    emitCdp('Runtime.exceptionThrown', {
      exceptionDetails: { text: 'post-exception' },
    });
    await dispatch(
      {
        kind: 'capture/event',
        event: {
          type: 'click',
          payload: { descriptor: { tag: 'button' }, modifiers: [] },
        },
      },
      1,
    );

    await vi.advanceTimersByTimeAsync(1_500);
    await stopping;

    expect(netRequests().map((e) => e.payload.requestId)).toEqual(['pre-unread-200']);
    expect(harness.savedEvents.filter((e) => e.type === 'console')).toHaveLength(0);
    expect(harness.savedEvents.filter((e) => e.type === 'error')).toHaveLength(0);
    expect(harness.savedEvents.filter((e) => e.type === 'click')).toHaveLength(0);
  });

  it('drops click and new failed request while final storage flush waits', async () => {
    const { dispatch, emitCdp } = await bootOrchestrator();

    unreadResponse(emitCdp, 'pre-unread-200', 200);

    harness.writerFlushDelayMs = 200;
    const stopping = dispatch({ kind: 'session/stop' });
    await vi.advanceTimersByTimeAsync(100);

    await dispatch(
      {
        kind: 'capture/event',
        event: {
          type: 'click',
          payload: { descriptor: { tag: 'button' }, modifiers: [] },
        },
      },
      1,
    );
    failedResponse(emitCdp, 'post-failed', 500);

    await vi.advanceTimersByTimeAsync(200);
    await stopping;

    expect(netRequests().map((e) => e.payload.requestId)).toEqual(['pre-unread-200']);
    expect(harness.savedEvents.filter((e) => e.type === 'click')).toHaveLength(0);
  });

  it('control: saves an open request that fails, an open socket, a console error and a note after Stop', async () => {
    const { dispatch, emitCdp } = await bootOrchestrator();

    emitCdp('Network.requestWillBeSent', {
      requestId: 'open-req',
      request: { method: 'GET', url: 'https://shop.test/open-req', headers: {} },
      type: 'Fetch',
    });
    emitCdp('Network.webSocketCreated', {
      requestId: 'open-ws',
      url: 'wss://shop.test/ws',
    });
    emitCdp('Runtime.consoleAPICalled', {
      type: 'error',
      args: [{ type: 'string', value: 'pre-console' }],
    });

    harness.videoStopDelayMs = 2_000;
    const stopping = dispatch({ kind: 'session/stop' });
    await vi.advanceTimersByTimeAsync(500);

    emitCdp('Network.loadingFailed', {
      requestId: 'open-req',
      errorText: 'net::ERR_FAILED',
    });
    await dispatch({ kind: 'note/add', text: 'final note' });

    await vi.advanceTimersByTimeAsync(2_000);
    await stopping;

    expect(netRequests().map((e) => e.payload.requestId).sort()).toEqual([
      'open-req',
      'open-ws',
    ]);
    expect(harness.savedEvents.filter((e) => e.type === 'console')).toHaveLength(1);
    expect(harness.savedEvents.filter((e) => e.type === 'note')).toHaveLength(1);
  });

  it('control: saves a failed request and a click in a new recording started after Stop', async () => {
    const { dispatch, emitCdp } = await bootOrchestrator();
    await dispatch({ kind: 'session/stop' });

    harness.savedEvents = [];
    const restarted = await dispatch<{ ok: boolean }>({ kind: 'session/start', tabId: 1 });
    expect(restarted.ok).toBe(true);

    failedResponse(emitCdp, 'next-req', 500);
    await dispatch(
      {
        kind: 'capture/event',
        event: {
          type: 'click',
          payload: { descriptor: { tag: 'button' }, modifiers: [] },
        },
      },
      1,
    );

    expect(netRequests().map((e) => e.payload.requestId)).toEqual(['next-req']);
    expect(harness.savedEvents.filter((e) => e.type === 'click')).toHaveLength(1);
  });
});
