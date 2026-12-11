import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DebuggerManager } from './debugger';

type EventCb = (
  source: chrome.debugger.Debuggee,
  method: string,
  params?: object,
) => void;
type DetachCb = (source: chrome.debugger.Debuggee, reason: string) => void;

describe('DebuggerManager OOPIF child targets', () => {
  const originalChrome = globalThis.chrome;
  let eventListeners: EventCb[] = [];
  let detachListeners: DetachCb[] = [];
  let sendCommandMock: ReturnType<typeof vi.fn>;
  let attachMock: ReturnType<typeof vi.fn>;
  let detachMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    eventListeners = [];
    detachListeners = [];
    sendCommandMock = vi.fn(
      (
        _target: chrome.debugger.Debuggee,
        _method: string,
        _params: object | undefined,
        cb: (result?: object) => void,
      ) => {
        cb({});
      },
    );
    attachMock = vi.fn(
      (
        _target: chrome.debugger.Debuggee,
        _version: string,
        cb: () => void,
      ) => {
        cb();
      },
    );
    detachMock = vi.fn((_target: chrome.debugger.Debuggee, cb: () => void) => {
      cb();
    });

    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { lastError: undefined },
      debugger: {
        attach: attachMock,
        detach: detachMock,
        sendCommand: sendCommandMock,
        onEvent: {
          addListener: (cb: EventCb) => eventListeners.push(cb),
          removeListener: (cb: EventCb) => {
            eventListeners = eventListeners.filter((l) => l !== cb);
          },
        },
        onDetach: {
          addListener: (cb: DetachCb) => detachListeners.push(cb),
          removeListener: (cb: DetachCb) => {
            detachListeners = detachListeners.filter((l) => l !== cb);
          },
        },
      },
    };
  });

  afterEach(() => {
    (globalThis as unknown as { chrome: unknown }).chrome = originalChrome;
  });

  it('enables flattened Target.setAutoAttach when attaching to a tab', async () => {
    const dbg = new DebuggerManager();
    await dbg.attach(7);

    expect(sendCommandMock).toHaveBeenCalledWith(
      { tabId: 7 },
      'Target.setAutoAttach',
      { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
      expect.any(Function),
    );
    dbg.dispose();
  });

  it('enables Network, Runtime, and Log on attached iframe targets and routes child events', async () => {
    const dbg = new DebuggerManager();
    await dbg.attach(12);
    sendCommandMock.mockClear();

    const received: Array<{
      tabId: number;
      method: string;
      sessionId?: string;
    }> = [];
    dbg.onEvent((tabId, method, _params, sessionId) => {
      received.push({ tabId, method, sessionId });
    });

    for (const cb of eventListeners) {
      cb({ tabId: 12 }, 'Target.attachedToTarget', {
        sessionId: 'oopif-1',
        targetInfo: { targetId: 't-1', type: 'iframe', url: 'https://pay.example/frame' },
      });
    }

    // Wait a microtask tick for enableChildTarget's sequential awaits.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const childMethods = sendCommandMock.mock.calls.map(([target, method]) => [
      target,
      method,
    ]);
    expect(childMethods).toEqual([
      [{ tabId: 12, sessionId: 'oopif-1' }, 'Network.enable'],
      [{ tabId: 12, sessionId: 'oopif-1' }, 'Runtime.enable'],
      [{ tabId: 12, sessionId: 'oopif-1' }, 'Log.enable'],
    ]);

    // Child events may omit source.tabId and rely on sessionId -> tabId lookup.
    for (const cb of eventListeners) {
      cb(
        { sessionId: 'oopif-1' } as unknown as chrome.debugger.Debuggee,
        'Runtime.consoleAPICalled',
        { type: 'error' },
      );
    }

    expect(received).toContainEqual({
      tabId: 12,
      method: 'Runtime.consoleAPICalled',
      sessionId: 'oopif-1',
    });

    // Detaching the child target drops its session mapping.
    for (const cb of eventListeners) {
      cb({ tabId: 12 }, 'Target.detachedFromTarget', { sessionId: 'oopif-1' });
    }
    const beforeCount = received.length;
    for (const cb of eventListeners) {
      cb(
        { sessionId: 'oopif-1' } as unknown as chrome.debugger.Debuggee,
        'Runtime.consoleAPICalled',
        { type: 'error' },
      );
    }
    expect(received).toHaveLength(beforeCount);

    dbg.dispose();
  });

  it('ignores non-iframe child targets such as service workers', async () => {
    const dbg = new DebuggerManager();
    await dbg.attach(9);
    sendCommandMock.mockClear();

    for (const cb of eventListeners) {
      cb({ tabId: 9 }, 'Target.attachedToTarget', {
        sessionId: 'sw-1',
        targetInfo: { targetId: 't-sw', type: 'worker', url: 'https://app.example/sw.js' },
      });
    }

    await Promise.resolve();
    expect(sendCommandMock).not.toHaveBeenCalled();

    dbg.dispose();
  });
});
