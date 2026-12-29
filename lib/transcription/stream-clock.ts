/**
 * Maps a live provider's audio clock to the session clock.
 *
 * The provider counts only the audio it receives, so its clock stands still
 * while a pause keeps audio back. Each run of unbroken audio is anchored at the
 * session time its first sample was captured. Results that arrive late for
 * audio from before a pause therefore keep their place.
 */
export class StreamClock {
  private sentSamples = 0;
  private broken = true;
  private runs: { sample: number; sessionMs: number }[] = [];

  constructor(private readonly sampleRate: number) {}

  /** Audio was captured but not sent: the next audio sent starts a new run. */
  skipped(): void {
    this.broken = true;
  }

  /** Audio that ended at session time `endMs` was sent. */
  sent(samples: number, endMs: number): void {
    if (this.broken) {
      const sessionMs = Math.max(0, endMs - (samples / this.sampleRate) * 1000);
      this.runs.push({ sample: this.sentSamples, sessionMs });
      this.broken = false;
    }
    this.sentSamples += samples;
  }

  /**
   * Session time of a provider time. Where a pause fell, one audio position has
   * two session times: a phrase ends before the pause and starts after it.
   */
  at(seconds: number, boundary: 'start' | 'end' = 'start'): number {
    const sample = Math.round(seconds * this.sampleRate);
    let run = this.runs[0] ?? { sample: 0, sessionMs: 0 };
    for (const next of this.runs) {
      if (next.sample > sample || (next.sample === sample && boundary === 'end')) break;
      run = next;
    }
    return Math.round(run.sessionMs + ((sample - run.sample) / this.sampleRate) * 1000);
  }
}
