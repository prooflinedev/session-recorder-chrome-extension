import { afterEach, describe, expect, it, vi } from 'vitest';
import { forgetTab, protectedFrame } from './frame';

const tabId = 7;

afterEach(() => {
  forgetTab(tabId);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// The recorded tab remains active after being dragged to a second window.
// The first window now shows an unrelated tab with the same viewport size.
async function capture(move: 'before' | 'during' | 'never') {
  vi.useFakeTimers();
  let windowId = 1;
  const viewport = { width: 800, height: 600 };
  const captureVisibleTab = vi.fn(async () => {
    if (move === 'during') windowId = 2;
    return 'data:image/jpeg;base64,AA==';
  });
  vi.stubGlobal('chrome', {
    tabs: {
      get: async () => ({ active: true, windowId }),
      sendMessage: async () => {
        if (move === 'before') windowId = 2;
        return { report: { documentKey: 'doc', viewport, areas: [] } };
      },
      captureVisibleTab,
    },
    windows: { get: async () => ({ state: 'normal' }) },
    storage: { session: { get: async () => ({}) } },
  });
  vi.stubGlobal('createImageBitmap', async () => ({ ...viewport, close() {} }));
  vi.stubGlobal('OffscreenCanvas', class {
    private data = 'black';
    getContext() {
      return {
        canvas: viewport,
        fillRect() {}, setTransform() {}, save() {}, beginPath() {}, rect() {}, clip() {}, restore() {},
        drawImage: () => { this.data = 'picture'; },
      };
    }
    toDataURL() { return 'data:image/jpeg;base64,' + this.data; }
  });
  const pending = protectedFrame(tabId, 80, { retries: 0 });
  await vi.runAllTimersAsync();
  return { frame: await pending, captureVisibleTab };
}

describe('capturing the visible tab of the intended window', () => {
  it('never captures the previous window if the tab moved before the screenshot', async () => {
    const { frame, captureVisibleTab } = await capture('before');
    expect(captureVisibleTab).not.toHaveBeenCalled();
    expect(frame.data).toBe('black');
  });

  it('discards a screenshot if the tab moved during capture', async () => {
    const { frame, captureVisibleTab } = await capture('during');
    expect(captureVisibleTab).toHaveBeenCalledOnce();
    expect(frame.data).toBe('black');
  });

  it('keeps the picture when the tab stays active in the original window', async () => {
    const { frame, captureVisibleTab } = await capture('never');
    expect(captureVisibleTab).toHaveBeenCalledWith(1, expect.anything());
    expect(frame.data).toBe('picture');
  });
});
