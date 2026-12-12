import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/util/hash', () => ({
  averageHashFromBlob: vi.fn(async () => '0000000000000000'),
  hammingHex: vi.fn(() => 64),
}));

import { DEFAULT_SETTINGS } from '@/lib/session/settings';
import type { CaptureSettings, RawEvent } from '@/lib/session/types';
import type { MaskSnapshot } from './screenshot-mask';
import { ScreenshotScheduler } from './screenshots';

/** Source image size the stubbed decoder reports. */
let imageSize = { width: 800, height: 600 };
const fills: Array<[number, number, number, number]> = [];
let canvases = 0;
let noContext = false;

class FakeCanvas {
  constructor(
    public width: number,
    public height: number,
  ) {
    canvases += 1;
  }
  getContext() {
    if (noContext) return null;
    return {
      drawImage: () => {},
      getImageData: (_x: number, _y: number, w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4),
        width: w,
        height: h,
      }),
      // Record each blurred region as it is written back.
      putImageData: (p: { width: number; height: number }, x: number, y: number) =>
        fills.push([x, y, p.width, p.height]),
    };
  }
  async convertToBlob() {
    return new Blob([new Uint8Array([9, 9, 9])], { type: 'image/jpeg' });
  }
}

const ORIGINAL = btoa('original-jpeg');

function scheduler(
  settings: Partial<CaptureSettings>,
  masks: MaskSnapshot | null,
): { s: ScreenshotScheduler; stored: string[]; emitted: RawEvent[]; asked: number[] } {
  const stored: string[] = [];
  const emitted: RawEvent[] = [];
  const asked: number[] = [];
  const s = new ScreenshotScheduler({
    captureScreenshot: async () => ({ data: ORIGINAL }),
    getSettings: () => ({ ...DEFAULT_SETTINGS, ...settings }),
    emit: (raw) => emitted.push(raw),
    storeScreenshot: async (b64) => {
      stored.push(b64);
      return { assetId: `a${stored.length}`, size: b64.length };
    },
    getMaskRegions: async (tabId) => {
      asked.push(tabId);
      return masks;
    },
  });
  return { s, stored, emitted, asked };
}

const MASKS: MaskSnapshot = {
  viewport: { w: 400, h: 300 },
  rects: [{ x: 10, y: 20, w: 100, h: 30 }],
};

describe('ScreenshotScheduler masking', () => {
  beforeEach(() => {
    imageSize = { width: 800, height: 600 };
    fills.length = 0;
    canvases = 0;
    noContext = false;
    vi.stubGlobal('OffscreenCanvas', FakeCanvas);
    vi.stubGlobal('createImageBitmap', async () => ({ ...imageSize, close: () => {} }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('blurs the page regions on the stored image', async () => {
    const { s, stored, emitted, asked } = scheduler({ redactionEnabled: true }, MASKS);
    await s.capture(7, 'manual');
    expect(asked).toEqual([7]);
    // 400x300 CSS viewport captured at 800x600: everything doubles.
    expect(fills).toEqual([[20, 40, 200, 60]]);
    expect(stored).toHaveLength(1);
    expect(stored[0]).not.toBe(ORIGINAL);
    expect(emitted[0]?.type).toBe('screenshot');
  });

  it('maps regions onto a downscaled shot', async () => {
    imageSize = { width: 2800, height: 2100 };
    const { s } = scheduler({ redactionEnabled: true }, MASKS);
    await s.capture(1, 'manual');
    // Stored at 1400x1050, so the 400px viewport scales by 3.5.
    expect(fills).toEqual([[35, 70, 350, 105]]);
  });

  it('keeps an unmasked, in-size shot byte for byte', async () => {
    const { s, stored } = scheduler({ redactionEnabled: true }, { viewport: { w: 400, h: 300 }, rects: [] });
    await s.capture(1, 'manual');
    expect(canvases).toBe(0);
    expect(stored).toEqual([ORIGINAL]);
  });

  it('stores the shot as before when the page cannot answer', async () => {
    const { s, stored } = scheduler({ redactionEnabled: true }, null);
    await s.capture(1, 'manual');
    expect(fills).toEqual([]);
    expect(stored).toEqual([ORIGINAL]);
  });

  it('drops the shot rather than store it unblurred when there is no canvas', async () => {
    noContext = true;
    const { s, stored, emitted } = scheduler({ redactionEnabled: true }, MASKS);
    await s.capture(1, 'manual');
    expect(stored).toEqual([]);
    expect(emitted).toEqual([]);
  });

  it('does not ask the page when redaction is off', async () => {
    const { s, stored, asked } = scheduler({ redactionEnabled: false }, MASKS);
    await s.capture(1, 'manual');
    expect(asked).toEqual([]);
    expect(fills).toEqual([]);
    expect(stored).toEqual([ORIGINAL]);
  });
});
