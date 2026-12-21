import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '@/lib/session/settings';
import { ScreenshotScheduler, type ScreenshotDeps } from './screenshots';

describe('ScreenshotScheduler.capture', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('returns false when captureScreenshot fails', async () => {
    const emit = vi.fn();
    const storeScreenshot = vi.fn();
    const scheduler = new ScreenshotScheduler({
      captureScreenshot: vi.fn().mockRejectedValue(new Error('tab switched')),
      getSettings: () => ({ ...DEFAULT_SETTINGS }),
      emit,
      storeScreenshot,
    });

    const ok = await scheduler.capture(42, 'manual', 'checkpoint');
    expect(ok).toBe(false);
    expect(storeScreenshot).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('returns true when a manual screenshot is captured and emitted', async () => {
    const close = vi.fn();
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn().mockResolvedValue({ width: 800, height: 600, close }),
    );
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext() {
          return {
            drawImage: vi.fn(),
            getImageData: () => ({ data: new Uint8ClampedArray(8 * 8 * 4) }),
          };
        }
      },
    );

    const emit = vi.fn((raw) => ({
      id: 'evt_1',
      sessionId: 'sess_1',
      t: 100,
      tabId: raw.tabId,
      type: raw.type,
      payload: raw.payload,
      importance: 1,
      protected: false,
    }));
    const storeScreenshot = vi
      .fn()
      .mockResolvedValue({ assetId: 'ast_1', size: 16 });

    const scheduler = new ScreenshotScheduler({
      captureScreenshot: vi
        .fn()
        .mockResolvedValue({ data: btoa('fake-jpeg-bytes') }),
      getSettings: () => ({ ...DEFAULT_SETTINGS }),
      emit,
      storeScreenshot,
    });

    const ok = await scheduler.capture(42, 'manual', 'checkpoint');
    expect(ok).toBe(true);
    expect(storeScreenshot).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalled();
  });
});

describe('ScreenshotScheduler.capture when the session cannot record', () => {
  function stubImageApis(): void {
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn().mockResolvedValue({ width: 800, height: 600, close: vi.fn() }),
    );
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext() {
          return {
            drawImage: vi.fn(),
            getImageData: () => ({ data: new Uint8ClampedArray(8 * 8 * 4) }),
          };
        }
      },
    );
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('returns false and keeps no dedup state when emit drops the screenshot event', async () => {
    stubImageApis();
    // The background funnel returns undefined for dropped events (e.g. paused).
    const emit = vi.fn(() => undefined);
    const storeScreenshot = vi.fn().mockResolvedValue({ assetId: 'ast_1', size: 16 });
    const updateEvent = vi.fn();
    const scheduler = new ScreenshotScheduler({
      captureScreenshot: vi.fn().mockResolvedValue({ data: btoa('fake-jpeg-bytes') }),
      getSettings: () => ({ ...DEFAULT_SETTINGS }),
      emit,
      storeScreenshot,
      updateEvent,
    });

    expect(await scheduler.capture(42, 'manual', 'checkpoint')).toBe(false);
    // A later identical automatic capture must not "fold" into the event that
    // was never recorded: it is stored and emitted afresh instead.
    expect(await scheduler.capture(42, 'interaction')).toBe(false);
    expect(updateEvent).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledTimes(2);
  });

  it('skips capture entirely and writes no asset while canEmit is false', async () => {
    stubImageApis();
    const captureScreenshot = vi.fn().mockResolvedValue({ data: btoa('fake-jpeg-bytes') });
    const emit = vi.fn();
    const storeScreenshot = vi.fn();
    const scheduler = new ScreenshotScheduler({
      captureScreenshot,
      getSettings: () => ({ ...DEFAULT_SETTINGS }),
      emit,
      storeScreenshot,
      canEmit: () => false,
    });

    expect(await scheduler.capture(42, 'manual', 'checkpoint')).toBe(false);
    expect(captureScreenshot).not.toHaveBeenCalled();
    expect(storeScreenshot).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('writes no orphan asset when the session pauses mid-capture', async () => {
    stubImageApis();
    let live = true;
    const captureScreenshot = vi.fn(async () => {
      live = false; // paused while the frame was in flight
      return { data: btoa('fake-jpeg-bytes') };
    });
    const emit = vi.fn();
    const storeScreenshot = vi.fn();
    const scheduler = new ScreenshotScheduler({
      captureScreenshot,
      getSettings: () => ({ ...DEFAULT_SETTINGS }),
      emit,
      storeScreenshot,
      canEmit: () => live,
    });

    expect(await scheduler.capture(42, 'manual', 'checkpoint')).toBe(false);
    expect(captureScreenshot).toHaveBeenCalledTimes(1);
    expect(storeScreenshot).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('does not fold a near-duplicate interaction shot when the session pauses mid-capture', async () => {
    stubImageApis();
    let live = true;
    let call = 0;
    const captureScreenshot = vi.fn(async () => {
      call += 1;
      if (call === 2) live = false; // paused while duplicate capture is in flight
      return { data: btoa('fake-jpeg-bytes') };
    });
    const emit = vi.fn<ScreenshotDeps['emit']>((raw) => ({
      id: 'evt_1',
      sessionId: 'ses_1',
      t: 100,
      tabId: raw.tabId,
      type: raw.type,
      payload: raw.payload,
      importance: 1,
      protected: false,
    }) as import('@/lib/session/types').SessionEvent);
    const storeScreenshot = vi.fn().mockResolvedValue({ assetId: 'ast_1', size: 16 });
    const updateEvent = vi.fn();
    const scheduler = new ScreenshotScheduler({
      captureScreenshot,
      getSettings: () => ({ ...DEFAULT_SETTINGS }),
      emit,
      storeScreenshot,
      updateEvent,
      canEmit: () => live,
    });

    expect(await scheduler.capture(42, 'nav', 'start')).toBe(true);
    expect(await scheduler.capture(42, 'interaction')).toBe(false);
    expect(updateEvent).not.toHaveBeenCalled();
    expect(storeScreenshot).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledTimes(1);
  });
});
