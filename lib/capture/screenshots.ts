/**
 * Screenshot scheduler: turns recorded events into de-duplicated screenshot
 * captures according to the session's `screenshotPolicy`.
 *
 * Runs in the background service worker. It asks the debugger for a JPEG, decodes
 * it to learn the dimensions, computes an average-hash to drop near-duplicates,
 * and (when the shot is novel) stores it and emits a `screenshot` event.
 */

import type {
  CaptureSettings,
  RawEvent,
  ScreenshotTrigger,
  SessionEvent,
} from '@/lib/session/types';
import { averageHashFromBlob, hammingHex } from '@/lib/util/hash';

export interface ScreenshotDeps {
  captureScreenshot: (
    tabId: number,
    quality: number,
  ) => Promise<{ data: string }>; // = DebuggerManager.captureScreenshot
  getSettings: () => CaptureSettings;
  emit: (raw: RawEvent) => void;
  storeScreenshot: (
    jpegBase64: string,
  ) => Promise<{ assetId: string; size: number }>;
  deleteAsset?: (assetId: string) => Promise<void> | void;
  onScreenshotAccepted?: (size: number) => void;
}

interface TabEpoch {
  cancelled: boolean;
  activeCaptures: number;
}

/** Per-tab debounce window for the `every-interaction` policy. */
const DEBOUNCE_MS = 500;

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
  new Set<SessionEvent['type']>(['tab-switch', 'tab-opened']);

/** Map an event type to the screenshot trigger it represents. */
function triggerForEvent(type: SessionEvent['type']): ScreenshotTrigger {
  if (type === 'nav' || type === 'spa-route') return 'nav';
  if (type === 'error' || type === 'net-request') return 'error';
  return 'interaction';
}

