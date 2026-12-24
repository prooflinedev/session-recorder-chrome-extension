// Live pictures of a tab from Chrome's debugger. Replay and recordings already
// have it attached, so real video needs no extra permission and no click on the
// toolbar icon. Chrome sends a picture each time the page draws, with the exact
// scroll position it shows. The pictures are not masked yet: they only go to
// the extension's own recorder page, which covers private areas in each one.
import type { FeedShot } from '@/lib/privacy/mask-plan';
import { MAX_VIDEO_HEIGHT, MAX_VIDEO_WIDTH, TARGET_FPS } from '@/lib/replay/quality';

export type FeedMessage =
  | { kind: 'picture'; tabId: number; /** JPEG, base64. */ data: string; shot: FeedShot }
  /** The tab was hidden, or shown again. A hidden tab sends no pictures. */
  | { kind: 'visible'; tabId: number; visible: boolean }
  /** No more pictures of this tab. */
  | { kind: 'ended'; tabId: number };

/** The channel between the service worker and the recorder page. */
export const FEED_CHANNEL = 'live-feed';

const JPEG_QUALITY = 90;
/** Pictures looked at to tell how fast the page draws. */
const SAMPLE = 7;
/** Taking every n-th picture, the last change can be one that was left out. After this pause a fresh one is taken. */
const QUIET_MS = 100;
/** A still page gets a fresh picture this often, in case Chrome stopped sending (it can after a resize). */
const IDLE_MS = 2000;

/**
 * Which pictures to take: every one, or every second, third and so on. A page
 * that draws faster than video needs would only cost time. `rate`: pictures per
 * second received while taking every `every`-th.
 */
export function pickEvery(every: number, rate: number): number {
  if (rate <= 56 && (every === 1 || rate >= 24)) return every;
  return Math.max(1, Math.floor((every * rate) / 28));
}

type Tab = {
  every: number;
  /** When the latest pictures of a continuous movement were taken. */
  times: number[];
  /** Wait for sustained movement before dropping pictures again after a stall. */
  pausedAt?: number;
  hidden: boolean;
  /** When Chrome was last asked for pictures, until the first one taken after that is there. */
  startedAt?: number;
  timer?: ReturnType<typeof setTimeout>;
  open: boolean;
  /** Only true once Chrome has accepted the first request for live pictures. */
  ready?: boolean;
};

export class LiveFeed {
  private readonly tabs = new Map<number, Tab>();
  /** Commands of a tab run one after another, also when it is closed and opened again. */
  private readonly queues = new Map<number, Promise<unknown>>();

  constructor(
    private readonly deps: {
      send: (tabId: number, method: string, params?: object) => Promise<unknown>;
      deliver: (message: FeedMessage) => void;
    },
  ) {}

  isOpen(tabId: number): boolean {
    return this.tabs.has(tabId);
  }

  isReady(tabId: number): boolean {
    return this.tabs.get(tabId)?.ready === true;
  }

  openTabs(): number[] {
    return [...this.tabs.keys()];
  }

  /** Starts pictures of a tab whose debugger is attached. Rejects when Chrome refuses. */
  async open(tabId: number): Promise<void> {
    if (this.tabs.has(tabId)) return;
    const tab: Tab = { every: 1, times: [], hidden: false, open: true };
    this.tabs.set(tabId, tab);
    try {
      await this.inOrder(tabId, async () => {
        if (tab.open) await this.start(tabId, tab, 1);
      });
      tab.ready = true;
    } catch (error) {
      if (tab.open) this.end(tabId);
      throw error;
    }
  }

  async close(tabId: number): Promise<void> {
    if (!this.end(tabId)) return;
    await this.inOrder(tabId, () => this.deps.send(tabId, 'Page.stopScreencast')).catch(() => {});
  }

  /** The debugger is gone, and the pictures with it. */
  lost(tabId: number): void {
    this.end(tabId);
    this.queues.delete(tabId);
  }

