// Tab video frames of a recording that has no live pictures (another debugger
// holds the tab) but a tab stream, which Chrome grants after a user click on
// that tab. Frames are read one by one with the time each was captured, so a
// frame can be matched to where the private regions were at that moment. Every
// frame is masked before it leaves this document.
import { sendMessage } from '@/lib/messaging';
import { PICTURE_LAG_MS, planFrame, RegionHistory, type MaskPlan } from '@/lib/privacy/mask-plan';
import { captureSize, SizeFollower, TARGET_FPS } from '@/lib/replay/quality';

/** A frame older than this no longer shows the tab as it is. */
const STALE_MS = 1500;
/** Chrome sends a still page at least this often, so a fresh frame is always near. */
const MIN_FRAME_RATE = 5;

type Entry = {
  stream: MediaStream;
  reader: ReadableStreamDefaultReader<VideoFrame>;
  /** Newest frame and when it was captured (epoch milliseconds). */
  latest?: { frame: VideoFrame; capturedAt: number };
  /** Shortest time seen between a frame's own timestamp and its arrival here. */
  fastest: number;
  history: RegionHistory;
  /** Called when the next frame arrives or the stream ends. */
  waiting: (() => void)[];
  /** Follows the page's screen size, so Chrome sends the page without bars. */
  follow?: SizeFollower;
  /** Size Chrome is sending. */
  asked?: { width: number; height: number };
  /** A size Chrome refused, not asked for again. */
  refused?: { width: number; height: number };
  resizing?: boolean;
};
const streams = new Map<number, Entry>();

function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

function remove(tabId: number, entry: Entry): void {
  if (streams.get(tabId) !== entry) return;
  streams.delete(tabId);
  void entry.reader.cancel().catch(() => {});
  stopTracks(entry.stream);
  entry.latest?.frame.close();
  entry.latest = undefined;
  for (const wake of entry.waiting.splice(0)) wake();
}

/** Keeps the newest frame. Chrome stops sending frames when too many are held, so older ones are closed. */
async function pump(tabId: number, entry: Entry): Promise<void> {
  try {
    for (;;) {
      const { value: frame, done } = await entry.reader.read();
      if (done) break;
      if (streams.get(tabId) !== entry) {
        frame.close();
        return;
      }
      // A frame's timestamp runs on Chrome's own clock. The quickest arrival
      // seen tells how the two clocks relate; a frame that took longer is older.
      const delay = performance.now() - frame.timestamp / 1000;
      entry.fastest = Math.min(entry.fastest, delay);
      entry.latest?.frame.close();
      entry.latest = { frame, capturedAt: Date.now() - (delay - entry.fastest) };
      for (const wake of entry.waiting.splice(0)) wake();
    }
  } catch {
    /* the track ended */
  }
  remove(tabId, entry);
}

/**
 * Asks Chrome for tab video at the page's new size once the page keeps it, so
 * the picture is not shrunk into the old box with bars around it.
 */
function followPage(entry: Entry, page: { width: number; height: number } | undefined): void {
  const track = entry.stream.getVideoTracks()[0];
  if (!page || !track || entry.resizing) return;
  if (!entry.follow) {
    const { width, height } = track.getSettings();
    entry.asked = width && height ? { width, height } : undefined;
    entry.follow = new SizeFollower(entry.asked);
  }
  const size = entry.follow.next(page, Date.now());
  const same = (a?: { width: number; height: number }) => a?.width === size.width && a.height === size.height;
  if (!entry.asked || same(entry.asked) || same(entry.refused)) return;
  entry.resizing = true;
  const exact = (n: number) => ({ min: n, max: n });
  track
    .applyConstraints({ width: exact(size.width), height: exact(size.height), frameRate: exact(TARGET_FPS) })
    .then(() => (entry.asked = size))
    // Chrome keeps the old size: the picture is still masked, only smaller.
    .catch(() => (entry.refused = size))
    .finally(() => (entry.resizing = false));
}

