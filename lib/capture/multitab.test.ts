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
  let onCommitted: FakeEvent;
  let deps: {
    isSessionTab: ReturnType<typeof vi.fn<MultiTabDeps['isSessionTab']>>;
    adopt: ReturnType<typeof vi.fn<MultiTabDeps['adopt']>>;
    onActivated: ReturnType<typeof vi.fn<MultiTabDeps['onActivated']>>;
    onClosed: ReturnType<typeof vi.fn<MultiTabDeps['onClosed']>>;
  };
  let tracker: MultiTabTracker;

  beforeEach(() => {
    onCreated = fakeEvent();
    onActivated = fakeEvent();
    onRemoved = fakeEvent();
    onCreatedNavTarget = fakeEvent();
    onCommitted = fakeEvent();
    vi.stubGlobal('chrome', {
      tabs: { onCreated, onActivated, onRemoved },
      webNavigation: { onCreatedNavigationTarget: onCreatedNavTarget, onCommitted },
    });
    deps = {
      isSessionTab: vi.fn((id: number) => id === 1),
      adopt: vi.fn<MultiTabDeps['adopt']>(() => Promise.resolve()),
      onActivated: vi.fn<MultiTabDeps['onActivated']>(),
      onClosed: vi.fn<MultiTabDeps['onClosed']>(),
    };
    tracker = new MultiTabTracker(deps);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const flush = () => new Promise<void>((r) => setTimeout(r, 0));

  it('start() registers all listeners and stop() removes the same refs', () => {
    tracker.start();
    expect(onCreated.listeners.size).toBe(1);
    expect(onActivated.listeners.size).toBe(1);
    expect(onRemoved.listeners.size).toBe(1);
    expect(onCreatedNavTarget.listeners.size).toBe(1);
    expect(onCommitted.listeners.size).toBe(1);

    tracker.stop();
    expect(onCreated.listeners.size).toBe(0);
    expect(onActivated.listeners.size).toBe(0);
    expect(onRemoved.listeners.size).toBe(0);
    expect(onCreatedNavTarget.listeners.size).toBe(0);
    expect(onCommitted.listeners.size).toBe(0);
    // Removal used the exact refs that were added.
    expect(onCreated.removeListener).toHaveBeenCalledWith(
      onCreated.addListener.mock.calls[0]![0],
    );
    expect(onCreatedNavTarget.removeListener).toHaveBeenCalledWith(
      onCreatedNavTarget.addListener.mock.calls[0]![0],
    );
  });

  it('adopts a created tab whose opener is a session tab, passing the web destination', () => {
    tracker.start();
    onCreated.fire({ id: 7, openerTabId: 1, pendingUrl: 'about:blank', url: 'https://app.example/next' });
    expect(deps.adopt).toHaveBeenCalledExactlyOnceWith(
      7, 1, { url: 'https://app.example/next', committed: false }, expect.any(AbortSignal),
    );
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
    expect(deps.adopt).toHaveBeenCalledWith(
      9, 1, { url: 'https://app.example/pop', committed: false }, expect.any(AbortSignal),
    );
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
    onCreated.fire({ id: 5, openerTabId: 1, pendingUrl: 'https://x/' });
    onCreatedNavTarget.fire({ sourceTabId: 1, tabId: 5, url: 'https://x/' });
    expect(deps.adopt).toHaveBeenCalledTimes(1);

    deps.isSessionTab.mockImplementation((id) => id === 1 || id === 5);
    resolveAdopt();
    await flush();
    onCreatedNavTarget.fire({ sourceTabId: 1, tabId: 5, url: 'https://x/' });
    expect(deps.adopt).toHaveBeenCalledTimes(1);
  });

  it('swallows a rejecting adopt and clears the pending guard', async () => {
    deps.adopt.mockRejectedValueOnce(new Error('boom'));
    tracker.start();
    onCreated.fire({ id: 6, openerTabId: 1, pendingUrl: 'https://x/' });
    await flush(); // no unhandled rejection
    onCreated.fire({ id: 6, openerTabId: 1, pendingUrl: 'https://x/' });
    expect(deps.adopt).toHaveBeenCalledTimes(2);
  });

  it('settled() waits for every adopt in flight, including retries started meanwhile', async () => {
    const resolvers: Array<() => void> = [];
    deps.adopt.mockImplementation(() => new Promise<void>((r) => resolvers.push(r)));
    tracker.start();
    onCreated.fire({ id: 7, openerTabId: 1, pendingUrl: 'file:///checkout.html' });
    let done = false;
    const settled = tracker.settled().then(() => (done = true));

    // The commit lands during the first attempt, so a second one follows it.
    onCommitted.fire({ tabId: 7, frameId: 0, url: 'https://app.example/checkout' });
    resolvers[0]!();
    await flush();
    expect(deps.adopt).toHaveBeenCalledTimes(2);
    expect(done).toBe(false);

    resolvers[1]!();
    await settled;
    expect(done).toBe(true);
  });

  it('settled() resolves at once with nothing in flight', async () => {
    await expect(tracker.settled()).resolves.toBeUndefined();
  });

  it('settled() does not wait for an adopt that was cancelled', async () => {
    deps.adopt.mockImplementation(() => new Promise<void>(() => {}));
    tracker.start();
    onCreated.fire({ id: 7, openerTabId: 1, pendingUrl: 'https://app.example/' });
    const settled = tracker.settled();
    onRemoved.fire(7, { windowId: 1, isWindowClosing: false });
    await expect(settled).resolves.toBeUndefined();
  });

  it('lists blank popups waiting for a URL until they are adopted or closed', async () => {
    tracker.start();
    onCreated.fire({ id: 5, openerTabId: 1 });
    onCreatedNavTarget.fire({ tabId: 6, sourceTabId: 1, url: 'about:blank' });
    onCreated.fire({ id: 7, openerTabId: 2 });
    expect(tracker.openingTabIds().sort()).toEqual([5, 6]);

    deps.isSessionTab.mockImplementation((id: number) => id === 1 || id === 5);
    onCommitted.fire({ tabId: 5, frameId: 0, url: 'https://app.example/' });
    await tracker.settled();
    expect(tracker.openingTabIds()).toEqual([6]);

    onRemoved.fire(6, { windowId: 1, isWindowClosing: false });
    expect(deps.onClosed).toHaveBeenLastCalledWith(6, true);
    expect(tracker.openingTabIds()).toEqual([]);
    onRemoved.fire(5, { windowId: 1, isWindowClosing: false });
    expect(deps.onClosed).toHaveBeenLastCalledWith(5, false);
  });

  it('adopts a blank popup reported only by navigation-target when its top frame commits', () => {
    tracker.start();
    onCreatedNavTarget.fire({ tabId: 5, sourceTabId: 1, url: 'about:blank' });
    onCommitted.fire({ tabId: 5, frameId: 0, url: 'about:blank' });
    onCommitted.fire({ tabId: 5, frameId: 2, url: 'https://app.example/frame' });
    expect(deps.adopt).not.toHaveBeenCalled();

    onCommitted.fire({ tabId: 5, frameId: 0, url: 'https://app.example/checkout' });
    expect(deps.adopt).toHaveBeenCalledExactlyOnceWith(
      5, 1, { url: 'https://app.example/checkout', committed: true }, expect.any(AbortSignal),
    );
  });

  it('retries an unresolved creation hint with the web commit that arrived during adoption', async () => {
    let finishAdopt = () => {};
    deps.adopt.mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishAdopt = resolve;
    }));
    tracker.start();
    onCreated.fire({ id: 5, openerTabId: 1, pendingUrl: 'file:///checkout.html' });
    expect(deps.adopt).toHaveBeenCalledExactlyOnceWith(
      5, 1, { url: 'file:///checkout.html', committed: false }, expect.any(AbortSignal),
    );
    onCommitted.fire({ tabId: 5, frameId: 0, url: 'https://app.example/checkout' });
    expect(deps.adopt).toHaveBeenCalledTimes(1);
    finishAdopt();
    await flush();
    expect(deps.adopt).toHaveBeenNthCalledWith(
      2, 5, 1, { url: 'https://app.example/checkout', committed: true }, expect.any(AbortSignal),
    );
  });

  it('ignores web commits from unrelated, closed, or non-web popups', () => {
    tracker.start();
    onCreated.fire({ id: 5, openerTabId: 2, pendingUrl: 'about:blank' });
    onCreated.fire({ id: 6, openerTabId: 1 });
    onRemoved.fire(6, { windowId: 1, isWindowClosing: false });
    onCreatedNavTarget.fire({ tabId: 7, sourceTabId: 1, url: 'about:blank' });
    onCommitted.fire({ tabId: 7, frameId: 0, url: 'chrome://settings' });
    for (const tabId of [5, 6, 7]) {
      onCommitted.fire({ tabId, frameId: 0, url: 'https://app.example/' });
    }
    expect(deps.adopt).not.toHaveBeenCalled();
  });

  it('cancels every unfinished adoption on close or stop', async () => {
    const resolvers: Array<() => void> = [];
    deps.adopt.mockImplementation(() => new Promise<void>((resolve) => resolvers.push(resolve)));
    tracker.start();
    onCreated.fire({ id: 5, openerTabId: 1 });
    for (const id of [6, 7, 8]) {
      onCreated.fire({ id, openerTabId: 1, pendingUrl: 'https://app.example/' });
      onCommitted.fire({ tabId: id, frameId: 0, url: 'https://app.example/' });
    }
    onRemoved.fire(6, { windowId: 1, isWindowClosing: false });
    expect(deps.adopt.mock.calls.map(([, , , signal]) => signal.aborted)).toEqual([true, false, false]);

    tracker.stopAdopting();
    expect(deps.adopt.mock.calls.map(([, , , signal]) => signal.aborted)).toEqual([true, true, true]);
    onCreated.fire({ id: 9, openerTabId: 1, pendingUrl: 'https://app.example/' });
    onRemoved.fire(7, { windowId: 1, isWindowClosing: false });
    expect(deps.onClosed).toHaveBeenLastCalledWith(7, false);
    tracker.stop();
    tracker.start();
    onCommitted.fire({ tabId: 5, frameId: 0, url: 'https://app.example/' });
    for (const resolve of resolvers) resolve();
    await flush();
    expect(deps.adopt).toHaveBeenCalledTimes(3);
  });

  it('forwards activation and removal, but not after stop()', () => {
    tracker.start();
    onActivated.fire({ tabId: 3, windowId: 1 });
    onRemoved.fire(4, { windowId: 1, isWindowClosing: false });
    expect(deps.onActivated).toHaveBeenCalledTimes(1);
    expect(deps.onActivated).toHaveBeenCalledWith(3);
    expect(deps.onClosed).toHaveBeenCalledTimes(1);
    expect(deps.onClosed).toHaveBeenCalledWith(4, false);

    tracker.stop();
    onActivated.fire({ tabId: 30, windowId: 1 });
    onRemoved.fire(40, { windowId: 1, isWindowClosing: false });
    expect(deps.onActivated).toHaveBeenCalledTimes(1);
    expect(deps.onClosed).toHaveBeenCalledTimes(1);
  });
});
