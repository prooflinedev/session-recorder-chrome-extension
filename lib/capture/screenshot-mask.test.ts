// @vitest-environment jsdom
import { describe, expect, it, beforeEach } from 'vitest';
import {
  BLUR_CELL_CSS,
  blurCellPx,
  blurPixels,
  collectMaskRegions,
  MAX_MASK_RECTS,
  paintMasks,
  scaleMaskRects,
  type MaskPixels,
  type MaskRect,
} from './screenshot-mask';

/** jsdom has no layout: give elements explicit boxes via a data attribute. */
function layout(): void {
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-box]'))) {
    const [x = 0, y = 0, w = 0, h = 0] = el.dataset.box!.split(',').map(Number);
    el.getBoundingClientRect = () =>
      ({ x, y, left: x, top: y, width: w, height: h, right: x + w, bottom: y + h, toJSON() {} }) as DOMRect;
  }
}

function page(html: string): void {
  document.body.innerHTML = html;
  layout();
}

const win = { innerWidth: 800, innerHeight: 600 } as Window;

describe('collectMaskRegions', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('reports secret and personal fields and skips ordinary ones', () => {
    page(`
      <input id="user" name="username" data-box="10,10,200,30">
      <input type="password" name="pw" data-box="10,50,200,30">
      <input name="api_token" data-box="10,90,200,30">
      <textarea name="notes" data-box="10,130,200,60"></textarea>
      <input name="project_name" data-box="10,200,200,30">
      <input type="email" name="contact" data-box="10,240,200,30">
    `);
    const snap = collectMaskRegions(document, win);
    expect(snap.viewport).toEqual({ w: 800, h: 600 });
    // Padded by 2px on each side.
    expect(snap.rects).toEqual([
      { x: 8, y: 8, w: 204, h: 34 },
      { x: 8, y: 48, w: 204, h: 34 },
      { x: 8, y: 88, w: 204, h: 34 },
      { x: 8, y: 238, w: 204, h: 34 },
    ]);
  });

  it('masks a [data-sr-redact] region once, not each field inside it', () => {
    page(`
      <section data-sr-redact data-box="0,200,400,100">
        <input type="password" data-box="10,210,100,20">
        <p>Account 1234</p>
      </section>
    `);
    expect(collectMaskRegions(document, win).rects).toEqual([
      { x: 0, y: 198, w: 402, h: 104 },
    ]);
  });

  it('skips hidden inputs, empty boxes and anything off screen', () => {
    page(`
      <input type="hidden" name="csrf_token" data-box="0,0,100,20">
      <input type="password" data-box="0,0,0,0">
      <input type="password" data-box="10,700,100,20">
      <div data-sr-redact data-box="-500,10,100,20"></div>
    `);
    expect(collectMaskRegions(document, win).rects).toEqual([]);
  });

  it('clips a region that crosses the viewport edge', () => {
    page('<div data-sr-redact data-box="700,550,300,200"></div>');
    expect(collectMaskRegions(document, win).rects).toEqual([
      { x: 698, y: 548, w: 102, h: 52 },
    ]);
  });

  it('caps the number of regions', () => {
    const boxes = Array.from(
      { length: MAX_MASK_RECTS + 20 },
      (_, i) => `<input type="password" data-box="0,${i % 500},10,1">`,
    ).join('');
    page(boxes);
    expect(collectMaskRegions(document, win).rects).toHaveLength(MAX_MASK_RECTS);
  });
});

describe('scaleMaskRects', () => {
  const snapshot = {
    viewport: { w: 800, h: 600 },
    rects: [{ x: 10.4, y: 20.6, w: 100, h: 30 }],
  };

  it('maps CSS pixels to device pixels, rounding outward', () => {
    // A 2x (retina) capture.
    expect(scaleMaskRects(snapshot, 1600, 1200)).toEqual([
      { x: 20, y: 41, w: 201, h: 61 },
    ]);
  });

  it('maps onto a downscaled image', () => {
    expect(scaleMaskRects(snapshot, 400, 300)).toEqual([
      { x: 5, y: 10, w: 51, h: 16 },
    ]);
  });

  it('clips to the image', () => {
    const edge = { viewport: { w: 100, h: 100 }, rects: [{ x: 90, y: 90, w: 50, h: 50 }] };
    expect(scaleMaskRects(edge, 100, 100)).toEqual([{ x: 90, y: 90, w: 10, h: 10 }]);
  });

  it('ignores missing, malformed or empty input', () => {
    expect(scaleMaskRects(null, 100, 100)).toEqual([]);
    expect(scaleMaskRects({ viewport: { w: 0, h: 0 }, rects: snapshot.rects }, 100, 100)).toEqual([]);
    expect(
      scaleMaskRects(
        {
          viewport: { w: 100, h: 100 },
          rects: [
            { x: Number.NaN, y: 0, w: 1, h: 1 },
            { x: 0, y: 0, w: -5, h: 1 },
          ],
        },
        100,
        100,
      ),
    ).toEqual([]);
  });
});

