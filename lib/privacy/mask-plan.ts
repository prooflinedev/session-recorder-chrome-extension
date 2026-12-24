// Decides how to publish a real tab picture. The page reports its private
// regions around the moment the picture was taken; the picture is only used
// when the reports agree, and every position a region had is covered. Unknown
// geometry becomes an opaque frame.

import { furthest, NO_SLIP, type Slip } from './pulls';

export type Area = { x: number; y: number; width: number; height: number };
/** A private part of the page, in page pixels from the top left corner of the page view. */
export type PrivateArea = Area & {
  /** The scrolling box it is in: nothing of it shows outside this box. */
  clip?: Area;
  /** Identity and actual scroll offset of the control's native wheel scroller. */
  wheel?: { id: number; top: number; direction: number; turn: number; since: number; distance: number };
  /** It can stay in place while the page scrolls (fixed or sticky), or nobody can tell. */
  pinned?: boolean;
  /** It may have been pulled this much further, past the end of a scrolling box. */
  slip?: Slip;
  /** Tells the same part of the page in different reports. Without it, the order does. */
  id?: number;
  /** A script has just added it to the page: no picture from before this report can show it. */
  added?: boolean;
};
export type RegionReport = {
  documentKey: string;
  /** Layout viewport size in page pixels. */
  viewport: { width: number; height: number };
  /** Pinch-zoom: enlargement and the page position of the visible top-left corner. */
  zoom?: { scale: number; x: number; y: number };
  /** How far the visible part is from the top left corner of the whole page, in page pixels. */
  scroll?: { x: number; y: number };
  /** Chrome's own zoom of the page: 1.25 for 125%. */
  browserZoom?: number;
  /** When the page measured this (epoch milliseconds). */
  at?: number;
  /**
   * When the page began to draw the frame it was measured in: places in scrolling boxes are from then. Without it,
   * the page was measured between two frames or while hidden, and nothing says that Chrome ever showed it like this.
   */
  frame?: number;
  /** When it was first measured in a frame like this. Told by `RegionHistory`. */
  drawn?: number;
  /** Screen pixels per page pixel (devicePixelRatio). Only sizes the video; masks use page pixels. */
  pixelRatio?: number;
  /** When a private field was last found that nothing had announced: reports from before can lack it (epoch milliseconds). */
  found?: number;
  areas: PrivateArea[];
};
/** What Chrome says about a picture from the debugger's live feed: exactly which part of the page it shows. */
export type FeedShot = {
  /** When it was taken (epoch milliseconds). */
  at: number;
  /** How far the page was scrolled, and the size of its view, both in screen points. */
  scroll: { x: number; y: number };
  view: { width: number; height: number };
  /** Pinch-zoom enlargement. */
  scale: number;
  /** How far a scrolling box in it can be behind the page at most, in milliseconds. */
  lag?: number;
  /** Lookback for a single vertical scroll confirmed by both wheel and layout. */
  scrollLag?: number;
  /** The first one after Chrome was asked for pictures: it can show the page a moment later than `scroll` says. */
  first?: boolean;
};
export type MaskPlan =
  /** Cut `crop` out of the picture, then cover `rects` (measured inside the cut). */
  | { kind: 'mask'; crop: Area; rects: Area[] }
  | { kind: 'black'; reason: string };

/** Padding in page pixels around every private area. */
const PADDING = 2;
/** Largest size difference in page pixels still treated as the same area. */
const SIZE_TOLERANCE = 1;
/** Largest relative difference between picture and viewport shape. */
const ASPECT_TOLERANCE = 0.02;
/** Areas this far outside the viewport (page pixels) cannot appear in the picture. */
const VIEW_MARGIN = 100;
/**
 * Largest move, as a share of the viewport, still covered by one mask. The mask
 * covers the whole path, so a longer path is still safe: it only hides more.
 */
const MAX_SHIFT = 0.5;
/**
 * In a scrolling box, and of something a script moves along with the page, a
 * longer path is covered too, unless that hides more than this share of the picture.
 */
