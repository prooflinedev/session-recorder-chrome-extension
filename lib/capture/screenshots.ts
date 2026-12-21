/**
 * Screenshot scheduler: turns recorded events into de-duplicated screenshot
 * captures according to the session's `screenshotPolicy`.
 *
 * Runs in the background service worker. It asks the debugger (or `tabs.captureVisibleTab`
 * fallback when an external CDP debugger already holds the tab) for a JPEG,
 * decodes it to learn the dimensions, computes an average-hash to drop
 * near-duplicates, captures an optional bounded `KeyframeDomSnapshot`, and
 * stores novel shots while folding near-duplicate interaction DOM updates into
 * the active `screenshot` event's `suppressedCaptures`.
 */

import type {
  CaptureSettings,
  KeyframeDomSnapshot,
  RawEvent,
  ScreenshotTrigger,
  SessionEvent,
} from '@/lib/session/types';
import { averageHashFromBlob, hammingHex } from '@/lib/util/hash';

export interface ScreenshotDeps {
  captureScreenshot: (
    tabId: number,
    quality: number,
  ) => Promise<{ data: string }>;
  getSettings: () => CaptureSettings;
  emit: (raw: RawEvent) => SessionEvent | void;
  storeScreenshot: (
    jpegBase64: string,
  ) => Promise<{ assetId: string; size: number }>;
  /** Optional bounded DOM snapshot query (content script frame 0). */
  captureDomSnapshot?: (
    tabId: number,
  ) => Promise<KeyframeDomSnapshot | undefined>;
  /** Optional persistence callback when folding suppressed duplicate captures into the active shot event. */
  updateEvent?: (updated: SessionEvent) => void;
  /** Session start epoch (ms) used to stamp suppressed-capture relative timestamps. */
  sessionStart?: () => number;
  /**
   * Whether a `screenshot` event would currently be recorded (session live and
   * not paused). Checked before capturing and again before storing, so a
   * paused session never captures frames or writes orphan JPEG assets.
   */
  canEmit?: () => boolean;
}

/** Per-tab debounce window for the `every-interaction` policy. */
const DEBOUNCE_MS = 500;

/** Maximum suppressed duplicate captures retained on a single screenshot event. */
const MAX_SUPPRESSED_PER_SHOT = 10;

/**
 * Longest-side cap for stored screenshots. Retina captures come in at ~2500px
 * and cost hundreds of KB each; anything above this is downscaled (aspect
 * preserved) and re-encoded before storage to keep the exported session small.
 */
const MAX_SHOT_DIM = 1400;

/** Event types that trigger a shot under the `every-interaction` policy. */
const EVERY_INTERACTION_TYPES: ReadonlySet<SessionEvent['type']> =
  new Set<SessionEvent['type']>([
    'click',
    'key',
    'scroll',
    'nav',
    'spa-route',
    'tab-switch',
  ]);

/** Tab-related event types that count as key moments. */
const TAB_TYPES: ReadonlySet<SessionEvent['type']> =
  new Set<SessionEvent['type']>(['tab-switch', 'tab-opened', 'tab-closed']);

/** Map an event type to the screenshot trigger it represents. */
function triggerForEvent(type: SessionEvent['type']): ScreenshotTrigger {
  if (type === 'nav' || type === 'spa-route') return 'nav';
  if (type === 'error' || type === 'net-request') return 'error';
  return 'interaction';
}

