import { describe, expect, it } from 'vitest';
import {
  buildFreezes,
  describeFreeze,
  freezeFlushDelay,
  redactFreeze,
  type EventTimingLike,
  type FrameLike,
} from './freeze';
import type { FreezePayload } from '@/lib/session/types';

function entry(o: Partial<EventTimingLike> & { name: string }): EventTimingLike {
  return {
    interactionId: 0,
    startTime: 1000,
    duration: 8,
    processingStart: 1002,
    processingEnd: 1004,
    ...o,
  };
}

function payClick(duration = 1512): EventTimingLike[] {
  return [
    entry({ name: 'pointerover' }),
    entry({ name: 'pointerdown', interactionId: 9531, duration }),
    entry({ name: 'pointerup', interactionId: 9531, duration }),
    entry({
      name: 'click',
      interactionId: 9531,
      duration,
      processingStart: 1002.4,
      processingEnd: 1002.9 + 1500,
      descriptor: { tag: 'button', text: 'Pay now', selector: '#pay' },
    }),
  ];
}

const frame = (o: Partial<FrameLike>): FrameLike => ({
  startTime: 1000,
  duration: 1500,
  blockingDuration: 1453,
  scripts: [],
  ...o,
});

describe('buildFreezes', () => {
  it('one freeze per interactionId', () => {
    const out = buildFreezes(payClick(), []);
    expect(out).toHaveLength(1);
    expect(out[0]!.payload.interaction?.eventType).toBe('click');
    expect(out[0]!.payload.durationMs).toBe(1512);
    expect(out[0]!.payload.interaction?.processingMs).toBe(1501);
  });

  it('attaches scripts from the overlapping frame', () => {
    const out = buildFreezes(payClick(), [
      frame({
        scripts: [
          {
            sourceURL: 'http://localhost/checkout.js',
            sourceFunctionName: 'handlePay',
            invoker: 'BUTTON#pay.onclick',
            duration: 1500.4,
          },
        ],
      }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]!.payload.scripts[0]).toEqual({
      url: 'http://localhost/checkout.js',
      fn: 'handlePay',
      invoker: 'BUTTON#pay.onclick',
      durationMs: 1500,
    });
  });

  it('ignores long frames that block nothing', () => {
    expect(buildFreezes([], [frame({ duration: 549, blockingDuration: 0 })])).toEqual([]);
  });

  it('ignores interactions under the threshold', () => {
    expect(buildFreezes(payClick(199), [])).toEqual([]);
    expect(buildFreezes(payClick(200), [])).toHaveLength(1);
  });

  it('reports an unattributed long frame as page busy', () => {
    const out = buildFreezes([], [frame({ blockingDuration: 750 })]);
    expect(out).toHaveLength(1);
    expect(out[0]!.payload.cause).toBe('page');
    expect(out[0]!.payload.durationMs).toBe(750);
  });

  it('caps scripts at three, longest first', () => {
    const scripts = [30, 50, 10, 40, 20].map((d) => ({
      sourceURL: '',
      sourceFunctionName: 'f',
      invoker: '',
      duration: d,
    }));
    const out = buildFreezes([], [frame({ blockingDuration: 300, scripts })]);
    expect(out[0]!.payload.scripts.map((s) => s.durationMs)).toEqual([50, 40, 30]);
  });

  it('measures a slow pointerdown from the first event, and the split adds up', () => {
    // pointerdown's handler is the slow part; click starts later and is shorter.
    const [f] = buildFreezes(
      [
        entry({ name: 'pointerdown', interactionId: 7, startTime: 1000, duration: 904, processingStart: 1001, processingEnd: 1800 }),
        entry({ name: 'click', interactionId: 7, startTime: 1050, duration: 856, processingStart: 1801, processingEnd: 1803 }),
      ],
      [],
    );
    expect(f!.startTime).toBe(1000);
    expect(f!.payload.durationMs).toBe(906);
    const i = f!.payload.interaction!;
    expect(i.eventType).toBe('click');
    // The slow pointerdown handler is processing, not input delay.
    expect(i.inputDelayMs).toBe(1);
    expect(i.processingMs).toBe(802);
    expect(i.presentationMs).toBe(103);
  });

  it('merges back-to-back page freezes into one busy episode', () => {
    // Chunked work: 300 ms tasks that yield briefly between them.
    const chunk = (start: number, fn: string, duration: number) =>
      frame({
        startTime: start,
        duration: 300,
        blockingDuration: 250,
        scripts: [{ sourceURL: 'https://app.example.com/work.js', sourceFunctionName: fn, invoker: '', duration }],
      });
    const out = buildFreezes([], [chunk(1000, 'a', 280), chunk(1310, 'b', 285), chunk(1620, 'c', 290), chunk(1930, 'd', 295)]);
    expect(out).toHaveLength(1);
    expect(out[0]!.startTime).toBe(1000);
    expect(out[0]!.payload.durationMs).toBe(1000);
    expect(out[0]!.payload.scripts.map((s) => s.fn)).toEqual(['d', 'c', 'b']);
  });

  it('keeps page freezes apart when the page recovers in between', () => {
    const out = buildFreezes([], [frame({ startTime: 1000, duration: 300, blockingDuration: 250 }), frame({ startTime: 2400, duration: 300, blockingDuration: 250 })]);
    expect(out).toHaveLength(2);
  });

  it('interaction without frames has no scripts', () => {
    const out = buildFreezes(payClick(), []);
    expect(out[0]!.payload.scripts).toEqual([]);
    expect(describeFreeze(out[0]!.payload)).not.toContain(' — blocked by');
  });
});

describe('describeFreeze', () => {
  it('describes an interaction freeze', () => {
    const p: FreezePayload = {
      cause: 'interaction',
      durationMs: 1800,
      interaction: {
        eventType: 'click',
        descriptor: { tag: 'button', text: 'Pay now', selector: '#pay' },
        inputDelayMs: 2,
        processingMs: 1700,
        presentationMs: 98,
      },
      scripts: [{ url: 'http://localhost/checkout.js?v=2', fn: 'handlePay', durationMs: 1600 }],
    };
    expect(describeFreeze(p)).toBe(
      'PAGE BUSY 1.8 s after click "Pay now" (#pay) — blocked by handlePay (checkout.js, 1.6 s)',
    );
  });

  it('describes a page freeze and key presses', () => {
    expect(
      describeFreeze({ cause: 'page', durationMs: 1200, scripts: [{ fn: 'handlePay', durationMs: 1200 }] }),
    ).toBe('PAGE BUSY 1.2 s — blocked by handlePay (1.2 s)');
    expect(
      describeFreeze({
        cause: 'interaction',
        durationMs: 300,
        interaction: { eventType: 'keydown', inputDelayMs: 0, processingMs: 0, presentationMs: 0 },
        scripts: [],
      }),
    ).toBe('PAGE BUSY 0.3 s after key press');
  });

  it('labels scripts without a function name', () => {
    const base = { cause: 'page', durationMs: 900 } as const;
    expect(
      describeFreeze({
        ...base,
        scripts: [{ url: 'http://127.0.0.1:8732/vendor.js', invoker: 'BUTTON#vendor.onclick', durationMs: 800 }],
      }),
    ).toContain('blocked by BUTTON#vendor.onclick (vendor.js, 0.8 s)');
    expect(describeFreeze({ ...base, scripts: [{ durationMs: 800 }] })).toContain(
      'blocked by unknown script (0.8 s)',
    );
  });
});

describe('redactFreeze', () => {
  it('passes script urls through the redactor', () => {
    const p: FreezePayload = { cause: 'page', durationMs: 300, scripts: [{ url: 'http://a/b.js', durationMs: 1 }, { fn: 'x', durationMs: 2 }] };
    const out = redactFreeze(p, { url: () => '[r]', text: (t) => t });
    expect(out.scripts[0]?.url).toBe('[r]');
    expect(out.scripts[1]?.url).toBeUndefined();
    expect(p.scripts[0]?.url).toBe('http://a/b.js');
  });
});

describe('freezeFlushDelay', () => {
  it('waits the idle window while the buffer is young', () => {
    expect(freezeFlushDelay(10_000, 10_000)).toBe(300);
  });
  it('shortens the wait as the 5 s cap approaches', () => {
    expect(freezeFlushDelay(10_000, 14_900)).toBe(100);
  });
  it('flushes at once under continuous jank past the cap', () => {
    expect(freezeFlushDelay(10_000, 16_000)).toBe(0);
  });
});
