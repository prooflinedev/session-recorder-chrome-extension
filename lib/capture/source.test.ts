import { afterEach, describe, expect, it, vi } from 'vitest';
import { DebuggerManager } from './debugger';
import { PageCaptureSource } from './page-source';
import { createCaptureSource } from './source';

const event = () => ({ addListener: vi.fn(), removeListener: vi.fn() });
const pageDeps = () => ({
  injectHook: vi.fn(async () => {}),
  setRegistered: vi.fn(async () => {}),
  captureVisibleTab: vi.fn(async () => 'data:image/jpeg;base64,AAAA'),
});

afterEach(() => vi.unstubAllGlobals());

describe('createCaptureSource', () => {
  it('uses chrome.debugger when the browser has it', () => {
    vi.stubGlobal('chrome', { debugger: { attach: vi.fn(), onEvent: event(), onDetach: event() } });
    expect(createCaptureSource(pageDeps())).toBeInstanceOf(DebuggerManager);
  });

  it('uses the page hook, without touching chrome.debugger, when it is missing (Safari)', () => {
    vi.stubGlobal('chrome', { runtime: {} });
    expect(createCaptureSource(pageDeps())).toBeInstanceOf(PageCaptureSource);
  });
});
