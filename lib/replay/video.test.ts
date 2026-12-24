import { afterEach, describe, expect, it, vi } from 'vitest';
import { frameSize, webm } from './video';
import type { EncodedFrame } from './video-buffer';

type Node = { id: number; start: number; end: number };

/** Reads the EBML elements between two offsets: identifier, size, payload. */
function elements(bytes: Uint8Array, from: number, to: number): Node[] {
  const nodes: Node[] = [];
  for (let at = from; at < to; ) {
    const idLength = Math.clz32(bytes[at]!) - 23;
    let id = 0;
    for (let i = 0; i < idLength; i++) id = id * 256 + bytes[at + i]!;
    at += idLength;
    const sizeLength = Math.clz32(bytes[at]!) - 23;
    let size = bytes[at]! & (0xff >> sizeLength);
    for (let i = 1; i < sizeLength; i++) size = size * 256 + bytes[at + i]!;
    at += sizeLength;
    nodes.push({ id, start: at, end: at + size });
    at += size;
  }
  return nodes;
}
const number = (bytes: Uint8Array, node: Node) => bytes.subarray(node.start, node.end).reduce((n, b) => n * 256 + b, 0);

/** Encoded frames 100 ms apart from time 1000, a keyframe every `group` frames. */
const frames = (count: number, group: number): EncodedFrame[] =>
  Array.from({ length: count }, (_, i) => ({
    at: 1000 + i * 100,
    key: i % group === 0,
    data: Uint8Array.from({ length: 40 + i }, (_, b) => (b * 7 + i) % 256),
  }));

afterEach(() => vi.unstubAllGlobals());

describe('saving a replay video', () => {
  it('builds the file as one piece, because Chrome crashes on files nested inside files', () => {
    const RealBlob = Blob;
    let built = 0;
    vi.stubGlobal(
      'Blob',
      class extends RealBlob {
        constructor(parts?: BlobPart[], options?: BlobPropertyBag) {
          super(parts, options);
          built++;
        }
      },
    );
    const blob = webm({ width: 1280, height: 720, frames: frames(3600, 60), end: 400_000 });
    expect(built, 'Blobs created while saving').toBe(1);
    expect(blob.type).toBe('video/webm');
  });

  it('writes a well-formed WebM: one cluster per keyframe group, every frame in order and unchanged', async () => {
    const input = frames(7, 3);
    const blob = webm({ width: 1280, height: 694, frames: input, end: 1700 });
    const bytes = new Uint8Array(await blob.arrayBuffer());

    const [header, segment, ...rest] = elements(bytes, 0, bytes.length);
    expect(rest).toEqual([]);
    expect(header!.id).toBe(0x1a45dfa3);
    expect(segment!.id).toBe(0x18538067);
    expect(segment!.end, 'Segment size must cover the rest of the file').toBe(bytes.length);

    const [info, tracks, ...clusters] = elements(bytes, segment!.start, segment!.end);
    expect([info!.id, tracks!.id]).toEqual([0x1549a966, 0x1654ae6b]);
    const duration = elements(bytes, info!.start, info!.end).find((n) => n.id === 0x4489)!;
    expect(new DataView(bytes.buffer, duration.start, 8).getFloat64(0)).toBe(700);
    const [entry] = elements(bytes, tracks!.start, tracks!.end);
    const video = elements(bytes, entry!.start, entry!.end).find((n) => n.id === 0xe0)!;
    expect(elements(bytes, video.start, video.end).map((n) => number(bytes, n))).toEqual([1280, 694]);

    expect(clusters.map((c) => c.id)).toEqual(Array(3).fill(0x1f43b675));
    const seen: { at: number; key: boolean; data: number[] }[] = [];
    for (const cluster of clusters) {
      const [timecode, ...blocks] = elements(bytes, cluster.start, cluster.end);
      expect(timecode!.id).toBe(0xe7);
      const base = number(bytes, timecode!);
      blocks.forEach((block, i) => {
        expect(block.id).toBe(0xa3);
        // SimpleBlock: track 1, 16-bit time within the cluster, flags, then the VP8 frame.
        const [track, high, low, flags] = bytes.subarray(block.start, block.start + 4);
        expect(track).toBe(0x81);
        expect(flags, 'Only the first frame of a cluster is a keyframe').toBe(i === 0 ? 0x80 : 0);
        seen.push({ at: base + high! * 256 + low!, key: flags === 0x80, data: [...bytes.subarray(block.start + 4, block.end)] });
      });
    }
    expect(seen).toEqual(input.map((f) => ({ at: f.at - 1000, key: f.key, data: [...f.data] })));
  });

  it('refuses to write a video that does not start on a keyframe', () => {
    expect(() => webm({ width: 1280, height: 720, frames: frames(5, 3).slice(1), end: 2000 })).toThrow();
    expect(() => webm({ width: 1280, height: 720, frames: [], end: 2000 })).toThrow();
  });
});

describe('replay picture size', () => {
  it('fits the tab inside 1920x1080 and keeps its shape, with even sides', () => {
    expect(frameSize(1920, 1080)).toEqual({ width: 1920, height: 1080 });
    expect(frameSize(2100, 1137)).toEqual({ width: 1920, height: 1040 });
    expect(frameSize(2560, 1440)).toEqual({ width: 1920, height: 1080 });
    expect(frameSize(900, 1600)).toEqual({ width: 608, height: 1080 });
  });

  it('does not enlarge a small tab and falls back to 1920x1080 for an unknown size', () => {
    expect(frameSize(1400, 758)).toEqual({ width: 1400, height: 758 });
    expect(frameSize(800, 600)).toEqual({ width: 800, height: 600 });
    expect(frameSize(0, 0)).toEqual({ width: 1920, height: 1080 });
  });
});
