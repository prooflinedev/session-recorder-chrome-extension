/**
 * Live session timeline: a dense, chronological activity feed.
 *
 * Each event is one row: a muted monospace time, a small line icon (the icon
 * conveys the type, so we never repeat it as a label), the event content, and
 * right-aligned metadata. Screenshots and annotations show an inline thumbnail
 * chip. Errors, voice, markers, notes, and annotations use the coral accent.
 *
 * A segmented filter narrows the feed to Problems (exceptions, console errors,
 * failed requests) or Notes (evidence the tester added). Both views draw on a
 * longer buffer than the ticker, so an early error stays reachable on a busy
 * page, and their counts cover the whole session.
 *
 * The `visualFor` switch is exhaustive over `EventType` (guarded by
 * `assertNever`), so a new event type is a compile error.
 */
import React, { useEffect, useRef, useState } from 'react';
import {
  MousePointer2,
  Pointer,
  Globe,
  Keyboard,
  ScrollText,
  TextCursor,
  Command,
  Move,
  Compass,
  ArrowLeftRight,
  Camera,
  Pencil,
  Mic,
  Video,
  AlertCircle,
  Terminal,
  Flag,
  StickyNote,
  Paperclip,
  FileUp,
  Info,
  ChevronRight,
  Square,
  SquareCheck,
  CircleCheck,
  EyeOff,
  type LucideIcon,
} from 'lucide-react';
import { formatClock } from '@/lib/export/markdown';
import { assertNever, checkedState } from '@/lib/session/events';
import { feedEvents, type FeedFilter, type FeedLane, type LiveFeed } from '@/lib/session/live-feed';
import type { ElementDescriptor, SessionEvent } from '@/lib/session/types';
import { useSidepanel } from '../store';
import { AssetThumb } from './AssetThumb';

type Tone = 'default' | 'muted' | 'error' | 'signal';

interface Visual {
  Icon: LucideIcon;
  label: string;
  meta?: string;
  sub?: string;
  tone: Tone;
  thumbAssetId?: string;
}

export function Timeline(): React.JSX.Element {
  const feed = useSidepanel((s) => s.feed);
  // Console, exception and network capture all need Chrome's debugger. Without
  // it an empty Problems view would claim a clean run it could not observe.
  const monitored = useSidepanel((s) => s.attachedTabIds.length > 0);
  const [filter, setFilter] = useState<FeedFilter>('all');
  const events = feedEvents(feed, filter);
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  // Whether we should keep pinning to the bottom. True unless the user scrolls up.
  const stickRef = useRef(true);

  const toBottom = () => {
    const el = scrollRef.current;
    if (!el || !stickRef.current) return;
    // Double-rAF: wait for layout (thumbnails, wrapping) to fully settle, then
    // pin. A single frame can land before late layout shifts and leave the
    // newest row just below the fold.
    requestAnimationFrame(() => {
      if (stickRef.current && scrollRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      }
      requestAnimationFrame(() => {
        if (stickRef.current && scrollRef.current) {
          scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
        }
      });
    });
  };

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    // "Stuck" if within ~80px of the bottom; lets the user scroll up to read
    // history without being yanked back down, while tolerating a row of
    // in-flight growth between pins.
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  const selectFilter = (next: FeedFilter) => {
    // A new view starts at its newest event.
    stickRef.current = true;
    setFilter(next);
  };

  // Re-pin whenever the NEWEST visible event changes. The ticker buffer is
  // capped, so once full its length stays constant while events flow — keying
  // on length would stop re-pinning exactly when the session gets busy.
  const lastEventId = events.length > 0 ? events[events.length - 1]?.id : undefined;
  useEffect(toBottom, [lastEventId, filter]);

  // Re-pin when the list grows for any reason (thumbnails loading late, wrapping),
  // so async image loads don't leave us a few rows short of the bottom. The list
  // element is replaced when the view changes or empties, so re-observe then.
  const hasEvents = events.length > 0;
  useEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => toBottom());
    ro.observe(list);
    return () => ro.disconnect();
  }, [filter, hasEvents]);

  const items = filter === 'all' ? groupItems(events) : events.map(asItem);
  const dropped = filter === 'all' ? 0 : feed.tally[filter] - events.length;

  return (
    <>
      <FeedFilterBar
        feed={feed}
        monitored={monitored}
        value={filter}
        onChange={selectFilter}
      />
      <div
        className="tl"
        ref={scrollRef}
        onScroll={onScroll}
        id={TIMELINE_PANEL_ID}
        role="tabpanel"
        aria-labelledby={tabId(filter)}
      >
        {events.length === 0 && dropped > 0 ? (
          // The count is exact but none of its events are kept: say so rather
          // than "No notes yet" next to a non-zero tab.
          <p className="tl__dropped">
            {dropped} older {filter === 'note' ? (dropped === 1 ? 'note' : 'notes') : dropped === 1 ? 'problem' : 'problems'}{' '}
            not shown here. They stay in the recording.
          </p>
        ) : events.length === 0 ? (
          <EmptyFeed filter={filter} monitored={monitored} />
        ) : (
          <>
            {dropped > 0 && (
              <p className="tl__dropped">
                Latest {events.length} of {feed.tally[filter as FeedLane]}. Older ones stay in the
                recording.
              </p>
            )}
            <ul className="tl__list" ref={listRef}>
              {items.map((item) =>
                item.kind === 'event' ? (
                  <EventRow key={item.event.id} event={item.event} />
                ) : (
                  <NetGroup key={item.id} events={item.events} />
                ),
              )}
            </ul>
          </>
        )}
      </div>
    </>
  );
}

