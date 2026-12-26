import { describe, expect, it } from 'vitest';
import {
  FEED_HIGHLIGHT_LIMIT,
  FEED_RECENT_LIMIT,
  SessionFeed,
  appendToFeed,
  emptyFeed,
  feedEvents,
  laneOf,
  restoreFeed,
  type LiveFeed,
} from './live-feed';
import type { EventPayloadMap, EventType, SessionEvent } from './types';

let seq = 0;
function ev<T extends EventType>(
  type: T,
  payload: EventPayloadMap[T],
  id = `e${++seq}`,
): SessionEvent {
  return { id, sessionId: 's', t: seq * 100, type, importance: 0, payload } as SessionEvent;
}

const request = (status?: number, failed?: boolean) =>
  ev('net-request', {
    requestId: `r${seq}`,
    method: 'GET',
    url: 'https://app.test/api',
    status,
    failed,
    requestHeaders: [],
    responseHeaders: [],
  });
const click = () =>
  ev('click', { descriptor: { tag: 'button', selector: 'button' } } as EventPayloadMap['click']);
const voice = (id: string, extra: Partial<EventPayloadMap['voice-segment']> = {}) =>
  ev('voice-segment', { tStart: 0, tEnd: 1000, ...extra } as EventPayloadMap['voice-segment'], id);

function feedOf(events: SessionEvent[]): LiveFeed {
  return events.reduce(appendToFeed, emptyFeed());
}

describe('laneOf', () => {
  it('treats failures of the page under test as problems', () => {
    expect(laneOf(ev('error', { message: 'boom', origin: 'exception' }))).toBe('problem');
    expect(laneOf(ev('console', { level: 'error', text: 'bad' }))).toBe('problem');
    expect(laneOf(request(500))).toBe('problem');
    expect(laneOf(request(404))).toBe('problem');
    expect(laneOf(request(undefined, true))).toBe('problem');
  });

  it('leaves routine activity out of both lanes', () => {
    expect(laneOf(ev('console', { level: 'warn', text: 'careful' }))).toBeUndefined();
    expect(laneOf(request(200))).toBeUndefined();
    expect(laneOf(request(304))).toBeUndefined();
    expect(laneOf(click())).toBeUndefined();
    expect(
      laneOf(ev('session-note', { text: 'Deep capture unavailable', kind: 'warning' })),
    ).toBeUndefined();
  });

  it('collects evidence the tester added as notes', () => {
    expect(laneOf(ev('marker', { name: 'here' }))).toBe('note');
    expect(laneOf(ev('note', { text: 'wrong total' }))).toBe('note');
    expect(laneOf(voice('v-narration', { transcript: 'the total is wrong' }))).toBe('note');
    const shot = (trigger: 'manual' | 'interaction') =>
      ev('screenshot', { assetId: 'a', width: 1, height: 1, trigger } as EventPayloadMap['screenshot']);
    expect(laneOf(shot('manual'))).toBe('note');
    expect(laneOf(shot('interaction'))).toBeUndefined();
  });

  it('skips speech dictated into an annotation, which carries the text already', () => {
    expect(laneOf(voice('v-dictated', { dictation: true }))).toBeUndefined();
  });
});