/** Starts frames from a video track that already belongs to the tab. */
export async function adoptTabVideo(tabId: number, stream: MediaStream): Promise<void> {
  closeTabStream(tabId);
  let reader: Entry['reader'];
  try {
    const [track] = stream.getVideoTracks();
    if (!track) throw new Error('Tab stream has no video.');
    // The DOM typings describe a different (worker) form of this constructor.
    reader = new (MediaStreamTrackProcessor as unknown as new (init: { track: MediaStreamTrack }) => {
      readable: ReadableStream<VideoFrame>;
    })({ track }).readable.getReader();
  } catch (error) {
    stopTracks(stream);
    throw error;
  }
  const entry: Entry = {
    stream,
    reader,
    fastest: Number.POSITIVE_INFINITY,
    history: new RegionHistory(),
    waiting: [],
  };
  streams.set(tabId, entry);
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 3000);
    // Either the first picture or a close wakes the opener.
    entry.waiting.push(() => {
      clearTimeout(timer);
      resolve();
    });
    void pump(tabId, entry);
  });
  if (!entry.latest) {
    remove(tabId, entry);
    throw new Error('Tab stream sent no picture.');
  }
}

export function closeTabStream(tabId: number): void {
  const entry = streams.get(tabId);
  if (entry) remove(tabId, entry);
}

/** Whether the tab stream has a picture. One that is still opening has none. */
export function hasTabStream(tabId: number): boolean {
  return !!streams.get(tabId)?.latest;
}

export type TabPicture =
  | { frame: VideoFrame; plan: Extract<MaskPlan, { kind: 'mask' }>; capturedAt: number }
  | { reason: string; capturedAt?: number };

/**
 * The newest stream frame with the plan that masks it, or nothing when no
 * stream is live. `after`: wait for a frame captured later than this one.
 * The caller closes the frame.
 */
export async function tabStreamPicture(tabId: number, after?: number): Promise<TabPicture | undefined> {
  const entry = streams.get(tabId);
  if (!entry?.latest) return undefined;
  if (entry.latest.capturedAt === after)
    await new Promise<void>((resolve) => {
      entry.waiting.push(resolve);
      setTimeout(resolve, STALE_MS);
    });
  for (let attempt = 0; ; attempt++) {
    const shot = entry.latest;
    if (!shot || streams.get(tabId) !== entry) return { reason: 'Recorded tab not visible' };
    const { capturedAt } = shot;
    if (Date.now() - capturedAt > STALE_MS) return { reason: 'No fresh picture of the tab', capturedAt };
    // Our own copy: the reader closes its frame when the next one arrives.
    const frame = shot.frame.clone();
    let kept = false;
    try {
      const res = await sendMessage({ kind: 'privacy/regions', tabId }).catch(() => undefined);
      if (!res?.report) {
        entry.history.clear();
        return { reason: 'Page did not report private regions', capturedAt };
      }
      // The report is measured after the frame was taken; older reports come from earlier frames.
      entry.history.add(res.report, res.report.at ?? Date.now());
      followPage(entry, captureSize(res.report.viewport, res.report.pixelRatio));
      const reports = entry.history.since(shot.capturedAt);
      if (!reports) {
        // No report from before this frame yet (the stream just started): a
        // frame captured after the report above can be judged.
        if (attempt) return { reason: 'Waiting for page positions', capturedAt };
        await new Promise((resolve) => setTimeout(resolve, PICTURE_LAG_MS + 1000 / MIN_FRAME_RATE));
        continue;
      }
      const plan = planFrame({
        reports,
        image: { width: frame.displayWidth, height: frame.displayHeight },
        expectedDocumentKey: res.expectedDocumentKey,
        letterbox: true,
      });
      if (plan.kind === 'black') return { reason: plan.reason, capturedAt };
      kept = true;
      return { frame, plan, capturedAt };
    } catch {
      return { reason: 'Capture error', capturedAt };
    } finally {
      if (!kept) frame.close();
    }
  }
}
