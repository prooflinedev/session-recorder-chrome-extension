import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '@/lib/session/settings';
import type { CaptureSettings, RawEvent, SessionEvent } from '@/lib/session/types';
import { ScreenshotScheduler, type ScreenshotDeps } from './screenshots';

const hashMocks = vi.hoisted(() => ({
  averageHashFromBlob: vi.fn<(blob: Blob) => Promise<string>>(),
}));

vi.mock('@/lib/util/hash', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/util/hash')>();
  return {
    ...actual,
    averageHashFromBlob: hashMocks.averageHashFromBlob,
  };
});

const IMG_BASE64 = btoa('fake-jpeg-bytes');

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeEvent(
  type: SessionEvent['type'],
  tabId: number,
  payload: Record<string, unknown> = {},
): SessionEvent {
  return {
    id: `ev_${type}_${tabId}`,
    sessionId: 'ses_test',
    t: 100,
    tabId,
    type,
    importance: 1,
    payload,
  } as unknown as SessionEvent;
}

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

function createHarness(overrides: Partial<CaptureSettings> = {}) {
  const settings: CaptureSettings = {
    ...DEFAULT_SETTINGS,
    screenshotPolicy: 'key-moments',
    ...overrides,
  };
  let assetCounter = 0;
  const emitted: RawEvent[] = [];

  const captureScreenshot = vi.fn<ScreenshotDeps['captureScreenshot']>(
    async () => ({ data: IMG_BASE64 }),
  );
  const storeScreenshot = vi.fn<ScreenshotDeps['storeScreenshot']>(
    async () => {
      assetCounter += 1;
      return { assetId: `ast_${assetCounter}`, size: 128 };
    },
  );
  const emit = vi.fn<ScreenshotDeps['emit']>((raw) => {
    emitted.push(raw);
  });

  const scheduler = new ScreenshotScheduler({
    captureScreenshot,
    getSettings: () => settings,
    emit,
    storeScreenshot,
  });

  return {
    scheduler,
    settings,
    captureScreenshot,
    storeScreenshot,
    emit,
    emitted,
  };
}