/** A w x h RGBA buffer of black-on-white vertical strokes, like text. */
function strokes(w: number, h: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = x % 4 < 2 ? 0 : 255;
      data.set([v, v, v, 255], (y * w + x) * 4);
    }
  }
  return data;
}

function luminanceRange(data: Uint8ClampedArray): [number, number] {
  let lo = 255;
  let hi = 0;
  for (let i = 0; i < data.length; i += 4) {
    lo = Math.min(lo, data[i]!);
    hi = Math.max(hi, data[i]!);
  }
  return [lo, hi];
}

describe('blurPixels', () => {
  it('flattens text-like strokes into a near-uniform grey', () => {
    const data = strokes(80, 40);
    expect(luminanceRange(data)).toEqual([0, 255]);
    blurPixels(data, 80, 40, 20);
    const [lo, hi] = luminanceRange(data);
    // Every 2px stroke is averaged away: nothing near black or white remains.
    expect(hi - lo).toBeLessThan(8);
    expect(lo).toBeGreaterThan(110);
    expect(hi).toBeLessThan(145);
  });

  it('keeps the broad shape of the area', () => {
    // Left half dark, right half light: a blur keeps that, a box would not.
    const w = 80;
    const h = 20;
    const data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const v = i % w < w / 2 ? 20 : 230;
      data.set([v, v, v, 255], i * 4);
    }
    blurPixels(data, w, h, 20);
    expect(data[0]).toBeLessThan(60);
    expect(data[(w - 1) * 4]).toBeGreaterThan(190);
  });

  it('handles a region smaller than one cell and keeps it opaque', () => {
    const data = strokes(5, 3);
    blurPixels(data, 5, 3, 20);
    const [lo, hi] = luminanceRange(data);
    expect(hi - lo).toBe(0);
    for (let i = 3; i < data.length; i += 4) expect(data[i]).toBe(255);
  });
});

describe('blurCellPx', () => {
  it('scales the CSS cell size to image pixels', () => {
    const snap = { viewport: { w: 400, h: 300 }, rects: [] };
    expect(blurCellPx(snap, 800)).toBe(BLUR_CELL_CSS * 2);
    expect(blurCellPx(snap, 400)).toBe(BLUR_CELL_CSS);
    expect(blurCellPx(snap, 40)).toBe(6);
    expect(blurCellPx(null, 800)).toBe(BLUR_CELL_CSS);
  });
});

describe('paintMasks', () => {
  it('blurs every rectangle in place', () => {
    const reads: MaskRect[] = [];
    const writes: Array<{ x: number; y: number; pixels: MaskPixels }> = [];
    const ctx = {
      getImageData: (x: number, y: number, w: number, h: number): MaskPixels => {
        reads.push({ x, y, w, h });
        return { data: strokes(w, h), width: w, height: h };
      },
      putImageData: (pixels: MaskPixels, x: number, y: number) => writes.push({ x, y, pixels }),
    };
    paintMasks(
      ctx,
      [
        { x: 1, y: 2, w: 40, h: 20 },
        { x: 50, y: 6, w: 60, h: 30 },
      ],
      20,
    );
    expect(reads).toEqual([
      { x: 1, y: 2, w: 40, h: 20 },
      { x: 50, y: 6, w: 60, h: 30 },
    ]);
    expect(writes.map(({ x, y }) => [x, y])).toEqual([
      [1, 2],
      [50, 6],
    ]);
    for (const { pixels } of writes) {
      const [lo, hi] = luminanceRange(pixels.data);
      expect(hi - lo).toBeLessThan(8);
    }
  });
});
