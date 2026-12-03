/**
 * Tracks tab lifecycle so a recording session can follow the user across tabs.
 *
 * Registers `chrome.tabs` listeners: a tab opened by a session tab is adopted
 * into the session; the active tab and closed tabs are reported to the caller.
 * `chrome.webNavigation.onCreatedNavigationTarget` covers tabs created without
 * an `openerTabId` (window.open with noopener, rel=noopener _blank links) —
 * both creation paths funnel through a pending-adoption guard so the double
 * fire for ordinary _blank links adopts only once.
 * A popup that opens blank keeps its opener until its first real navigation.
 */

export interface MultiTabDeps {
  isSessionTab: (tabId: number) => boolean;
  adopt: (tabId: number, openerTabId: number, urlHint: string) => Promise<void>;
  onActivated: (tabId: number) => void;
  onClosed: (tabId: number) => void;
}

function isBlankUrl(url: string): boolean {
  return /^about:blank(?:[?#]|$)/i.test(url);
}

export class MultiTabTracker {
  private readonly deps: MultiTabDeps;
  private started = false;

  private readonly openingTabs = new Map<number, number>();
  private readonly pendingAdopt = new Map<number, Promise<void>>();

  // Bound listener refs, kept so stop() can remove the exact same functions.
  private readonly onCreated = (tab: chrome.tabs.Tab): void => {
    const { id, openerTabId } = tab;
    if (id === undefined || openerTabId === undefined) return;
    this.onOpened(id, openerTabId, tab.pendingUrl || tab.url);
  };

  // Fires for tabs a session page opens even when Chrome omits openerTabId
  // (noopener). Carries the target URL, which the tab itself may not know yet.
  private readonly onCreatedNavTarget = (
    details: chrome.webNavigation.WebNavigationSourceCallbackDetails,
  ): void => {
    this.onOpened(details.tabId, details.sourceTabId, details.url);
  };

  private readonly onCommitted = (
    details: chrome.webNavigation.WebNavigationTransitionCallbackDetails,
  ): void => {
    if (details.frameId !== 0 || isBlankUrl(details.url)) return;
    const openerTabId = this.openingTabs.get(details.tabId);
    if (openerTabId !== undefined) {
      this.onOpened(details.tabId, openerTabId, details.url);
    }
  };

  private readonly onActivated = (
    info: chrome.tabs.TabActiveInfo,
  ): void => {
    this.deps.onActivated(info.tabId);
  };

  private readonly onRemoved = (
    tabId: number,
    _info: chrome.tabs.TabRemoveInfo,
  ): void => {
    this.openingTabs.delete(tabId);
    this.deps.onClosed(tabId);
  };

  constructor(deps: MultiTabDeps) {
    this.deps = deps;
  }

  private onOpened(tabId: number, openerTabId: number, url?: string): void {
    if (!this.deps.isSessionTab(openerTabId)) return;
    if (this.pendingAdopt.has(tabId) || this.deps.isSessionTab(tabId)) return;
    if (!url || isBlankUrl(url)) {
      this.openingTabs.set(tabId, openerTabId);
      return;
    }
    this.openingTabs.delete(tabId);
    if (!/^https?:\/\//i.test(url)) return;

    const adoption = this.deps.adopt(tabId, openerTabId, url)
      .catch(() => {})
      .finally(() => this.pendingAdopt.delete(tabId));
    this.pendingAdopt.set(tabId, adoption);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    chrome.tabs.onCreated.addListener(this.onCreated);
    chrome.tabs.onActivated.addListener(this.onActivated);
    chrome.tabs.onRemoved.addListener(this.onRemoved);
    chrome.webNavigation.onCreatedNavigationTarget.addListener(this.onCreatedNavTarget);
    chrome.webNavigation.onCommitted.addListener(this.onCommitted);
  }

  async stop(): Promise<void> {
    if (this.started) {
      this.started = false;
      chrome.tabs.onCreated.removeListener(this.onCreated);
      chrome.tabs.onActivated.removeListener(this.onActivated);
      chrome.tabs.onRemoved.removeListener(this.onRemoved);
      chrome.webNavigation.onCreatedNavigationTarget.removeListener(this.onCreatedNavTarget);
      chrome.webNavigation.onCommitted.removeListener(this.onCommitted);
      this.openingTabs.clear();
    }
    // Finish attaching before the caller flushes evidence and detaches tabs.
    await Promise.all(this.pendingAdopt.values());
  }
}
