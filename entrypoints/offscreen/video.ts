/**
 * Offscreen tab-video recorder.
 *
 * Companion to the audio recorder in `main.ts`: MV3 service workers cannot call
 * `getUserMedia`/`MediaRecorder`, so tab video is made here, from the tab's
 * live pictures. The background resolves a `chrome.tabCapture.getMediaStreamId`
 * for the tab's sound when Chrome grants one, and drives this module with
 * `video/start`, `video/pause`, `video/resume`, `video/stop`. Unlike audio there is NO segment rotation: one recorder runs
 * per record-span and is finalized into a single segment on pause or stop.
 * A take is unbounded in size, so the finished Blob is written straight to the
 * shared IndexedDB (this document lives on the extension origin) and only a
 * tiny `video/segment` announcement crosses runtime messaging — a data URL
 * would exceed the message size limit after a few minutes of recording.
 * A tabCapture stream id is single-use and the captured stream dies when its
 * recorder stops, so `video/resume` must arrive with a FRESH stream id from
 * the background.
 */
import { sendMessage } from '@/lib/messaging';
import { TabFeed } from './feed-frames';
import { adoptTabVideo, closeTabStream, hasTabStream, tabStreamPicture } from './tab-frames';
import { paint } from '@/lib/privacy/compose';
import type { MaskPlan } from '@/lib/privacy/mask-plan';
import { holdsLastFrame } from '@/lib/replay/hidden-frames';
import { SizeFollower, tabVideoConstraints, videoBitrate } from '@/lib/replay/quality';
import { frameSize } from '@/lib/replay/video';
import { putAsset } from '@/lib/storage';
import { newId } from '@/lib/util/ids';
import type { Asset } from '@/lib/session/types';

/** Preferred codecs, best first; `pickMime` takes the first supported one. */
const MIME_CANDIDATES = [
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
];

/** Codec preference when the take includes a tab-audio track. */
const MIME_CANDIDATES_AUDIO = [
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm',
];

const AUDIO_BITS_PER_SECOND = 128_000;

/** 10 Mbps (the 8 to 12 Mbps quality target). */
const VIDEO_BITS_PER_SECOND = videoBitrate();

type VideoState = 'idle' | 'recording' | 'paused';
type StopReason = 'pause' | 'stop';

let stream: MediaStream | null = null;
let recorder: MediaRecorder | null = null;
let chunks: Blob[] = [];
let sessionId = '';
let mimeType = 'video/webm';

/** performance.now() captured at video start, for monotonic elapsed time. */
let perfStart = 0;
/** ms offset from the session's `startedAt` to video start. */
let baseOffset = 0;
/** Start-of-current-segment timestamp (ms relative to `startedAt`). */
let segStart = 0;

let state: VideoState = 'idle';
let stopReason: StopReason | null = null;
/**
 * In-flight segment flush: set the moment a recorder stop is initiated and
 * resolved by `handleStop` once the segment has been stored + announced.
 * `video/stop`/`video/resume`/`video/start` MUST await it — acting mid-flush
 * would tear the document down before delivery (losing the take) or start a
 * second recorder whose chunks interleave with the dying one's.
 */
let flushing: Promise<void> | null = null;
let flushResolve: (() => void) | null = null;
/** Bumped on every recorder start so a stale `handleStop` tail cannot clobber
 *  the state of a capture that (re)started while it was awaiting delivery. */
let generation = 0;

/** ms elapsed relative to the session's `startedAt`. */
function elapsed(): number {
  return Math.max(0, Math.round(baseOffset + (performance.now() - perfStart)));
}

