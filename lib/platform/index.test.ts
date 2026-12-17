// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addListenerIfPresent,
  capabilities,
  openRecorderUI,
  recorderTargetFromSearch,
  recorderWindowOpen,
  removeListenerIfPresent,
  restrictStorageToTrustedContexts,
  saveBlob,
} from './index';

let session: Record<string, unknown> = {};

/** Roughly what Safari 27 exposes (measured in the Phase 0 spike). */
function safariLike() {
  return {
    runtime: { getURL: (p: string) => `safari-web-extension://id/${p}`, sendMessage: vi.fn(async () => undefined) },
    storage: {
      local: { get: vi.fn(), set: vi.fn() },
      session: { get: vi.fn(async () => ({ ...session })), set: vi.fn(async (v: object) => Object.assign(session, v)) },
    },
    tabs: {},
    windows: {
      create: vi.fn(async () => ({ id: 9 })),
      update: vi.fn(async () => ({})),
      get: vi.fn(async (id: number) => (id === 9 ? { id } : Promise.reject(new Error('No window')))),
    },
    webNavigation: { onCommitted: { addListener: vi.fn(), removeListener: vi.fn() } },
  };
}

function chromeLike() {
  return {
    ...safariLike(),
    debugger: { attach: vi.fn() },
    sidePanel: { open: vi.fn(async () => {}) },
    offscreen: { createDocument: vi.fn() },
    tabCapture: { getMediaStreamId: vi.fn() },
    downloads: { download: vi.fn(async () => 1) },
    storage: { local: { get: vi.fn(), set: vi.fn(), setAccessLevel: vi.fn(async () => {}) }, session: { get: vi.fn(), set: vi.fn() } },
  };
}

beforeEach(() => {
  session = {};
  vi.useFakeTimers();
  URL.createObjectURL = vi.fn(() => 'blob:test');
  URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('capabilities', () => {
  it('reports every Chrome-only API in Chrome', () => {
    vi.stubGlobal('chrome', chromeLike());
    expect(Object.values(capabilities).map((c) => c())).toEqual([true, true, true, true, true, true, true]);
  });

  it('reports none of them in Safari', () => {
    vi.stubGlobal('chrome', safariLike());
    expect(Object.values(capabilities).map((c) => c())).toEqual([false, false, false, false, false, false, false]);
  });
});

describe('restrictStorageToTrustedContexts', () => {
  it('sets the access level where supported', async () => {
    const c = chromeLike();
    vi.stubGlobal('chrome', c);
    await expect(restrictStorageToTrustedContexts()).resolves.toBe(true);
    expect(c.storage.local.setAccessLevel).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });
  });

  it('is a no-op where unsupported', async () => {
    vi.stubGlobal('chrome', safariLike());
    await expect(restrictStorageToTrustedContexts()).resolves.toBe(false);
  });
});

describe('saveBlob', () => {
  it('uses the downloads API in Chrome and revokes the URL later', async () => {
    const c = chromeLike();
    vi.stubGlobal('chrome', c);
    await saveBlob(new Blob(['x']), 'a.zip');
    expect(c.downloads.download).toHaveBeenCalledWith({ url: 'blob:test', filename: 'a.zip' });
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:test');
  });

  it('clicks a temporary download link without the downloads API', async () => {
    vi.stubGlobal('chrome', safariLike());
    const clicked: HTMLAnchorElement[] = [];
    const spy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push(this);
    });
    await saveBlob(new Blob(['x']), 'b.zip');
    expect(clicked).toHaveLength(1);
    expect(clicked[0]?.download).toBe('b.zip');
    expect(clicked[0]?.href).toBe('blob:test');
    expect(document.querySelector('a[download]')).toBeNull();
    spy.mockRestore();
  });
});

describe('listeners on events that may be missing', () => {
  it('adds and removes when the event exists, and skips when it does not', () => {
    const ev = { addListener: vi.fn(), removeListener: vi.fn() };
    const fn = () => {};
    expect(addListenerIfPresent(ev, fn)).toBe(true);
    removeListenerIfPresent(ev, fn);
    expect(ev.addListener).toHaveBeenCalledWith(fn);
    expect(ev.removeListener).toHaveBeenCalledWith(fn);
    expect(addListenerIfPresent(undefined, fn)).toBe(false);
    expect(() => removeListenerIfPresent(undefined, fn)).not.toThrow();
  });
});

describe('openRecorderUI', () => {
  it('opens the side panel in Chrome synchronously, inside the click', async () => {
    const c = chromeLike();
    vi.stubGlobal('chrome', c);
    const pending = openRecorderUI({ id: 5, windowId: 1 });
    // Chrome rejects sidePanel.open once the click handler has returned.
    expect(c.sidePanel.open).toHaveBeenCalledWith({ tabId: 5 });
    await pending;
    expect(c.windows.create).not.toHaveBeenCalled();
  });

  it('opens the recorder page in a window for that tab elsewhere', async () => {
    const c = safariLike();
    vi.stubGlobal('chrome', c);
    await openRecorderUI({ id: 5, windowId: 1 });
    expect(c.windows.create).toHaveBeenCalledWith(expect.objectContaining({
      url: 'safari-web-extension://id/sidepanel.html?tabId=5',
      type: 'popup',
    }));
  });

  it('does nothing without a tab id', async () => {
    const c = safariLike();
    vi.stubGlobal('chrome', c);
    await openRecorderUI({});
    expect(c.windows.create).not.toHaveBeenCalled();
  });

  it('focuses the open recorder window and points it at the new tab', async () => {
    const c = safariLike();
    vi.stubGlobal('chrome', c);
    await openRecorderUI({ id: 5, windowId: 1 });
    expect(session.recorderWindow).toBe(9);
    await openRecorderUI({ id: 6, windowId: 1 });
    expect(c.windows.create).toHaveBeenCalledTimes(1);
    expect(c.windows.update).toHaveBeenCalledWith(9, { focused: true });
    expect(c.runtime.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ kind: 'recorder/target', tabId: 6 }));
  });

  it('opens one window for a quick double click', async () => {
    const c = safariLike();
    vi.stubGlobal('chrome', c);
    await Promise.all([openRecorderUI({ id: 5, windowId: 1 }), openRecorderUI({ id: 5, windowId: 1 })]);
    expect(c.windows.create).toHaveBeenCalledTimes(1);
    expect(c.windows.update).toHaveBeenCalledWith(9, { focused: true });
  });

  it('knows whether the recorder window is open', async () => {
    vi.stubGlobal('chrome', safariLike());
    await expect(recorderWindowOpen()).resolves.toBe(false);
    session.recorderWindow = 9;
    await expect(recorderWindowOpen()).resolves.toBe(true);
    session.recorderWindow = 12;
    await expect(recorderWindowOpen()).resolves.toBe(false);
  });

  it('opens a new window when the stored one is gone', async () => {
    const c = safariLike();
    c.windows.update = vi.fn(async () => Promise.reject(new Error('No window with id: 9.')));
    vi.stubGlobal('chrome', c);
    session.recorderWindow = 9;
    await openRecorderUI({ id: 5, windowId: 1 });
    expect(c.windows.create).toHaveBeenCalledTimes(1);
  });
});

describe('recorderTargetFromSearch', () => {
  it('reads a tab id and ignores anything else', () => {
    expect(recorderTargetFromSearch('?tabId=42')).toBe(42);
    expect(recorderTargetFromSearch('')).toBeUndefined();
    expect(recorderTargetFromSearch('?tabId=abc')).toBeUndefined();
    expect(recorderTargetFromSearch('?tabId=-1')).toBeUndefined();
  });
});