const MAX_HIDDEN = 0.5;
/** Scroll positions this close (page pixels) are the same: the page and the picture round them differently. */
const SCROLL_ROUNDING = 1;
/** Once the page has scrolled this far (page pixels), it is clear what moves along with it. */
const CLEAR_SCROLL = 10;
/** A private part that left the page was seen at most this long before: too short to have moved unnoticed. */
const MAX_UNSEEN_MS = 60;

const finite = (a: Area) => [a.x, a.y, a.width, a.height].every(Number.isFinite);
const sameSize = (a: Area, b: Area) =>
  Math.abs(a.width - b.width) <= SIZE_TOLERANCE && Math.abs(a.height - b.height) <= SIZE_TOLERANCE;
/** Black bars are computed, not measured: allow this many picture pixels of rounding. */
const BAR_ROUNDING = 2;
const NO_ZOOM = { scale: 1, x: 0, y: 0 };

/** Whether two reports describe the same page view and regions, ignoring when they were measured and how far the page is scrolled. */
export function sameRegions(a: RegionReport, b: RegionReport): boolean {
  return sameReport({ ...a, scroll: undefined }, { ...b, scroll: undefined });
}
const sameReport = (a: RegionReport, b: RegionReport) => timeless(a) === timeless(b);
const timeless = ({ at: _at, frame: _frame, drawn: _drawn, ...report }: RegionReport) => JSON.stringify(report);

/** What the page draws is in the pictures after this long. */
export const PICTURE_LAG_MS = 150;
/** Reports older than this say nothing useful about the current picture. */
const HISTORY_MS = 5000;

/** Recent region reports of one page view, to cover where fields were a moment ago. */
export class RegionHistory {
  /**
   * Reports in a row that say the same are one entry, from the first to the last time it was measured.
   * `drawn`: the first time in a frame. `frame`: when the latest of those frames began.
   */
  private entries: { from: number; to: number; drawn: number; frame: number; report: RegionReport }[] = [];

  add(report: RegionReport, at: number): void {
    const last = this.entries.at(-1);
    const drawn = report.frame === undefined ? Number.POSITIVE_INFINITY : at;
    const frame = report.frame ?? Number.NEGATIVE_INFINITY;
    if (last && sameReport(last.report, report))
      Object.assign(last, { to: Math.max(last.to, at), drawn: Math.min(last.drawn, drawn), frame: Math.max(last.frame, frame), report });
    else this.entries.push({ from: at, to: at, drawn, frame, report });
    while (this.entries.length > 1 && this.entries[0]!.to < at - HISTORY_MS) this.entries.shift();
  }

  /** The page could not report: it may have looked different meanwhile, so earlier reports prove nothing. */
  clear(): void {
    this.entries = [];
  }

  /** The latest report. */
  get last(): RegionReport | undefined {
    return this.entries.at(-1)?.report;
  }

  /** When the latest report was measured. */
  get newest(): number {
    return this.entries.at(-1)?.to ?? Number.NEGATIVE_INFINITY;
  }

  /** Since when the page has been drawn as the latest report says. */
  get stillSince(): number {
    return this.entries.at(-1)?.drawn ?? Number.POSITIVE_INFINITY;
  }

  /** The longest time from one change to the next, for changes from `since` on, up to the first one seen at or after `until`. */
  slowest(since: number, until: number): number {
    const last = this.entries.findIndex((entry) => entry.to >= until);
    return Math.max(0, ...this.entries.slice(0, last < 0 ? undefined : last + 1).map(({ from }, i, all) => (i && from >= since ? from - all[i - 1]!.from : 0)));
  }

  /**
   * Every report a picture captured at `capturedAt` could show: from the newest
   * one that was drawn long enough before the picture, until now, or until the
   * first one from a frame that began at or after `until`. One that stayed the same
   * is given twice, for the first and the last time it was measured. A picture that
   * can be later than usual, by `lag`, gets the reports from then on, as far as there
   * are any. Undefined when no report is old enough, so the picture cannot be judged yet.
   */
  since(capturedAt: number, until = Number.POSITIVE_INFINITY, lag = PICTURE_LAG_MS): RegionReport[] | undefined {
    const usual = this.entries.findLastIndex((entry) => entry.drawn <= capturedAt - PICTURE_LAG_MS);
    if (usual < 0) return undefined;
    const first = Math.min(usual, Math.max(0, this.entries.findLastIndex((entry) => entry.from <= capturedAt - lag)));
    const last = this.entries.findIndex((entry, i) => i >= first && entry.frame >= until);
    return this.entries.slice(first, last < 0 ? undefined : last + 1).flatMap(({ from, to, drawn, report }) =>
      (from < to ? [from, to] : [report.at]).map((at) => ({ ...report, at, drawn })));
  }

