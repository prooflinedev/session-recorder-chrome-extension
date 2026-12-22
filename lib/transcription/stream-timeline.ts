/**
 * Map Deepgram's continuous audio clock to the session's elapsed clock.
 * The provider sees no PCM during a recording pause, so its clock excludes
 * that interval. Keep each discontinuity at the number of samples actually
 * sent, rather than shifting delayed results from before a pause.
 */
export class StreamTimeline {
  private sentSamples = 0;
  private pausedAt: number | undefined;
  private gaps: { sample: number; durationMs: number }[] = [];

  constructor(private readonly offsetMs: number, private readonly sampleRate: number) {}

  sent(bytes: number): void {
    this.sentSamples += bytes / 2; // mono signed 16-bit PCM
  }

  pause(elapsedMs: number): void {
    this.pausedAt ??= elapsedMs;
  }

  resume(elapsedMs: number): void {
    if (this.pausedAt === undefined) return;
    const durationMs = Math.max(0, elapsedMs - this.pausedAt);
    if (durationMs) this.gaps.push({ sample: this.sentSamples, durationMs });
    this.pausedAt = undefined;
  }

  at(seconds: number, boundary: 'start' | 'end' = 'start'): number {
    const sample = Math.round(seconds * this.sampleRate);
    let offset = this.offsetMs;
    for (const gap of this.gaps) {
      // A segment ending exactly at a pause ends before it; a segment
      // starting at the same audio sample begins after resumption.
      if (gap.sample > sample || (gap.sample === sample && boundary === 'end')) break;
      offset += gap.durationMs;
    }
    return Math.round(offset + seconds * 1000);
  }
}
