import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeDefaultSettings } from '@/lib/session/settings';
import type { SessionEvent } from '@/lib/session/types';
import { ScreenshotScheduler } from './screenshots';

vi.mock('@/lib/util/hash', () => ({ averageHashFromBlob: async () => '0', hammingHex: () => 64 }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('ScreenshotScheduler.cancelPending', () => {
  it('stops an automatic screenshot scheduled before a pause', () => {
    vi.useFakeTimers();
    const captureScreenshot = vi.fn(async () => ({ data: '' }));
    const s = new ScreenshotScheduler({
      captureScreenshot,
      getSettings: () => ({ ...makeDefaultSettings(), screenshotPolicy: 'every-interaction' }),
      emit: vi.fn(),
      storeScreenshot: vi.fn(),
    });
    s.onEvent({ type: 'click', tabId: 1 } as SessionEvent);
    s.cancelPending();
    vi.advanceTimersByTime(1_000);
    expect(captureScreenshot).not.toHaveBeenCalled();
  });
});

describe('ScreenshotScheduler.capture', () => {
  const setup = (opts: { switchDuring: 'capture' | 'store' | 'never' }) => {
    vi.stubGlobal('createImageBitmap', async () => ({ width: 10, height: 10, close() {} }));
    let current = 'a';
    const emit = vi.fn();
    const storeScreenshot = vi.fn(async () => {
      if (opts.switchDuring === 'store') current = 'b';
      return { assetId: 'x', size: 1 };
    });
    const s = new ScreenshotScheduler({
      captureScreenshot: vi.fn(async () => {
        if (opts.switchDuring === 'capture') current = 'b';
        return { data: 'AAAA' };
      }),
      getSettings: () => makeDefaultSettings(),
      emit,
      storeScreenshot,
      sessionId: () => current,
    });
    return { s, emit, storeScreenshot };
  };

  it('stores and emits a shot of the session that asked for it', async () => {
    const { s, emit, storeScreenshot } = setup({ switchDuring: 'never' });
    await s.capture(1, 'manual');
    expect(storeScreenshot).toHaveBeenCalledWith('AAAA', 'a');
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('drops a shot when the session ends while it is being taken', async () => {
    const { s, emit, storeScreenshot } = setup({ switchDuring: 'capture' });
    await s.capture(1, 'manual');
    expect(storeScreenshot).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('does not add a shot to the next session when the session ends while it is stored', async () => {
    const { s, emit } = setup({ switchDuring: 'store' });
    await s.capture(1, 'manual');
    expect(emit).not.toHaveBeenCalled();
  });
});