function pickMime(withAudio: boolean): string {
  for (const m of withAudio ? MIME_CANDIDATES_AUDIO : MIME_CANDIDATES) {
    if (MediaRecorder.isTypeSupported(m)) return m;
  }
  return 'video/webm';
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Start tracking a flush (idempotent); `handleStop` resolves it when done. */
function beginFlush(): Promise<void> {
  if (!flushing) {
    flushing = new Promise<void>((resolve) => {
      flushResolve = resolve;
    });
  }
  return flushing;
}

function endFlush(): void {
  const resolve = flushResolve;
  flushing = null;
  flushResolve = null;
  if (resolve) resolve();
}

/**
 * The video runs this far behind the page: a picture first waits until the page
 * has said where its private areas are, and is then shown exactly this late, so
 * movement keeps its rhythm.
 */
const DELAY_MS = 100;

let stopFrames: (() => void) | undefined;
/** The tab the video shows. */
let shownTabId: number | undefined;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The masked video of a tab, with its sound when Chrome grants it. `streamId`
 * is only there after a click on the extension's toolbar icon in that tab, and
 * is needed for sound, not for the picture.
 */
async function acquireStream(
  tabId: number,
  streamId: string,
  withAudio: boolean,
  size?: { width: number; height: number },
): Promise<MediaStream> {
  shownTabId = tabId;
  // The picture is the page's screen pixels, fitted inside 1080p. When the
  // page keeps a new shape (side panel, window size), the picture changes size
  // with it, so the video never shows black bars or a shrunken page.
  const shape = frameSize(size?.width ?? 0, size?.height ?? 0);
  const canvas = document.createElement('canvas');
  canvas.width = shape.width;
  canvas.height = shape.height;
  const ctx = canvas.getContext('2d', { alpha: false })!;
  paint(ctx);
  const follow = new SizeFollower(shape);
  // Frames are sent by hand, one per masked picture, so the video only ever
  // contains what the canvas showed after masking.
  const result = canvas.captureStream(0);
  const output = result.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack | undefined;
  const feed = new TabFeed(tabId);
  let active = true;
  let lastCaptured: number | undefined;
  let lastShown = Date.now();
  /** The live picture on the canvas. A page that stands still shows it again. */
  let live: { image: ImageBitmap; plan: Extract<MaskPlan, { kind: 'mask' }> } | undefined;
  const show = (picture: CanvasImageSource, plan: Extract<MaskPlan, { kind: 'mask' }>) => {
    const next = follow.next(frameSize(plan.crop.width, plan.crop.height), Date.now());
    if (next.width !== canvas.width || next.height !== canvas.height) {
      canvas.width = next.width;
      canvas.height = next.height;
    }
    paint(ctx, picture, plan);
    lastShown = Date.now();
    output?.requestFrame();
  };
  /** Covers the picture, or briefly repeats the last safe one while the page rearranges itself. */
  const hide = (reason: string) => {
    if (!holdsLastFrame(reason, Date.now() - lastShown)) paint(ctx);
    output?.requestFrame();
  };
  const step = async () => {
    const next = await feed.next(DELAY_MS);
    if (next) {
      await sleep(next.at + DELAY_MS - Date.now());
      if (next.kind === 'picture') {
        live?.image.close();
        live = next;
      }
      if (!active) return live?.image.close();
      if (next.kind === 'hidden' || !live) hide(next.kind === 'hidden' ? next.reason : 'Capture error');
      else show(live.image, live.plan);
      return;
    }
    if (!active) return;
    if (hasTabStream(tabId)) {
      // Granted tab video: each frame is masked here as it is drawn.
      const picture = await tabStreamPicture(tabId, lastCaptured);
      if (picture?.capturedAt !== undefined) lastCaptured = picture.capturedAt;
      if (picture && 'frame' in picture) {
        if (active) show(picture.frame, picture.plan);
        picture.frame.close();
      } else if (picture && active) hide(picture.reason);
      return;
    }
    // Neither: masked screenshots from the background, at Chrome's pace.
    const shot = await sendMessage({ kind: 'privacy/videoFrame', tabId }).catch(() => undefined);
    if (!active) return;
    // A reason means the page could not be shown safely: the picture is opaque.
    if (!shot?.data || shot.reason) {
      const reason = shot?.reason ?? 'Capture error';
      hide(reason);
      if (reason === 'Recorded tab closed') endTake();
      // A hidden or unreadable page stays that way for a while: do not ask nonstop.
      else if (!holdsLastFrame(reason, 0)) await sleep(250);
      return;
    }
    const bytes = Uint8Array.from(atob(shot.data), (c) => c.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    // Already masked (or opaque): the whole picture is shown.
    if (active) show(image, { kind: 'mask', crop: { x: 0, y: 0, width: image.width, height: image.height }, rects: [] });
    image.close();
  };
  const run = async () => {
    while (active) {
      try {
        await step();
      } catch {
        // Fail closed: an error never leaves a picture that was not masked.
        if (active) {
          paint(ctx);
          output?.requestFrame();
          await sleep(100);
        }
      }
    }
  };
  let sound: MediaStream | undefined;
  stopFrames = () => {
    active = false;
    feed.close();
    closeTabStream(tabId);
    for (const track of sound?.getTracks() ?? []) track.stop();
  };
  if (streamId) {
    // A stream id is single-use: take the sound, and the video if it is needed, together.
    const constraint = { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } };
    const video = (await feed.open()) ? false : tabVideoConstraints(streamId, size);
    let tab: MediaStream | undefined;
    try {
      tab = await navigator.mediaDevices.getUserMedia({
        audio: withAudio ? constraint : false,
        video,
      } as unknown as MediaStreamConstraints);
    } catch {
      if (withAudio && video) {
        try {
          tab = await navigator.mediaDevices.getUserMedia({ audio: constraint, video: false } as unknown as MediaStreamConstraints);
        } catch { /* tab audio unavailable; keep protected video */ }
      }
    }
    if (tab) {
      sound = new MediaStream(tab.getAudioTracks());
      if (sound.getAudioTracks().length)
        for (const track of keepTabAudible(sound).getAudioTracks()) result.addTrack(track);
      const frames = tab.getVideoTracks();
      // Raw tab video never reaches the recorder: it only feeds masked frames.
      if (frames.length) await adoptTabVideo(tabId, new MediaStream(frames)).catch(() => {});
    }
  }
  void run();
  return result;
}

/** The tab is gone: saves what was recorded. Only a resume can start video again. */
function endTake(): void {
  if (recorder?.state !== 'recording') return;
  beginFlush();
  recorder.stop();
}

/**
 * Capturing tab audio mutes the tab for the user; route the captured track
 * back to the default output so the page keeps playing audibly. Returns the
 * sound for the video: on this way it gets about as late as the picture
 * (`DELAY_MS`), while the captured track itself is early.
 */
let audioCtx: AudioContext | null = null;
function keepTabAudible(s: MediaStream): MediaStream {
  try {
    audioCtx = new AudioContext();
    const source = audioCtx.createMediaStreamSource(s);
    source.connect(audioCtx.destination);
    const recorded = audioCtx.createMediaStreamDestination();
    source.connect(recorded);
    return recorded.stream;
  } catch {
    audioCtx = null;
    return s;
  }
}

function releaseStream(): void {
  stopFrames?.(); stopFrames=undefined;
  if (stream) {
    for (const track of stream.getTracks()) track.stop();
    stream = null;
  }
  if (audioCtx) {
    void audioCtx.close().catch(() => {});
    audioCtx = null;
  }
}

async function emitSegment(blob: Blob, tStart: number, tEnd: number): Promise<void> {
  if (blob.size === 0) return;
  try {
    // Write the blob straight to the shared IndexedDB: a multi-minute take is
    // far too large to cross runtime messaging as a data URL. Only the asset
    // id travels; the background records the event and books the bytes.
    const asset: Asset = {
      id: newId('ast'),
      sessionId,
      kind: 'video',
      mime: mimeType,
      size: blob.size,
      blob,
    };
    await putAsset(asset);
    await sendMessage({
      kind: 'video/segment',
      sessionId,
      tStart,
      tEnd,
      assetId: asset.id,
      size: blob.size,
    });
  } catch {
    /* background not listening (e.g. session torn down) — drop it */
  }
}

function startRecorder(): void {
  if (!stream) return;
  generation += 1;
  chunks = [];
  const rec = new MediaRecorder(stream, {
    mimeType,
    videoBitsPerSecond: VIDEO_BITS_PER_SECOND,
    ...(stream.getAudioTracks().length > 0
      ? { audioBitsPerSecond: AUDIO_BITS_PER_SECOND }
      : {}),
  });
  rec.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) chunks.push(e.data);
  };
  rec.onstop = () => {
    // Stops we did not initiate (dead tab, recorder error) still need an
    // awaitable flush; stops we did initiate already began one.
    beginFlush();
    void handleStop();
  };
  // Best-effort: a recorder error still flushes whatever was captured.
  rec.onerror = () => {
    if (rec.state !== 'inactive') {
      try {
        beginFlush();
        rec.stop();
      } catch {
        /* already stopping */
      }
    }
  };
  recorder = rec;
  segStart = elapsed();
  try {
    rec.start(); // no timeslice: a single dataavailable with the whole segment
  } catch (err) {
    // A failed start never fires onstop — reset here so stop/resume don't
    // wait on a flush that will never come.
    recorder = null;
    releaseStream();
    state = 'idle';
    throw err;
  }
}

