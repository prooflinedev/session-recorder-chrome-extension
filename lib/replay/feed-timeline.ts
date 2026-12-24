// Turns the live pictures of a tab into a steady, masked video. A picture is
// shown only after the page has reported its private regions from both before
// and after it; the masks cover every place they had in between. A page that
// stands still sends no pictures, so its last one is repeated.
import { PICTURE_LAG_MS, planFrame, RegionHistory, type FeedShot, type MaskPlan, type RegionReport } from '@/lib/privacy/mask-plan';
import { TARGET_FPS } from './quality';

const FRAME_MS = 1000 / TARGET_FPS;
/** A frame of the page that began this long after a picture knows everything the picture shows. */
const SETTLE_MS = 20;
/**
 * A box that scrolls inside the page is at most this far behind in a picture.
 * Measured in Chrome 159, with some room. Pictures that come steadily are rarely
 * more than 50 ms behind. On a busy computer they come with pauses, and can be
 * behind by 1.5 times as long. A slow page adds the time it takes from one change
 * to the next.
 */
const LAG_MS = { steady: 80, most: 250 } as const;
/** Pauses between pictures, and between changes of the page, up to this long are usual. */
const USUAL_PAUSE_MS = { picture: 40, page: 20 } as const;
/** A pause says something about the pictures that come this long after it. */
const PAUSE_MEMORY_MS = 300;
/** A picture has arrived this long after it was taken. */
const ARRIVAL_MS = 40;
/** Pictures closer together than this are more than a video needs. */
const CLOSE_MS = 18;
/**
 * On a page with many elements, a search for private fields takes long. Pictures
 * then wait up to this much longer, so that one search serves several of them.
 */
const MAX_BATCH_MS = 120;
/** Time until a page that is not busy draws its next frame, in which it answers. */
const NEXT_FRAME_MS = 20;
/** Time it takes to get a picture ready once the page has answered. */
const DECODE_MS = 15;
/** Pause between two questions to the page: while it draws, stands still, or is hidden. */
const ASK_MS = { moving: 12, still: 100, hidden: 250 } as const;
/** Pause between two requests for a fresh picture. */
const REFRESH_MS = 250;
/** The first picture after a start waits this long for the next one, which shows whether it is in the right place. */
const COMPARE_MS = 150;
/** Most pictures kept while they wait for the page. Beyond it, every second older one goes. */
const MAX_WAITING = 40;
/** Scroll positions this close (page pixels) are the same. */
const SCROLL_ROUNDING = 2;
/** A page that is loading or rearranging itself is given this long. */
const PATIENCE_MS = 1000;
const WAITING = 'Waiting for page positions';
const NO_REPORT = 'Page did not report private regions';
const NOT_VISIBLE = 'Recorded tab not visible';

export type FeedPicture = { data: string; shot: FeedShot };
type WaitingPicture = FeedPicture & { pause: number; scrollLag: number };
/** What the page, and Chrome, say about the tab now. */
export type Regions = {
  report?: RegionReport;
  /**
   * How it looked, since the time that was asked for, at moments the page noted by itself: when Chrome had
   * just scrolled it, and its scripts had not moved anything along yet, and when a script had just added or
   * removed a private field, before Chrome could draw that.
   */
  notes?: RegionReport[];
  /** The page answered, but cannot tell where its private areas are. Without an answer it is only loading or busy. */
  refused?: boolean;
  /** How long the page needed to find that out (milliseconds). */
  took?: number;
  /** Set when manual masks exist: they only apply to this page. */
  expectedDocumentKey?: string;
  /** A hidden page: it is still the open tab of its window, so another window covers it. */
  covered?: boolean;
  /** False when Chrome no longer sends pictures of this tab. */
  live?: boolean;
};
export type FeedStep<Image> =
  /** Show this picture, covered as planned. The receiver closes it. */
  | { kind: 'picture'; at: number; image: Image; plan: Extract<MaskPlan, { kind: 'mask' }> }
  /** Nothing changed: show the last picture again. */
  | { kind: 'same'; at: number }
  | { kind: 'hidden'; at: number; reason: string }
  | { kind: 'ended' };

