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
      adopt: vi.fn(() => Promise.resolve()),
      onActivated: vi.fn<MultiTabDeps['onActivated']>(),
      onClosed: vi.fn<MultiTabDeps['onClosed']>(),
    };
    tracker = new MultiTabTracker(deps);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const flush = () => new Promise<void>((r) => setTimeout(r, 0));

  it('start() registers all listeners and stop() removes the same refs', async () => {
    tracker.start();
    expect(onCreated.listeners.size).toBe(1);
    expect(onActivated.listeners.size).toBe(1);
    expect(onRemoved.listeners.size).toBe(1);
    expect(onCreatedNavTarget.listeners.size).toBe(1);
    expect(onCommitted.listeners.size).toBe(1);

    await tracker.stop();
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
    onCreated.fire({ id: 5, openerTabId: 1, pendingUrl: 'https://x/' });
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
    onCreated.fire({ id: 6, openerTabId: 1, pendingUrl: 'https://x/' });
    await flush(); // no unhandled rejection
    onCreated.fire({ id: 6, openerTabId: 1, pendingUrl: 'https://x/' });
    expect(deps.adopt).toHaveBeenCalledTimes(2);
  });

  it('adopts a blank popup once when its top frame reaches a web page', () => {
    tracker.start();
    onCreated.fire({ id: 5, openerTabId: 1, pendingUrl: 'about:blank' });
    onCreatedNavTarget.fire({ tabId: 5, sourceTabId: 1, url: 'about:blank' });
    onCommitted.fire({ tabId: 5, frameId: 0, url: 'about:blank' });
    onCommitted.fire({ tabId: 5, frameId: 2, url: 'https://app.example/frame' });
    expect(deps.adopt).not.toHaveBeenCalled();

    onCommitted.fire({ tabId: 5, frameId: 0, url: 'https://app.example/checkout' });
    onCreatedNavTarget.fire({ tabId: 5, sourceTabId: 1, url: 'https://app.example/checkout' });
    expect(deps.adopt).toHaveBeenCalledExactlyOnceWith(5, 1, 'https://app.example/checkout');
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

  it('discards blank popups on stop and waits for in-flight adoption', async () => {
    let finishAdopt = () => {};
    deps.adopt.mockImplementation(() => new Promise<void>((resolve) => {
      finishAdopt = resolve;
    }));
    tracker.start();
    onCreated.fire({ id: 5, openerTabId: 1 });
    onCreated.fire({ id: 6, openerTabId: 1 });
    onCommitted.fire({ tabId: 6, frameId: 0, url: 'https://app.example/' });

    const onStopped = vi.fn();
    const stopped = tracker.stop().then(onStopped);
    await flush();
    expect(onStopped).not.toHaveBeenCalled();
    finishAdopt();
    await stopped;

    tracker.start();
    onCommitted.fire({ tabId: 5, frameId: 0, url: 'https://app.example/' });
    expect(deps.adopt).toHaveBeenCalledExactlyOnceWith(6, 1, 'https://app.example/');
  });

  it('forwards activation and removal, but not after stop()', async () => {
    tracker.start();
    onActivated.fire({ tabId: 3, windowId: 1 });
    onRemoved.fire(4, { windowId: 1, isWindowClosing: false });
    expect(deps.onActivated).toHaveBeenCalledTimes(1);
    expect(deps.onActivated).toHaveBeenCalledWith(3);
    expect(deps.onClosed).toHaveBeenCalledTimes(1);
    expect(deps.onClosed).toHaveBeenCalledWith(4);

    await tracker.stop();
    onActivated.fire({ tabId: 30, windowId: 1 });
    onRemoved.fire(40, { windowId: 1, isWindowClosing: false });
    expect(deps.onActivated).toHaveBeenCalledTimes(1);
    expect(deps.onClosed).toHaveBeenCalledTimes(1);
  });
});
