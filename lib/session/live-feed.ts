/**
 * The live recording feed shared by the background and the side panel.
 *
 * The ticker keeps only the newest events, so on a busy page an exception can
 * scroll out of view within seconds. The feed therefore keeps two buffers:
 *
 * - `recent`: the newest events of every type, for the "All" view.
 * - `highlights`: problems in the app under test and the tester's own notes,
 *   kept much longer so neither is lost under routine network and pointer
 *   activity. Each lane has its own cap, so a burst of errors cannot push the
 *   tester's notes out (or many notes the problems).
 *
 * `tally` counts every highlight seen this session, including ones the buffer
 * has since dropped, so the counts in the filter stay exact.
 *
 * Both contexts apply the same pure `appendToFeed` to each `event/tick`, so the
 * panel mirrors the background without receiving the whole feed every time.
 *
 * The feed travels in every `state/update`, so it holds display copies: request
 * and response bodies, headers and stacks stay in IndexedDB with the recording.
 */
import { isDictatedSpeech } from './events';
import type { SessionEvent } from './types';

/** A filtered view of the feed. */
export type FeedLane = 'problem' | 'note';
export type FeedFilter = 'all' | FeedLane;

export const FEED_RECENT_LIMIT = 30;
/** Highlights kept per lane. */
export const FEED_HIGHLIGHT_LIMIT = 100;

export interface LiveFeed {
  recent: SessionEvent[];
  highlights: SessionEvent[];
  tally: Record<FeedLane, number>;
}

export function emptyFeed(): LiveFeed {
  return { recent: [], highlights: [], tally: { problem: 0, note: 0 } };
}

/**
 * Which highlight lane an event belongs to, if any.
 *
 * Problems are failures of the page being tested: uncaught exceptions, console
 * errors, and requests that failed or returned 4xx/5xx. Notes are evidence the
 * tester added on purpose. Speech dictated into an annotation is excluded
 * because the annotation already carries its text.
 */
export function laneOf(e: SessionEvent): FeedLane | undefined {
  switch (e.type) {
    case 'error':
      return 'problem';
    case 'console':
      return e.payload.level === 'error' ? 'problem' : undefined;
    case 'net-request':
      return e.payload.failed ||
        (typeof e.payload.status === 'number' && e.payload.status >= 400)
        ? 'problem'
        : undefined;
    case 'marker':
    case 'note':
    case 'annotation':
    case 'file-attached':
      return 'note';
    case 'voice-segment':
      return isDictatedSpeech(e) ? undefined : 'note';
    case 'screenshot':
      return e.payload.trigger === 'manual' ? 'note' : undefined;
    default:
      return undefined;
  }
}

/**
 * Add a new event or replace an existing one with the same id (for example a
 * voice segment whose transcript has just arrived). Pass `update = true` for
 * replacements so a late update for an evicted event stays ignored while a new
 * event that is too old for a full lane is still counted. Returns a new feed;
 * the input is not modified.
 */
export function appendToFeed(
  feed: LiveFeed,
  incoming: SessionEvent,
  update = false,
): LiveFeed {
  const event = forDisplay(incoming);
  return {
    recent: upsertCapped(feed.recent, event, FEED_RECENT_LIMIT),
    ...updateHighlights(feed, event, update),
  };
}

/**
 * The fields the timeline draws, without bulky diagnostics. A failed request
 * can carry hundreds of kilobytes of body text that the panel never shows.
 */
export function forDisplay(e: SessionEvent): SessionEvent {
  switch (e.type) {
    case 'net-request': {
      const { requestBody: _req, responseBody: _res, ...payload } = e.payload;
      return { ...e, payload: { ...payload, requestHeaders: [], responseHeaders: [] } };
    }
    case 'console': {
      const { args: _args, stack: _stack, ...payload } = e.payload;
      return { ...e, payload };
    }
    case 'error': {
      const { stack: _stack, ...payload } = e.payload;
      return { ...e, payload };
    }
    default:
      return e;
  }
}

/**
 * A replacement that arrives after its event left a full buffer: true when the
 * event is older than everything the buffer still holds. Adding it again would
 * show it out of order and, for highlights, count it twice.
 */
function evicted(list: SessionEvent[], event: SessionEvent, limit: number): boolean {
  return list.length >= limit && event.t < list[0]!.t;
}

/**
 * Rebuild the feed for a recording that resumes after a service-worker
 * restart. `stored` is the session's persisted events in time order; `captured`
 * is every event applied while they were being read, which may overlap them.
 * They are merged by id before replaying, so nothing is lost to the buffer
 * limits or counted twice.
 */
export function restoreFeed(stored: SessionEvent[], captured: SessionEvent[]): LiveFeed {
  const merged = new Map<string, SessionEvent>();
  for (const event of stored) merged.set(event.id, event);
  for (const event of captured) merged.set(event.id, event);
  return [...merged.values()].reduce(
    (feed, event) => appendToFeed(feed, event),
    emptyFeed(),
  );
}

