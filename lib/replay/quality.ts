// Video quality targets shared by Instant Replay and normal recordings:
// up to 1920x1080, a steady 30 frames per second, and 10 Mbps (8 to 12).

export const TARGET_FPS = 30;
/** Masked screenshots per second, when Chrome sends no live pictures of the tab. */
export const SCREENSHOT_FPS = 12;
/** The user's choice is separate from the source currently available to Chrome. */
export type CapturePreference = 'auto' | 'stream' | 'screenshot';
export type CaptureMode = 'stream' | 'screenshot' | 'waiting';

export function isCapturePreference(value: unknown): value is CapturePreference {
  return value === 'auto' || value === 'stream' || value === 'screenshot';
}
export const MAX_VIDEO_WIDTH = 1920;
export const MAX_VIDEO_HEIGHT = 1080;

export const VIDEO_BITRATE = { default: 10_000_000, min: 8_000_000, max: 12_000_000 } as const;

/**
 * Memory for two minutes of replay video. Holds the 10 Mbps target with room
 * for the encoder to go above it on a busy page (about 12 Mbps).
 */
export const REPLAY_MAX_BYTES = 192 * 1024 * 1024;

/** A requested bitrate kept between 8 and 12 Mbps; 10 Mbps when none is given. */
export function videoBitrate(requested?: number): number {
  if (requested === undefined || !Number.isFinite(requested)) return VIDEO_BITRATE.default;
  return Math.min(VIDEO_BITRATE.max, Math.max(VIDEO_BITRATE.min, Math.round(requested)));
}

/** A size fitted inside 1920x1080 without enlarging it, keeping its shape, with even sides. */
export function fitVideo(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, MAX_VIDEO_WIDTH / width, MAX_VIDEO_HEIGHT / height);
  // Nearest even number, but never more pixels than the source has.
  const even = (n: number) => Math.max(2, Math.min(Math.round((n * scale) / 2) * 2, Math.floor(n / 2) * 2));
  return { width: even(width), height: even(height) };
}

/**
 * The size to ask Chrome for when capturing a tab: the page's own screen
 * pixels (page size times the pixel ratio, so a Retina screen gives full
 * detail), fitted inside 1080p. Undefined when the page size is unknown.
 */
export function captureSize(
  viewport: { width: number; height: number },
  pixelRatio = 1,
): { width: number; height: number } | undefined {
  if (!(viewport.width > 1 && viewport.height > 1)) return undefined;
  const ratio = pixelRatio > 0 && Number.isFinite(pixelRatio) ? pixelRatio : 1;
  return fitVideo(viewport.width * ratio, viewport.height * ratio);
}

/**
 * Mandatory tab-capture settings. The frame rate is both the most and the
 * least Chrome sends, so a still page keeps a steady rate too. With a size,
 * Chrome sends exactly that size; without one it sends a screen-sized picture
 * with black bars.
 */
export function tabVideoConstraints(streamId: string, size?: { width: number; height: number }, frameRate = TARGET_FPS) {
  const sized = size && size.width > 0 && size.height > 0;
  return {
    mandatory: {
      chromeMediaSource: 'tab',
      chromeMediaSourceId: streamId,
      maxFrameRate: frameRate,
      minFrameRate: frameRate,
      // The page's own size, with room to grow: Chrome only allows a later
      // size (when the page changes shape) inside the first maximum.
      ...(sized && { maxWidth: MAX_VIDEO_WIDTH, maxHeight: MAX_VIDEO_HEIGHT, minWidth: size.width, minHeight: size.height }),
    },
  };
}

type Size = { width: number; height: number };

/** How long the page keeps a new size (the side panel slides) before the video changes size. */
export const SIZE_SETTLE_MS = 300;

/** More than a pixel or two of rounding apart. */
function differs(a: Size, b: Size): boolean {
  return Math.abs(a.width - b.width) > 4 || Math.abs(a.height - b.height) > 4;
}

/** Follows the page's size: moves to a new size once the page has kept it for a moment. */
export class SizeFollower {
  private pending?: { size: Size; since: number };

  constructor(private current?: Size) {}

  /** The size to use for a picture whose page measures `size` at time `now`. */
  next(size: Size, now: number): Size {
    if (!this.current) return (this.current = size);
    if (!differs(size, this.current)) {
      this.pending = undefined;
    } else if (!this.pending || differs(size, this.pending.size)) {
      this.pending = { size, since: now };
    } else if (now - this.pending.since >= SIZE_SETTLE_MS) {
      this.current = size;
      this.pending = undefined;
    }
    return this.current;
  }
}