export class FeedTimeline<Image extends { width: number; height: number; close(): void }> {
  /** With the longest pause between two pictures shortly before each. */
  private queue: WaitingPicture[] = [];
  private readonly history = new RegionHistory();
  private expectedDocumentKey?: string;
  /** The last picture looked at, and what became of it. */
  private current?: { shot: FeedShot; size: { width: number; height: number }; plan: MaskPlan };
  /** When the last picture was taken, and the recent pauses between two of them. */
  private takenAt = Number.NEGATIVE_INFINITY;
  private pauses: { at: number; ms: number }[] = [];
  private lastAt = Date.now();
  private visible = true;
  private covered = true;
  private over = false;
  private asking = false;
  private askedAt = Number.NEGATIVE_INFINITY;
  /** The latest frame of the page that was measured, the latest that was searched for private fields too, and how long that took. */
  private measuredAt = Number.NEGATIVE_INFINITY;
  private searchedAt = Number.NEGATIVE_INFINITY;
  private searchMs = 0;
  /** When the page last failed to answer, and since when it has not answered. */
  private failedAt = Number.NEGATIVE_INFINITY;
  private silentSince?: number;
  private refused = false;
  private refreshedAt = Date.now();
  /** The latest picture could not be used, so the page may look different by now. */
  private missed = false;
  private wake?: () => void;

  constructor(
    private readonly deps: {
      /** `quick`: only measures what is known. A picture is shown once a full answer came from after it. */
      regions: (hidden: boolean, since: number, quick: boolean) => Promise<Regions | undefined>;
      /** Asks Chrome for a picture of the page as it is now. */
      refresh: () => void;
      decode: (data: string) => Promise<Image>;
    },
  ) {}

  /** Pictures that wait for the page. */
  get waiting(): number {
    return this.queue.length;
  }

  add(picture: FeedPicture): void {
    if (this.over) return;
    this.visible = true;
    const { at } = picture.shot;
    this.pauses = [...this.pauses.filter((pause) => pause.at > at - PAUSE_MEMORY_MS), { at, ms: at - this.takenAt }];
    this.takenAt = at;
    const pause = Math.max(...this.pauses.map((p) => p.ms));
    // Keep the earliest time each pause can reach back to. As pictures
    // resume, that boundary stays put until the normal lookback catches up.
    const scrollLag = Math.max(LAG_MS.steady, ...this.pauses.map((p) => 1.5 * p.ms - (at - p.at)));
    this.queue.push({ ...picture, pause, scrollLag });
    if (this.queue.length > MAX_WAITING) this.queue = this.queue.filter((_, i) => i % 2 || i > MAX_WAITING / 2);
    this.wake?.();
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.covered = true;
    this.askedAt = Number.NEGATIVE_INFINITY;
    this.wake?.();
  }

  end(): void {
    this.over = true;
    this.queue = [];
    this.wake?.();
  }

  /**
   * The next moment of the video, in order of time. `liveDelay`: the video is
   * made while it plays, this many milliseconds behind the page: pictures whose
   * successor is due as well are left out.
   */
  async next(liveDelay?: number): Promise<FeedStep<Image>> {
    for (;;) {
      if (this.over) return { kind: 'ended' };
      const now = Date.now();
      const batch = this.batch(liveDelay);
      this.ask(now, batch);
      this.leaveOut(now, liveDelay);
      const picture = this.queue[0];
      if (picture) {
        const settled = picture.shot.at + SETTLE_MS;
        // The next one tells whether it is needed, and whether the first one after a start is in the right place.
        const compare = picture.shot.first ? COMPARE_MS : picture.shot.at - this.lastAt < CLOSE_MS ? ARRIVAL_MS : 0;
        if (this.searchedAt >= settled && (this.queue.length > 1 || now >= picture.shot.at + compare)) {
          this.queue.shift();
          this.missed = this.misplaced(picture.shot);
          if (this.missed) continue;
          return this.judge(picture);
        }
        if (this.failedAt >= settled) {
          this.queue.shift();
          return this.hide(picture, this.silence(now));
        }
      }
      // After the computer slept, there is nothing to make up for.
      const at = Math.max(this.lastAt + FRAME_MS, Math.min(now, picture?.shot.at ?? now) - PATIENCE_MS);
      // A later picture, or enough time, shows that none was taken around this moment.
      const quiet = picture ? picture.shot.at > at + FRAME_MS / 2 : now >= at + FRAME_MS / 2 + ARRIVAL_MS;
      if (quiet && (this.current || !this.visible || now >= this.lastAt + PATIENCE_MS)) return this.repeat(at, now);
      await this.change(Math.min(this.asking ? Number.POSITIVE_INFINITY : this.askAt(batch), at + FRAME_MS / 2 + ARRIVAL_MS) - now);
    }
  }