// ----------------------------------------------------------------------------
// Filter: a compact segmented control with tab semantics.
// ----------------------------------------------------------------------------

const TIMELINE_PANEL_ID = 'tl-feed';

const FILTERS: { value: FeedFilter; label: string; hint: string }[] = [
  { value: 'all', label: 'All', hint: 'Newest activity of every kind' },
  {
    value: 'problem',
    label: 'Problems',
    hint: 'Exceptions, console errors and failed or 4xx/5xx requests',
  },
  {
    value: 'note',
    label: 'Notes',
    hint: 'Markers, notes, annotations, narration, screenshots and files you added',
  },
];

function tabId(filter: FeedFilter): string {
  return `tl-filter-${filter}`;
}

function FeedFilterBar({
  feed,
  monitored,
  value,
  onChange,
}: {
  feed: LiveFeed;
  monitored: boolean;
  value: FeedFilter;
  onChange: (next: FeedFilter) => void;
}): React.JSX.Element {
  const tabsRef = useRef<(HTMLButtonElement | null)[]>([]);

  // Arrow keys, Home and End move between filters (WAI-ARIA tabs pattern).
  const onKeyDown = (event: React.KeyboardEvent) => {
    const current = FILTERS.findIndex((f) => f.value === value);
    const last = FILTERS.length - 1;
    const target =
      event.key === 'ArrowRight' ? (current + 1) % FILTERS.length
      : event.key === 'ArrowLeft' ? (current + last) % FILTERS.length
      : event.key === 'Home' ? 0
      : event.key === 'End' ? last
      : -1;
    if (target < 0) return;
    event.preventDefault();
    onChange(FILTERS[target]!.value);
    tabsRef.current[target]?.focus();
  };

  return (
    <div
      className="tl-filter"
      role="tablist"
      aria-label="Show in timeline"
      onKeyDown={onKeyDown}
    >
      {FILTERS.map((f, i) => {
        const count = f.value === 'all' ? undefined : feed.tally[f.value];
        const selected = f.value === value;
        // Zero problems only means something while capture is running.
        const unknown = f.value === 'problem' && !monitored && count === 0;
        return (
          <button
            key={f.value}
            ref={(el) => {
              tabsRef.current[i] = el;
            }}
            type="button"
            role="tab"
            id={tabId(f.value)}
            aria-selected={selected}
            aria-controls={TIMELINE_PANEL_ID}
            tabIndex={selected ? 0 : -1}
            title={unknown ? UNMONITORED_HINT : f.hint}
            className={`tl-filter__tab${selected ? ' tl-filter__tab--on' : ''}`}
            onClick={() => onChange(f.value)}
          >
            {f.label}
            {unknown ? (
              <span className="tl-filter__count" aria-label="not captured">
                –
              </span>
            ) : (
              count !== undefined && (
                <span
                  // Re-keying restarts the arrival animation for each new problem.
                  key={f.value === 'problem' ? count : undefined}
                  className={`tl-filter__count${
                    f.value === 'problem' && count > 0 ? ' tl-filter__count--alert' : ''
                  }`}
                >
                  {count > 999 ? '999+' : count}
                </span>
              )
            )}
          </button>
        );
      })}
    </div>
  );
}