/**
 * The background's live feed, bound to one recording at a time.
 *
 * Work started in one recording can finish in the next: a transcript for
 * recording A may arrive after B has started. Events are therefore accepted
 * only for the recording the feed currently belongs to.
 */
export class SessionFeed {
  private sessionId: string | undefined;
  private feed: LiveFeed = emptyFeed();
  /** Events applied while `restore` reads storage; undefined otherwise. */
  private captured: SessionEvent[] | undefined;

  get current(): LiveFeed {
    return this.feed;
  }

  /** Start an empty feed for a recording and abandon any unfinished restore. */
  begin(sessionId: string): void {
    this.sessionId = sessionId;
    this.feed = emptyFeed();
    this.captured = undefined;
  }

  /** Add a new event or replace an existing one (`update = true`). Returns false if it belongs to another recording. */
  apply(event: SessionEvent, update = false): boolean {
    if (event.sessionId !== this.sessionId) return false;
    this.captured?.push(forDisplay(event));
    this.feed = appendToFeed(this.feed, event, update);
    return true;
  }

  /**
   * Rebuild from storage, keeping everything applied while it was being read.
   * If storage can't be read, the feed keeps what was captured.
   */
  async restore(read: () => Promise<SessionEvent[]>): Promise<void> {
    const captured: SessionEvent[] = [];
    this.captured = captured;
    const stored = await read().catch(() => []);
    if (this.captured !== captured) return; // another recording began meanwhile
    this.captured = undefined;
    this.feed = restoreFeed(stored, captured);
  }
}

/** The events a filter shows, oldest first. */
export function feedEvents(feed: LiveFeed, filter: FeedFilter): SessionEvent[] {
  if (filter === 'all') return feed.recent;
  return feed.highlights.filter((e) => laneOf(e) === filter);
}

function updateHighlights(
  feed: LiveFeed,
  event: SessionEvent,
  update: boolean,
): Pick<LiveFeed, 'highlights' | 'tally'> {
  const lane = laneOf(event);
  const index = feed.highlights.findIndex((e) => e.id === event.id);
  if (index < 0) {
    if (!lane) return { highlights: feed.highlights, tally: feed.tally };
    const inLane = feedEvents(feed, lane);
    if (update && inLane.length >= FEED_HIGHLIGHT_LIMIT && event.t <= inLane[0]!.t) {
      return { highlights: feed.highlights, tally: feed.tally };
    }
    if (evicted(inLane, event, FEED_HIGHLIGHT_LIMIT)) {
      return {
        highlights: feed.highlights,
        tally: { ...feed.tally, [lane]: feed.tally[lane] + 1 },
      };
    }
    return {
      highlights: capLane(insertByTime(feed.highlights, event), lane),
      tally: { ...feed.tally, [lane]: feed.tally[lane] + 1 },
    };
  }

  // A replacement can move an event between lanes or out of the highlights.
  const current = feed.highlights[index]!;
  const previous = laneOf(current);
  const tally = { ...feed.tally };
  if (previous) tally[previous] = Math.max(0, tally[previous] - 1);
  if (lane) tally[lane] += 1;
  let highlights: SessionEvent[];
  if (!lane) {
    highlights = feed.highlights.slice();
    highlights.splice(index, 1);
    return { highlights, tally };
  }
  if (current.t === event.t) {
    highlights = feed.highlights.slice();
    highlights[index] = event;
  } else {
    highlights = feed.highlights.slice();
    highlights.splice(index, 1);
    highlights = insertByTime(highlights, event);
  }
  return { highlights: capLane(highlights, lane), tally };
}

/** Drop the oldest events of `lane` beyond its cap; other lanes are untouched. */
function capLane(highlights: SessionEvent[], lane: FeedLane): SessionEvent[] {
  const inLane = highlights.filter((e) => laneOf(e) === lane);
  if (inLane.length <= FEED_HIGHLIGHT_LIMIT) return highlights;
  const dropped = new Set(inLane.slice(0, inLane.length - FEED_HIGHLIGHT_LIMIT).map((e) => e.id));
  return highlights.filter((e) => !dropped.has(e.id));
}

/** Insert in ascending `t` order, keeping delivery order for equal timestamps. */
function insertByTime(list: SessionEvent[], event: SessionEvent): SessionEvent[] {
  let at = list.length;
  while (at > 0 && list[at - 1]!.t > event.t) at -= 1;
  const next = list.slice();
  next.splice(at, 0, event);
  return next;
}

function upsertCapped(
  list: SessionEvent[],
  event: SessionEvent,
  limit: number,
): SessionEvent[] {
  const index = list.findIndex((e) => e.id === event.id);
  if (index < 0) {
    if (evicted(list, event, limit)) return list;
    return insertByTime(list, event).slice(-limit);
  }
  if (list[index]!.t === event.t) {
    const next = list.slice();
    next[index] = event;
    return next;
  }
  const without = list.slice();
  without.splice(index, 1);
  return insertByTime(without, event);
}
