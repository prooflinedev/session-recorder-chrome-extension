import { describe, expect, it } from 'vitest';
import { EncodedBuffer, type EncodedFrame } from './video-buffer';

/** One frame every 100 ms, a keyframe every 2 seconds. */
function frame(i: number, size = 10): EncodedFrame {
  return { at: i * 100, key: i % 20 === 0, data: new Uint8Array(size) };
}
const times = (frames: EncodedFrame[]) => frames.map((f) => f.at);

describe('rolling encoded video', () => {
  it('returns a short capture from its first keyframe to the end', () => {
    const buffer = new EncodedBuffer({ maxBytes: 1 << 20 });
    for (let i = 0; i < 50; i++) buffer.add(frame(i));
    expect(times(buffer.frames(0, 4900))).toEqual(Array.from({ length: 50 }, (_, i) => i * 100));
  });

  it('starts a saved clip on a keyframe, never on a frame that needs earlier ones', () => {
    const buffer = new EncodedBuffer({ maxBytes: 1 << 20 });
    for (let i = 0; i < 100; i++) buffer.add(frame(i));
    const saved = buffer.frames(2500, 9900);
    expect(saved[0]).toMatchObject({ at: 4000, key: true });
    expect(saved.at(-1)!.at).toBe(9900);
    expect(buffer.frames(2500, 5000).at(-1)!.at).toBe(5000);
  });

  it('drops footage older than two minutes', () => {
    const buffer = new EncodedBuffer({ maxBytes: 1 << 20 });
    for (let i = 0; i < 1500; i++) buffer.add(frame(i));
    const kept = buffer.frames(0, 149_900);
    expect(kept[0]).toMatchObject({ at: 30_000, key: true });
    expect(kept).toHaveLength(1200);
  });

  it('stays under the byte limit by dropping whole groups of the oldest frames', () => {
    const buffer = new EncodedBuffer({ maxBytes: 450 });
    for (let i = 0; i < 60; i++) buffer.add(frame(i));
    expect(buffer.bytes).toBeLessThanOrEqual(450);
    const kept = buffer.frames(0, 5900);
    expect(kept[0]).toMatchObject({ at: 2000, key: true });
    expect(kept.at(-1)!.at).toBe(5900);
  });

  it('ignores frames before the first keyframe and empties on clear', () => {
    const buffer = new EncodedBuffer({ maxBytes: 1 << 20 });
    buffer.add(frame(1));
    expect(buffer.frames(0, 1000)).toEqual([]);
    buffer.add(frame(20));
    buffer.clear();
    expect(buffer.frames(0, 5000)).toEqual([]);
    expect(buffer.bytes).toBe(0);
  });
});
