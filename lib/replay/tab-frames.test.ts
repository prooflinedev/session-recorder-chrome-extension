import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adoptTabVideo, closeTabStream, hasTabStream } from '@/entrypoints/offscreen/tab-frames';

function tabVideo() {
  const track = { stop: vi.fn() };
  const stream = { getTracks: () => [track], getVideoTracks: () => [track] } as unknown as MediaStream;
  return { stream, stop: track.stop };
}

describe('reading a tab stream', () => {
  const frame = { timestamp: 0, close: vi.fn() };

  beforeEach(() => {
    frame.close.mockClear();
    vi.stubGlobal('MediaStreamTrackProcessor', class {
      readable = new ReadableStream({ start(controller) { controller.enqueue(frame); } });
    });
  });
  afterEach(() => {
    closeTabStream(1);
    vi.unstubAllGlobals();
  });

  it('has a picture until it is closed', async () => {
    const { stream, stop } = tabVideo();
    await adoptTabVideo(1, stream);
    expect(hasTabStream(1)).toBe(true);
    closeTabStream(1);
    expect(hasTabStream(1)).toBe(false);
    expect(stop).toHaveBeenCalledOnce();
    expect(frame.close).toHaveBeenCalledOnce();
  });

  it('stops a granted stream if the frame reader cannot start', async () => {
    const { stream, stop } = tabVideo();
    vi.stubGlobal('MediaStreamTrackProcessor', undefined);
    await expect(adoptTabVideo(1, stream)).rejects.toThrow();
    expect(stop).toHaveBeenCalledOnce();
    expect(hasTabStream(1)).toBe(false);
  });

  it('disposes a queued frame when the tab closes before its first picture is read', async () => {
    const { stream, stop } = tabVideo();
    const opening = adoptTabVideo(1, stream);
    closeTabStream(1);
    await expect(opening).rejects.toThrow();
    expect(stop).toHaveBeenCalledOnce();
    expect(frame.close).toHaveBeenCalledOnce();
  });
});
