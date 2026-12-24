import { describe, expect, it } from 'vitest';
import { HiddenFrames, holdsLastFrame } from './hidden-frames';

// The saved replay says how many frames were hidden for privacy, and why, so a
// black clip can be explained without guessing.
describe('explaining hidden replay frames', () => {
  it('says nothing when every frame was shown', () => {
    const stats = new HiddenFrames();
    stats.record(undefined);
    stats.record(undefined);
    expect(stats.summary()).toBe('');
  });

  it('counts hidden frames by reason, most common first', () => {
    const stats = new HiddenFrames();
    stats.record(undefined);
    stats.record('Window resized');
    stats.record('Private region moved');
    stats.record('Private region moved');
    expect(stats.summary()).toBe(
      '3 of 4 video frames were hidden for privacy: Private region moved (2), Window resized (1).',
    );
  });

  it('only counts frames inside the saved window', () => {
    const stats = new HiddenFrames();
    stats.record('Window resized', 1_000);
    stats.record(undefined, 200_000);
    stats.record('Recorded tab not visible', 200_500);
    expect(stats.summary(100_000)).toBe('1 of 2 video frames were hidden for privacy: Recorded tab not visible (1).');
  });

  it('starts over when cleared', () => {
    const stats = new HiddenFrames();
    stats.record('Window resized');
    stats.clear();
    expect(stats.summary()).toBe('');
  });

  it('explains a lost live feed without attributing it to privacy masking', () => {
    const stats = new HiddenFrames();
    stats.record('Smooth video unavailable');
    expect(stats.summary()).toContain('Smooth video unavailable');
    expect(stats.summary()).not.toContain('for privacy');
  });
});

describe('holding the last safe frame instead of flashing black', () => {
  it('holds briefly when a frame cannot be shown safely', () => {
    expect(holdsLastFrame('Private region moved', 300)).toBe(true);
    expect(holdsLastFrame('Window resized', 999)).toBe(true);
  });

  it('goes black once the last safe frame is a second old', () => {
    expect(holdsLastFrame('Private region moved', 1000)).toBe(false);
    expect(holdsLastFrame('Private region moved', Number.POSITIVE_INFINITY)).toBe(false);
  });

  it('never holds across a new page or a hidden tab: the old picture would be untrue', () => {
    expect(holdsLastFrame('Page changed', 50)).toBe(false);
    expect(holdsLastFrame('Recorded tab not visible', 50)).toBe(false);
  });

  it('goes black at once when the page cannot say where its private fields are', () => {
    expect(holdsLastFrame('Page did not report private regions', 50)).toBe(false);
    expect(holdsLastFrame('Capture error', 50)).toBe(false);
    expect(holdsLastFrame('Some new reason', 50)).toBe(false);
  });
});