/**
 * Fires when the recorder stops: an explicit pause/stop, a recorder error, or
 * the captured tab going away (Chrome ends the track, which stops the
 * recorder). Assembles the chunks into one complete WebM Blob, emits it, and
 * settles the state machine. Any non-`stop` reason leaves us `paused`: the
 * stream is dead either way and only a fresh streamId (via `video/resume`) can
 * restart capture.
 */
async function handleStop(): Promise<void> {
  const gen = generation;
  const blob = new Blob(chunks, { type: mimeType });
  const tStart = segStart;
  const tEnd = elapsed();
  const reason = stopReason;
  stopReason = null;
  chunks = [];
  recorder = null;
  releaseStream();

  // Await delivery so a full stop only completes after the final segment has
  // actually been handed to the background (it tears this document down as
  // soon as the flush resolves).
  await emitSegment(blob, tStart, tEnd);

  if (reason === 'stop') {
    state = 'idle';
  } else if (generation === gen) {
    // Only settle to 'paused' when no new capture started while we were
    // emitting — resume awaits the flush, but stay defensive.
    state = 'paused';
  }
  endFlush();
}

async function start(
  id: string,
  startedAt: number,
  tabId: number,
  streamId: string,
  audio = false,
  size?: { width: number; height: number },
): Promise<{ ok: boolean; error?: string }> {
  // A start while already active replaces the prior recording cleanly.
  if (state !== 'idle') await stop();

  try {
    stream = await acquireStream(tabId, streamId, audio, size);
  } catch (err) {
    stream = null;
    return { ok: false, error: errText(err) };
  }

  sessionId = id;
  mimeType = pickMime(stream.getAudioTracks().length > 0);
  perfStart = performance.now();
  baseOffset = Math.max(0, Date.now() - startedAt);
  state = 'recording';
  try {
    startRecorder();
  } catch (err) {
    return { ok: false, error: errText(err) };
  }
  return { ok: true };
}

