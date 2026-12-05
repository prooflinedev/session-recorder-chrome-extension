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

/** A new tab and the page hook's report of opening it must be this close in time. */
const PAIR_MS = 2_000;
/** How long a new tab may take to show the URL it is loading. */
const URL_WAIT_MS = 10_000;
/**
 * How long a match waits on another new tab that hasn't shown a URL yet. A
 * popup reports its URL at once; a blank tab the user opened never does, and
 * waiting longer would miss the popup's first page load.
 */
const RIVAL_WAIT_MS = 1_500;

/** A URL a new tab is heading to (not its initial blank page). */
function isDestination(url: string | undefined): url is string {
  return !!url && !/^about:/i.test(url);
}

/**
 * The same destination: equal URLs, fragment included (hash-routed apps put
 * the route there, so /#/help and /#/payroll are different pages).
 */
export function sameDestination(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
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
   * Safari reports neither openerTabId nor a URL in tabs.onCreated, and has no
   * onCreatedNavigationTarget. There, when the page hook sees a session page
   * open a tab (window.open or a new-tab link), the destination is expected;
   * tabs created without an opener are candidates. A candidate is adopted only
   * when its URL is exactly that destination, it was created within PAIR_MS of
   * the report (either may come first), and nothing else fits: two session
   * tabs asking for the same page, or two new tabs at the same page, adopt
   * nothing. A canceled link or blocked popup leaves an expectation that
   * expires unused.
   */
  private followByUrl = false;
  private expected: { openerTabId: number; url: string; at: number }[] = [];
  private readonly candidates = new Map<number, { createdAt: number; url?: string }>();

  // Bound listener refs, kept so stop() can remove the exact same functions.
  private readonly onCreated = (tab: chrome.tabs.Tab): void => {
    const { id, openerTabId } = tab;
    if (id !== undefined && openerTabId === undefined) {
      if (!this.followByUrl) return;
      const url = tab.pendingUrl ?? tab.url;
      this.candidates.set(id, { createdAt: Date.now(), ...(isDestination(url) ? { url } : {}) });
      this.resolve();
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
    const c = this.candidates.get(tabId);
    if (!c || c.url) return;
    const url = change.url ?? tab.url;
    if (!isDestination(url)) return;
    c.url = url;
    this.resolve();
  };

  /** Pair candidates with expected opens; adopt only unambiguous pairs. */
  private resolve(): void {
    this.prune();
    const pairs = (c: { createdAt: number; url?: string }) =>
      c.url ? this.expected.filter((e) => sameDestination(e.url, c.url!) && Math.abs(c.createdAt - e.at) <= PAIR_MS) : [];
    for (const [tabId, c] of [...this.candidates]) {
      if (!c.url) continue;
      const hits = pairs(c);
      if (!hits.length) {
        // No report can still arrive in time for this tab: forget it.
        if (Date.now() - c.createdAt > PAIR_MS) this.candidates.delete(tabId);
        continue;
      }
      // Another new tab from the same moment hasn't shown its URL yet: it may be
      // the one the page opened, so wait briefly for it (RIVAL_WAIT_MS).
      const undecided = [...this.candidates].some(
        ([id, o]) =>
          id !== tabId &&
          !o.url &&
          Date.now() - o.createdAt < RIVAL_WAIT_MS &&
          hits.some((h) => Math.abs(o.createdAt - h.at) <= PAIR_MS),
      );
      if (undecided) {
        this.scheduleResolve();
        continue;
      }
      const rivals = [...this.candidates].filter(([id, o]) => id !== tabId && pairs(o).some((h) => hits.includes(h)));
      const openers = new Set(hits.map((h) => h.openerTabId));
      if (openers.size !== 1 || rivals.length) {
        // Can't tell which tab was opened by which page: follow none of them.
        this.expected = this.expected.filter((e) => !hits.includes(e));
        this.candidates.delete(tabId);
        for (const [id] of rivals) this.candidates.delete(id);
        continue;
      }
      this.expected.splice(this.expected.indexOf(hits[0]!), 1);
      this.candidates.delete(tabId);
      this.requestAdopt(tabId, hits[0]!.openerTabId, c.url);
    }
  }

  private resolveTimer: ReturnType<typeof setTimeout> | undefined;

  /** Look again once undecided candidates have had time to show a URL. */
  private scheduleResolve(): void {
    if (this.resolveTimer !== undefined) return;
    this.resolveTimer = setTimeout(() => {
      this.resolveTimer = undefined;
      if (this.started) this.resolve();
    }, RIVAL_WAIT_MS + 50);
  }

  private prune(): void {
    const now = Date.now();
    this.expected = this.expected.filter((e) => now - e.at <= PAIR_MS + URL_WAIT_MS);
    for (const [id, c] of this.candidates) {
      // A tab that never showed a URL gives up after URL_WAIT_MS; one that did
      // may be waiting on such a tab, so it lasts as long as expectations do.
      const limit = c.url ? PAIR_MS + URL_WAIT_MS + 1000 : URL_WAIT_MS;
      if (now - c.createdAt > limit) this.candidates.delete(id);
    }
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
  expectOpenedTab(openerTabId: number, url: string): void {
    if (!this.followByUrl) return;
    this.expected.push({ openerTabId, url, at: Date.now() });
    this.resolve();
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    chrome.tabs.onCreated.addListener(this.onCreated);
    chrome.tabs.onActivated.addListener(this.onActivated);
    chrome.tabs.onRemoved.addListener(this.onRemoved);
    this.followByUrl = !chrome.webNavigation?.onCreatedNavigationTarget;
    if (this.followByUrl) addListenerIfPresent(chrome.tabs.onUpdated, this.onUpdated);
    // Missing in Safari; new tabs are still seen through tabs.onCreated.
    addListenerIfPresent(chrome.webNavigation?.onCreatedNavigationTarget, this.onCreatedNavTarget);
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.expected = [];
    this.candidates.clear();
    if (this.resolveTimer !== undefined) clearTimeout(this.resolveTimer);
    this.resolveTimer = undefined;
    removeListenerIfPresent(chrome.tabs.onUpdated, this.onUpdated);
    chrome.tabs.onCreated.removeListener(this.onCreated);
    chrome.tabs.onActivated.removeListener(this.onActivated);
    chrome.tabs.onRemoved.removeListener(this.onRemoved);
    removeListenerIfPresent(chrome.webNavigation?.onCreatedNavigationTarget, this.onCreatedNavTarget);
  }
}