const UNMONITORED_HINT =
  "Chrome's debugger is not attached, so console errors, exceptions and failed requests are not being captured";

function EmptyFeed({
  filter,
  monitored,
}: {
  filter: FeedFilter;
  monitored: boolean;
}): React.JSX.Element {
  if (filter === 'all') return <p className="tl__empty">Waiting for activity…</p>;
  if (filter === 'problem' && !monitored) {
    return (
      <div className="tl__empty tl__empty--lane tl__empty--unmonitored">
        <EyeOff size={16} strokeWidth={1.75} aria-hidden="true" />
        <p className="tl__empty-title">Problems are not being captured</p>
        <p className="tl__empty-hint">
          Chrome’s debugger is not attached to this tab, so console errors and failed
          requests cannot be seen. Clicks, notes and annotations are still recorded.
        </p>
      </div>
    );
  }
  const problem = filter === 'problem';
  return (
    <div className="tl__empty tl__empty--lane">
      {problem && <CircleCheck size={16} strokeWidth={1.75} aria-hidden="true" />}
      <p className="tl__empty-title">{problem ? 'No problems yet' : 'No notes yet'}</p>
      <p className="tl__empty-hint">
        {problem
          ? 'Exceptions, console errors and failed requests will collect here.'
          : 'Markers, notes, annotations and narration will collect here.'}
      </p>
    </div>
  );
}

function EventRow({ event }: { event: SessionEvent }): React.JSX.Element {
  const v = visualFor(event);
  return (
    <li className={`tl-row tl-row--${v.tone}`}>
      <span className="tl-time">{formatClock(event.t)}</span>
      <span className="tl-icon" aria-hidden="true">
        <v.Icon size={15} strokeWidth={1.75} />
      </span>
      <span className="tl-body">
        <span className="tl-line">
          <span className="tl-label">{v.label}</span>
          {v.meta && <span className="tl-meta">{v.meta}</span>}
        </span>
        {v.sub && <span className="tl-sub">{v.sub}</span>}
      </span>
      {v.thumbAssetId && <AssetThumb assetId={v.thumbAssetId} alt={v.label} />}
    </li>
  );
}

/** Consecutive network requests, collapsed into a disclosure to cut clutter. */
function NetGroup({ events }: { events: SessionEvent[] }): React.JSX.Element {
  const errors = events.filter(
    (e) =>
      e.type === 'net-request' &&
      (e.payload.failed ||
        (typeof e.payload.status === 'number' && e.payload.status >= 400)),
  ).length;
  return (
    <li className="tl-netgroup">
      <details>
        <summary className="tl-row tl-row--muted">
          <span className="tl-time">{formatClock(events[0]!.t)}</span>
          <span className="tl-icon" aria-hidden="true">
            <Globe size={15} strokeWidth={1.75} />
          </span>
          <span className="tl-body">
            <span className="tl-line">
              <span className="tl-label">{events.length} network requests</span>
              {errors > 0 && (
                <span className="tl-meta tl-netgroup__err">
                  {errors} failed
                </span>
              )}
            </span>
          </span>
          <ChevronRight size={14} className="tl-netgroup__chev" />
        </summary>
        <ul className="tl-netgroup__list">
          {events.map((e) => (
            <EventRow key={e.id} event={e} />
          ))}
        </ul>
      </details>
    </li>
  );
}

