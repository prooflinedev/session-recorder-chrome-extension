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
  return events.reduce((feed, event) => appendToFeed(feed, event), emptyFeed());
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
    const after = appendToFeed(feed, { ...early, payload: { ...early.payload, transcript: 'late' } } as SessionEvent, true);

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

describe('feed ordering and exact tally', () => {
  const at = (event: SessionEvent, t: number): SessionEvent => ({ ...event, t }) as SessionEvent;

  it('orders both recent and highlights by t when an older error arrives late', () => {
    const late500 = at(request(500), 0);
    const newer404 = at(request(404), 1500);
    const feed = feedOf([newer404, late500]);

    expect(feedEvents(feed, 'all').map((e) => e.id)).toEqual([late500.id, newer404.id]);
    expect(feedEvents(feed, 'problem').map((e) => e.id)).toEqual([late500.id, newer404.id]);
  });

  it('preserves delivery order for equal timestamps in both lists', () => {
    const first = at(ev('console', { level: 'error', text: 'first' }), 100);
    const second = at(ev('console', { level: 'error', text: 'second' }), 100);
    const newer = at(ev('console', { level: 'error', text: 'newer' }), 500);
    const third = at(ev('console', { level: 'error', text: 'third' }), 100);
    const feed = feedOf([first, second, newer, third]);

    expect(feedEvents(feed, 'all').map((e) => e.id)).toEqual([
      first.id,
      second.id,
      third.id,
      newer.id,
    ]);
    expect(feedEvents(feed, 'problem').map((e) => e.id)).toEqual([
      first.id,
      second.id,
      third.id,
      newer.id,
    ]);
  });

  it('drops the oldest by t when recent or a highlight lane is full', () => {
    const recentFirst = at(click(), 100);
    const recentRest = Array.from({ length: FEED_RECENT_LIMIT - 1 }, (_, i) =>
      at(click(), (i + 2) * 100),
    );
    const outOfOrderRecent = at(click(), 150);
    const tooOldRecent = at(click(), 50);
    const recentFeed = feedOf([recentFirst, ...recentRest, outOfOrderRecent, tooOldRecent]);

    expect(feedEvents(recentFeed, 'all')).toHaveLength(FEED_RECENT_LIMIT);
    expect(feedEvents(recentFeed, 'all').map((e) => e.id)).not.toContain(recentFirst.id);
    expect(feedEvents(recentFeed, 'all').map((e) => e.id)).not.toContain(tooOldRecent.id);
    expect(feedEvents(recentFeed, 'all')[0]!.id).toBe(outOfOrderRecent.id);

    const probFirst = at(ev('console', { level: 'error', text: 'p0' }), 100);
    const probRest = Array.from({ length: FEED_HIGHLIGHT_LIMIT - 1 }, (_, i) =>
      at(ev('console', { level: 'error', text: `p${i + 1}` }), (i + 2) * 100),
    );
    const probMid = at(ev('console', { level: 'error', text: 'pmid' }), 150);
    const probFeed = feedOf([probFirst, ...probRest, probMid]);

    expect(feedEvents(probFeed, 'problem')).toHaveLength(FEED_HIGHLIGHT_LIMIT);
    expect(feedEvents(probFeed, 'problem').map((e) => e.id)).not.toContain(probFirst.id);
    expect(feedEvents(probFeed, 'problem')[0]!.id).toBe(probMid.id);
    expect(probFeed.tally.problem).toBe(FEED_HIGHLIGHT_LIMIT + 1);
  });

  it('keeps a replacement in place when t is unchanged and moves it when t changes', () => {
    const v1 = at(voice('v1'), 100);
    const v2 = at(voice('v2'), 100);
    const v3 = at(voice('v3'), 200);
    let feed = feedOf([v1, v2, v3]);

    const sameTime = { ...v1, payload: { ...v1.payload, transcript: 'same t' } } as SessionEvent;
    feed = appendToFeed(feed, sameTime, true);
    expect(feedEvents(feed, 'all').map((e) => e.id)).toEqual(['v1', 'v2', 'v3']);
    expect(feedEvents(feed, 'note').map((e) => e.id)).toEqual(['v1', 'v2', 'v3']);

    const moved = { ...v1, t: 300, payload: { ...v1.payload, transcript: 'later t' } } as SessionEvent;
    feed = appendToFeed(feed, moved, true);
    expect(feedEvents(feed, 'all').map((e) => e.id)).toEqual(['v2', 'v3', 'v1']);
    expect(feedEvents(feed, 'note').map((e) => e.id)).toEqual(['v2', 'v3', 'v1']);
  });

  it('keeps order and tally consistent when a replacement changes lane', () => {
    const vEarly = at(voice('v-early', { dictation: true }), 100);
    const vSame = at(voice('v-same', { dictation: true }), 200);
    const nLate = at(ev('note', { text: 'late' }), 300);
    let feed = feedOf([nLate, vEarly, vSame]);

    // Move vSame into notes with unchanged t -> goes between nothing and nLate,
    // then move vEarly into notes with unchanged t -> before vSame.
    feed = appendToFeed(feed, { ...vSame, payload: { tStart: 0, tEnd: 1000 } } as SessionEvent, true);
    feed = appendToFeed(feed, { ...vEarly, payload: { tStart: 0, tEnd: 1000 } } as SessionEvent, true);
    expect(feedEvents(feed, 'note').map((e) => e.id)).toEqual(['v-early', 'v-same', nLate.id]);
    expect(feed.tally.note).toBe(3);

    // Move vSame back out of notes.
    feed = appendToFeed(feed, { ...vSame, payload: { tStart: 0, tEnd: 1000, dictation: true } } as SessionEvent, true);
    expect(feedEvents(feed, 'note').map((e) => e.id)).toEqual(['v-early', nLate.id]);
    expect(feed.tally.note).toBe(2);
  });

  it('restores out-of-order stored and captured events ordered by t and counted once', () => {
    const newer = at(ev('console', { level: 'error', text: 'newer' }), 500);
    const tie1 = at(ev('console', { level: 'error', text: 'tie1' }), 100);
    const tie2 = at(ev('console', { level: 'error', text: 'tie2' }), 100);
    const v = at(voice('v-upd'), 100);
    const vUpd = { ...v, payload: { ...v.payload, transcript: 'updated' } } as SessionEvent;
    const restored = restoreFeed([newer, v, tie1], [vUpd, tie2]);

    expect(feedEvents(restored, 'problem').map((e) => e.id)).toEqual([tie1.id, tie2.id, newer.id]);
    expect(feedEvents(restored, 'note').map((e) => e.id)).toEqual(['v-upd']);
    expect(restored.tally).toEqual({ problem: 3, note: 1 });

    // Full lane with an older event arriving via captured still counts it once.
    const full = Array.from({ length: FEED_HIGHLIGHT_LIMIT }, (_, i) =>
      at(ev('console', { level: 'error', text: `e${i}` }), (i + 1) * 100),
    );
    const older = at(ev('console', { level: 'error', text: 'older' }), 0);
    const restoredFull = restoreFeed(full, [older, full[0]!]);
    expect(feedEvents(restoredFull, 'problem')).toHaveLength(FEED_HIGHLIGHT_LIMIT);
    expect(feedEvents(restoredFull, 'problem').map((e) => e.id)).not.toContain(older.id);
    expect(restoredFull.tally.problem).toBe(FEED_HIGHLIGHT_LIMIT + 1);
  });

  it.each([99, 100, 105])(
    'counts an older new problem after %i newer problems without losing the count',
    (newerCount) => {
      const newer = Array.from({ length: newerCount }, (_, i) =>
        at(ev('console', { level: 'error', text: `n${i}` }), (i + 1) * 100),
      );
      const older = at(request(500), 0);
      const feed = appendToFeed(feedOf(newer), older, false);

      expect(feed.tally.problem).toBe(newerCount + 1);
      expect(feedEvents(feed, 'problem')).toHaveLength(Math.min(newerCount + 1, FEED_HIGHLIGHT_LIMIT));
      if (newerCount < FEED_HIGHLIGHT_LIMIT) {
        expect(feedEvents(feed, 'problem')[0]!.id).toBe(older.id);
      } else {
        expect(feedEvents(feed, 'problem').map((e) => e.id)).not.toContain(older.id);
      }
    },
  );

  it('SessionFeed.apply distinguishes new events from updates on a full lane', () => {
    const feed = new SessionFeed();
    feed.begin('s');
    const newer = Array.from({ length: FEED_HIGHLIGHT_LIMIT }, (_, i) =>
      at(ev('console', { level: 'error', text: `n${i}` }), (i + 1) * 100),
    );
    for (const e of newer) feed.apply(e, false);

    const olderNew = at(request(500), 0);
    feed.apply(olderNew, false);
    expect(feed.current.tally.problem).toBe(FEED_HIGHLIGHT_LIMIT + 1);
    expect(feedEvents(feed.current, 'problem')).toHaveLength(FEED_HIGHLIGHT_LIMIT);

    const lateUpdate = at(ev('console', { level: 'error', text: 'old-update' }), 0);
    feed.apply(lateUpdate, true);
    expect(feed.current.tally.problem).toBe(FEED_HIGHLIGHT_LIMIT + 1);
  });

  it('ignores an update with the same t as the oldest shown event in a full lane while still counting a new one', () => {
    const dropped = at(voice('v-dropped-tie'), 100);
    const kept = Array.from({ length: FEED_HIGHLIGHT_LIMIT }, (_, i) =>
      at(ev('note', { text: `n${i}` }), i === 0 ? 100 : (i + 1) * 100),
    );
    const feed = feedOf([dropped, ...kept]);
    expect(feedEvents(feed, 'note')).toHaveLength(FEED_HIGHLIGHT_LIMIT);
    expect(feedEvents(feed, 'note')[0]!.t).toBe(100);
    expect(feed.tally.note).toBe(FEED_HIGHLIGHT_LIMIT + 1);

    const lateUpdate = {
      ...dropped,
      payload: { ...dropped.payload, transcript: 'late' },
    } as SessionEvent;
    const afterUpdate = appendToFeed(feed, lateUpdate, true);
    expect(afterUpdate.highlights).toBe(feed.highlights);
    expect(afterUpdate.tally.note).toBe(FEED_HIGHLIGHT_LIMIT + 1);

    // A brand-new event with the same t as the oldest shown event is still inserted and counted.
    const freshTie = at(ev('note', { text: 'fresh-tie' }), 100);
    const afterNew = appendToFeed(afterUpdate, freshTie, false);
    expect(afterNew.tally.note).toBe(FEED_HIGHLIGHT_LIMIT + 2);
    expect(feedEvents(afterNew, 'note').map((e) => e.id)).toContain(freshTie.id);
    expect(feedEvents(afterNew, 'note').map((e) => e.id)).not.toContain(kept[0]!.id);
  });
});
