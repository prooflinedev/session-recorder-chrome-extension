// Instant Replay video. Each picture of the tab is masked first, then goes
// into Chrome's video encoder; only encoded frames of masked pictures are
// kept, for the last two minutes. Only Auto can fall back to screenshots.
import { sendMessage } from '@/lib/messaging';
import { paint } from '@/lib/privacy/compose';
import type { MaskPlan } from '@/lib/privacy/mask-plan';
import { BitrateControl } from '@/lib/replay/bitrate';
import { REPLAY_MAX_BYTES, SizeFollower, TARGET_FPS, VIDEO_BITRATE, type CapturePreference } from '@/lib/replay/quality';
import { REPLAY_WINDOW_MS } from '@/lib/replay/buffer';
import { FEED_UNAVAILABLE, HiddenFrames, holdsLastFrame } from '@/lib/replay/hidden-frames';
import { frameSize, webm } from '@/lib/replay/video';
import { EncodedBuffer } from '@/lib/replay/video-buffer';
import { TabFeed } from './feed-frames';

/** A saved clip starts on a keyframe, so one is made this often. */
const KEYFRAME_MS = 2000;
const MAX_BYTES = REPLAY_MAX_BYTES;
/** 10 Mbps, lowered toward 8 Mbps only when two minutes would not fit in memory. */
const MAX_BITRATE = VIDEO_BITRATE.default;
const MIN_BITRATE = VIDEO_BITRATE.min;
/** Most frames that wait for the encoder. Later pictures wait in the feed, so a short delay loses none. */
const MAX_QUEUE = 3;

type Size = { width: number; height: number };

/**
 * The picture being encoded. It takes the page's shape, and changes size when
 * the page keeps a new shape (side panel opened or closed, window resized).
 */
type Picture = { canvas: OffscreenCanvas; ctx: OffscreenCanvasRenderingContext2D; encoder: VideoEncoder };

type Recorder = {
  preference: CapturePreference;
  /** Live pictures of the recorded tab. */
  feed: TabFeed;
  /** What the canvas shows, unless it is opaque. */
  shown?: { image: ImageBitmap; plan: Extract<MaskPlan, { kind: 'mask' }> };
  /** The tab's size when replay started, used when no picture of it can be shown. */
  size: { width: number; height: number };
  picture?: Picture;
  /** Follows the shape of the page's pictures. */
  shape: SizeFollower;
  /** The next frame starts a new size, so it must be a keyframe. */
  forceKey: boolean;
  /** Size of the frames the encoder is producing now. */
  encoded?: Size;
  buffer: EncodedBuffer;
  control: BitrateControl;
  hidden: HiddenFrames;
  /** Time zero of the encoder's timestamps (epoch milliseconds). */
  origin: number;
  lastShown: number;
  lastAt: number;
  lastKey: number;
  /** Bytes the encoder produced since the last keyframe. */
  produced: number;
  stopped: boolean;
  url?: string;
};
let recorder: Recorder | undefined;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function config(size: { width: number; height: number }, bitrate: number): VideoEncoderConfig {
  return { codec: 'vp8', width: size.width, height: size.height, bitrate, framerate: TARGET_FPS, latencyMode: 'realtime' };
}

/**
 * The canvas and encoder. With `shape` (a picture of the page), they follow
 * the page's shape: made for the first picture, resized once the page keeps a
 * new shape. Without it, the current ones are used.
 */
function pictureFor(r: Recorder, shape?: Size, at = Date.now()): Picture {
  const wanted = shape && r.shape.next(frameSize(shape.width, shape.height), at);
  if (r.picture) {
    if (wanted && (wanted.width !== r.picture.canvas.width || wanted.height !== r.picture.canvas.height)) resize(r, r.picture, wanted);
    return r.picture;
  }
  const size = wanted ?? frameSize(r.size.width, r.size.height);
  const canvas = new OffscreenCanvas(size.width, size.height);
  const encoder = new VideoEncoder({
    output: (chunk, metadata) => {
      const changed = metadata?.decoderConfig;
      if (changed?.codedWidth && changed.codedHeight) r.encoded = { width: changed.codedWidth, height: changed.codedHeight };
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      r.produced += data.length;
      r.buffer.add({ at: r.origin + chunk.timestamp / 1000, key: chunk.type === 'key', data, ...r.encoded });
    },
    error: (error) => fail(r, error),
  });
  encoder.configure(config(size, r.control.bitrate));
  r.encoded = size;
  return (r.picture = { canvas, ctx: canvas.getContext('2d', { alpha: false })!, encoder });
}