/** Decode a raw (non-prefixed) base64 string into a typed Blob. */
function base64ToBlob(base64: string, mime: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

/** Encode a Blob's bytes as a raw (non-prefixed) base64 string. */
async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const chunk = 0x8000; // avoid arg-count limits on String.fromCharCode
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

interface PendingDebounce {
  timer: ReturnType<typeof setTimeout>;
  trigger: ScreenshotTrigger;
}

interface LastTabShot {
  ahash: string;
  event: Extract<SessionEvent, { type: 'screenshot' }>;
}

export class ScreenshotScheduler {
  private readonly deps: ScreenshotDeps;

  /** Pending debounce timer per tab (every-interaction policy). */
  private readonly debounceTimers = new Map<number, PendingDebounce>();

  /** Last stored screenshot's average-hash + emitted event per tab, for dedup. */
  private readonly lastShotByTab = new Map<number, LastTabShot>();

  /** Active in-flight captures so `flushPending()` can await them cleanly before stop(). */
  private readonly inFlight = new Set<Promise<boolean>>();

  constructor(deps: ScreenshotDeps) {
    this.deps = deps;
  }

  /** Apply the active policy to a just-recorded event. */
  onEvent(e: SessionEvent): void {
    try {
      const settings = this.deps.getSettings();
      const policy = settings.screenshotPolicy;
      if (policy === 'on-demand') return;

      const tabId = e.tabId;
      if (typeof tabId !== 'number') return;

      if (policy === 'every-interaction') {
        if (!EVERY_INTERACTION_TYPES.has(e.type)) return;
        const trigger = triggerForEvent(e.type);
        const existing = this.debounceTimers.get(tabId);
        if (existing !== undefined) clearTimeout(existing.timer);
        const timer = setTimeout(() => {
          this.debounceTimers.delete(tabId);
          void this.capture(tabId, trigger);
        }, DEBOUNCE_MS);
        this.debounceTimers.set(tabId, { timer, trigger });
        return;
      }

      // policy === 'key-moments'
      let fire = false;
      if (
        e.type === 'nav' ||
        e.type === 'spa-route' ||
        e.type === 'error' ||
        TAB_TYPES.has(e.type)
      ) {
        fire = true;
      } else if (e.type === 'net-request') {
        const status = e.payload.status;
        if (typeof status === 'number' && status >= 400) fire = true;
      }
      if (!fire) return;

      void this.capture(tabId, triggerForEvent(e.type));
    } catch {
      /* never let scheduling break the capture funnel */
    }
  }

  /**
   * Take an explicit/manual screenshot, applying dedup before storing. Resolves
   * `true` only when a `screenshot` event was recorded or a near-duplicate was
   * folded into the previous one; `false` on error or when the session cannot
   * record (stopped / paused).
   */
  capture(
    tabId: number,
    trigger: ScreenshotTrigger,
    contextText?: string,
  ): Promise<boolean> {
    const task = this.runCapture(tabId, trigger, contextText);
    this.inFlight.add(task);
    void task.finally(() => {
      this.inFlight.delete(task);
    });
    return task;
  }

  private async runCapture(
    tabId: number,
    trigger: ScreenshotTrigger,
    contextText?: string,
  ): Promise<boolean> {
    try {
      if (this.deps.canEmit && !this.deps.canEmit()) return false;
      const settings = this.deps.getSettings();
      const [{ data }, domSnapshot] = await Promise.all([
        this.deps.captureScreenshot(tabId, settings.screenshotQuality),
        this.deps.captureDomSnapshot
          ? this.deps.captureDomSnapshot(tabId).catch(() => undefined)
          : Promise.resolve(undefined),
      ]);

      const originalBlob = base64ToBlob(data, 'image/jpeg');
      const bitmap = await createImageBitmap(originalBlob);
      const srcW = bitmap.width;
      const srcH = bitmap.height;

      // Downscale retina/oversized shots before storing: they dominate the
      // exported session size. Anything within MAX_SHOT_DIM is kept verbatim to
      // avoid a needless (and lossy) re-encode.
      let storeBase64 = data;
      let storeBlob = originalBlob;
      let width = srcW;
      let height = srcH;
      const longest = Math.max(srcW, srcH);
      if (longest > MAX_SHOT_DIM) {
        const scale = MAX_SHOT_DIM / longest;
        width = Math.max(1, Math.round(srcW * scale));
        height = Math.max(1, Math.round(srcH * scale));
        const canvas = new OffscreenCanvas(width, height);
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(bitmap, 0, 0, width, height);
          const quality = Math.min(1, Math.max(0, settings.screenshotQuality / 100));
          storeBlob = await canvas.convertToBlob({
            type: 'image/jpeg',
            quality,
          });
          storeBase64 = await blobToBase64(storeBlob);
        } else {
          // No 2D context: fall back to the original, undownscaled dimensions.
          width = srcW;
          height = srcH;
        }
      }
      bitmap.close();

      // Hash the image we actually store so dedup compares like-for-like.
      const ahash = await averageHashFromBlob(storeBlob);

      // The session may have been paused or stopped while the frame was being
      // captured and encoded: never fold into the previous event or write an
      // orphan asset when no event can be recorded.
      if (this.deps.canEmit && !this.deps.canEmit()) return false;

      // Explicit, user-driven captures are never deduped: a manual shot is
      // always wanted, and an annotation-exit shot MUST produce an asset so the
      // annotation event has a backing image. Only automatic capture (interaction
      // / nav / key-moment / error) is subject to near-duplicate suppression.
      const explicit = trigger === 'manual' || trigger === 'annotation';
      const last = this.lastShotByTab.get(tabId);
      if (!explicit && last !== undefined) {
        const deltaBits = hammingHex(ahash, last.ahash);
        if (deltaBits <= settings.screenshotDedupThreshold) {
          // Fold fresh DOM snapshot / validation alerts into the active shot
          // without storing duplicate JPEG bytes.
          if (this.deps.updateEvent) {
            const startEpoch = this.deps.sessionStart?.() ?? 0;
            const relT =
              startEpoch > 0
                ? Math.max(last.event.t, Date.now() - startEpoch)
                : last.event.t;
            const prevSuppressed = last.event.payload.suppressedCaptures ?? [];
            const nextSuppressed = [
              ...prevSuppressed,
              {
                t: relT,
                ahash,
                visualDeltaBits: deltaBits,
                ...(domSnapshot ? { domSnapshot } : {}),
              },
            ].slice(-MAX_SUPPRESSED_PER_SHOT);

            const updated: Extract<SessionEvent, { type: 'screenshot' }> = {
              ...last.event,
              payload: {
                ...last.event.payload,
                repeat: (last.event.payload.repeat ?? 1) + 1,
                suppressedCaptures: nextSuppressed,
              },
            };
            last.event = updated;
            this.deps.updateEvent(updated);
          }
          return true;
        }
      }

      const { assetId } = await this.deps.storeScreenshot(storeBase64);
      const emitted = this.deps.emit({
        type: 'screenshot',
        tabId,
        payload: {
          assetId,
          width,
          height,
          trigger,
          ahash,
          contextText,
          ...(domSnapshot ? { domSnapshot } : {}),
        },
      });
      if (!emitted || emitted.type !== 'screenshot') return false;
      this.lastShotByTab.set(tabId, { ahash, event: emitted });
      return true;
    } catch {
      /* screenshot failures are non-fatal to the recording */
      return false;
    }
  }

  /**
   * Immediately run any debounced interaction captures and await all in-flight
   * screenshot tasks (called before `stop()` flushes `EventWriter`).
   */
  async flushPending(): Promise<void> {
    const pending = Array.from(this.debounceTimers.entries());
    this.debounceTimers.clear();
    for (const [tabId, entry] of pending) {
      clearTimeout(entry.timer);
      void this.capture(tabId, entry.trigger);
    }
    if (this.inFlight.size > 0) {
      await Promise.allSettled(Array.from(this.inFlight));
    }
  }

  /** Clear pending timers and dedup state (session end / tab teardown). */
  reset(): void {
    for (const entry of this.debounceTimers.values()) {
      clearTimeout(entry.timer);
    }
    this.debounceTimers.clear();
    this.lastShotByTab.clear();
  }
}
