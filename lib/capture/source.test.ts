import { afterEach, describe, expect, it, vi } from 'vitest';
import { DebuggerManager } from './debugger';
import { createCaptureSource, NO_DEEP_CAPTURE_REASON, UnavailableCaptureSource } from './source';

const event = () => ({ addListener: vi.fn(), removeListener: vi.fn() });

afterEach(() => vi.unstubAllGlobals());

describe('createCaptureSource', () => {
  it('uses chrome.debugger when the browser has it', () => {
    vi.stubGlobal('chrome', { debugger: { attach: vi.fn(), onEvent: event(), onDetach: event() } });
    expect(createCaptureSource()).toBeInstanceOf(DebuggerManager);
  });

  it('does not touch chrome.debugger when it is missing (Safari)', () => {
    vi.stubGlobal('chrome', { runtime: {} });
    expect(createCaptureSource()).toBeInstanceOf(UnavailableCaptureSource);
  });
});

describe('UnavailableCaptureSource', () => {
  it('fails attach with the reason, so the session records degraded mode', async () => {
    const s = new UnavailableCaptureSource(NO_DEEP_CAPTURE_REASON);
    await expect(s.attach(1)).rejects.toThrow(NO_DEEP_CAPTURE_REASON);
    await expect(s.send(1, 'Network.getResponseBody')).rejects.toThrow(NO_DEEP_CAPTURE_REASON);
    await expect(s.captureScreenshot(1, 90)).rejects.toThrow(NO_DEEP_CAPTURE_REASON);
    await expect(s.detach(1)).resolves.toBeUndefined();
    expect(s.isAttached(1)).toBe(false);
    expect(s.attachedTabs()).toEqual([]);
    expect(() => { s.onEvent(() => {}); s.onDetach(() => {}); s.dispose(); }).not.toThrow();
  });
});