  /**
   * Every report a picture taken at `now` could show, when they all agree with
   * the `current` one. Undefined when the page changed, or was not watched
   * closely enough to know: the picture then has to wait for the page.
   */
  settled(current: RegionReport, now: number): RegionReport[] | undefined {
    const recent = this.since(now);
    if (!recent || this.newest < now - PICTURE_LAG_MS) return undefined;
    return recent.every((report) => sameRegions(report, current)) ? recent : undefined;
  }
}

/**
 * Decides how to publish a picture taken between the `before` and `after`
 * reports. `earlier` are the reports from a moment before: the picture may still
 * show the page as it was then.
 */
export function planMaskedFrame(input: {
  earlier?: RegionReport[];
  before: RegionReport | undefined;
  after: RegionReport | undefined;
  image: { width: number; height: number };
  expectedDocumentKey?: string;
}): MaskPlan {
  const { earlier = [], before, after, ...rest } = input;
  if (!before || !after) return { kind: 'black', reason: 'Regions unavailable' };
  return planFrame({ reports: [...earlier, before, after], ...rest });
}

/** A stretch along one axis, from every place it was seen at. */
type Span = {
  from: number;
  to: number;
  /** How far its start and its end moved. */
  start: number;
  end: number;
  /** How far it moved by itself: neither by staying in place nor by moving along with the page. */
  own: number;
  /** The furthest it moved from one place to the next. */
  step: number;
};
type Edges = { from: number; to: number };

/** Everywhere something was, from its first to its last place. */
function pathOf(seen: Edges[]): Span {
  const from = Math.min(...seen.map((s) => s.from)), to = Math.max(...seen.map((s) => s.to));
  const start = Math.max(...seen.map((s) => s.from)) - from, end = to - Math.min(...seen.map((s) => s.to));
  const step = Math.max(0, ...seen.slice(1).map((s, i) => Math.max(Math.abs(s.from - seen[i]!.from), Math.abs(s.to - seen[i]!.to))));
  return { from, to, start, end, own: Math.max(start, end), step };
}

const moved = (span: Span) => Math.max(span.start, span.end);

/**
 * A path made longer at both ends by its own length, at most by `most`. The
 * screen can scroll ahead of what the page reports, and a box can turn back
 * between two reports, so something that moves may be further along than any report says.
 */
const ahead = (span: Span, most = Number.POSITIVE_INFINITY): Edges => ({
  from: span.from - Math.min(span.start, most),
  to: span.to + Math.min(span.end, most),
});

/**
 * Where a live picture can show something, along one axis. `seen` are its
 * reported places in the page view, `scrolls` how far the page was scrolled at
 * each of them, and `shown` how far it is scrolled in the picture. `known`: every
 * position the page reported around the picture. `boxes`: the places of the box
 * it scrolls in, if any.
 */
function placesIn(seen: Edges[], scrolls: number[], shown: number, known: Edges, pinned: boolean, boxes = seen): Span[] {
  const carry = (s: Edges, i: number) => ({ from: s.from + scrolls[i]! - shown, to: s.to + scrolls[i]! - shown });
  const held = pathOf(seen);
  const carried = pathOf(seen.map(carry));
  // The page never was near this position: the picture and the page may count
  // differently, so do not rely on either one alone.
  const slack = lengthOf(known) + SCROLL_ROUNDING;
  if (shown < known.from - slack || shown > known.to + slack) return [held, carried];
  if (!pinned) return [carried];
  const first = Math.min(...scrolls), last = Math.max(...scrolls), range = last - first;
  if (range > SCROLL_ROUNDING && shown >= first - SCROLL_ROUNDING && shown <= last + SCROLL_ROUNDING) {
    // Its box has to do the same: otherwise it moved inside of it, by chance as far as the page.
    if (Math.max(moved(held), moved(pathOf(boxes))) <= SCROLL_ROUNDING) return [held];
    if (Math.max(moved(carried), moved(pathOf(boxes.map(carry)))) <= SCROLL_ROUNDING) return [carried];
  }
  // It may be held in place, move with the page, or change from one to the other.
  return [{
    from: Math.min(held.from, carried.from),
    to: Math.max(held.to, carried.to),
    start: Math.max(held.start, carried.start),
    end: Math.max(held.end, carried.end),
    own: Math.min(held.own, carried.own),
    step: Math.max(held.step, carried.step),
  }];
}