describe('ScreenshotScheduler', () => {
  let bitmapCloseSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    bitmapCloseSpy = vi.fn();
    hashMocks.averageHashFromBlob.mockReset();
    hashMocks.averageHashFromBlob.mockResolvedValue('0000000000000000');

    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({
        width: 800,
        height: 600,
        close: bitmapCloseSpy,
      })),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('serializes concurrent key-moment events on the same tab and deduplicates identical frames', async () => {
    const h = createHarness({ screenshotPolicy: 'key-moments' });
    const first = createDeferred<{ data: string }>();
    const second = createDeferred<{ data: string }>();

    h.captureScreenshot
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    hashMocks.averageHashFromBlob.mockResolvedValue('aaaaaaaaaaaaaaaa');

    // Two failing events arrive back-to-back before the first capture resolves.
    h.scheduler.onEvent(makeEvent('error', 1));
    h.scheduler.onEvent(makeEvent('net-request', 1, { status: 500 }));

    // Only one CDP capture should be in flight at a time for tab 1.
    expect(h.captureScreenshot).toHaveBeenCalledTimes(1);

    first.resolve({ data: IMG_BASE64 });
    await vi.waitFor(() => {
      expect(h.captureScreenshot).toHaveBeenCalledTimes(2);
    });

    second.resolve({ data: IMG_BASE64 });
    await flushPromises();

    // The coalesced follow-up runs after the first updates lastHashByTab and is deduped.
    expect(h.storeScreenshot).toHaveBeenCalledTimes(1);
    expect(h.emit).toHaveBeenCalledTimes(1);
  });

  it('coalesces burst events and still captures when the follow-up frame changes', async () => {
    const h = createHarness({ screenshotPolicy: 'key-moments' });
    const first = createDeferred<{ data: string }>();
    const second = createDeferred<{ data: string }>();

    h.captureScreenshot
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    hashMocks.averageHashFromBlob
      .mockResolvedValueOnce('0000000000000000')
      .mockResolvedValueOnce('ffffffffffffffff');

    // Three burst events collapse into the initial capture + one follow-up.
    h.scheduler.onEvent(makeEvent('error', 1));
    h.scheduler.onEvent(makeEvent('error', 1));
    h.scheduler.onEvent(makeEvent('net-request', 1, { status: 503 }));

    expect(h.captureScreenshot).toHaveBeenCalledTimes(1);

    first.resolve({ data: IMG_BASE64 });
    await vi.waitFor(() => {
      expect(h.captureScreenshot).toHaveBeenCalledTimes(2);
    });

    second.resolve({ data: IMG_BASE64 });
    await vi.waitFor(() => {
      expect(h.emit).toHaveBeenCalledTimes(2);
    });

    expect(h.storeScreenshot).toHaveBeenCalledTimes(2);
  });

  it('cancels pending debounced auto-captures when paused', async () => {
    vi.useFakeTimers();
    const h = createHarness({ screenshotPolicy: 'every-interaction' });

    h.scheduler.onEvent(makeEvent('click', 1));
    h.scheduler.pause();

    await vi.advanceTimersByTimeAsync(1000);

    expect(h.captureScreenshot).not.toHaveBeenCalled();
    expect(h.storeScreenshot).not.toHaveBeenCalled();
    expect(h.emit).not.toHaveBeenCalled();
  });

  it('drops in-flight automatic captures on pause while still allowing manual captures and resume', async () => {
    const h = createHarness({ screenshotPolicy: 'key-moments' });
    const pendingAuto = createDeferred<{ data: string }>();
    h.captureScreenshot.mockReturnValueOnce(pendingAuto.promise);

    h.scheduler.onEvent(makeEvent('error', 1));
    expect(h.captureScreenshot).toHaveBeenCalledTimes(1);

    h.scheduler.pause();
    pendingAuto.resolve({ data: IMG_BASE64 });
    await flushPromises();

    expect(h.storeScreenshot).not.toHaveBeenCalled();
    expect(h.emit).not.toHaveBeenCalled();

    // Explicit manual shots still succeed while paused and bypass dedup.
    await h.scheduler.capture(1, 'manual');
    expect(h.storeScreenshot).toHaveBeenCalledTimes(1);
    expect(h.emitted[0]).toMatchObject({
      type: 'screenshot',
      tabId: 1,
      payload: { trigger: 'manual' },
    });

    // Automatic captures resume after resume().
    hashMocks.averageHashFromBlob.mockResolvedValueOnce('ffffffffffffffff');
    h.scheduler.resume();
    h.scheduler.onEvent(makeEvent('error', 1));
    await vi.waitFor(() => {
      expect(h.emit).toHaveBeenCalledTimes(2);
    });
  });

  it('invalidates in-flight captures on reset and does not poison dedup for the next session', async () => {
    const h = createHarness({ screenshotPolicy: 'key-moments' });
    const staleShot = createDeferred<{ data: string }>();
    h.captureScreenshot.mockReturnValueOnce(staleShot.promise);
    hashMocks.averageHashFromBlob.mockResolvedValue('1234567890abcdef');

    // Session 1 starts a capture, then stops/resets before it resolves.
    h.scheduler.onEvent(makeEvent('nav', 1));
    h.scheduler.reset();

    staleShot.resolve({ data: IMG_BASE64 });
    await flushPromises();

    expect(h.storeScreenshot).not.toHaveBeenCalled();
    expect(h.emit).not.toHaveBeenCalled();

    // Session 2 captures the exact same screen and must NOT be deduped by Session 1.
    await h.scheduler.capture(1, 'nav', 'Session start');
    expect(h.storeScreenshot).toHaveBeenCalledTimes(1);
    expect(h.emit).toHaveBeenCalledTimes(1);
  });

  it('clears pending debounced captures on tab-closed without screenshotting the closed tab', async () => {
    vi.useFakeTimers();
    const h = createHarness({ screenshotPolicy: 'every-interaction' });

    h.scheduler.onEvent(makeEvent('click', 7));
    h.scheduler.onEvent(makeEvent('tab-closed', 7, { url: 'https://example.com', title: 'Closed' }));

    await vi.advanceTimersByTimeAsync(1000);

    expect(h.captureScreenshot).not.toHaveBeenCalled();
    expect(h.emit).not.toHaveBeenCalled();
  });

  it('cancels in-flight captures for a closed tab without affecting other tabs', async () => {
    const h = createHarness({ screenshotPolicy: 'key-moments' });
    const closedTabShot = createDeferred<{ data: string }>();
    const liveTabShot = createDeferred<{ data: string }>();

    h.captureScreenshot
      .mockReturnValueOnce(closedTabShot.promise)
      .mockReturnValueOnce(liveTabShot.promise);

    h.scheduler.onEvent(makeEvent('error', 7));
    h.scheduler.onEvent(makeEvent('error', 8));

    h.scheduler.onEvent(makeEvent('tab-closed', 7, { url: 'https://a.test', title: 'A' }));

    closedTabShot.resolve({ data: IMG_BASE64 });
    liveTabShot.resolve({ data: IMG_BASE64 });

    await vi.waitFor(() => {
      expect(h.emit).toHaveBeenCalledTimes(1);
    });

    expect(h.storeScreenshot).toHaveBeenCalledTimes(1);
    expect(h.emitted[0]).toMatchObject({ type: 'screenshot', tabId: 8 });
  });

  it('always closes ImageBitmap even when downscaling fails', async () => {
    const h = createHarness();
    const oversizedClose = vi.fn();

    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({
        width: 2800,
        height: 1600,
        close: oversizedClose,
      })),
    );
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext() {
          return { drawImage: vi.fn() };
        }
        async convertToBlob(): Promise<Blob> {
          throw new Error('encode failed');
        }
      },
    );

    await h.scheduler.capture(1, 'manual');

    expect(oversizedClose).toHaveBeenCalledTimes(1);
    expect(h.storeScreenshot).not.toHaveBeenCalled();
    expect(h.emit).not.toHaveBeenCalled();
  });

  it('respects screenshot policy filtering for on-demand and HTTP status codes', async () => {
    const onDemand = createHarness({ screenshotPolicy: 'on-demand' });
    onDemand.scheduler.onEvent(makeEvent('error', 1));
    onDemand.scheduler.onEvent(makeEvent('nav', 1));
    await flushPromises();
    expect(onDemand.captureScreenshot).not.toHaveBeenCalled();

    const keyMoments = createHarness({ screenshotPolicy: 'key-moments' });
    keyMoments.scheduler.onEvent(makeEvent('net-request', 1, { status: 200 }));
    await flushPromises();
    expect(keyMoments.captureScreenshot).not.toHaveBeenCalled();

    keyMoments.scheduler.onEvent(makeEvent('net-request', 1, { status: 404 }));
    await vi.waitFor(() => {
      expect(keyMoments.emit).toHaveBeenCalledTimes(1);
    });
    expect(keyMoments.emitted[0]).toMatchObject({
      type: 'screenshot',
      tabId: 1,
      payload: { trigger: 'error' },
    });
  });
  it('rolls back stored asset and skips onScreenshotAccepted when capture becomes stale during storage', async () => {
    const storeDeferred = createDeferred<{ assetId: string; size: number }>();
    const deleteAsset = vi.fn<NonNullable<ScreenshotDeps['deleteAsset']>>(async () => {});
    const onScreenshotAccepted = vi.fn<NonNullable<ScreenshotDeps['onScreenshotAccepted']>>();
    const emit = vi.fn<ScreenshotDeps['emit']>();

    const scheduler = new ScreenshotScheduler({
      captureScreenshot: vi.fn(async () => ({ data: IMG_BASE64 })),
      getSettings: () => ({ ...DEFAULT_SETTINGS, screenshotPolicy: 'key-moments' }),
      emit,
      storeScreenshot: vi.fn(() => storeDeferred.promise),
      deleteAsset,
      onScreenshotAccepted,
    });

    const capturePromise = scheduler.capture(1, 'manual');
    await flushPromises();

    // Tab closes while storeScreenshot is still pending
    scheduler.clearTab(1);
    storeDeferred.resolve({ assetId: 'ast_stale', size: 2048 });
    await capturePromise;

    expect(deleteAsset).toHaveBeenCalledWith('ast_stale');
    expect(onScreenshotAccepted).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('keeps TabEpoch alive for an in-flight manual capture after an automatic capture finishes', async () => {
    const autoDeferred = createDeferred<{ data: string }>();
    const manualDeferred = createDeferred<{ data: string }>();
    const captureScreenshot = vi
      .fn<ScreenshotDeps['captureScreenshot']>()
      .mockImplementationOnce(() => autoDeferred.promise)
      .mockImplementationOnce(() => manualDeferred.promise);
    const emit = vi.fn<ScreenshotDeps['emit']>();

    const scheduler = new ScreenshotScheduler({
      captureScreenshot,
      getSettings: () => ({ ...DEFAULT_SETTINGS, screenshotPolicy: 'key-moments' }),
      emit,
      storeScreenshot: vi.fn(async () => ({ assetId: 'ast_1', size: 512 })),
    });

    const autoPromise = scheduler.capture(1, 'interaction');
    const manualPromise = scheduler.capture(1, 'manual');
    await flushPromises();

    // Automatic capture finishes first while manual capture is still in flight
    autoDeferred.resolve({ data: IMG_BASE64 });
    await autoPromise;
    expect(emit).toHaveBeenCalledTimes(1);

    // Closing the tab must still cancel the in-flight manual capture
    scheduler.clearTab(1);
    manualDeferred.resolve({ data: IMG_BASE64 });
    await manualPromise;

    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('preserves higher-priority error trigger over lower-priority nav trigger while a capture is in flight', async () => {
    const firstDeferred = createDeferred<{ data: string }>();
    const captureScreenshot = vi
      .fn<ScreenshotDeps['captureScreenshot']>()
      .mockImplementationOnce(() => firstDeferred.promise)
      .mockResolvedValueOnce({ data: IMG_BASE64 });
    const emitted: RawEvent[] = [];

    hashMocks.averageHashFromBlob
      .mockResolvedValueOnce('0000000000000000')
      .mockResolvedValueOnce('ffffffffffffffff');

    const scheduler = new ScreenshotScheduler({
      captureScreenshot,
      getSettings: () => ({ ...DEFAULT_SETTINGS, screenshotPolicy: 'key-moments' }),
      emit: (ev) => emitted.push(ev),
      storeScreenshot: vi.fn(async () => ({ assetId: 'ast_1', size: 512 })),
    });

    const firstCapture = scheduler.capture(1, 'interaction');
    await flushPromises();

    // Queue an error trigger, then a lower-priority nav trigger while tab 1 is busy
    scheduler.onEvent(makeEvent('error', 1));
    scheduler.onEvent(makeEvent('nav', 1));

    firstDeferred.resolve({ data: IMG_BASE64 });
    await firstCapture;

    await vi.waitFor(() => {
      expect(emitted).toHaveLength(2);
    });
    expect(emitted[1]).toMatchObject({
      type: 'screenshot',
      tabId: 1,
      payload: { trigger: 'error' },
    });
  });
});