  /** Leaves out pictures a video does not need: too close to the last one, or too late. */
  private leaveOut(now: number, liveDelay?: number): void {
    for (;;) {
      const [first, second] = this.queue;
      if (!first || !second) return;
      const close = first.shot.at - this.lastAt < CLOSE_MS && second.shot.at - this.lastAt < 2 * FRAME_MS;
      const late = liveDelay !== undefined && second.shot.at + liveDelay < now && second.shot.at + SETTLE_MS <= this.searchedAt;
      if (!close && !late) return;
      this.queue.shift();
    }
  }

  /**
   * Whether a picture may show another part of the page than it says. The first one after a start can be
   * a step further: then its masks would be in the wrong place. While the page stands still, it is right.
   */
  private misplaced(shot: FeedShot): boolean {
    if (!shot.first) return false;
    const next = this.queue[0];
    if (next && !samePlace(next.shot.scroll, shot.scroll)) return true;
    const reports = (this.history.since(shot.at, shot.at + SETTLE_MS) ?? []).filter((report) => report.scroll);
    // The page and Chrome can count differently: that alone says nothing.
    return reports.some((report) => !samePlace(report.scroll!, reports[0]!.scroll!)) &&
      reports.some(({ frame, scroll, browserZoom = 1 }) => frame! >= shot.at && !samePlace(scroll!, { x: shot.scroll.x / browserZoom, y: shot.scroll.y / browserZoom }));
  }

  private async judge({ data, shot, pause, scrollLag }: WaitingPicture): Promise<FeedStep<Image>> {
    // What was found just now may be in this picture, and in no report from around it.
    if ((this.history.last?.found ?? 0) >= shot.at) return this.hide({ data, shot }, 'Private regions changed');
    this.lastAt = Math.max(this.lastAt, shot.at);
    const slow = this.history.slowest(shot.at - PAUSE_MEMORY_MS, shot.at + SETTLE_MS);
    const lag = Math.min(LAG_MS.most, LAG_MS.steady + 1.5 * Math.max(0, pause - USUAL_PAUSE_MS.picture) + Math.max(0, slow - USUAL_PAUSE_MS.page));
    // Native scrolling and frame delivery can pause together. For a verified
    // scroll take the longer interval. Script-driven movement still needs both.
    const wheelLag = pause <= PICTURE_LAG_MS && slow <= PICTURE_LAG_MS ? Math.max(scrollLag, slow) : undefined;
    const reports = this.history.since(shot.at, shot.at + SETTLE_MS, lag);
    let image: Image;
    try {
      image = await this.deps.decode(data);
    } catch {
      return this.hide({ data, shot }, 'Capture error');
    }
    const size = { width: image.width, height: image.height };
    const plan = reports
      ? planFrame({ reports, image: size, expectedDocumentKey: this.expectedDocumentKey, shot: { ...shot, lag, scrollLag: wheelLag } })
      : ({ kind: 'black', reason: WAITING } as const);
    this.current = { shot, size, plan };
    if (plan.kind === 'mask') return { kind: 'picture', at: shot.at, image, plan };
    image.close();
    return { kind: 'hidden', at: shot.at, reason: reasonOf(plan.reason) };
  }

  private hide({ shot }: FeedPicture, reason: string): FeedStep<Image> {
    this.lastAt = Math.max(this.lastAt, shot.at);
    this.current = { shot, size: shot.view, plan: { kind: 'black', reason } };
    return { kind: 'hidden', at: shot.at, reason };
  }

  /** No new picture: the page still looks as it did. */
  private repeat(at: number, now: number): FeedStep<Image> {
    // Not one picture yet: there is no earlier moment to continue from.
    if (!this.current && this.visible) at = now;
    this.lastAt = at;
    // A picture that was covered up does not come back; a new one has to show the page.
    if (!this.visible && !this.covered && this.current) this.current.plan = { kind: 'black', reason: NOT_VISIBLE };
    const plan = this.current?.plan ?? { kind: 'black', reason: this.visible ? WAITING : NOT_VISIBLE };
    if (plan.kind === 'mask') return { kind: 'same', at };
    const reason = reasonOf(plan.reason);
    return { kind: 'hidden', at, reason: reason === WAITING ? this.silence(now) : reason };
  }

  /** Why a picture is hidden while the page does not answer. A page that is loading gets a moment. */
  private silence(now: number): string {
    return this.refused || now - (this.silentSince ?? now) >= PATIENCE_MS ? NO_REPORT : WAITING;
  }