const outermost = (spans: Span[]): Edges => ({
  from: Math.min(...spans.map((s) => ahead(s).from)),
  to: Math.max(...spans.map((s) => ahead(s).to)),
});
const overlap = (a: Edges, b: Edges): Edges => ({ from: Math.max(a.from, b.from), to: Math.min(a.to, b.to) });
const lengthOf = (e: Edges) => Math.max(0, e.to - e.from);
const padded = (e: Edges, by = PADDING): Edges => ({ from: e.from - by, to: e.to + by });

/** Each private area, with its place in every report that has it. */
function areasIn(reports: RegionReport[]): Map<number, (PrivateArea | undefined)[]> {
  const known = new Map<number, (PrivateArea | undefined)[]>();
  for (const [n, report] of reports.entries()) for (const [i, area] of report.areas.entries()) {
    const key = area.id ?? i;
    const seen = known.get(key) ?? reports.map(() => undefined);
    seen[n] = area;
    known.set(key, seen);
  }
  return known;
}

/** Whether both show the same page, equally large. */
const sameView = (a: RegionReport, b: RegionReport) =>
  a.documentKey === b.documentKey && a.viewport.width === b.viewport.width && a.viewport.height === b.viewport.height &&
  (a.browserZoom ?? 1) === (b.browserZoom ?? 1) && Math.abs((a.zoom ?? NO_ZOOM).scale - (b.zoom ?? NO_ZOOM).scale) <= 0.001;

/** Whether some of it is inside the scrolling box it is in, or at most `margin` away from it. */
function inSight({ clip, slip = NO_SLIP, ...area }: PrivateArea, margin: number): boolean {
  if (!clip) return true;
  const x = overlap({ from: area.x - slip.left, to: area.x + area.width + slip.right }, padded({ from: clip.x, to: clip.x + clip.width }, margin));
  const y = overlap({ from: area.y - slip.up, to: area.y + area.height + slip.down }, padded({ from: clip.y, to: clip.y + clip.height }, margin));
  return lengthOf(x) > 0 && lengthOf(y) > 0;
}

/**
 * A long task can combine several wheel ticks into one layout measurement.
 * Only treat that jump as batched when the field is fixed to the same list,
 * every change follows the wheel and the measurements bracket the picture.
 * Otherwise keep the full movement envelope, including the largest jump.
 */