// ----------------------------------------------------------------------------
// Grouping: fold runs of >= 3 consecutive network requests into one group.
// ----------------------------------------------------------------------------

type TimelineItem =
  | { kind: 'event'; event: SessionEvent }
  | { kind: 'netgroup'; id: string; events: SessionEvent[] };

const NET_GROUP_MIN = 3;

function asItem(event: SessionEvent): TimelineItem {
  return { kind: 'event', event };
}

function groupItems(events: SessionEvent[]): TimelineItem[] {
  const items: TimelineItem[] = [];
  let run: SessionEvent[] = [];
  const flush = () => {
    if (run.length >= NET_GROUP_MIN) {
      items.push({ kind: 'netgroup', id: `ng-${run[0]!.id}`, events: run });
    } else {
      for (const e of run) items.push({ kind: 'event', event: e });
    }
    run = [];
  };
  for (const e of events) {
    if (e.type === 'net-request') {
      run.push(e);
    } else {
      flush();
      items.push({ kind: 'event', event: e });
    }
  }
  flush();
  return items;
}

function truncate(s: string, n = 52): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return truncate(u.pathname + u.search, 40);
  } catch {
    return truncate(url, 40);
  }
}

function netMeta(status: number | undefined, ms: number | undefined): string {
  const s = typeof status === 'number' ? String(status) : '';
  const t = typeof ms === 'number' ? `${Math.round(ms)}ms` : '';
  return [s, t].filter(Boolean).join(' · ');
}