function pause(): void {
  if (state !== 'recording') return;
  state = 'paused';
  if (recorder && recorder.state === 'recording') {
    // Track the flush BEFORE stopping: a resume/stop that arrives while the
    // segment is still being stored must wait for it (see `flushing`).
    beginFlush();
    stopReason = 'pause';
    recorder.stop();
  } else {
    releaseStream();
  }
}

async function resume(
  tabId: number,
  streamId: string,
  audio = false,
  size?: { width: number; height: number },
): Promise<{ ok: boolean; error?: string }> {
  // A pause flush may still be storing the previous segment; starting a new
  // recorder before it finishes would interleave two takes' chunks and let
  // handleStop's tail clobber the fresh 'recording' state.
  while (flushing) await flushing;
  if (state === 'recording') return { ok: true }; // a second click on Resume
  if (state !== 'paused') {
    return { ok: false, error: 'Video recorder is not paused.' };
  }
  try {
    stream = await acquireStream(tabId, streamId, audio, size);
  } catch (err) {
    stream = null;
    return { ok: false, error: errText(err) };
  }
  // Each segment picks its mime from its own tracks (audio may have been
  // toggled between pauses; segments are independent files).
  mimeType = pickMime(stream.getAudioTracks().length > 0);
  state = 'recording';
  try {
    startRecorder();
  } catch (err) {
    return { ok: false, error: errText(err) };
  }
  return { ok: true };
}

async function stop(): Promise<void> {
  // Let an in-flight flush (session pause, recorder error, dead tab) deliver
  // its segment first — resolving before delivery lets the background destroy
  // this document and lose the take.
  while (flushing) await flushing;

  const rec = recorder;
  if (rec) {
    // Still recording — or stopped by the browser with its onstop not yet
    // fired. Either way handleStop delivers the final segment; resolve only
    // once that flush completes.
    const flushed = beginFlush();
    stopReason = 'stop';
    if (rec.state === 'recording') rec.stop();
    await flushed;
    return;
  }
  // Idle or paused: the last segment was already flushed; just reset.
  releaseStream();
  chunks = [];
  stopReason = null;
  state = 'idle';
}

// Starting takes a few seconds. Controls that arrive meanwhile wait their turn,
// so a pause or stop always acts on the video that was starting.
let controls: Promise<unknown> = Promise.resolve();
function inOrder<A extends unknown[], R>(control: (...args: A) => R | Promise<R>) {
  return (...args: A): Promise<R> => {
    const run = controls.then(() => control(...args));
    controls = run.catch(() => {});
    return run;
  };
}
export const handleVideoStart = inOrder(start);
export const handleVideoPause = inOrder(pause);
export const handleVideoResume = inOrder(resume);
export const handleVideoStop = inOrder(stop);
export const videoState = () => ({ video: state, videoTabId: shownTabId });
