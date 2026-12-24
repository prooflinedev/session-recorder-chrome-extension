// Counts replay frames that were replaced by an opaque frame, by reason, so the
// saved replay can explain a dark clip.
import { REPLAY_WINDOW_MS } from './buffer';

type Entry = { at: number; reason: string | undefined };

export const FEED_UNAVAILABLE = 'Smooth video unavailable';

export class HiddenFrames {
  private entries: Entry[] = [];

  /** Record one frame: undefined when the page was shown, else why it was hidden. */
  record(reason: string | undefined, at = Date.now()): void {
    this.entries.push({ at, reason });
    const cutoff = at - REPLAY_WINDOW_MS;
    while (this.entries.length && this.entries[0]!.at < cutoff) this.entries.shift();
  }

  clear(): void {
    this.entries = [];
  }

  /** One sentence for frames since `from`, or '' when none were hidden. */
  summary(from = Number.NEGATIVE_INFINITY): string {
    const entries = this.entries.filter((e) => e.at >= from);
    const counts = new Map<string, number>();
    for (const { reason } of entries) if (reason) counts.set(reason, (counts.get(reason) ?? 0) + 1);
    const hidden = [...counts.values()].reduce((a, b) => a + b, 0);
    if (!hidden) return '';
    const reasons = [...counts]
      .sort((a, b) => b[1] - a[1])
      .map(([reason, n]) => `${reason} (${n})`)
      .join(', ');
    if (counts.has(FEED_UNAVAILABLE)) return `${hidden} of ${entries.length} video frames were black. ${reasons}.`;
    return `${hidden} of ${entries.length} video frames were hidden for privacy: ${reasons}.`;
  }
}

/** A frame that cannot be shown safely repeats the last safe frame for at most this long. */
const HOLD_MS = 1000;
/**
 * Short moments while the page rearranges itself. Anything else (a new page,
 * a hidden tab, a page that cannot report its private fields) goes black at once.
 */
const BRIEF = new Set([
  'Window resized',
  'Zoom changed',
  'Private region moved',
  'Private region resized',
  'Private regions changed',
  'Waiting for page positions',
]);

/**
 * Whether a hidden frame may be left out, so the video keeps showing the last
 * safe frame instead of flashing black. That frame was masked when it was saved.
 */
export function holdsLastFrame(reason: string, msSinceShown: number): boolean {
  return msSinceShown < HOLD_MS && BRIEF.has(reason);
}
