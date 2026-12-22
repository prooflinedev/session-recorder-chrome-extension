import { describe, expect, it } from 'vitest';
import { StreamTimeline } from './stream-timeline';

const second = 16_000 * 2; // linear16 mono, 16 kHz

describe('audio clock to recording clock', () => {
  it('retains the initial session offset without a pause', () => {
    const timeline = new StreamTimeline(500, 16_000);
    timeline.sent(second * 2);
    expect(timeline.at(1.2)).toBe(1700);
  });

  it('maps resumed words past the pause while keeping late pre-pause results in place', () => {
    const timeline = new StreamTimeline(500, 16_000);
    timeline.sent(second * 2);
    timeline.pause(2500);
    timeline.resume(12500);
    timeline.sent(second * 3);
    expect(timeline.at(1.9)).toBe(2400);
    expect(timeline.at(2, 'end')).toBe(2500);
    expect(timeline.at(2)).toBe(12500);
    expect(timeline.at(2.5)).toBe(13000);
    expect(timeline.at(5, 'end')).toBe(15500);
  });

  it('accumulates repeated pauses without double-counting duplicate signals', () => {
    const timeline = new StreamTimeline(0, 16_000);
    timeline.sent(second);
    timeline.pause(1000);
    timeline.pause(1200);
    timeline.resume(5000);
    timeline.resume(5200);
    timeline.sent(second);
    timeline.pause(6000);
    timeline.resume(8000);
    timeline.sent(second);
    expect(timeline.at(0.5)).toBe(500);
    expect(timeline.at(1.5)).toBe(5500);
    expect(timeline.at(2, 'end')).toBe(6000);
    expect(timeline.at(2.5)).toBe(8500);
  });
});
