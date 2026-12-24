import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiveFeed, pickEvery, type FeedMessage } from './live-feed';

// Chrome's debugger sends a picture whenever the page draws. It needs no click
// on the toolbar icon, so recordings are always real video.

type Sent = { tabId: number; method: string; params?: Record<string, unknown> };

function setup(refuse?: (method: string) => boolean) {
  const sent: Sent[] = [];
  const delivered: FeedMessage[] = [];
  const feed = new LiveFeed({
    send: async (tabId, method, params) => {
      sent.push({ tabId, method, params: params as Record<string, unknown> });
      if (refuse?.(method)) throw new Error('refused');
      return {} as never;
    },
    deliver: (message) => delivered.push(message),
  });
  let session = 0;
  const picture = (tabId = 1, at = Date.now()) =>
    feed.handle(tabId, 'Page.screencastFrame', {
      data: 'jpeg-' + at, sessionId: ++session,
      metadata: { timestamp: at / 1000, scrollOffsetX: 3, scrollOffsetY: 40, pageScaleFactor: 1, deviceWidth: 1400, deviceHeight: 757, offsetTop: 0 },
    });
  const starts = () => sent.filter((s) => s.method === 'Page.startScreencast').map((s) => s.params!.everyNthFrame);
  /** Pictures `gap` milliseconds apart. */
  const run = async (count: number, gap: number, tabId = 1) => {
    for (let i = 0; i < count; i++) {
      picture(tabId);
      await vi.advanceTimersByTimeAsync(gap);
    }
  };
  return { feed, sent, delivered, picture, starts, run };
}

/** Chrome takes a moment for every command. `release` finishes the oldest one. */
function slowSetup() {
  const sent: string[] = [];
  const pending: (() => void)[] = [];
  const feed = new LiveFeed({
    send: (_tabId, method) => new Promise((resolve) => {
      sent.push(method);
      pending.push(() => resolve({}));
    }),
    deliver: () => {},
  });
  const release = async () => {
    pending.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
  };
  return { feed, sent, release };
}