function wheelPath(reports: RegionReport[], areas: PrivateArea[], shot: FeedShot) {
  const first = areas[0];
  const track = first?.wheel;
  const frame = reports.at(-1)?.frame;
  if (!track || !first.clip || first.id === undefined || shot.first || shot.scale !== 1 ||
      !shot.scrollLag || !shot.lag || Math.abs(track.direction) !== 1 ||
      frame === undefined || !Number.isFinite(frame) || frame < shot.at) return;
  const steps: number[] = [];
  let start = -1, longest = 0;
  let previous = track;
  for (const [i, area] of areas.entries()) {
    const { wheel, clip } = area;
    const r = reports[i]!;
    const zoom = r.zoom ?? NO_ZOOM;
    if (!wheel || wheel.id !== track.id || wheel.direction !== track.direction ||
        ![wheel.top, wheel.turn, wheel.distance, r.at].every(Number.isFinite) ||
        wheel.since !== track.since || wheel.turn < previous.turn || wheel.distance < previous.distance ||
        area.id !== first.id || area.pinned || area.slip || area.added ||
        !clip || clip.width !== first.clip.width || clip.height !== first.clip.height ||
        clip.x !== first.clip.x || clip.y !== first.clip.y || area.x !== first.x ||
        area.width !== first.width || area.height !== first.height ||
        area.y + wheel.top !== first.y + track.top ||
        !r.scroll || r.scroll.x !== shot.scroll.x || r.scroll.y !== shot.scroll.y ||
        (r.browserZoom ?? 1) !== 1 || zoom.scale !== 1 || zoom.x !== 0 || zoom.y !== 0) return;
    if (r.at! <= shot.at - Math.min(shot.lag, shot.scrollLag)) start = i;
    if (i === 0) continue;
    const gap = r.at! - reports[i - 1]!.at!;
    const step = (wheel.top - previous.top) * track.direction;
    if (step < 0 || gap < 0 || gap > PICTURE_LAG_MS) return;
    longest = Math.max(longest, gap);
    if (step) steps.push(step);
    previous = wheel;
  }
  if (start < 0 || steps.length < 3 || previous.turn - track.turn < 2) return;
  const typical = steps.sort((a, b) => a - b)[Math.floor(steps.length / 2)]!;
  // A script may scroll the same box. Require wheel travel to match layout
  // within a tick at either end, and a gap long enough to explain a batch.
  const travel = Math.abs(previous.top - track.top);
  if (travel > first.clip.height || Math.abs(travel - (previous.distance - track.distance)) > 2 * typical ||
      steps.at(-1)! > typical * (1 + Math.ceil(longest / 16))) return;
  // Keep the entire path, including the measurements bracketing the interval.
  // A jump within it is already covered. Allow another wheel step at each end.
  return { start, step: typical };
}

/**
 * Plans a picture from every report it could show, oldest first.
 * `letterbox`: the picture is tab video, which Chrome fits into a fixed size
 * with centred black bars; a screenshot must have the shape of the page.
 * `shot`: the picture is from the live feed, which says how far the page was
 * scrolled in it. Masks then sit where the private areas are in this picture.
 */