/** New picture size: the encoder restarts at that size, beginning with a keyframe. */
function resize(r: Recorder, picture: Picture, size: Size): void {
  picture.canvas.width = size.width;
  picture.canvas.height = size.height;
  picture.encoder.configure(config(size, r.control.bitrate));
  r.forceKey = true;
}

function fail(r: Recorder, error: unknown): void {
  if (r.stopped) return;
  void sendMessage({ kind: 'replayvideo/failed', error: error instanceof Error ? error.message : String(error) }).catch(() => {});
}

/** Encodes what the canvas shows now, or holds the last frame when `reason` allows it. */
function record(r: Recorder, reason: string | undefined, at: number): void {
  if (reason === undefined) r.lastShown = at;
  else if (holdsLastFrame(reason, at - r.lastShown)) return;
  else {
    r.shown?.image.close();
    r.shown = undefined;
    paint(pictureFor(r).ctx);
  }
  r.hidden.record(reason, at);
  encode(r, at);
}

/** Encodes the current picture, masked, as the frame for time `at`. */
function show(r: Recorder, at: number): void {
  if (!r.shown) return record(r, 'Capture error', at);
  const { image, plan } = r.shown;
  paint(pictureFor(r, plan.crop, at).ctx, image, plan);
  record(r, undefined, at);
}

/** Sends the canvas to the encoder as the frame for time `at`. */
function encode(r: Recorder, at: number): void {
  const { canvas, encoder } = pictureFor(r);
  at = Math.max(Math.round(at), r.lastAt + 1);
  r.lastAt = at;
  const key = r.forceKey || at - r.lastKey >= KEYFRAME_MS;
  r.forceKey = false;
  if (key) {
    if (r.lastKey) {
      const before = r.control.bitrate;
      const next = r.control.update(r.produced, at - r.lastKey);
      if (next !== before) encoder.configure(config(canvas, next));
    }
    r.lastKey = at;
    r.produced = 0;
  }
  const frame = new VideoFrame(canvas, { timestamp: (at - r.origin) * 1000 });
  encoder.encode(frame, { keyFrame: key });
  frame.close();
}

/** Waits until the encoder has room for another frame. */
async function encoderReady(r: Recorder): Promise<void> {
  const encoder = r.picture?.encoder;
  while (!r.stopped && encoder && encoder.encodeQueueSize > MAX_QUEUE)
    await new Promise<void>((resolve) => {
      encoder.addEventListener('dequeue', () => resolve(), { once: true });
      setTimeout(resolve, 100);
    });
}

/** Records one moment of the video. */
async function step(r: Recorder, started: boolean): Promise<void> {
  await encoderReady(r);
  if (r.stopped) return;
  if (r.preference === 'screenshot') return screenshot(r);
  const { feed } = r;
  const next = await feed.next();
  if (r.stopped || feed !== r.feed) {
    if (next?.kind === 'picture') next.image.close();
    return;
  }
  if (!next) {
    if (r.preference === 'auto') return screenshot(r);
    if (!started) throw new Error('Smooth video is unavailable. Choose Auto or Screenshots, or try again.');
    // Preserve the existing clip and its timing during a live-feed outage.
    // TabFeed retries automatically. Never substitute screenshots in this mode.
    record(r, FEED_UNAVAILABLE, Date.now());
    await sleep(200);
    return;
  }
  if (next.kind === 'hidden') return record(r, next.reason, next.at);
  if (next.kind === 'picture') {
    r.shown?.image.close();
    r.shown = next;
  }
  show(r, next.at);
}

/** A screenshot in flight can belong to the previous tab or capture mode. */
async function screenshot(r: Recorder): Promise<void> {
  const { feed } = r;
  const obsolete = () => r.stopped || feed !== r.feed || r.preference === 'stream';
  const shot = await sendMessage({ kind: 'replay/picture', tabId: feed.tabId }).catch(() => undefined);
  if (!shot) await sleep(250);
  if (obsolete()) return;
  if (!shot?.data) return record(r, shot?.reason ?? 'Capture error', Date.now());
  const bytes = Uint8Array.from(atob(shot.data), (char) => char.charCodeAt(0));
  const image = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' })).catch(() => undefined);
  if (obsolete()) return image?.close();
  if (!image) return record(r, 'Capture error', Date.now());
  r.shown?.image.close();
  // Already masked: the whole picture is shown.
  r.shown = { image, plan: { kind: 'mask', crop: { x: 0, y: 0, width: image.width, height: image.height }, rects: [] } };
  show(r, Date.now());
}

