import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CaptureSettings, RawEvent, SessionEvent } from '@/lib/session/types';
import { ScreenshotScheduler, type ScreenshotDeps } from './screenshots';

function makeSettings(policy: CaptureSettings['screenshotPolicy']): CaptureSettings {
  return {
    screenshotPolicy: policy,
    inlineBodyCapBytes: 64 * 1024,
    assetBodyCapBytes: 512 * 1024,
    fileCapBytes: 1024 * 1024,
    redactionEnabled: true,
    customRedaction: { headerNames: [], bodyKeyPatterns: [], urlParamPatterns: [] },
    filterTelemetry: true,
    hoverDwellMs: 0,
    screenshotQuality: 80,
    screenshotDedupThreshold: 5,
    captureApiSpec: false,
  };
}

function makeEvent(type: 'click' | 'nav', tabId = 1): SessionEvent {
  if (type === 'click') {
    return {
      id: 'evt-click',
      sessionId: 's1',
      t: 10,
      tabId,
      type: 'click',
      importance: 10,
      payload: { descriptor: { tag: 'button' }, modifiers: [] },
    };
  }
  return {
    id: 'evt-nav',
    sessionId: 's1',
    t: 20,
    tabId,
    type: 'nav',
    importance: 20,
    payload: { url: 'https://shop.test/next' },
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('ScreenshotScheduler pause handling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({
      width: 100,
      height: 100,
      close: vi.fn(),
    })));
    vi.stubGlobal('OffscreenCanvas', class {
      getContext() {
        return {
          drawImage: vi.fn(),
          getImageData: () => ({ data: new Uint8ClampedArray(8 * 8 * 4) }),
        };
      }
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function setup(
    policy: CaptureSettings['screenshotPolicy'],
    overrides: Partial<ScreenshotDeps> = {},
  ) {
    let paused = false;
    const emitted: RawEvent[] = [];
    const captureScreenshot = vi.fn(async () => ({ data: '' }));
    const storeScreenshot = vi.fn(async () => ({ assetId: 'shot-1', size: 12 }));
    const scheduler = new ScreenshotScheduler({
      captureScreenshot,
      getSettings: () => makeSettings(policy),
      emit: (raw) => emitted.push(raw),
      storeScreenshot,
      isPaused: () => paused,
      ...overrides,
    });
    return {
      scheduler,
      emitted,
      captureScreenshot,
      storeScreenshot,
      setPaused: (value: boolean) => {
        paused = value;
      },
    };
  }

  it('never asks Chrome for a debounced every-interaction screenshot after pause', async () => {
    const { scheduler, emitted, captureScreenshot, storeScreenshot, setPaused } =
      setup('every-interaction');

    scheduler.onEvent(makeEvent('click'));
    setPaused(true);
    await vi.advanceTimersByTimeAsync(900);

    expect(captureScreenshot).not.toHaveBeenCalled();
    expect(storeScreenshot).not.toHaveBeenCalled();
    expect(emitted).toHaveLength(0);
  });

  it('drops an in-flight key-moments screenshot when pause starts before Chrome answers', async () => {
    let resolveShot!: (res: { data: string }) => void;
    const captureScreenshot = vi.fn(
      () =>
        new Promise<{ data: string }>((resolve) => {
          resolveShot = resolve;
        }),
    );
    const { scheduler, emitted, storeScreenshot, setPaused } = setup('key-moments', {
      captureScreenshot,
    });

    scheduler.onEvent(makeEvent('nav'));
    expect(captureScreenshot).toHaveBeenCalledTimes(1);

    setPaused(true);
    resolveShot({ data: '' });
    await flushMicrotasks();

    expect(storeScreenshot).not.toHaveBeenCalled();
    expect(emitted).toHaveLength(0);
  });

  it('takes one every-interaction screenshot when paused and resumed within 500 ms', async () => {
    const { scheduler, emitted, captureScreenshot, storeScreenshot, setPaused } =
      setup('every-interaction');

    scheduler.onEvent(makeEvent('click'));
    await vi.advanceTimersByTime(200);
    setPaused(true);
    await vi.advanceTimersByTime(100);
    setPaused(false);
    await vi.advanceTimersByTimeAsync(200);
    await flushMicrotasks();

    expect(captureScreenshot).toHaveBeenCalledTimes(1);
    expect(storeScreenshot).toHaveBeenCalledTimes(1);
    expect(emitted).toHaveLength(1);
  });

  it('takes one key-moments screenshot on navigation without a pause', async () => {
    const { scheduler, emitted, captureScreenshot, storeScreenshot } =
      setup('key-moments');

    scheduler.onEvent(makeEvent('nav'));
    await flushMicrotasks();

    expect(captureScreenshot).toHaveBeenCalledTimes(1);
    expect(storeScreenshot).toHaveBeenCalledTimes(1);
    expect(emitted).toHaveLength(1);
  });

  it.each(['manual', 'annotation'] as const)(
    'still stores %s screenshots during a pause',
    async (trigger) => {
      const { scheduler, emitted, captureScreenshot, storeScreenshot, setPaused } =
        setup('on-demand');

      setPaused(true);
      await scheduler.capture(1, trigger);

      expect(captureScreenshot).toHaveBeenCalledTimes(1);
      expect(storeScreenshot).toHaveBeenCalledTimes(1);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]!.payload).toMatchObject({ trigger });
    },
  );
});
