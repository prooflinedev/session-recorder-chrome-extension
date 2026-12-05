/**
 * Tracks tab lifecycle so a recording session can follow the user across tabs.
 *
 * Registers `chrome.tabs` listeners: a tab opened by a session tab is adopted
 * into the session; the active tab and closed tabs are reported to the caller.
 * `chrome.webNavigation.onCreatedNavigationTarget` covers tabs created without
 * an `openerTabId` (window.open with noopener, rel=noopener _blank links) —
 * both creation paths funnel through a pending-adoption guard so the double
 * fire for ordinary _blank links adopts only once.
 * `start()` attaches the listeners (storing bound refs) and `stop()` removes
 * them, so tracking can be toggled with the session lifecycle.
 */

import { addListenerIfPresent, removeListenerIfPresent } from '@/lib/platform';

/** How long an expected new tab may take to appear and show its URL. */
const EXPECT_MS = 10_000;

/** A URL a new tab is heading to (not its initial blank page). */
function isDestination(url: string): boolean {
  return !!url && !/^about:/i.test(url);
}

/** Same page: equal apart from the fragment. */
export function sameDestination(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    x.hash = '';
    y.hash = '';
    return x.href === y.href;
  } catch {
    return a === b;
  }
}

export interface MultiTabDeps {
  isSessionTab: (tabId: number) => boolean;
  adopt: (tabId: number, openerTabId?: number, urlHint?: string) => Promise<void>;
  onActivated: (tabId: number) => void;
  onClosed: (tabId: number) => void;
}

export class MultiTabTracker {
  private readonly deps: MultiTabDeps;
  private started = false;

  // Tabs with an adopt() in flight. tabs.onCreated and onCreatedNavigationTarget
  // both fire for ordinary _blank links, and adopt()'s own isSessionTab guard
  // only runs after its first await — so dedupe synchronously here.
  private readonly pendingAdopt = new Set<number>();

  /**
   * Safari reports neither openerTabId nor a URL in tabs.onCreated. When a
   * session page opens a tab (the page hook saw window.open or a new-tab link),
   * its destination is expected here; a tab created without an opener becomes
   * a candidate, and is adopted only once its URL matches exactly one
   * expectation. A canceled link or blocked popup therefore adopts nothing,
   * and neither does a tab the user opened meanwhile.
   */
  private expected: { openerTabId: number; url: string; until: number }[] = [];
  private readonly candidates = new Map<number, number>();

  // Bound listener refs, kept so stop() can remove the exact same functions.
  private readonly onCreated = (tab: chrome.tabs.Tab): void => {
    const { id, openerTabId } = tab;
    if (id !== undefined && openerTabId === undefined) {
      this.prune();
      if (!this.expected.length) return;
      const url = tab.pendingUrl ?? tab.url;
      if (url && isDestination(url)) this.match(id, url);
      else this.candidates.set(id, Date.now() + EXPECT_MS);
      return;
    }
    if (id === undefined || openerTabId === undefined) return;
    if (this.deps.isSessionTab(openerTabId)) {
      this.requestAdopt(id, openerTabId, tab.pendingUrl);
    }
  };

  // Fires for tabs a session page opens even when Chrome omits openerTabId
  // (noopener). Carries the target URL, which the tab itself may not know yet.
  private readonly onCreatedNavTarget = (
    details: chrome.webNavigation.WebNavigationSourceCallbackDetails,
  ): void => {
    if (this.deps.isSessionTab(details.sourceTabId)) {
      this.requestAdopt(details.tabId, details.sourceTabId, details.url);
    }
  };

  private readonly onUpdated = (tabId: number, change: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab): void => {
    if (!this.candidates.has(tabId)) return;
    const url = change.url ?? tab.url;
    if (url && isDestination(url)) this.match(tabId, url);
  };

  /** Adopt a candidate tab if its URL is the destination of one expected open. */
  private match(tabId: number, url: string): void {
    this.candidates.delete(tabId);
    this.prune();
    const hits = this.expected.filter((e) => sameDestination(e.url, url));
    if (!hits.length) return;
    const openers = new Set(hits.map((h) => h.openerTabId));
    if (openers.size !== 1) {
      // Two session tabs asked for the same page: can't tell which opened it.
      this.expected = this.expected.filter((e) => !hits.includes(e));
      return;
    }
    this.expected.splice(this.expected.indexOf(hits[0]!), 1);
    this.requestAdopt(tabId, hits[0]!.openerTabId, url);
  }

  private prune(): void {
    const now = Date.now();
    this.expected = this.expected.filter((e) => e.until >= now);
    for (const [id, until] of this.candidates) if (until < now) this.candidates.delete(id);
  }

  private readonly onActivated = (
    info: chrome.tabs.TabActiveInfo,
  ): void => {
    this.deps.onActivated(info.tabId);
  };

  private readonly onRemoved = (
    tabId: number,
    _info: chrome.tabs.TabRemoveInfo,
  ): void => {
    this.deps.onClosed(tabId);
  };

  constructor(deps: MultiTabDeps) {
    this.deps = deps;
  }

  private requestAdopt(tabId: number, openerTabId?: number, urlHint?: string): void {
    if (this.pendingAdopt.has(tabId)) return;
    this.pendingAdopt.add(tabId);
    // adopt() is async; swallow rejections so a failed adopt can't break the
    // listener (Chrome ignores the return value anyway).
    void Promise.resolve(this.deps.adopt(tabId, openerTabId, urlHint))
      .catch(() => {})
      .finally(() => this.pendingAdopt.delete(tabId));
  }

  /** A session tab is opening `url` in a new tab (Safari; see `expected`). */
  expectOpenedTab(openerTabId: number, url: string, windowMs = EXPECT_MS): void {
    this.prune();
    this.expected.push({ openerTabId, url, until: Date.now() + windowMs });
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    chrome.tabs.onCreated.addListener(this.onCreated);
    chrome.tabs.onActivated.addListener(this.onActivated);
    chrome.tabs.onRemoved.addListener(this.onRemoved);
    addListenerIfPresent(chrome.tabs.onUpdated, this.onUpdated);
    // Missing in Safari; new tabs are still seen through tabs.onCreated.
    addListenerIfPresent(chrome.webNavigation?.onCreatedNavigationTarget, this.onCreatedNavTarget);
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.expected = [];
    this.candidates.clear();
    removeListenerIfPresent(chrome.tabs.onUpdated, this.onUpdated);
    chrome.tabs.onCreated.removeListener(this.onCreated);
    chrome.tabs.onActivated.removeListener(this.onActivated);
    chrome.tabs.onRemoved.removeListener(this.onRemoved);
    removeListenerIfPresent(chrome.webNavigation?.onCreatedNavigationTarget, this.onCreatedNavTarget);
  }
}
