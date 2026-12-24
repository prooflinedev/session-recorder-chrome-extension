import { describe, expect, it } from 'vitest';
import { BitrateControl } from './bitrate';
import { REPLAY_MAX_BYTES, VIDEO_BITRATE } from './quality';

const MB = 1024 * 1024;
const control = () => new BitrateControl({ maxBytes: 64 * MB, windowMs: 120_000, max: 3_000_000, min: 500_000 });
/** Bytes produced in two seconds at this many bits per second. */
const twoSeconds = (bitsPerSecond: number) => (bitsPerSecond * 2) / 8;

describe('adaptive replay bitrate', () => {
  it('starts at the highest quality', () => {
    expect(control().bitrate).toBe(3_000_000);
  });

  it('lowers the target when the encoder produces more than two minutes can hold', () => {
    const c = control();
    // 64 MB over two minutes allows about 4.4 megabits per second.
    const next = c.update(twoSeconds(6_000_000), 2000);
    expect(next).toBeLessThan(3_000_000);
    // If the encoder overshoots by the same factor again, the result fits.
    expect(next * 2).toBeLessThanOrEqual((64 * MB * 8) / 120);
  });

  it('keeps lowering while the output is still too large, but never below the minimum', () => {
    const c = control();
    for (let i = 0; i < 50; i++) c.update(twoSeconds(20_000_000), 2000);
    expect(c.bitrate).toBe(500_000);
  });

  it('raises the target again, step by step, once the output fits', () => {
    const c = control();
    for (let i = 0; i < 5; i++) c.update(twoSeconds(8_000_000), 2000);
    const low = c.bitrate;
    const next = c.update(twoSeconds(1_000_000), 2000);
    expect(next).toBeGreaterThan(low);
    expect(next).toBeLessThanOrEqual(low * 1.25);
    for (let i = 0; i < 50; i++) c.update(twoSeconds(1_000_000), 2000);
    expect(c.bitrate).toBe(3_000_000);
  });

  it('keeps the 10 Mbps target for two minutes of replay, and up to 12 Mbps of encoder output', () => {
    const replay = new BitrateControl({
      maxBytes: REPLAY_MAX_BYTES,
      windowMs: 120_000,
      max: VIDEO_BITRATE.default,
      min: VIDEO_BITRATE.min,
    });
    expect(replay.bitrate).toBe(10_000_000);
    expect(replay.update(twoSeconds(12_000_000), 2000)).toBe(10_000_000);
    // A page that overwhelms the encoder lowers the target, never below 8 Mbps.
    for (let i = 0; i < 50; i++) replay.update(twoSeconds(40_000_000), 2000);
    expect(replay.bitrate).toBe(8_000_000);
  });

  it('ignores an empty measurement', () => {
    const c = control();
    expect(c.update(0, 0)).toBe(3_000_000);
  });
});