function visualFor(e: SessionEvent): Visual {
  switch (e.type) {
    case 'click':
      return {
        Icon: MousePointer2,
        label: truncate(
          e.payload.descriptor.text ||
            e.payload.descriptor.ariaLabel ||
            e.payload.descriptor.selector ||
            e.payload.descriptor.tag ||
            'element',
        ),
        tone: 'default',
      };
    case 'input': {
      const state = checkedState(e.payload);
      if (state) {
        const d = e.payload.descriptor;
        const what = d.text || d.ariaLabel || d.name || d.selector || d.tag;
        return {
          Icon: state === 'checked' ? SquareCheck : Square,
          label: truncate(`${state === 'checked' ? 'Checked' : 'Unchecked'} "${what}"`),
          tone: 'default',
        };
      }
      return {
        Icon: Keyboard,
        label: truncate(
          e.payload.redacted ? '«redacted»' : e.payload.value || 'input',
        ),
        tone: 'default',
      };
    }
    case 'scroll':
      return { Icon: ScrollText, label: 'Scrolled', tone: 'muted' };
    case 'key':
      return { Icon: Command, label: e.payload.key, tone: 'muted' };
    case 'hover': {
      const d = e.payload.descriptor;
      const noun = d.role || d.tag || 'element';
      const lbl = d.text || d.ariaLabel || d.name;
      return {
        Icon: Pointer,
        label: truncate(`Hovered ${noun}${lbl ? ` "${lbl}"` : ''}`),
        tone: 'muted',
      };
    }
    case 'text-select':
      return e.payload.cleared
        ? { Icon: TextCursor, label: 'Selection cleared', tone: 'muted' }
        : {
            Icon: TextCursor,
            label: truncate(`Selected "${e.payload.text ?? ''}"`),
            tone: 'muted',
          };
    case 'drag': {
      const nameOf = (d: ElementDescriptor) =>
        d.text || d.ariaLabel || d.selector || d.tag;
      const { source, target, dropped } = e.payload;
      const end = target ? ` to "${nameOf(target)}"` : dropped ? '' : ' (cancelled)';
      return {
        Icon: Move,
        label: truncate(`Dragged "${nameOf(source)}"${end}`),
        tone: 'default',
      };
    }
    case 'nav':
      return {
        Icon: Globe,
        label: truncate(e.payload.title || pathOf(e.payload.url)),
        tone: 'default',
      };
    case 'spa-route':
      return {
        Icon: Compass,
        label: truncate(e.payload.title || pathOf(e.payload.url)),
        tone: 'default',
      };
    case 'tab-switch':
    case 'tab-opened':
    case 'tab-closed': {
      const p = e.payload as { toTitle?: string; toUrl?: string; title?: string; url?: string };
      return {
        Icon: ArrowLeftRight,
        label: truncate(p.toTitle || p.title || p.toUrl || p.url || 'tab'),
        tone: 'muted',
      };
    }
    case 'net-request': {
      const p = e.payload;
      const bad = p.failed || (typeof p.status === 'number' && p.status >= 400);
      return {
        Icon: Globe,
        label: truncate(`${p.method} ${pathOf(p.url)}`, 44),
        meta: p.failed ? 'failed' : netMeta(p.status, p.timing?.durationMs),
        tone: bad ? 'error' : 'default',
      };
    }
    case 'console': {
      const p = e.payload;
      const repeat = p.repeat && p.repeat > 1 ? ` ×${p.repeat}` : '';
      return {
        Icon: Terminal,
        label: truncate(p.text + repeat),
        tone: p.level === 'error' ? 'error' : 'muted',
      };
    }
    case 'error':
      return {
        Icon: AlertCircle,
        label: truncate(e.payload.message, 44),
        tone: 'error',
      };
    case 'screenshot':
      return {
        Icon: Camera,
        label: 'Screenshot',
        sub: e.payload.contextText
          ? truncate(e.payload.contextText, 40)
          : undefined,
        tone: 'signal',
        thumbAssetId: e.payload.assetId,
      };
    case 'annotation-start':
      return { Icon: Pencil, label: 'Annotating…', tone: 'signal' };
    case 'annotation':
      return {
        Icon: Pencil,
        label: e.payload.shapes.find(shape => shape.text)?.text ?? 'Annotation',
        tone: 'signal',
        thumbAssetId: e.payload.screenshotAssetId,
      };
    case 'voice-segment': {
      const p = e.payload;
      if (p.transcriptionError)
        return {
          Icon: Mic,
          label: 'Voice',
          sub: truncate(p.transcriptionError, 40),
          tone: 'error',
        };
      return {
        Icon: Mic,
        label: truncate(p.transcript ?? '(audio)'),
        sub: p.anchorContext ? truncate(p.anchorContext, 40) : undefined,
        tone: 'signal',
      };
    }
    case 'video-segment': {
      const p = e.payload;
      const secs = Math.max(1, Math.round((p.tEnd - p.tStart) / 1000));
      return {
        Icon: Video,
        label: 'Video segment',
        meta: `${secs}s`,
        tone: 'signal',
      };
    }
    case 'file-captured':
      return {
        Icon: FileUp,
        label: truncate(e.payload.fileName),
        tone: 'signal',
      };
    case 'file-attached':
      return {
        Icon: Paperclip,
        label: truncate(e.payload.fileName),
        tone: 'signal',
      };
    case 'marker':
      return { Icon: Flag, label: truncate(e.payload.name), tone: 'signal' };
    case 'note':
      return { Icon: StickyNote, label: truncate(e.payload.text), tone: 'signal' };
    case 'session-note':
      return { Icon: Info, label: truncate(e.payload.text), tone: 'muted' };
    default:
      return assertNever(e);
  }
}
