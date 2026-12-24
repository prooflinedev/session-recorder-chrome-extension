import { REPLAY_WINDOW_MS } from './buffer';

/** One frame from the video encoder. A keyframe decodes alone; other frames need the ones before. */
export interface EncodedFrame {
  /** When the frame was captured (epoch milliseconds). */
  readonly at: number;
  readonly key: boolean;
  readonly data: Uint8Array;
  /** Picture size, when known. It changes on a keyframe when the page changes shape. */
  readonly width?: number;
  readonly height?: number;
}

/** Keeps the last two minutes of encoded frames, always starting on a keyframe. */
export class EncodedBuffer {
  private kept: EncodedFrame[] = [];
  bytes = 0;

  constructor(private readonly limits: { maxBytes: number }) {}

  add(frame: EncodedFrame): void {
    if (!this.kept.length && !frame.key) return;
    this.kept.push(frame);
    this.bytes += frame.data.length;
    const cutoff = frame.at - REPLAY_WINDOW_MS;
    let drop = this.kept.findIndex((f) => f.at >= cutoff);
    // Over the limit: the oldest group of frames goes, up to the next keyframe.
    for (let bytes = this.bytes; ; drop++) {
      while (drop < this.kept.length && !this.kept[drop]!.key) drop++;
      for (let i = 0; i < drop; i++) bytes -= this.kept[i]!.data.length;
      if (bytes <= this.limits.maxBytes || drop >= this.kept.length) break;
      bytes = this.bytes;
    }
    for (const old of this.kept.splice(0, drop)) this.bytes -= old.data.length;
  }

  /** Frames from the first keyframe at or after `start`, up to `end`. */
  frames(start: number, end: number): EncodedFrame[] {
    const first = this.kept.findIndex((f) => f.key && f.at >= start);
    return first < 0 ? [] : this.kept.slice(first).filter((f) => f.at <= end);
  }

  clear(): void {
    this.kept = [];
    this.bytes = 0;
  }
}