export function planFrame(input: {
  reports: RegionReport[];
  image: { width: number; height: number };
  expectedDocumentKey?: string;
  letterbox?: boolean;
  shot?: FeedShot;
}): MaskPlan {
  const { image, expectedDocumentKey, shot } = input;
  // Those from even earlier only say where scrolling boxes were.
  const usual = (shot?.lag ?? 0) > PICTURE_LAG_MS ? input.reports.findLastIndex((r) => (r.drawn ?? r.at!) <= shot!.at - PICTURE_LAG_MS) : 0;
  const reports = input.reports.slice(Math.max(0, usual));
  const black = (reason: string): MaskPlan => ({ kind: 'black', reason });
  const last = reports.at(-1);
  if (!last) return black('Regions unavailable');
  if (reports.some((r) => r.documentKey !== last.documentKey)) return black('Page changed');
  if (expectedDocumentKey !== undefined && last.documentKey !== expectedDocumentKey)
    return black('Masks belong to another page');
  const { width, height } = last.viewport;
  if (reports.some((r) => r.viewport.width !== width || r.viewport.height !== height))
    return black('Window resized');
  const zoom = last.zoom ?? NO_ZOOM;
  const browserZoom = last.browserZoom ?? 1;
  if (!(zoom.scale > 0) || !(browserZoom > 0) || ![zoom.scale, zoom.x, zoom.y].every(Number.isFinite))
    return black('Invalid geometry');
  // A live picture says how far the page was scrolled, also inside a pinch-zoomed page.
  const exact = shot && reports.every((r) => r.scroll) ? shot : undefined;
  if (
    reports.some((r) => {
      const z = r.zoom ?? NO_ZOOM;
      return Math.abs(z.scale - zoom.scale) > 0.001 || (r.browserZoom ?? 1) !== browserZoom ||
        (!exact && (Math.abs(z.x - zoom.x) > 0.5 || Math.abs(z.y - zoom.y) > 0.5));
    })
  )
    return black('Zoom changed');
  if (!(width > 0 && height > 0 && image.width > 0 && image.height > 0)) return black('Empty picture');
  if (shot) {
    if (![shot.scroll.x, shot.scroll.y, shot.view.width, shot.view.height, shot.scale].every(Number.isFinite))
      return black('Invalid geometry');
    // The page reports whole page pixels, which are `browserZoom` points each.
    const rounding = 1 + browserZoom;
    if (Math.abs(shot.view.width - width * browserZoom) > rounding || Math.abs(shot.view.height - height * browserZoom) > rounding)
      return black('Window resized');
    if (Math.abs(shot.scale / zoom.scale - 1) > 0.001) return black('Zoom changed');
  }

  // Where the page is inside the picture, in picture pixels.
  const fit = Math.min(image.width / width, image.height / height);
  const barX = (image.width - width * fit) / 2;
  const barY = (image.height - height * fit) / 2;
  if (!input.letterbox && Math.abs(image.width / image.height / (width / height) - 1) > ASPECT_TOLERANCE)
    return black('Picture does not match the page');
  const cutX = input.letterbox && barX > BAR_ROUNDING ? Math.round(barX) + BAR_ROUNDING : 0;
  const cutY = input.letterbox && barY > BAR_ROUNDING ? Math.round(barY) + BAR_ROUNDING : 0;
  const crop = { x: cutX, y: cutY, width: image.width - 2 * cutX, height: image.height - 2 * cutY };
  if (!(crop.width > 0 && crop.height > 0)) return black('Empty picture');

  // Each private area, with its place in every report that has it.
  const known = areasIn(reports);
  // What scrolls in a box can be behind by `lag` at most: the reports from then on say where it was.
  const oldest = exact?.lag === undefined ? -1 : input.reports.findLastIndex((r) => r.at! <= exact.at - exact.lag!);
  const recent = oldest < 0 ? [] : input.reports.slice(oldest);
  const inBoxes = recent.every((r) => r.scroll && sameView(r, last)) ? areasIn(recent) : undefined;
  // The part of the page the picture shows, in page pixels. Everything below is measured from its corner.
  const view = { x: { from: 0, to: width / zoom.scale }, y: { from: 0, to: height / zoom.scale } };
  const shares = lengthOf(view.x) * lengthOf(view.y);
  const scrolled = (during: RegionReport[], axis: 'x' | 'y'): Edges => {
    const all = during.map((r) => r.scroll![axis]);
    return { from: Math.min(...all), to: Math.max(...all) };
  };
  /** Where the picture can show something that these reports had here, along one axis. `boxes`: what it scrolls in. */
  const places = (from: RegionReport[], areas: Area[], axis: 'x' | 'y', pinned: boolean, boxes?: Area[]): Span[] => {
    const size = axis === 'x' ? 'width' : 'height';
    const edges = (area: Area, i: number) => {
      const start = area[axis] - (from[i]!.zoom ?? NO_ZOOM)[axis];
      return { from: start, to: start + area[size] };
    };
    const seen = areas.map(edges);
    return exact
      ? placesIn(seen, from.map((r) => r.scroll![axis]), exact.scroll[axis] / browserZoom, scrolled(reports, axis), pinned, boxes?.map(edges))
      : [pathOf(seen)];
  };
  const maxX = MAX_SHIFT * lengthOf(view.x), maxY = MAX_SHIFT * lengthOf(view.y);
  const covered: { x: Edges; y: Edges }[] = [];
  for (const [key, everywhere] of known) {
    const boxed = inBoxes?.get(key);
    const timely = boxed?.every((a): a is PrivateArea => !!a?.clip) && everywhere.every((a) => a?.clip);
    const all = timely ? boxed : everywhere;
    if (all.some((a) => a && (!finite(a) || (a.clip && !finite(a.clip))))) return black('Invalid geometry');
    const wheel = timely && exact ? wheelPath(recent, boxed, exact) : undefined;
    const during = wheel ? recent.slice(wheel.start) : timely ? recent : reports;
    const selected = wheel ? all.slice(wheel.start) : all;
    const seen = selected.filter((a) => a !== undefined);
    const from = during.filter((_, n) => selected[n]);
    if (seen.length < during.length) {
      // Unless it was added just then, it may have been anywhere before a report first had it.
      if (!exact || all.some((a, n) => a && n > 0 && !all[n - 1] && !a.added)) return black('Private regions changed');
      // Added after the picture was taken.
      if (seen.length === 1 && all.at(-1)) continue;
    }
    if (seen.every((a) => !(a.width > 0 && a.height > 0))) continue;
    /** The last reports that have it before it left the page. Its very last place is not known. */
    const left = all.flatMap((a, n) => (a && n + 1 < all.length && !all[n + 1] ? [n] : []));
    const lost = left.some((n) => !(reports[n + 1]!.at! - reports[n]!.at! <= MAX_UNSEEN_MS));
    // A page that scrolls takes everything with it, or leaves it in place.
    const scrolling = left.length > 0 && (['x', 'y'] as const).some((axis) => lengthOf(scrolled(from, axis)) >= CLEAR_SCROLL);
    const pinned = seen.some((a) => a.pinned);
    // Everywhere the box it scrolls in can be. Outside of it, nothing has to be covered.
    const clips = seen.flatMap((a) => (a.clip ? [a.clip] : []));
    const boxes = clips.length === seen.length ? clips : undefined;
    const clip = boxes
      ? { x: padded(outermost(places(from, boxes, 'x', pinned))), y: padded(outermost(places(from, boxes, 'y', pinned))) }
      : undefined;
    const slip = seen.map((a) => a.slip ?? NO_SLIP).reduce(furthest);
    const pulled = { x: { before: slip.left, after: slip.right }, y: { before: slip.up, after: slip.down } };
    const inside = ({ from, to }: Edges, axis: 'x' | 'y', margin = 0) => {
      const edges = { from: from - pulled[axis].before, to: to + pulled[axis].after };
      return clip ? overlap(edges, padded(clip[axis], margin)) : edges;
    };
    const margin = left.length ? VIEW_MARGIN : 0;
    /** How much further than reported it may be: with steady reports, not further than from one to the next. */
    const most = (span: Span) => (timely ? span.step : Number.POSITIVE_INFINITY);
    for (const x of places(from, seen, 'x', pinned, boxes)) for (const y of places(from, seen, 'y', pinned, boxes)) {
      // Both endpoints can be offscreen while their path crosses the picture. A
      // longer jump is a page rearranging itself, not a scroll running ahead.
      const near = lengthOf(overlap(inside(padded(ahead(x, Math.min(maxX, most(x)))), 'x', margin), padded(view.x, VIEW_MARGIN))) > 0 &&
        lengthOf(overlap(inside(padded(ahead(y, Math.min(maxY, most(y)))), 'y', margin), padded(view.y, VIEW_MARGIN))) > 0;
      if (!near) continue;
      const rested = Math.max(x.own, y.own) <= SCROLL_ROUNDING;
      // When nothing scrolled, the box it is in may have begun to just then.
      if (lost || (!(rested && scrolling) && left.some((n) => inSight(all[n]!, rested ? VIEW_MARGIN : 0)))) return black('Private regions changed');
      // A live picture covers every size it had. Without one, nothing says what the picture shows.
      if (!exact && !seen.every((a) => sameSize(a, seen[0]!))) return black('Private region resized');
      const mask = { x: inside(padded(ahead(x, most(x))), 'x'), y: inside(padded(ahead(y, wheel?.step ?? most(y))), 'y') };
      if (moved(x) > maxX || moved(y) > maxY) {
        const hidden = lengthOf(overlap(mask.x, view.x)) * lengthOf(overlap(mask.y, view.y));
        if (!exact || !(clip || pinned) || hidden > MAX_HIDDEN * shares) return black('Private region moved');
      }
      covered.push(mask);
    }
  }
  const sx = (image.width - 2 * barX) / lengthOf(view.x);
  const sy = (image.height - 2 * barY) / lengthOf(view.y);
  const rects = covered.map((a) => {
    const left = Math.max(0, Math.floor(barX + a.x.from * sx - crop.x));
    const top = Math.max(0, Math.floor(barY + a.y.from * sy - crop.y));
    const right = Math.min(crop.width, Math.ceil(barX + a.x.to * sx - crop.x));
    const bottom = Math.min(crop.height, Math.ceil(barY + a.y.to * sy - crop.y));
    return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  });
  return { kind: 'mask', crop, rects: rects.filter((r) => r.width && r.height) };
}
