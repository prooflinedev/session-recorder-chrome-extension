import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SETTINGS } from '@/lib/session/settings';
import { ScreenshotScheduler } from './screenshots';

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