  /** Takes a picture of the page as it is now, also when nothing changes on it. */
  async refresh(tabId: number): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (tab) await this.restart(tabId, tab, 1);
  }

  /** Handles the debugger's picture events. Returns false for every other event. */
  handle(tabId: number, method: string, params: Record<string, unknown>): boolean {
    if (method === 'Page.screencastVisibilityChanged') {
      const tab = this.tabs.get(tabId);
      const visible = params.visible === true;
      if (tab) {
        tab.hidden = !visible;
        this.deps.deliver({ kind: 'visible', tabId, visible });
      }
      return true;
    }
    if (method !== 'Page.screencastFrame') return false;
    const tab = this.tabs.get(tabId);
    if (!tab) return true;
    const { data, sessionId, metadata: m } = params as { data: string; sessionId: number; metadata: Record<string, number> };
    // Chrome leaves out changes while pictures wait for this.
    void this.deps.send(tabId, 'Page.screencastFrameAck', { sessionId }).catch(() => {});
    // Acknowledge even unusable frames. Without timing and geometry we cannot
    // match a picture to its private regions. Wait for the next valid picture.
    if (!m || !Number.isFinite(m.timestamp) || !Number.isFinite(m.scrollOffsetX) ||
        !Number.isFinite(m.scrollOffsetY) ||
        ![m.deviceWidth, m.deviceHeight, m.pageScaleFactor].every(n => n != null && Number.isFinite(n) && n > 0)) {
      return true;
    }
    const at = m.timestamp! * 1000;
    if (!Number.isFinite(at)) return true;
    tab.hidden = false;
    this.deps.deliver({
      kind: 'picture',
      tabId,
      data,
      shot: {
        at,
        scroll: { x: m.scrollOffsetX!, y: m.scrollOffsetY! },
        view: { width: m.deviceWidth!, height: m.deviceHeight! },
        scale: m.pageScaleFactor!,
        ...(tab.startedAt !== undefined && { first: true }),
      },
    });
    // Pictures from before the start can arrive after it.
    if (at >= (tab.startedAt ?? 0)) tab.startedAt = undefined;
    this.pace(tabId, tab, at);
    return true;
  }

  /** Keeps a moving page near 30 pictures per second, and always gets the last one. */
  private pace(tabId: number, tab: Tab, at: number): void {
    const gap = at - (tab.times.at(-1) ?? at);
    if (gap > QUIET_MS / 2) tab.pausedAt = at;
    if (gap > QUIET_MS) tab.times = [];
    tab.times.push(at);
    clearTimeout(tab.timer);
    tab.timer = setTimeout(
      () => {
        if (tab.hidden) return;
        tab.pausedAt = Date.now();
        void this.restart(tabId, tab, 1);
      },
      tab.every > 1 ? QUIET_MS : IDLE_MS,
    );
    if (tab.times.length < SAMPLE) return;
    const rate = ((tab.times.length - 1) * 1000) / Math.max(1, tab.times.at(-1)! - tab.times.shift()!);
    const every = pickEvery(tab.every, rate);
    // Short bursts between long tasks otherwise keep stopping and starting
    // the feed. A fast display can still reduce its rate immediately.
    if (every > tab.every && rate < 3 * TARGET_FPS && tab.pausedAt !== undefined && at - tab.pausedAt < 3 * QUIET_MS) return;
    if (every !== tab.every) void this.restart(tabId, tab, every);
  }

  private restart(tabId: number, tab: Tab, every: number): Promise<void> {
    tab.every = every;
    tab.times = [];
    return this.inOrder(tabId, async () => {
      if (tab.open) await this.start(tabId, tab, every);
    }).catch(() => {
      // The tab went away or Chrome refused: the recorder has to do without this feed.
      if (tab.open) this.end(tabId);
    });
  }

  private async start(tabId: number, tab: Tab, every: number): Promise<void> {
    // Chrome refuses to start pictures that are on. They can be from before it restarted the worker.
    await this.deps.send(tabId, 'Page.stopScreencast');
    if (!tab.open) return;
    tab.every = every;
    tab.startedAt = Date.now();
    await this.deps.send(tabId, 'Page.startScreencast', {
      format: 'jpeg',
      quality: JPEG_QUALITY,
      maxWidth: MAX_VIDEO_WIDTH,
      maxHeight: MAX_VIDEO_HEIGHT,
      everyNthFrame: every,
    });
  }

  private inOrder(tabId: number, work: () => Promise<unknown>): Promise<void> {
    const run = (this.queues.get(tabId) ?? Promise.resolve()).then(work);
    this.queues.set(tabId, run.catch(() => {}));
    return run.then(() => {});
  }

  /** Returns whether the tab was open. */
  private end(tabId: number): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab) return false;
    this.tabs.delete(tabId);
    tab.open = false;
    clearTimeout(tab.timer);
    this.deps.deliver({ kind: 'ended', tabId });
    return true;
  }
}
