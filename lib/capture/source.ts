/**
 * Where deep capture (network, console, screenshots) comes from.
 *
 * The capturers parse Chrome DevTools Protocol events and issue CDP commands
 * (`Network.getResponseBody`, `Page.captureScreenshot`). In Chrome the source is
 * `chrome.debugger` (`DebuggerManager`). Browsers without it get another source
 * that speaks the same event shapes, so the capturers' assembly and redaction
 * logic is shared.
 */

import { capabilities } from '@/lib/platform';
import { DebuggerManager, type CdpEventHandler, type DetachHandler } from './debugger';

export type { CdpEventHandler, DetachHandler };

export interface CaptureSource {
  /** Start deep capture on a tab. Idempotent. Throws a readable `Error`. */
  attach(tabId: number): Promise<void>;
  /** Stop deep capture on a tab. Never throws. */
  detach(tabId: number): Promise<void>;
  isAttached(tabId: number): boolean;
  attachedTabs(): number[];
  /** Issue a CDP-shaped command against an attached tab. */
  send<T = Record<string, unknown>>(tabId: number, method: string, params?: object): Promise<T>;
  /** JPEG screenshot of the tab; `data` is base64 without a `data:` prefix. */
  captureScreenshot(tabId: number, quality: number): Promise<{ data: string }>;
  onEvent(h: CdpEventHandler): void;
  onDetach(h: DetachHandler): void;
  dispose(): void;
}

/**
 * The source for a browser with no deep-capture backend yet: every attach fails
 * with a readable reason, which the orchestrator records as degraded mode.
 */
export class UnavailableCaptureSource implements CaptureSource {
  constructor(private readonly reason: string) {}
  attach(_tabId: number): Promise<void> {
    return Promise.reject(new Error(this.reason));
  }
  detach(_tabId: number): Promise<void> {
    return Promise.resolve();
  }
  isAttached(_tabId: number): boolean {
    return false;
  }
  attachedTabs(): number[] {
    return [];
  }
  send<T>(_tabId: number, _method: string, _params?: object): Promise<T> {
    return Promise.reject(new Error(this.reason));
  }
  captureScreenshot(_tabId: number, _quality: number): Promise<{ data: string }> {
    return Promise.reject(new Error(this.reason));
  }
  onEvent(_h: CdpEventHandler): void {}
  onDetach(_h: DetachHandler): void {}
  dispose(): void {}
}

export const NO_DEEP_CAPTURE_REASON =
  'this browser has no debugger access for network and console capture';

/** The deep-capture source for this browser. */
export function createCaptureSource(): CaptureSource {
  if (capabilities.debugger()) return new DebuggerManager();
  return new UnavailableCaptureSource(NO_DEEP_CAPTURE_REASON);
}
