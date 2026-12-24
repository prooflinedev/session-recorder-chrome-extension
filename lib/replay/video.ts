import type { EncodedFrame } from './video-buffer';
import { fitVideo, MAX_VIDEO_HEIGHT, MAX_VIDEO_WIDTH } from './quality';

// WebM uses EBML elements: element identifier, variable-length size, payload.
// An element is kept as a flat list of pieces and its total size. The file is
// made into a Blob once, at the end: Chrome crashes when it stores a Blob
// built from hundreds of Blobs nested inside each other.
type Element = { size: number; pieces: (Uint8Array | Blob)[] };

function element(id: number, parts: (Element | Uint8Array | Blob | string)[]): Element {
  const children = parts.map((part): Element => {
    if (typeof part === 'string') part = new TextEncoder().encode(part);
    if (part instanceof Uint8Array) return { size: part.length, pieces: [part] };
    return part instanceof Blob ? { size: part.size, pieces: [part] } : part;
  });
  const payload = children.reduce((total, child) => total + child.size, 0);
  const identifier: number[] = [];
  for (; id; id = Math.floor(id / 256)) identifier.unshift(id % 256);
  let size = payload;
  const length: number[] = [];
  while (size >= 2 ** (7 - length.length) - 1) {
    length.unshift(size % 256);
    size = Math.floor(size / 256);
  }
  length.unshift(size | (128 >> length.length));
  const head = Uint8Array.from([...identifier, ...length]);
  return { size: head.length + payload, pieces: [head, ...children.flatMap((child) => child.pieces)] };
}
function uint(id: number, n: number): Element {
  const bytes = [n % 256];
  while ((n = Math.floor(n / 256)) > 0) bytes.unshift(n % 256);
  return element(id, [Uint8Array.from(bytes)]);
}

/** A SimpleBlock's time within its cluster is a signed 16-bit number of milliseconds. */
const CLUSTER_MS = 30_000;

/** The replay picture size for a tab: its shape, fitted inside 1080p, with the even sides a video encoder needs. */
export function frameSize(tabWidth: number, tabHeight: number): { width: number; height: number } {
  if (!(tabWidth > 1 && tabHeight > 1)) return { width: MAX_VIDEO_WIDTH, height: MAX_VIDEO_HEIGHT };
  return fitVideo(tabWidth, tabHeight);
}

/** An encoded frame, or a piece of sound, in a WebM file. */
export interface Block {
  readonly track: number;
  /** Milliseconds from the start of the video. */
  readonly at: number;
  readonly key: boolean;
  readonly data: Uint8Array;
}

/** Writes a WebM file. `tracks` is the element that describes them; `video` is the number of the video track. */
export function webmFile(file: { tracks: Element | Uint8Array; video: number; blocks: Block[]; duration: number }): Blob {
  const duration = new DataView(new ArrayBuffer(8));
  duration.setFloat64(0, Math.max(1, file.duration));
  const header = element(0x1a45dfa3,[uint(0x4286,1),uint(0x42f7,1),uint(0x42f2,4),uint(0x42f3,8),element(0x4282,['webm']),uint(0x4287,2),uint(0x4285,2)]);
  const info = element(0x1549a966,[uint(0x2ad7b1,1_000_000),element(0x4489,[new Uint8Array(duration.buffer)]),element(0x4d80,['Proofline']),element(0x5741,['Proofline'])]);
  // One cluster per keyframe group, so a player can seek to any cluster.
  const clusters: Element[] = [];
  let start = 0;
  let blocks: Element[] = [];
  const close = () => { if (blocks.length) clusters.push(element(0x1f43b675, [uint(0xe7, start), ...blocks])); };
  for (const { track, at, key, data } of file.blocks) {
    if ((key && track === file.video) || at - start > CLUSTER_MS) {
      close();
      start = at;
      blocks = [];
    }
    const within = at - start;
    blocks.push(element(0xa3, [new Uint8Array([0x80 | track, within >> 8, within & 255, key ? 0x80 : 0]), data]));
  }
  close();
  return new Blob([...header.pieces,...element(0x18538067,[info,file.tracks,...clusters]).pieces],{type:'video/webm'});
}

/** Writes encoded VP8 frames as a WebM file. The first frame must be a keyframe. */
export function webm(video: { width: number; height: number; frames: EncodedFrame[]; end: number }): Blob {
  const { frames } = video;
  if (!frames[0]?.key) throw new Error('Replay video is still starting.');
  const origin = frames[0].at;
  return webmFile({
    tracks: element(0x1654ae6b,[element(0xae,[uint(0xd7,1),uint(0x73c5,1),uint(0x83,1),element(0x86,['V_VP8']),element(0xe0,[uint(0xb0,video.width),uint(0xba,video.height)])])]),
    video: 1,
    blocks: frames.map(({ at, key, data }) => ({ track: 1, at: Math.max(0, Math.round(at - origin)), key, data })),
    duration: video.end - origin,
  });
}