describe('live pictures from the debugger', () => {
  beforeEach(() => { vi.useFakeTimers({ now: 1_000_000 }); });
  afterEach(() => { vi.useRealTimers(); });

  it('acknowledges pictures without reliable timing or geometry but never uses them', async () => {
    const { feed, sent, delivered, picture } = setup();
    await feed.open(1);
    for (const metadata of [undefined, {}, { timestamp: NaN }, { timestamp: 1000, deviceWidth: 0 }]) {
      feed.handle(1, 'Page.screencastFrame', { sessionId: 99, data: 'unsafe', metadata });
    }
    expect(sent.filter(s => s.method === 'Page.screencastFrameAck')).toHaveLength(4);
    expect(delivered).toEqual([]);
    picture();
    expect(delivered).toHaveLength(1);
  });

  it('asks for 1080p pictures and starts with every one', async () => {
    const { feed, sent } = setup();
    await feed.open(1);
    expect(sent.find((s) => s.method === 'Page.startScreencast')?.params)
      .toMatchObject({ format: 'jpeg', maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 });
  });

  it('ends pictures that are still on from before Chrome restarted the worker, or it refuses to start them', async () => {
    let on = true;
    const { feed, starts } = setup((method) => {
      if (method === 'Page.stopScreencast') on = false;
      return method === 'Page.startScreencast' && on;
    });
    await feed.open(1);
    expect(starts()).toEqual([1]);
    expect(feed.isOpen(1)).toBe(true);
  });

  it('confirms every picture at once, or Chrome would skip the next ones', async () => {
    const { feed, sent, picture } = setup();
    await feed.open(1);
    expect(picture()).toBe(true);
    expect(sent.at(-1)).toMatchObject({ method: 'Page.screencastFrameAck', params: { sessionId: 1 } });
  });

  it('passes on the picture with the page position it was taken at', async () => {
    const { feed, delivered, picture } = setup();
    await feed.open(1);
    picture(1, 1_000_400);
    picture(1, 1_000_500);
    expect(delivered.at(-1)).toEqual({
      kind: 'picture', tabId: 1, data: 'jpeg-1000500',
      shot: { at: 1_000_500, scroll: { x: 3, y: 40 }, view: { width: 1400, height: 757 }, scale: 1 },
    });
  });

  it('marks the first picture after every start, whose page position can be old', async () => {
    const { feed, delivered, picture } = setup();
    await feed.open(1);
    picture();
    picture();
    await feed.refresh(1);
    picture();
    picture();
    expect(delivered.map((m) => (m.kind === 'picture' ? !!m.shot.first : m.kind))).toEqual([true, false, true, false]);
  });

  it('is not misled by a picture from before a start that arrives after it', async () => {
    const { feed, delivered, picture } = setup();
    await feed.open(1);
    picture();
    await vi.advanceTimersByTimeAsync(50);
    await feed.refresh(1);
    picture(1, Date.now() - 20);
    picture(1, Date.now() - 5);
    picture();
    picture();
    expect(delivered.slice(-2).map((m) => m.kind === 'picture' && !!m.shot.first)).toEqual([true, false]);
  });

  it('leaves other debugger events to the recorder', async () => {
    const { feed } = setup();
    await feed.open(1);
    expect(feed.handle(1, 'Network.requestWillBeSent', {})).toBe(false);
  });

  it('takes about 30 pictures per second of a page that keeps moving', async () => {
    const { feed, starts, run } = setup();
    await feed.open(1);
    await run(12, 1000 / 60);
    expect(starts()).toEqual([1, 2]);
    // 30 per second is right: nothing more to change.
    await run(30, 1000 / 30);
    expect(starts()).toEqual([1, 2]);
  });

  it('goes back to every picture when the page draws slowly', async () => {
    const { feed, starts, run } = setup();
    await feed.open(1);
    await run(12, 1000 / 60);
    await run(12, 1000 / 15);
    expect(starts()).toEqual([1, 2, 1]);
  });

  it('does not restart the feed after each burst on a busy page', async () => {
    const { feed, starts, run } = setup();
    await feed.open(1);
    for (let i = 0; i < 6; i++) {
      await run(9, 16);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(starts()).toEqual([1, 2, 1]);
    // When the pauses stop, reduce the sampling rate again.
    await run(22, 16);
    await run(15, 32);
    expect(starts()).toEqual([1, 2, 1, 2]);
  });

  it('gets the final picture once movement ends', async () => {
    const { feed, starts, run } = setup();
    await feed.open(1);
    await run(12, 1000 / 60);
    await run(5, 1000 / 30);
    // With every second picture the last change can be one Chrome left out.
    await vi.advanceTimersByTimeAsync(150);
    expect(starts()).toEqual([1, 2, 1]);
    // The picture that follows is not movement.
    await run(1, 1000);
    expect(starts()).toEqual([1, 2, 1]);
  });

  it('is not disturbed by single changes such as typing', async () => {
    const { feed, starts, run } = setup();
    await feed.open(1);
    await run(20, 250);
    expect(starts()).toEqual([1]);
  });

  it('takes a new picture of a still page when asked', async () => {
    const { feed, sent } = setup();
    await feed.open(1);
    sent.length = 0;
    await feed.refresh(1);
    expect(sent.map((s) => s.method)).toEqual(['Page.stopScreencast', 'Page.startScreencast']);
    await feed.refresh(2);
    expect(sent).toHaveLength(2);
  });

  it('never runs two restarts at once', async () => {
    const { feed, sent } = setup();
    await feed.open(1);
    sent.length = 0;
    await Promise.all([feed.refresh(1), feed.refresh(1), feed.refresh(1)]);
    const order = sent.map((s) => s.method.replace('Page.', '').replace('Screencast', ''));
    expect(order.join(' ')).toMatch(/^(stop start ?)+$/);
  });

  it('says when the tab is hidden and shown', async () => {
    const { feed, delivered } = setup();
    await feed.open(1);
    expect(feed.handle(1, 'Page.screencastVisibilityChanged', { visible: false })).toBe(true);
    expect(delivered.at(-1)).toEqual({ kind: 'visible', tabId: 1, visible: false });
  });

  it('reports a tab whose feed cannot start, so another way can be used', async () => {
    const { feed, delivered, picture } = setup((method) => method === 'Page.startScreencast');
    await expect(feed.open(1)).rejects.toThrow('refused');
    expect(delivered).toEqual([{ kind: 'ended', tabId: 1 }]);
    picture();
    expect(delivered).toHaveLength(1);
  });

  it('delivers nothing after it is closed', async () => {
    const { feed, sent, delivered, picture } = setup();
    await feed.open(1);
    await feed.close(1);
    expect(sent.at(-1)!.method).toBe('Page.stopScreencast');
    delivered.length = 0;
    picture();
    await vi.advanceTimersByTimeAsync(1000);
    expect(delivered).toEqual([]);
    expect(sent.filter((s) => s.method === 'Page.startScreencast')).toHaveLength(1);
  });

  it('does not start again after a close that came during a restart', async () => {
    const { feed, sent } = setup();
    await feed.open(1);
    const restart = feed.refresh(1);
    await feed.close(1);
    await restart;
    expect(sent.at(-1)!.method).toBe('Page.stopScreencast');
  });

  it('is not stopped by an earlier close when it is opened again at once', async () => {
    const { feed, sent, release } = slowSetup();
    void feed.open(7);
    await release();
    void feed.refresh(7);
    void feed.close(7);
    void feed.open(7);
    for (let i = 0; i < 6; i++) await release();
    expect(sent.at(-1)).toBe('Page.startScreencast');
    expect(feed.isOpen(7)).toBe(true);
  });

  it('tells the recorder when the debugger is gone', async () => {
    const { feed, delivered } = setup();
    await feed.open(1);
    feed.lost(1);
    expect(delivered.at(-1)).toEqual({ kind: 'ended', tabId: 1 });
    delivered.length = 0;
    feed.lost(1);
    expect(delivered).toEqual([]);
  });
});

describe('choosing which pictures to take', () => {
  it.each([
    // taking every n-th, pictures per second received, next n
    [1, 60, 2], [1, 120, 4], [1, 50, 1], [1, 30, 1], [1, 8, 1],
    [2, 30, 2], [2, 28, 2], [2, 15, 1], [2, 60, 4], [4, 30, 4], [4, 15, 2],
  ])('every %i at %i per second becomes every %i', (every, rate, next) => {
    expect(pickEvery(every, rate)).toBe(next);
  });

  it('settles for every speed a page can draw at', () => {
    for (let drawn = 5; drawn <= 144; drawn++) {
      let every = 1;
      for (let i = 0; i < 5; i++) every = pickEvery(every, drawn / every);
      expect(pickEvery(every, drawn / every), `${drawn} per second`).toBe(every);
      expect(drawn / every).toBeLessThanOrEqual(56);
      expect(drawn / every).toBeGreaterThanOrEqual(Math.min(drawn, 24));
    }
  });
});