function triggerPriority(trigger: ScreenshotTrigger): number {
  if (trigger === 'error') return 3;
  if (trigger === 'nav') return 2;
  return 1;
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

export class ScreenshotScheduler {
  private readonly deps: ScreenshotDeps;

  /** Pending debounce timer per tab (every-interaction policy). */
  private readonly debounceTimers = new Map<
    number,
    ReturnType<typeof setTimeout>
  >();

  /** Last stored screenshot's average-hash per tab, for dedup. */
  private readonly lastHashByTab = new Map<number, string>();

  /** Tail promise of serialized captures per tab, preventing dedup races. */
  private readonly inFlightByTab = new Map<number, Promise<void>>();

  /** Coalesced automatic trigger waiting for an in-flight capture on the same tab. */
  private readonly pendingAutoByTab = new Map<number, ScreenshotTrigger>();

  /** Per-tab cancellation token for active captures (cleared on tab close / reset). */
  private readonly tabEpochs = new Map<number, TabEpoch>();

  /** Whether automatic screenshot scheduling is paused. */
  private paused = false;

  /** Incremented on `reset()` to invalidate all in-flight captures across sessions. */
  private generation = 0;

  /** Incremented on `pause()` and `reset()` to invalidate in-flight automatic captures. */
  private autoGeneration = 0;

  constructor(deps: ScreenshotDeps) {
    this.deps = deps;
  }

  /** Apply the active policy to a just-recorded event. */
  onEvent(e: SessionEvent): void {
    try {
      const tabId = e.tabId;
      if (typeof tabId !== 'number') return;

      if (e.type === 'tab-closed') {
        this.clearTab(tabId);
        return;
      }

      if (this.paused) return;

      const settings = this.deps.getSettings();
      const policy = settings.screenshotPolicy;
      if (policy === 'on-demand') return;

      if (policy === 'every-interaction') {
        if (!EVERY_INTERACTION_TYPES.has(e.type)) return;
        const trigger = triggerForEvent(e.type);
        const existing = this.debounceTimers.get(tabId);
        if (existing !== undefined) clearTimeout(existing);
        const timer = setTimeout(() => {
          this.debounceTimers.delete(tabId);
          this.enqueueAutoCapture(tabId, trigger);
        }, DEBOUNCE_MS);
        this.debounceTimers.set(tabId, timer);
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

      this.enqueueAutoCapture(tabId, triggerForEvent(e.type));
    } catch {
      /* never let scheduling break the capture funnel */
    }
  }

  /** Take a screenshot, serializing per tab and applying dedup before storing. */
  async capture(
    tabId: number,
    trigger: ScreenshotTrigger,
    contextText?: string,
  ): Promise<void> {
    const explicit = trigger === 'manual' || trigger === 'annotation';
    if (!explicit && this.paused) return;

    const gen = this.generation;
    const autoGen = this.autoGeneration;
    let epoch = this.tabEpochs.get(tabId);
    if (!epoch) {
      epoch = { cancelled: false, activeCaptures: 0 };
      this.tabEpochs.set(tabId, epoch);
    }
    epoch.activeCaptures += 1;

    const isStale = (): boolean =>
      gen !== this.generation ||
      epoch.cancelled ||
      (!explicit && (this.paused || autoGen !== this.autoGeneration));

    const prev = explicit ? undefined : this.inFlightByTab.get(tabId);
    const task = prev
      ? prev
          .catch(() => {})
          .then(() =>
            this.runCapture(tabId, trigger, explicit, contextText, isStale),
          )
      : this.runCapture(tabId, trigger, explicit, contextText, isStale);

    if (!explicit) {
      this.inFlightByTab.set(tabId, task);
    }

    try {
      await task;
    } finally {
      if (this.inFlightByTab.get(tabId) === task) {
        this.inFlightByTab.delete(tabId);
        const pendingTrigger = this.pendingAutoByTab.get(tabId);
        if (
          pendingTrigger !== undefined &&
          !this.paused &&
          !epoch.cancelled &&
          gen === this.generation
        ) {
          this.pendingAutoByTab.delete(tabId);
          this.enqueueAutoCapture(tabId, pendingTrigger);
        }
      }
      epoch.activeCaptures = Math.max(0, epoch.activeCaptures - 1);
      if (epoch.activeCaptures === 0 && this.tabEpochs.get(tabId) === epoch) {
        this.tabEpochs.delete(tabId);
      }
    }
  }

  /** Suspend automatic captures and cancel any pending or in-flight automatic work. */
  pause(): void {
    this.paused = true;
    this.autoGeneration += 1;
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    this.pendingAutoByTab.clear();
  }

  /** Re-enable automatic captures after a pause. */
  resume(): void {
    this.paused = false;
  }

  /** Drop pending timers, in-flight captures, and dedup state for a closed tab. */
  clearTab(tabId: number): void {
    const timer = this.debounceTimers.get(tabId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.debounceTimers.delete(tabId);
    }
    this.pendingAutoByTab.delete(tabId);
    this.lastHashByTab.delete(tabId);
    this.inFlightByTab.delete(tabId);
    const epoch = this.tabEpochs.get(tabId);
    if (epoch) {
      epoch.cancelled = true;
      this.tabEpochs.delete(tabId);
    }
  }

  /** Clear pending timers, in-flight captures, and dedup state (session end / reset). */
  reset(): void {
    this.paused = false;
    this.generation += 1;
    this.autoGeneration += 1;
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    this.pendingAutoByTab.clear();
    this.lastHashByTab.clear();
    this.inFlightByTab.clear();
    for (const epoch of this.tabEpochs.values()) {
      epoch.cancelled = true;
    }
    this.tabEpochs.clear();
  }

  private enqueueAutoCapture(tabId: number, trigger: ScreenshotTrigger): void {
    if (this.paused) return;
    if (this.inFlightByTab.has(tabId)) {
      const existing = this.pendingAutoByTab.get(tabId);
      if (!existing || triggerPriority(trigger) >= triggerPriority(existing)) {
        this.pendingAutoByTab.set(tabId, trigger);
      }
      return;
    }
    void this.capture(tabId, trigger);
  }

  private async runCapture(
    tabId: number,
    trigger: ScreenshotTrigger,
    explicit: boolean,
    contextText: string | undefined,
    isStale: () => boolean,
  ): Promise<void> {
    try {
      if (isStale()) return;

      const settings = this.deps.getSettings();
      const { data } = await this.deps.captureScreenshot(
        tabId,
        settings.screenshotQuality,
      );
      if (isStale()) return;

      const originalBlob = base64ToBlob(data, 'image/jpeg');
      const bitmap = await createImageBitmap(originalBlob);

      let storeBase64 = data;
      let storeBlob = originalBlob;
      let width: number;
      let height: number;
      try {
        if (isStale()) return;

        const srcW = bitmap.width;
        const srcH = bitmap.height;
        width = srcW;
        height = srcH;

        // Downscale retina/oversized shots before storing: they dominate the
        // exported session size. Anything within MAX_SHOT_DIM is kept verbatim to
        // avoid a needless (and lossy) re-encode.
        const longest = Math.max(srcW, srcH);
        if (longest > MAX_SHOT_DIM) {
          const scale = MAX_SHOT_DIM / longest;
          width = Math.max(1, Math.round(srcW * scale));
          height = Math.max(1, Math.round(srcH * scale));
          const canvas = new OffscreenCanvas(width, height);
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(bitmap, 0, 0, width, height);
            const quality = Math.min(
              1,
              Math.max(0, settings.screenshotQuality / 100),
            );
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
      } finally {
        bitmap.close();
      }
      if (isStale()) return;

      // Hash the image we actually store so dedup compares like-for-like.
      const ahash = await averageHashFromBlob(storeBlob);
      if (isStale()) return;

      // Explicit, user-driven captures are never deduped: a manual shot is
      // always wanted, and an annotation-exit shot MUST produce an asset so the
      // annotation event has a backing image. Only automatic capture (interaction
      // / nav / key-moment / error) is subject to near-duplicate suppression.
      const last = this.lastHashByTab.get(tabId);
      if (
        !explicit &&
        last !== undefined &&
        hammingHex(ahash, last) <= settings.screenshotDedupThreshold
      ) {
        return; // near-duplicate — drop without storing or emitting
      }

      const { assetId, size } = await this.deps.storeScreenshot(storeBase64);
      if (isStale()) {
        await this.deps.deleteAsset?.(assetId);
        return;
      }
      this.deps.onScreenshotAccepted?.(size);

      this.deps.emit({
        type: 'screenshot',
        tabId,
        payload: {
          assetId,
          width,
          height,
          trigger,
          ahash,
          contextText,
        },
      });
      this.lastHashByTab.set(tabId, ahash);
    } catch {
      /* screenshot failures are non-fatal to the recording */
    }
  }
}