  /** How long a picture waits for others that can use the same search. */
  private batch(liveDelay?: number): number {
    const most = liveDelay === undefined ? MAX_BATCH_MS : liveDelay - SETTLE_MS - NEXT_FRAME_MS - this.searchMs - DECODE_MS;
    return Math.max(0, Math.min(4 * this.searchMs, most));
  }

  /** When the pictures that wait need a search of the page. */
  private searchAt(batch: number): number {
    const oldest = this.queue[0];
    return oldest ? oldest.shot.at + SETTLE_MS + batch : Number.POSITIVE_INFINITY;
  }

  private askAt(batch: number): number {
    // One that is known already only waits for the next picture.
    if (!this.queue[0] || this.searchedAt >= this.queue[0].shot.at + SETTLE_MS) return this.askedAt + (this.visible ? ASK_MS.still : ASK_MS.hidden);
    // Where things are is asked about after every picture.
    const next = this.queue.find(({ shot }) => shot.at + SETTLE_MS > this.measuredAt);
    return Math.max(Math.min(this.searchAt(batch), next ? next.shot.at + SETTLE_MS : Number.POSITIVE_INFINITY), this.askedAt + ASK_MS.moving);
  }

  /** Asks the page for its private regions when it is time to, one question at a time. */
  private ask(now: number, batch: number): void {
    if (this.asking || now < this.askAt(batch)) return;
    const quick = now < this.searchAt(batch);
    this.asking = true;
    this.askedAt = now;
    const hidden = !this.visible;
    // What it said before it failed to answer proves nothing.
    const since = Math.max(0, this.history.newest, this.failedAt);
    void this.deps.regions(hidden, since, quick).catch(() => undefined).then((answer) => {
      this.asking = false;
      if (answer?.live === false) return this.end();
      if (hidden && !this.visible && answer?.covered !== undefined) this.covered = answer.covered;
      const time = Date.now();
      if (answer?.report) {
        const { frame = Number.NEGATIVE_INFINITY } = answer.report;
        this.expectedDocumentKey = answer.expectedDocumentKey;
        for (const report of answer.notes ?? []) this.history.add(report, report.at ?? time);
        this.history.add(answer.report, answer.report.at ?? time);
        this.measuredAt = Math.max(this.measuredAt, frame);
        if (!quick) {
          this.searchedAt = Math.max(this.searchedAt, frame);
          this.searchMs = answer.took ?? 0;
        }
        this.silentSince = undefined;
        this.refused = false;
        this.freshen(time);
      } else {
        this.history.clear();
        this.failedAt = time;
        this.silentSince ??= time;
        this.refused = !!answer?.refused;
        // Private areas may be added meanwhile: the last picture does not come back.
        if (this.refused && this.current) this.current.plan = { kind: 'black', reason: NO_REPORT };
      }
      this.wake?.();
    });
  }

  /**
   * Asks for a new picture when the page stands still but its last one is not
   * shown as well as it could be: left out, hidden, or with masks that also
   * cover where something was a moment before.
   */
  private freshen(now: number): void {
    const { current, history } = this;
    if (!history.last || this.queue.length || !this.visible || now - this.refreshedAt < REFRESH_MS) return;
    // The next picture comes after a pause: a box that scrolled can still be behind in it.
    const boxes = current?.plan.kind === 'mask' && history.last.areas.some((area) => area.clip);
    if (history.newest - history.stillSince <= (boxes ? LAG_MS.most : PICTURE_LAG_MS)) return;
    if (current && !this.missed) {
      const best = planFrame({ reports: [history.last], image: current.size, expectedDocumentKey: this.expectedDocumentKey, shot: current.shot });
      if (JSON.stringify(best) === JSON.stringify(current.plan)) return;
    }
    this.refreshedAt = now;
    this.deps.refresh();
  }

  /** Waits for a picture, an answer, or this many milliseconds. */
  private change(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, Math.max(1, Math.ceil(ms)));
      this.wake = done;
    });
  }
}

const samePlace = (a: { x: number; y: number }, b: { x: number; y: number }) =>
  Math.abs(a.x - b.x) <= SCROLL_ROUNDING && Math.abs(a.y - b.y) <= SCROLL_ROUNDING;

/** A new page is only a moment away from being known. */
const reasonOf = (reason: string) => (reason === 'Page changed' ? WAITING : reason);