describe('appendToFeed', () => {
  it('keeps a problem after routine activity pushes it out of the ticker', () => {
    const boom = ev('error', { message: 'boom', origin: 'exception' });
    const noise = Array.from({ length: FEED_RECENT_LIMIT * 2 }, () => request(200));
    const feed = feedOf([boom, ...noise]);

    expect(feed.recent).toHaveLength(FEED_RECENT_LIMIT);
    expect(feed.recent).not.toContain(boom);
    expect(feedEvents(feed, 'problem')).toEqual([boom]);
    expect(feed.tally).toEqual({ problem: 1, note: 0 });
  });

  it('counts every highlight even after the highlight buffer drops the oldest', () => {
    const errors = Array.from({ length: FEED_HIGHLIGHT_LIMIT + 5 }, (_, i) =>
      ev('console', { level: 'error', text: `e${i}` }),
    );
    const feed = feedOf(errors);
    expect(feed.highlights).toHaveLength(FEED_HIGHLIGHT_LIMIT);
    expect(feed.highlights[0]!.id).toBe(errors[5]!.id);
    expect(feed.tally.problem).toBe(FEED_HIGHLIGHT_LIMIT + 5);
  });

  it('keeps a note when a burst of problems fills the problem lane', () => {
    const note = ev('note', { text: 'checkout button is grey' });
    const errors = Array.from({ length: FEED_HIGHLIGHT_LIMIT + 20 }, (_, i) =>
      ev('console', { level: 'error', text: `e${i}` }),
    );
    const feed = feedOf([note, ...errors]);

    expect(feedEvents(feed, 'note')).toEqual([note]);
    expect(feedEvents(feed, 'problem')).toHaveLength(FEED_HIGHLIGHT_LIMIT);
    expect(feedEvents(feed, 'problem')[0]!.id).toBe(errors[20]!.id);
    expect(feed.tally).toEqual({ problem: FEED_HIGHLIGHT_LIMIT + 20, note: 1 });
  });

  it('keeps problems when the tester adds many notes', () => {
    const crash = ev('error', { message: 'TypeError', origin: 'exception' });
    const notes = Array.from({ length: FEED_HIGHLIGHT_LIMIT + 1 }, (_, i) => ev('note', { text: `n${i}` }));
    const feed = feedOf([crash, ...notes]);

    expect(feedEvents(feed, 'problem')).toEqual([crash]);
    expect(feedEvents(feed, 'note')).toHaveLength(FEED_HIGHLIGHT_LIMIT);
  });

  it('caps a lane when a replacement moves an event into a full lane', () => {
    const v = voice('v-move', { dictation: true }); // not a highlight yet
    const notes = Array.from({ length: FEED_HIGHLIGHT_LIMIT }, (_, i) => ev('note', { text: `n${i}` }));
    let feed = feedOf([...notes]);
    feed = appendToFeed(feed, v);
    feed = appendToFeed(feed, { ...v, t: seq * 100 + 1, payload: { tStart: 0, tEnd: 1000 } } as SessionEvent);

    expect(feedEvents(feed, 'note')).toHaveLength(FEED_HIGHLIGHT_LIMIT);
    expect(feedEvents(feed, 'note').at(-1)!.id).toBe('v-move');
  });

  it('replaces an event in place without counting it twice', () => {
    const pending = voice('v1');
    const transcribed = voice('v1', { transcript: 'checkout total is wrong' });
    const feed = feedOf([pending, click(), transcribed]);

    expect(feed.recent.map((e) => e.id)).toEqual(['v1', feed.recent[1]!.id]);
    expect(feed.recent[0]).toBe(transcribed);
    expect(feedEvents(feed, 'note')).toEqual([transcribed]);
    expect(feed.tally.note).toBe(1);
  });

  it('removes a replaced event that no longer belongs to a lane', () => {
    const feed = feedOf([voice('v2'), voice('v2', { dictation: true })]);
    expect(feed.highlights).toEqual([]);
    expect(feed.tally.note).toBe(0);
  });

  it('separates the two lanes and keeps chronological order', () => {
    const marker = ev('marker', { name: 'start' });
    const failed = request(undefined, true);
    const note = ev('note', { text: 'spinner never stops' });
    const crash = ev('error', { message: 'TypeError', origin: 'exception' });
    const feed = feedOf([marker, click(), failed, note, request(200), crash]);

    expect(feedEvents(feed, 'problem')).toEqual([failed, crash]);
    expect(feedEvents(feed, 'note')).toEqual([marker, note]);
    expect(feedEvents(feed, 'all')).toHaveLength(6);
    expect(feed.tally).toEqual({ problem: 2, note: 2 });
  });

  it('ignores a late replacement for an event both buffers have dropped', () => {
    const early = voice('v-early');
    const later = Array.from({ length: FEED_HIGHLIGHT_LIMIT }, (_, i) =>
      ev('note', { text: `n${i}` }),
    );
    const filler = Array.from({ length: FEED_RECENT_LIMIT }, () => click());
    const feed = feedOf([early, ...later, ...filler]);
    const after = appendToFeed(feed, { ...early, payload: { ...early.payload, transcript: 'late' } } as SessionEvent);

    expect(after.recent).toBe(feed.recent);
    expect(after.highlights).toBe(feed.highlights);
    expect(after.tally.note).toBe(FEED_HIGHLIGHT_LIMIT + 1);
  });

  it('keeps display fields and drops bodies, headers and stacks', () => {
    const big = 'x'.repeat(256 * 1024);
    const failed = ev('net-request', {
      requestId: 'r-big',
      method: 'POST',
      url: 'https://app.test/api/orders',
      status: 500,
      requestHeaders: [{ name: 'content-type', value: 'application/json' }],
      responseHeaders: [{ name: 'x-trace', value: 'abc' }],
      requestBody: { present: true, text: big },
      responseBody: { present: true, text: big },
      timing: { startedAt: 1, durationMs: 42 },
    });
    const crash = ev('error', { message: 'boom', origin: 'exception', stack: big });
    const logged = ev('console', { level: 'error', text: 'bad', args: [big], stack: big });
    const feed = feedOf([failed, crash, logged]);

    expect(JSON.stringify(feed).length).toBeLessThan(2000);
    const [request, error, consoleError] = feedEvents(feed, 'problem');
    expect(request).toMatchObject({
      id: failed.id,
      payload: { method: 'POST', url: 'https://app.test/api/orders', status: 500, timing: { durationMs: 42 } },
    });
    expect(error).toMatchObject({ payload: { message: 'boom', origin: 'exception' } });
    expect(consoleError).toMatchObject({ payload: { level: 'error', text: 'bad' } });
    // The recorded event itself is untouched.
    expect(failed.payload).toHaveProperty('responseBody.text', big);
  });

  it('does not modify the feed it was given', () => {
    const before = emptyFeed();
    appendToFeed(before, ev('error', { message: 'x', origin: 'exception' }));
    expect(before).toEqual(emptyFeed());
  });
});

