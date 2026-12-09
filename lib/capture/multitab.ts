/**
 * Tracks tab lifecycle so a recording session can follow the user across tabs.
 *
 * Registers `chrome.tabs` listeners: a tab opened by a session tab is adopted
 * into the session; the active tab and closed tabs are reported to the caller.
 * `chrome.webNavigation.onCreatedNavigationTarget` covers tabs created without
 * an `openerTabId` (window.open with noopener, rel=noopener _blank links) —
 * both creation paths funnel through a pending-adoption guard so the double
 * fire for ordinary _blank links adopts only once.
 * A popup's first nonblank top-frame commit can retry adoption if its creation
 * event arrived with a missing or stale destination.
 */

export interface MultiTabDeps {
  isSessionTab: (tabId: number) => boolean;
  adopt: (tabId: number, openerTabId: number, target: PopupTarget, signal: AbortSignal) => Promise<void>;
  onActivated: (tabId: number) => void;
  /** `wasOpening`: the tab was a popup still waiting to be adopted. */
  onClosed: (tabId: number, wasOpening: boolean) => void;
}

export function isBlankTabUrl(url: string | undefined): boolean {
  return !url || /^about:blank(?:[?#]|$)/i.test(url);
}

type PendingAdoption = {
  controller: AbortController;
  committedUrl?: string;
  /** Settles when this adopt() finishes or is aborted. */
  done: Promise<void>;
};
export type PopupTarget = { url: string; committed: boolean };

export class MultiTabTracker {
  private readonly deps: MultiTabDeps;
  private started = false;

  private readonly openingTabs = new Map<number, number>();
  private readonly pendingAdopt = new Map<number, PendingAdoption>();

  // Bound listener refs, kept so stop() can remove the exact same functions.
  private readonly onCreated = (tab: chrome.tabs.Tab): void => {
    const { id, openerTabId } = tab;
    if (id === undefined || openerTabId === undefined) return;
    this.onOpened(id, openerTabId, isBlankTabUrl(tab.pendingUrl) ? tab.url : tab.pendingUrl);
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
    if (details.frameId !== 0 || isBlankTabUrl(details.url)) return;
    const openerTabId = this.openingTabs.get(details.tabId);
    this.openingTabs.delete(details.tabId);
    if (openerTabId === undefined || !/^https?:\/\//i.test(details.url)) return;
    const pending = this.pendingAdopt.get(details.tabId);
    if (pending) pending.committedUrl = details.url;
    else this.requestAdopt(details.tabId, openerTabId, { url: details.url, committed: true });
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
    const wasOpening = this.openingTabs.delete(tabId);
    this.pendingAdopt.get(tabId)?.controller.abort();
    this.pendingAdopt.delete(tabId);
    this.deps.onClosed(tabId, wasOpening);
  };

  constructor(deps: MultiTabDeps) {
    this.deps = deps;
  }

  private onOpened(tabId: number, openerTabId: number, url?: string): void {
    if (!this.deps.isSessionTab(openerTabId)) return;
    if (this.pendingAdopt.has(tabId) || this.deps.isSessionTab(tabId)) return;
    this.openingTabs.set(tabId, openerTabId);
    if (url && !isBlankTabUrl(url)) this.requestAdopt(tabId, openerTabId, { url, committed: false });
  }

  private requestAdopt(tabId: number, openerTabId: number, target: PopupTarget): void {
    if (this.deps.isSessionTab(tabId)) return;
    const controller = new AbortController();
    const aborted = new Promise<void>((resolve) =>
      controller.signal.addEventListener('abort', () => resolve(), { once: true }),
    );
    const pending: PendingAdoption = { controller, done: aborted };
    this.pendingAdopt.set(tabId, pending);
    const adopting = this.deps.adopt(tabId, openerTabId, target, controller.signal)
      .catch(() => {})
      .finally(() => {
        if (controller.signal.aborted) return;
        this.pendingAdopt.delete(tabId);
        if (this.deps.isSessionTab(tabId)) this.openingTabs.delete(tabId);
        else if (pending.committedUrl) {
          this.requestAdopt(tabId, openerTabId, { url: pending.committedUrl, committed: true });
        }
      });
    pending.done = Promise.race([adopting, aborted]);
  }

  /**
   * Resolves once no adopt() is in flight, including retries started while
   * waiting. A tab joins the session only during its adopt(), so check this
   * before deciding that no session tab is left.
   */
  async settled(): Promise<void> {
    while (this.pendingAdopt.size > 0) {
      await Promise.all([...this.pendingAdopt.values()].map((p) => p.done));
    }
  }

  /**
   * Popups a session tab opened that have not been adopted yet, typically
   * still blank while their opener (or the popup itself) sets the location.
   * They are about to join, so they count as session tabs that are still open.
   */
  openingTabIds(): number[] {
    return [...this.openingTabs.keys()];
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

  stopAdopting(): void {
    chrome.tabs.onCreated.removeListener(this.onCreated);
    chrome.webNavigation.onCreatedNavigationTarget.removeListener(this.onCreatedNavTarget);
    chrome.webNavigation.onCommitted.removeListener(this.onCommitted);
    this.openingTabs.clear();
    for (const pending of this.pendingAdopt.values()) pending.controller.abort();
    this.pendingAdopt.clear();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.stopAdopting();
    chrome.tabs.onActivated.removeListener(this.onActivated);
    chrome.tabs.onRemoved.removeListener(this.onRemoved);
  }
}
