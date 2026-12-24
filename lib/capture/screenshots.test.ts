import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { CaptureSettings, RawEvent, ScreenshotTrigger } from '@/lib/session/types';
import { ScreenshotScheduler } from './screenshots';

vi.mock('@/lib/util/hash', () => ({ averageHashFromBlob: async () => 'ff', hammingHex: () => 64 }));

beforeEach(() => vi.stubGlobal('createImageBitmap', async () => ({ width: 800, height: 600, close() {} })));
afterEach(() => vi.unstubAllGlobals());

/** Asks for a picture, and lets something happen before Chrome gives it. */
async function takenAround(trigger: ScreenshotTrigger, meanwhile: (screenshots: ScreenshotScheduler) => void) {
  let give = () => {};
  const emitted: RawEvent[] = [];
  const storeScreenshot = vi.fn(async () => ({ assetId: 'a1', size: 1 }));
  const screenshots = new ScreenshotScheduler({
    captureScreenshot: () => new Promise((resolve) => { give = () => resolve({ data: btoa('picture') }); }),
    getSettings: () => ({ screenshotQuality: 80, screenshotDedupThreshold: 4 }) as CaptureSettings,
    emit: (raw) => emitted.push(raw),
    storeScreenshot,
  });
  const taken = screenshots.capture(1, trigger);
  meanwhile(screenshots);
  give();
  await taken;
  expect(storeScreenshot).toHaveBeenCalledTimes(emitted.length);
  return emitted.length;
}

it('keeps no picture that Chrome gives only after a pause or the end, unless somebody asked for it', async () => {
  expect(await takenAround('nav', () => {})).toBe(1);
  expect(await takenAround('nav', (screenshots) => screenshots.cancel())).toBe(0);
  expect(await takenAround('interaction', (screenshots) => screenshots.reset())).toBe(0);
  expect(await takenAround('manual', (screenshots) => screenshots.cancel())).toBe(1);
  expect(await takenAround('annotation', (screenshots) => screenshots.cancel())).toBe(1);
});
