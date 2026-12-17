/** A pause in session time: when it began and how long it lasted. */
export interface StreamGap {
  start: number;
  ms: number;
}

/**
 * A live-transcription timestamp (seconds of audio the provider received) as
 * session time (ms). No audio is sent while paused, so the provider's clock
 * runs behind the session's by every pause before that point.
 */
export function toSessionMs(streamOffset: number, seconds: number, gaps: readonly StreamGap[]): number {
  let t = streamOffset + seconds * 1000;
  for (const g of gaps) if (t >= g.start) t += g.ms;
  return Math.round(t);
}
