import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { maskedFrame, paint } from './compose';
import { PICTURE_LAG_MS, RegionHistory, type RegionReport } from './mask-plan';

const report = (open: boolean): RegionReport => ({
  documentKey: 'doc',
  viewport: { width: 800, height: 600 },
  frame: 1,
  areas: open ? [{ x: 10, y: 10, width: 100, height: 100 }] : [],
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('OffscreenCanvas', class {
    getContext() { return { fillRect() {} }; }
    toDataURL() { return 'data:image/jpeg;base64,black'; }
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Takes one screenshot of a page whose list is closed, and tells how long it waited first. */
async function waitBeforePicture(...past: [ago: number, open: boolean][]) {
  const history = new RegionHistory();
  const started = Date.now();
  for (const [ago, open] of past) history.add(report(open), started - ago);
  let asked: number | undefined;
  const pending = maskedFrame({
    quality: 80,
    history,
    regions: async () => report(false),
    picture: async () => { asked = Date.now() - started; return undefined; },
  });
  await vi.runAllTimersAsync();
  await pending;
  return asked;
}

// A screenshot can show the page as it was up to PICTURE_LAG_MS ago.
describe('taking a screenshot of a page that was changing', () => {
  it('takes it at once when every recent report agrees', async () => {
    expect(await waitBeforePicture([240, false], [160, false], [80, false])).toBe(0);
  });

  it('waits when a private list opened and closed since the oldest recent report', async () => {
    expect(await waitBeforePicture([160, false], [80, true])).toBe(PICTURE_LAG_MS);
  });

  it('waits when the only report is seconds old', async () => {
    expect(await waitBeforePicture([4000, false])).toBe(PICTURE_LAG_MS);
  });
});

it('forgets earlier positions when the page could not report', async () => {
  const history = new RegionHistory();
  history.add(report(true), Date.now() - 200);
  history.add(report(true), Date.now());
  await maskedFrame({ quality: 80, history, regions: async () => undefined, picture: async () => undefined });
  // The page may have looked different meanwhile, so older reports prove nothing.
  expect(history.since(Date.now())).toBeUndefined();
});

describe('painting a picture', () => {
  /** Where a picture of this size ends up on a canvas, and its private area of 100 x 50 at (10, 20). */
  function painted(canvas: [number, number], picture: [number, number]) {
    let at = [1, 0, 0, 1, 0, 0];
    const onCanvas = (x: number, y: number, width: number, height: number) =>
      [x * at[0]! + at[4]!, y * at[3]! + at[5]!, width * at[0]!, height * at[3]!].map((n) => Math.round(n * 1000) / 1000);
    const fills: number[][] = [];
    let image: number[] = [];
    paint({
      canvas: { width: canvas[0], height: canvas[1] },
      setTransform: (...to: number[]) => { at = to; },
      fillRect: (...r: [number, number, number, number]) => fills.push(onCanvas(...r)),
      drawImage: (_: unknown, x: number, y: number) => { image = onCanvas(x, y, ...picture); },
      save() {}, restore() {}, beginPath() {}, rect() {}, clip() {},
    } as unknown as CanvasRenderingContext2D, {} as CanvasImageSource, {
      kind: 'mask', crop: { x: 0, y: 0, width: picture[0], height: picture[1] }, rects: [{ x: 10, y: 20, width: 100, height: 50 }],
    });
    return { image, mask: fills.at(-1) };
  }

  // The sides of a video are even numbers, those of a page are not.
  it.each([
    [[1920, 1010], [1920, 1009]],
    [[1920, 1008], [1920, 1009]],
    [[1920, 1010], [2880, 1514]],
    [[1920, 400], [1920, 401]],
    [[606, 1080], [607, 1080]],
  ] as [[number, number], [number, number]][])('fills a canvas of %j with a picture of %j, without a thin black line', (canvas, picture) => {
    const { image, mask } = painted(canvas, picture);
    expect(image).toEqual([0, 0, ...canvas]);
    // The mask stays on what it covers.
    const x = canvas[0] / picture[0], y = canvas[1] / picture[1];
    [10 * x, 20 * y, 100 * x, 50 * y].forEach((n, i) => expect(mask![i]).toBeCloseTo(n, 2));
  });

  it('keeps the shape of any other picture, in the middle', () => {
    expect(painted([1920, 1080], [1000, 1000])).toEqual({ image: [420, 0, 1080, 1080], mask: [430.8, 21.6, 108, 54] });
    expect(painted([1000, 1000], [1000, 500])).toEqual({ image: [0, 250, 1000, 500], mask: [10, 270, 100, 50] });
    expect(painted([1920, 1080], [1920, 1077])).toMatchObject({ image: [0, 1.5, 1920, 1077] });
  });
});