/** Records until stopped. `first` is called once: after the first picture, or with the error that prevented it. */
async function run(r: Recorder, first: (error?: unknown) => void): Promise<void> {
  let started = false;
  while (!r.stopped) {
    try {
      await step(r, started);
    } catch (error) {
      if (started) fail(r, error);
      else first(error);
      return;
    }
    if (!started) first();
    started = true;
  }
  if (!started) first(new Error('Replay was stopped.'));
}

export async function startReplayVideo(
  tabId: number,
  size: { width: number; height: number },
  preference: CapturePreference,
): Promise<{ ok: boolean; error?: string }> {
  stopReplayVideo();
  try {
    const now = Date.now();
    const r: Recorder = {
      preference,
      feed: new TabFeed(tabId),
      size,
      shape: new SizeFollower(),
      forceKey: false,
      buffer: new EncodedBuffer({ maxBytes: MAX_BYTES }),
      control: new BitrateControl({ maxBytes: MAX_BYTES, windowMs: REPLAY_WINDOW_MS, max: MAX_BITRATE, min: MIN_BITRATE }),
      hidden: new HiddenFrames(),
      origin: now,
      // A short wait at the start for the page to settle is not a black frame.
      lastShown: now,
      lastAt: now - 1,
      lastKey: 0,
      produced: 0,
      stopped: false,
    };
    if (!(await VideoEncoder.isConfigSupported(config(frameSize(size.width, size.height), MAX_BITRATE))).supported)
      throw new Error('This Chrome cannot encode replay video.');
    recorder = r;
    await new Promise<void>((resolve, reject) => void run(r, (error) => (error === undefined ? resolve() : reject(error))));
    return { ok: true };
  } catch (error) {
    stopReplayVideo();
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function replaceFeed(r: Recorder, tabId: number): void {
  r.feed.close();
  r.shown?.image.close();
  r.shown = undefined;
  r.feed = new TabFeed(tabId);
}

export function setReplayVideoTab(tabId: number): void {
  if (recorder && recorder.feed.tabId !== tabId) replaceFeed(recorder, tabId);
}

export function setReplayVideoPreference(preference: CapturePreference): boolean {
  const r = recorder;
  if (!r || r.stopped) return false;
  if (r.preference === preference) return true;
  // Switching between Auto and Smooth can keep the same live feed.
  if (r.preference === 'screenshot' || preference === 'screenshot') replaceFeed(r, r.feed.tabId);
  r.preference = preference;
  return true;
}

/**
 * Waits until everything up to `end` is recorded. The newest pictures still wait
 * for the page to say where its private areas are, and a slow computer can be
 * seconds behind. Gives up when nothing more comes.
 */
async function caughtUp(r: Recorder, end: number): Promise<void> {
  let at = r.lastAt;
  for (let waits = 0; waits < 40 && !r.stopped && r.lastAt < end - 1000 / TARGET_FPS; waits++) {
    await sleep(25);
    if (r.lastAt > at) waits = 0;
    at = r.lastAt;
  }
}

/** Writes the kept frames between `start` and `end` as a WebM file. */
export async function saveReplayVideo(
  start: number,
  end: number,
): Promise<{ url?: string; origin?: number; summary?: string; error?: string }> {
  const r = recorder;
  if (!r) return { error: 'Replay video is not running.' };
  try {
    // Save can beat the first safe picture. Start with black before waiting,
    // so a picture from after the click can never stand in for an earlier one.
    if (!r.picture && end >= r.origin) record(r, 'Replay video was starting', r.origin);
    await caughtUp(r, end);
    if (r.stopped) throw new Error('Replay was stopped.');
    if (!r.picture) throw new Error('Replay video is still starting.');
    await r.picture.encoder.flush();
    const frames = r.buffer.frames(start, end);
    // A keyframe arriving after Save belongs only to a later clip.
    const first = frames[0];
    if (!first) return { error: 'No replay frame was ready when you saved. Try saving again.' };
    const blob = webm({ width: first.width ?? r.picture.canvas.width, height: first.height ?? r.picture.canvas.height, frames, end });
    if (r.url) URL.revokeObjectURL(r.url);
    r.url = URL.createObjectURL(blob);
    return { url: r.url, origin: first.at, summary: r.hidden.summary(start) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export function stopReplayVideo(): void {
  const r = recorder;
  if (!r) return;
  recorder = undefined;
  r.stopped = true;
  r.feed.close();
  r.shown?.image.close();
  r.shown = undefined;
  if (r.picture && r.picture.encoder.state !== 'closed') r.picture.encoder.close();
  r.buffer.clear();
  r.hidden.clear();
  if (r.url) URL.revokeObjectURL(r.url);
}
