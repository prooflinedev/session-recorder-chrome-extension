import { describe, expect, it } from 'vitest';
import { captureSize, TARGET_FPS, tabVideoConstraints, VIDEO_BITRATE, videoBitrate, SizeFollower, SIZE_SETTLE_MS } from './quality';

describe('video quality targets', () => {
  it('records 30 frames per second', () => {
    expect(TARGET_FPS).toBe(30);
  });

  it('targets 10 Mbps and keeps any requested bitrate between 8 and 12 Mbps', () => {
    expect(VIDEO_BITRATE).toEqual({ default: 10_000_000, min: 8_000_000, max: 12_000_000 });
    expect(videoBitrate()).toBe(10_000_000);
    expect(videoBitrate(9_000_000)).toBe(9_000_000);
    expect(videoBitrate(2_000_000)).toBe(8_000_000);
    expect(videoBitrate(50_000_000)).toBe(12_000_000);
    expect(videoBitrate(Number.NaN)).toBe(10_000_000);
  });
});

describe('size of the captured tab picture', () => {
  it('uses the real screen pixels of the page, up to 1920x1080', () => {
    expect(captureSize({ width: 1920, height: 1080 }, 1)).toEqual({ width: 1920, height: 1080 });
    // A Retina screen has twice the pixels; they are fitted into 1080p.
    expect(captureSize({ width: 1280, height: 720 }, 2)).toEqual({ width: 1920, height: 1080 });
    expect(captureSize({ width: 1280, height: 720 }, 1)).toEqual({ width: 1280, height: 720 });
  });

  it('keeps the page shape, with the even sides a video encoder needs', () => {
    const size = captureSize({ width: 1512, height: 857 }, 2)!;
    expect(size.height).toBe(1080);
    expect(size.width % 2).toBe(0);
    expect(size.height % 2).toBe(0);
    expect(Math.abs(size.width / size.height - 1512 / 857)).toBeLessThan(0.005);
    // Portrait pages are limited by their height.
    expect(captureSize({ width: 900, height: 1600 }, 1)).toEqual({ width: 608, height: 1080 });
  });

  it('never enlarges a small page and gives nothing for an unknown one', () => {
    expect(captureSize({ width: 801, height: 601 }, 1)).toEqual({ width: 800, height: 600 });
    expect(captureSize({ width: 0, height: 0 }, 1)).toBeUndefined();
    expect(captureSize({ width: 1280, height: 720 }, Number.NaN)).toEqual({ width: 1280, height: 720 });
  });
});

describe('tab capture settings', () => {
  it('asks Chrome for a steady 30 frames per second, also while the page is still', () => {
    const { mandatory } = tabVideoConstraints('stream-id');
    expect(mandatory).toMatchObject({ chromeMediaSource: 'tab', chromeMediaSourceId: 'stream-id', maxFrameRate: 30, minFrameRate: 30 });
  });

  it('starts at the given size, with room to grow to 1080p when the page changes shape', () => {
    const { mandatory } = tabVideoConstraints('id', { width: 1400, height: 1080 });
    expect(mandatory).toMatchObject({ minWidth: 1400, minHeight: 1080, maxWidth: 1920, maxHeight: 1080 });
    // Chrome only allows a later size inside the first maximum.
    expect(tabVideoConstraints('id', { width: 608, height: 1080 }).mandatory).toMatchObject({ maxWidth: 1920, maxHeight: 1080 });
    expect(tabVideoConstraints('id', { width: 0, height: 0 }).mandatory).not.toHaveProperty('maxWidth');
  });
});

// The side panel slides open and shut, so the video waits until the page has
// kept its new size for a moment, then changes size once.
describe('following the page size', () => {
  it('starts at the first size it sees', () => {
    expect(new SizeFollower().next({ width: 1400, height: 1080 }, 0)).toEqual({ width: 1400, height: 1080 });
  });

  it('changes size once the page has kept a new size for a moment', () => {
    const follow = new SizeFollower({ width: 1400, height: 1080 });
    const wide = { width: 1920, height: 1080 };
    expect(follow.next(wide, 1000)).toEqual({ width: 1400, height: 1080 });
    expect(follow.next(wide, 1000 + SIZE_SETTLE_MS - 1)).toEqual({ width: 1400, height: 1080 });
    expect(follow.next(wide, 1000 + SIZE_SETTLE_MS)).toEqual(wide);
  });

  it('waits again while the size is still changing', () => {
    const follow = new SizeFollower({ width: 1400, height: 1080 });
    follow.next({ width: 1600, height: 1080 }, 0);
    follow.next({ width: 1800, height: 1080 }, SIZE_SETTLE_MS);
    expect(follow.next({ width: 1800, height: 1080 }, SIZE_SETTLE_MS + 10)).toEqual({ width: 1400, height: 1080 });
    expect(follow.next({ width: 1800, height: 1080 }, 2 * SIZE_SETTLE_MS)).toEqual({ width: 1800, height: 1080 });
  });

  it('ignores a pixel or two of rounding and a size that comes back', () => {
    const follow = new SizeFollower({ width: 1400, height: 1080 });
    expect(follow.next({ width: 1402, height: 1078 }, 5000)).toEqual({ width: 1400, height: 1080 });
    follow.next({ width: 1920, height: 1080 }, 0);
    follow.next({ width: 1400, height: 1080 }, 100);
    expect(follow.next({ width: 1920, height: 1080 }, SIZE_SETTLE_MS)).toEqual({ width: 1400, height: 1080 });
  });
});
