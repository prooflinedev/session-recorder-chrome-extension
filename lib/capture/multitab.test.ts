import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MultiTabTracker, type MultiTabDeps } from './multitab';

/** Minimal chrome.events.Event fake that records its listeners. */
function fakeEvent() {
  const listeners = new Set<(...args: unknown[]) => void>();
  return {
    listeners,
    addListener: vi.fn((fn: (...args: unknown[]) => void) => listeners.add(fn)),
    removeListener: vi.fn((fn: (...args: unknown[]) => void) => listeners.delete(fn)),
    fire(...args: unknown[]) {
      for (const fn of [...listeners]) fn(...args);
    },
  };
}

type FakeEvent = ReturnType<typeof fakeEvent>;

describe('MultiTabTracker', () => {
  let onCreated: FakeEvent;
  let onActivated: FakeEvent;
  let onRemoved: FakeEvent;
  let onCreatedNavTarget: FakeEvent;
  let deps: {
    isSessionTab: ReturnType<typeof vi.fn>;
    adopt: ReturnType<typeof vi.fn>;
    onActivated: ReturnType<typeof vi.fn>;
    onClosed: ReturnType<typeof vi.fn>;
  };
  let tracker: MultiTabTracker;

  beforeEach(() => {
    onCreated = fakeEvent();
    onActivated = fakeEvent();
    onRemoved = fakeEvent();
    onCreatedNavTarget = fakeEvent();
    vi.stubGlobal('chrome', {
      tabs: { onCreated, onActivated, onRemoved },
      webNavigation: { onCreatedNavigationTarget: onCreatedNavTarget },
    });
    deps = {
      isSessionTab: vi.fn((id: number) => id === 1),
      adopt: vi.fn(() => Promise.resolve()),
      onActivated: vi.fn(),
      onClosed: vi.fn(),
    };
    tracker = new MultiTabTracker(deps as unknown as MultiTabDeps);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const flush = () => new Promise<void>((r) => setTimeout(r, 0));

  it('start() registers all four listeners and stop() removes the same refs', () => {
    tracker.start();
    expect(onCreated.listeners.size).toBe(1);
    expect(onActivated.listeners.size).toBe(1);
    expect(onRemoved.listeners.size).toBe(1);
    expect(onCreatedNavTarget.listeners.size).toBe(1);

    tracker.stop();
    expect(onCreated.listeners.size).toBe(0);
    expect(onActivated.listeners.size).toBe(0);
    expect(onRemoved.listeners.size).toBe(0);
    expect(onCreatedNavTarget.listeners.size).toBe(0);
    // Removal used the exact refs that were added.
    expect(onCreated.removeListener).toHaveBeenCalledWith(
      onCreated.addListener.mock.calls[0]![0],
    );
    expect(onCreatedNavTarget.removeListener).toHaveBeenCalledWith(
      onCreatedNavTarget.addListener.mock.calls[0]![0],
    );
  });

  it('adopts a created tab whose opener is a session tab, passing pendingUrl', () => {
    tracker.start();
    onCreated.fire({ id: 7, openerTabId: 1, pendingUrl: 'https://app.example/next' });
    expect(deps.adopt).toHaveBeenCalledTimes(1);
    expect(deps.adopt).toHaveBeenCalledWith(7, 1, 'https://app.example/next');
  });

  it('ignores created tabs without an opener or with a non-session opener', () => {
    tracker.start();
    onCreated.fire({ id: 7 });
    onCreated.fire({ id: 8, openerTabId: 99 });
    expect(deps.adopt).not.toHaveBeenCalled();
  });

  it('adopts via onCreatedNavigationTarget when the source is a session tab (noopener)', () => {
    tracker.start();
    onCreatedNavTarget.fire({ sourceTabId: 1, tabId: 9, url: 'https://app.example/pop' });
    expect(deps.adopt).toHaveBeenCalledTimes(1);
    expect(deps.adopt).toHaveBeenCalledWith(9, 1, 'https://app.example/pop');
  });

  it('ignores onCreatedNavigationTarget from non-session source tabs', () => {
    tracker.start();
    onCreatedNavTarget.fire({ sourceTabId: 42, tabId: 9, url: 'https://x/' });
    expect(deps.adopt).not.toHaveBeenCalled();
  });

  it('dedupes the onCreated + onCreatedNavigationTarget double fire for the same tab', async () => {
    let resolveAdopt: () => void = () => {};
    deps.adopt.mockImplementation(
      () => new Promise<void>((r) => (resolveAdopt = r)),
    );
    tracker.start();
    onCreated.fire({ id: 5, openerTabId: 1 });
    onCreatedNavTarget.fire({ sourceTabId: 1, tabId: 5, url: 'https://x/' });
    expect(deps.adopt).toHaveBeenCalledTimes(1);

    // Once the first adopt settles the guard clears, so a later creation event
    // for a reused id (still not a session tab) may adopt again.
    resolveAdopt();
    await flush();
    onCreatedNavTarget.fire({ sourceTabId: 1, tabId: 5, url: 'https://x/' });
    expect(deps.adopt).toHaveBeenCalledTimes(2);
  });

  it('swallows a rejecting adopt and clears the pending guard', async () => {
    deps.adopt.mockRejectedValueOnce(new Error('boom'));
    tracker.start();
    onCreated.fire({ id: 6, openerTabId: 1 });
    await flush(); // no unhandled rejection
    onCreated.fire({ id: 6, openerTabId: 1 });
    expect(deps.adopt).toHaveBeenCalledTimes(2);
  });

  it('forwards activation and removal, but not after stop()', () => {
    tracker.start();
    onActivated.fire({ tabId: 3, windowId: 1 });
    onRemoved.fire(4, { windowId: 1, isWindowClosing: false });
    expect(deps.onActivated).toHaveBeenCalledTimes(1);
    expect(deps.onActivated).toHaveBeenCalledWith(3);
    expect(deps.onClosed).toHaveBeenCalledTimes(1);
    expect(deps.onClosed).toHaveBeenCalledWith(4);

    tracker.stop();
    onActivated.fire({ tabId: 30, windowId: 1 });
    onRemoved.fire(40, { windowId: 1, isWindowClosing: false });
    expect(deps.onActivated).toHaveBeenCalledTimes(1);
    expect(deps.onClosed).toHaveBeenCalledTimes(1);
  });

  it('starts and stops without onCreatedNavigationTarget (Safari)', () => {
    vi.stubGlobal('chrome', { tabs: { onCreated, onActivated, onRemoved }, webNavigation: {} });
    const t = new MultiTabTracker(deps as unknown as MultiTabDeps);
    expect(() => t.start()).not.toThrow();
    expect(onCreated.addListener).toHaveBeenCalled();
    expect(() => t.stop()).not.toThrow();
  });

  describe('Safari: new tabs without an opener', () => {
    let onUpdated: FakeEvent;
    beforeEach(() => {
      vi.useFakeTimers();
      onUpdated = fakeEvent();
      vi.stubGlobal('chrome', { tabs: { onCreated, onActivated, onRemoved, onUpdated }, webNavigation: {} });
      tracker = new MultiTabTracker(deps as unknown as MultiTabDeps);
      tracker.start();
    });
    afterEach(() => vi.useRealTimers());

    const url = (id: number, u: string) => onUpdated.fire(id, { url: u }, { id, url: u });

    it('adopts the tab once its URL is the expected destination', () => {
      tracker.expectOpenedTab(1, 'https://b.test/doc');
      onCreated.fire({ id: 30 });
      url(30, 'about:blank');
      expect(deps.adopt).not.toHaveBeenCalled();
      url(30, 'https://b.test/doc');
      expect(deps.adopt).toHaveBeenCalledWith(30, 1, 'https://b.test/doc');
    });

    it('pairs them when Safari announces the tab before the page reports the open', () => {
      onCreated.fire({ id: 31 });
      vi.advanceTimersByTime(300);
      tracker.expectOpenedTab(1, 'https://b.test/doc');
      url(31, 'https://b.test/doc');
      expect(deps.adopt).toHaveBeenCalledWith(31, 1, 'https://b.test/doc');
    });

    it('keeps hash routes apart', () => {
      tracker.expectOpenedTab(1, 'https://app.test/#/help');
      onCreated.fire({ id: 32, pendingUrl: 'https://app.test/#/payroll' });
      expect(deps.adopt).not.toHaveBeenCalled();
    });

    it('never adopts a tab opened well after a canceled link or blocked popup', () => {
      tracker.expectOpenedTab(1, 'https://b.test/doc');
      vi.advanceTimersByTime(3_000);
      onCreated.fire({ id: 33, pendingUrl: 'https://b.test/doc' });
      expect(deps.adopt).not.toHaveBeenCalled();
    });

    it('adopts nothing when two session tabs expect the same page', () => {
      tracker.expectOpenedTab(1, 'https://b.test/doc');
      tracker.expectOpenedTab(2, 'https://b.test/doc');
      onCreated.fire({ id: 34, pendingUrl: 'https://b.test/doc' });
      expect(deps.adopt).not.toHaveBeenCalled();
    });

    it('waits for another new tab of the same moment before adopting', () => {
      onCreated.fire({ id: 37 });
      onCreated.fire({ id: 38 });
      tracker.expectOpenedTab(1, 'https://b.test/doc');
      url(37, 'https://b.test/doc');
      expect(deps.adopt).not.toHaveBeenCalled(); // 38 could still be it
      url(38, 'https://b.test/doc');
      expect(deps.adopt).not.toHaveBeenCalled(); // both fit: ambiguous
    });

    it('adopts once the other new tab shows a different page', () => {
      onCreated.fire({ id: 39 });
      onCreated.fire({ id: 40 });
      tracker.expectOpenedTab(1, 'https://b.test/doc');
      url(39, 'https://b.test/doc');
      url(40, 'https://elsewhere.test/');
      tracker.expectOpenedTab(2, 'https://x.test/'); // any later event re-checks
      expect(deps.adopt).toHaveBeenCalledWith(39, 1, 'https://b.test/doc');
    });

    it('adopts after the other new tab never shows a URL', () => {
      onCreated.fire({ id: 41 });
      onCreated.fire({ id: 42 });
      tracker.expectOpenedTab(1, 'https://b.test/doc');
      url(41, 'https://b.test/doc');
      vi.advanceTimersByTime(1_000);
      expect(deps.adopt).not.toHaveBeenCalled();
      vi.advanceTimersByTime(600); // a blank rival holds the match for 1.5 s at most
      expect(deps.adopt).toHaveBeenCalledWith(41, 1, 'https://b.test/doc');
    });

    it('adopts nothing when two new tabs show the expected page', () => {
      onCreated.fire({ id: 35 });
      onCreated.fire({ id: 36 });
      url(35, 'https://b.test/doc');
      url(36, 'https://b.test/doc');
      tracker.expectOpenedTab(1, 'https://b.test/doc');
      expect(deps.adopt).not.toHaveBeenCalled();
    });
  });

  it('ignores expected opens in Chrome, which reports openers itself', () => {
    tracker.start();
    tracker.expectOpenedTab(1, 'https://b.test/');
    onCreated.fire({ id: 30, pendingUrl: 'https://b.test/' });
    expect(deps.adopt).not.toHaveBeenCalled();
  });
});
