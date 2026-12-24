// The live pictures of a tab in the recorder page. They arrive from the service
// worker unmasked; what leaves this module always comes with the plan that
// covers its private areas.
import { FEED_CHANNEL, type FeedMessage } from '@/lib/capture/live-feed';
import { sendMessage } from '@/lib/messaging';
import { FeedTimeline, type FeedStep } from '@/lib/replay/feed-timeline';

/** Pause before asking again for a feed that Chrome refused or ended. */
const RETRY_MS = 1000;

const timelines = new Map<number, FeedTimeline<ImageBitmap>>();
new BroadcastChannel(FEED_CHANNEL).onmessage = ({ data }: MessageEvent<FeedMessage>) => {
  const timeline = timelines.get(data.tabId);
  if (data.kind === 'picture') timeline?.add(data);
  else if (data.kind === 'visible') timeline?.setVisible(data.visible);
  else timeline?.end();
};

const decode = (data: string) =>
  createImageBitmap(new Blob([Uint8Array.from(atob(data), (char) => char.charCodeAt(0))], { type: 'image/jpeg' }));

/** Live pictures of one tab, asked for again when they end. */
export class TabFeed {
  private timeline?: FeedTimeline<ImageBitmap>;
  private askedAt = Number.NEGATIVE_INFINITY;
  private closed = false;

  constructor(readonly tabId: number) {}

  /** Whether Chrome sends live pictures of the tab. */
  async open(): Promise<boolean> {
    if (this.timeline) return true;
    if (this.closed || Date.now() - this.askedAt < RETRY_MS) return false;
    this.askedAt = Date.now();
    const { tabId } = this;
    const timeline = new FeedTimeline<ImageBitmap>({
      regions: (hidden, since, quick) => sendMessage({ kind: 'privacy/regions', tabId, hidden, since, quick }),
      refresh: () => void sendMessage({ kind: 'feed/refresh', tabId }).catch(() => {}),
      decode,
    });
    timelines.get(tabId)?.end();
    timelines.set(tabId, timeline);
    this.timeline = timeline;
    const answer = await sendMessage({ kind: 'feed/open', tabId }).catch(() => undefined);
    if (answer?.ok && !this.closed) return true;
    this.drop();
    return false;
  }

  /** The next moment of the video, or undefined when there are no live pictures: see `FeedTimeline.next`. */
  async next(liveDelay?: number): Promise<Exclude<FeedStep<ImageBitmap>, { kind: 'ended' }> | undefined> {
    while (await this.open()) {
      const step = await this.timeline!.next(liveDelay);
      if (step.kind !== 'ended') return step;
      this.drop();
    }
    return undefined;
  }

  close(): void {
    this.closed = true;
    if (!this.timeline) return;
    this.drop();
    void sendMessage({ kind: 'feed/close', tabId: this.tabId }).catch(() => {});
  }

  private drop(): void {
    const { timeline } = this;
    this.timeline = undefined;
    timeline?.end();
    if (timelines.get(this.tabId) === timeline) timelines.delete(this.tabId);
  }
}