describe('restoreFeed', () => {
  it('rebuilds counts and lanes from a resumed recording', () => {
    const crash = ev('error', { message: 'before restart', origin: 'exception' });
    const marker = ev('marker', { name: 'here' });
    const stored = [crash, marker, ...Array.from({ length: 40 }, () => request(200))];
    const restored = restoreFeed(stored, []);

    expect(restored.tally).toEqual({ problem: 1, note: 1 });
    expect(feedEvents(restored, 'problem')).toEqual([crash]);
    expect(restored.recent).toHaveLength(FEED_RECENT_LIMIT);
  });

  it('keeps events captured during the read without counting overlaps twice', () => {
    const stored = [ev('error', { message: 'old', origin: 'exception' })];
    const both = ev('console', { level: 'error', text: 'flushed while reading' });
    const fresh = ev('note', { text: 'after restart' });
    const restored = restoreFeed([...stored, both], [both, fresh]);

    expect(restored.tally).toEqual({ problem: 2, note: 1 });
    expect(feedEvents(restored, 'problem').map((e) => e.id)).toEqual([stored[0]!.id, both.id]);
    expect(feedEvents(restored, 'note')).toEqual([fresh]);
  });
});

describe('SessionFeed', () => {
  const inSession = (sessionId: string, event: SessionEvent) => ({ ...event, sessionId }) as SessionEvent;

  /** A storage read that finishes when the test says so. */
  function deferredRead() {
    let resolve!: (events: SessionEvent[]) => void;
    let reject!: (error: Error) => void;
    const result = new Promise<SessionEvent[]>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { read: () => result, resolve, reject };
  }

  it('rejects a transcript that finishes after another recording has started', () => {
    const feed = new SessionFeed();
    feed.begin('a');
    const spoken = inSession('a', voice('v-a'));
    expect(feed.apply(spoken)).toBe(true);

    feed.begin('b');
    const transcribed = inSession('a', voice('v-a', { transcript: 'from recording A' }));
    expect(feed.apply(transcribed)).toBe(false);
    expect(feed.current).toEqual(emptyFeed());

    const note = inSession('b', ev('note', { text: 'from recording B' }));
    expect(feed.apply(note)).toBe(true);
    expect(feedEvents(feed.current, 'note')).toEqual([note]);
  });

  it('keeps a note followed by 30 routine requests during the storage read', async () => {
    const feed = new SessionFeed();
    feed.begin('s');
    const storage = deferredRead();
    const restoring = feed.restore(storage.read);
    const note = ev('note', { text: 'typed while restoring' });
    feed.apply(note);
    for (let i = 0; i < FEED_RECENT_LIMIT; i++) feed.apply(request(200));
    expect(feed.current.tally.note).toBe(1);
    const crash = { ...ev('error', { message: 'before restart', origin: 'exception' }), t: 0 } as SessionEvent;
    storage.resolve([crash]);
    await restoring;

    expect(feed.current.tally).toEqual({ problem: 1, note: 1 });
    expect(feedEvents(feed.current, 'note')).toEqual([note]);
    expect(feedEvents(feed.current, 'problem')).toEqual([crash]);
  });

  it('counts every highlight captured during the read, even past the lane cap', async () => {
    const feed = new SessionFeed();
    feed.begin('s');
    const storage = deferredRead();
    const restoring = feed.restore(storage.read);
    const errors = Array.from({ length: FEED_HIGHLIGHT_LIMIT + 5 }, (_, i) =>
      ev('console', { level: 'error', text: `e${i}` }),
    );
    errors.forEach((e) => feed.apply(e));
    // Some of them were already flushed when storage was read.
    storage.resolve(errors.slice(0, 50));
    await restoring;

    expect(feed.current.tally.problem).toBe(FEED_HIGHLIGHT_LIMIT + 5);
    expect(feedEvents(feed.current, 'problem').map((e) => e.id)).toEqual(errors.slice(5).map((e) => e.id));
  });

  it('applies a transcript that arrives during the read to the stored segment', async () => {
    const feed = new SessionFeed();
    feed.begin('s');
    const storage = deferredRead();
    const restoring = feed.restore(storage.read);
    const pending = voice('v-stored');
    const transcribed = { ...pending, payload: { ...pending.payload, transcript: 'done' } } as SessionEvent;
    feed.apply(transcribed);
    const later = ev('note', { text: 'later' });
    storage.resolve([pending, later]);
    await restoring;

    expect(feedEvents(feed.current, 'note')).toEqual([transcribed, later]);
    expect(feed.current.tally.note).toBe(2);
  });

  it('discards a read that finishes after another recording has started', async () => {
    const feed = new SessionFeed();
    feed.begin('a');
    const storage = deferredRead();
    const restoring = feed.restore(storage.read);
    feed.begin('b');
    const note = inSession('b', ev('note', { text: 'B' }));
    feed.apply(note);
    storage.resolve([inSession('a', ev('note', { text: 'A' }))]);
    await restoring;

    expect(feedEvents(feed.current, 'note')).toEqual([note]);
  });

  it('keeps what was captured when storage cannot be read', async () => {
    const feed = new SessionFeed();
    feed.begin('s');
    const storage = deferredRead();
    const restoring = feed.restore(storage.read);
    const note = ev('note', { text: 'still here' });
    feed.apply(note);
    storage.reject(new Error('IndexedDB unavailable'));
    await restoring;

    expect(feedEvents(feed.current, 'note')).toEqual([note]);
  });
});
