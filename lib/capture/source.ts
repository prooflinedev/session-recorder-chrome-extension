/**
 * Where deep capture (network, console, screenshots) comes from.
 *
 * The capturers parse Chrome DevTools Protocol events and issue CDP commands
 * (`Network.getResponseBody`, `Page.captureScreenshot`). In Chrome the source is
 * `chrome.debugger` (`DebuggerManager`). Browsers without it get another source
 * that speaks the same event shapes, so the capturers' assembly and redaction
 * logic is shared. Browsers without it (Safari) use `PageCaptureSource`, fed by
 * a hook in the page's own JavaScript world.
 */

import { capabilities } from '@/lib/platform';
import { DebuggerManager, type CdpEventHandler, type DetachHandler } from './debugger';
import { PageCaptureSource, type PageCaptureDeps } from './page-source';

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

/** The deep-capture source for this browser: the debugger, else the page hook. */
export function createCaptureSource(pageDeps: PageCaptureDeps): CaptureSource {
  if (capabilities.debugger()) return new DebuggerManager();
  return new PageCaptureSource(pageDeps);
}
