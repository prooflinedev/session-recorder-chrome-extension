// Chooses the video encoder's target so two minutes of video fit the memory
// limit. An encoder can produce far more than its target on a busy page, so
// the target follows what was actually produced.

/** Part of the limit the video may use; the rest absorbs sudden bursts. */
const HEADROOM = 0.9;
/** How fast quality returns once the output fits again. */
const RAISE = 1.1;

export class BitrateControl {
  /** Current target, in bits per second. */
  bitrate: number;
  private readonly budget: number;

  constructor(private readonly limits: { maxBytes: number; windowMs: number; max: number; min: number }) {
    this.bitrate = limits.max;
    this.budget = ((limits.maxBytes * 8) / (limits.windowMs / 1000)) * HEADROOM;
  }

  /** Reports the bytes produced during `ms` and returns the new target. */
  update(bytes: number, ms: number): number {
    if (!(ms > 0)) return this.bitrate;
    const actual = (bytes * 8) / (ms / 1000);
    const next = actual > this.budget ? (this.bitrate * this.budget) / actual : this.bitrate * RAISE;
    this.bitrate = Math.round(Math.min(this.limits.max, Math.max(this.limits.min, next)));
    return this.bitrate;
  }
}
