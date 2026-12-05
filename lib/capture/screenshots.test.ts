import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeDefaultSettings } from '@/lib/session/settings';
import type { SessionEvent } from '@/lib/session/types';
import { ScreenshotScheduler } from './screenshots';

afterEach(() => vi.useRealTimers());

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
