import { describe, expect, it } from 'vitest';
import { toSessionMs } from './stream-time';

describe('toSessionMs', () => {
  it('maps provider time to session time past each pause', () => {
    // Stream began at 10 s; paused 20-50 s and 60-70 s of session time.
    const gaps = [{ start: 20_000, ms: 30_000 }, { start: 60_000, ms: 10_000 }];
    expect(toSessionMs(10_000, 5, gaps)).toBe(15_000); // before the first pause
    expect(toSessionMs(10_000, 12, gaps)).toBe(52_000); // 2 s after resuming
    expect(toSessionMs(10_000, 25, gaps)).toBe(75_000); // after both pauses
    expect(toSessionMs(10_000, 3, [])).toBe(13_000);
  });
});
