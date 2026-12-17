import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { DebuggerManager } from './debugger';

type DebuggerTarget = chrome.debugger.Debuggee & { sessionId?: string };
type OnEvent = (
  source: DebuggerTarget,
  method: string,
  params?: object,
) => void;
type OnDetach = (source: chrome.debugger.Debuggee, reason: string) => void;
type Attach = (
  target: chrome.debugger.Debuggee,
  version: string,
  callback: () => void,
) => void;
type Detach = (target: chrome.debugger.Debuggee, callback: () => void) => void;
type SendCommand = (
  target: DebuggerTarget,
  method: string,
  params: object | undefined,
  callback: (result?: object) => void,
) => void;

function fakeEvent<T extends (...args: any[]) => void>() {
  const listeners = new Set<T>();
  return {
    addListener: vi.fn((listener: T) => listeners.add(listener)),
    removeListener: vi.fn((listener: T) => listeners.delete(listener)),
    fire: (...args: Parameters<T>) => {
      for (const listener of [...listeners]) listener(...args);
    },
    get count() {
      return listeners.size;
    },
  };
}

describe('DebuggerManager', () => {
  let manager: DebuggerManager;
  let onEvent: ReturnType<typeof fakeEvent<OnEvent>>;
  let onDetach: ReturnType<typeof fakeEvent<OnDetach>>;
  let attach: Mock<Attach>;
  let detach: Mock<Detach>;
  let sendCommand: Mock<SendCommand>;
  let lastError: { message?: string } | undefined;

  beforeEach(() => {
    onEvent = fakeEvent<OnEvent>();
    onDetach = fakeEvent<OnDetach>();
    lastError = undefined;
    attach = vi.fn((_target, _version, callback) => {
      lastError = undefined;
      callback();
    });
    detach = vi.fn((_target, callback) => {
      lastError = undefined;
      callback();
    });
    sendCommand = vi.fn((_target, _method, _params, callback) => {
      lastError = undefined;
      callback({});
    });
    vi.stubGlobal('chrome', {
      debugger: {
        onEvent,
        onDetach,
        attach,
        detach,
        sendCommand,
      },
      runtime: {
        get lastError() {
          return lastError;
        },
      },
    });
    manager = new DebuggerManager();
  });

  afterEach(() => {
    lastError = undefined;
    manager.dispose();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function fireChildAttached(sessionId: string, parentSessionId?: string, type = 'iframe'): void {
    const source: DebuggerTarget = { tabId: 1 };
    if (parentSessionId !== undefined) source.sessionId = parentSessionId;
    onEvent.fire(source, 'Target.attachedToTarget', {
      sessionId,
      targetInfo: { type },
    });
  }

  it('attaches a root and enables auto-attach and capture domains in order', async () => {
    await manager.attach(1);

    expect(attach).toHaveBeenCalledWith({ tabId: 1 }, '1.3', expect.any(Function));
    expect(sendCommand.mock.calls.map((call) => call[1])).toEqual([
      'Target.setAutoAttach',
      'Network.enable',
      'Page.enable',
      'Runtime.enable',
      'Log.enable',
    ]);
    expect(sendCommand.mock.calls[0]?.[2]).toEqual({
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
      filter: [{ type: 'iframe', exclude: false }],
    });
    expect(sendCommand.mock.calls[1]?.[2]).toEqual({
      maxTotalBufferSize: 100_000_000,
      maxResourceBufferSize: 50_000_000,
    });
    expect(manager.isAttached(1)).toBe(true);
    expect(manager.attachedTabs()).toEqual([1]);
  });

  it('keeps a healthy root when auto-attach is unsupported', async () => {
    sendCommand.mockImplementation((_target, method, _params, callback) => {
      lastError = method === 'Target.setAutoAttach'
        ? { message: 'Unknown method: Target.setAutoAttach' }
        : undefined;
      callback({});
    });

    await expect(manager.attach(1)).resolves.toBeUndefined();

    expect(manager.isAttached(1)).toBe(true);
    expect(detach).not.toHaveBeenCalled();
    expect(sendCommand.mock.calls.map((call) => call[1])).toContain('Network.enable');
  });

  it('rolls back a root when a required capture domain fails', async () => {
    sendCommand.mockImplementation((_target, method, _params, callback) => {
      lastError = method === 'Runtime.enable' ? { message: 'domain failed' } : undefined;
      callback({});
    });

    await expect(manager.attach(1)).rejects.toThrow('domain failed');

    expect(detach).toHaveBeenCalledWith({ tabId: 1 }, expect.any(Function));
    expect(manager.isAttached(1)).toBe(false);
  });

  it('initializes child iframes once with modest buffers', async () => {
    await manager.attach(1);
    sendCommand.mockClear();

    fireChildAttached('child-1');
    fireChildAttached('child-1');
    await vi.waitFor(() => {
      expect(sendCommand.mock.calls.map((call) => call[1])).toEqual([
        'Network.enable',
        'Page.enable',
        'Runtime.enable',
        'Log.enable',
        'Target.setAutoAttach',
      ]);
    });

    for (const call of sendCommand.mock.calls) {
      expect(call[0]).toEqual({ tabId: 1, sessionId: 'child-1' });
    }
    expect(sendCommand.mock.calls[0]?.[2]).toEqual({
      maxTotalBufferSize: 10_000_000,
      maxResourceBufferSize: 5_000_000,
    });

    fireChildAttached('child-1');
    expect(sendCommand).toHaveBeenCalledTimes(5);
  });

  it('enables recursive auto-attach on nested child sessions', async () => {
    await manager.attach(1);
    fireChildAttached('child-1');
    await vi.waitFor(() => {
      expect(sendCommand.mock.calls.some(
        (call) => call[0].sessionId === 'child-1' && call[1] === 'Log.enable',
      )).toBe(true);
    });

    fireChildAttached('child-2', 'child-1');

    await vi.waitFor(() => {
      expect(sendCommand.mock.calls.some(
        (call) =>
          call[0].sessionId === 'child-2' && call[1] === 'Target.setAutoAttach',
      )).toBe(true);
    });
    const nested = sendCommand.mock.calls.find(
      (call) => call[0].sessionId === 'child-2' && call[1] === 'Target.setAutoAttach',
    );
    expect(nested?.[0]).toEqual({ tabId: 1, sessionId: 'child-2' });
  });

  it('ignores non-iframe targets and late events from unknown children', async () => {
    await manager.attach(1);
    const handler = vi.fn();
    manager.onEvent(handler);
    sendCommand.mockClear();

    fireChildAttached('worker-1', undefined, 'worker');
    expect(sendCommand).not.toHaveBeenCalled();
    handler.mockClear();

    onEvent.fire(
      { tabId: 1, sessionId: 'missing-child' },
      'Network.loadingFinished',
      { requestId: 'late' },
    );

    expect(handler).not.toHaveBeenCalled();
  });

  it('forwards child session identity to event handlers and commands', async () => {
    await manager.attach(1);
    fireChildAttached('child-1');
    await vi.waitFor(() => {
      expect(sendCommand.mock.calls.some(
        (call) => call[0].sessionId === 'child-1' && call[1] === 'Log.enable',
      )).toBe(true);
    });
    const handler = vi.fn();
    manager.onEvent(handler);

    onEvent.fire(
      { tabId: 1, sessionId: 'child-1' },
      'Network.loadingFinished',
      { requestId: 'request-1' },
    );
    await manager.send(1, 'Network.getResponseBody', { requestId: 'request-1' }, 'child-1');

    expect(handler).toHaveBeenCalledWith(
      1,
      'Network.loadingFinished',
      { requestId: 'request-1' },
      'child-1',
    );
    expect(sendCommand).toHaveBeenLastCalledWith(
      { tabId: 1, sessionId: 'child-1' },
      'Network.getResponseBody',
      { requestId: 'request-1' },
      expect.any(Function),
    );
  });

  it('handles child detachment without detaching the root', async () => {
    await manager.attach(1);
    fireChildAttached('child-1');
    const rootDetach = vi.fn();
    const targetDetach = vi.fn();
    const eventHandler = vi.fn();
    manager.onDetach(rootDetach);
    manager.onTargetDetach(targetDetach);
    manager.onEvent(eventHandler);

    onEvent.fire(
      { tabId: 1 },
      'Target.detachedFromTarget',
      { sessionId: 'child-1' },
    );
    onEvent.fire(
      { tabId: 1, sessionId: 'child-1' },
      'Runtime.consoleAPICalled',
      { type: 'log', args: [] },
    );

    expect(targetDetach).toHaveBeenCalledWith(1, 'child-1');
    expect(rootDetach).not.toHaveBeenCalled();
    expect(manager.isAttached(1)).toBe(true);
    expect(eventHandler).toHaveBeenCalledTimes(1);
    expect(eventHandler).toHaveBeenCalledWith(
      1,
      'Target.detachedFromTarget',
      { sessionId: 'child-1' },
      undefined,
    );
  });

  it('clears descendants on root detach without reporting child detachments', async () => {
    await manager.attach(1);
    fireChildAttached('child-1');
    const rootDetach = vi.fn();
    const targetDetach = vi.fn();
    const eventHandler = vi.fn();
    manager.onDetach(rootDetach);
    manager.onTargetDetach(targetDetach);
    manager.onEvent(eventHandler);

    onDetach.fire({ tabId: 1 }, 'canceled_by_user');
    onEvent.fire(
      { tabId: 1, sessionId: 'child-1' },
      'Runtime.consoleAPICalled',
      { type: 'log', args: [] },
    );
    onEvent.fire(
      { tabId: 1 },
      'Runtime.consoleAPICalled',
      { type: 'log', args: [] },
    );

    expect(rootDetach).toHaveBeenCalledWith(1, 'canceled_by_user');
    expect(targetDetach).not.toHaveBeenCalled();
    expect(eventHandler).not.toHaveBeenCalled();
    expect(manager.isAttached(1)).toBe(false);
  });

  it('clears descendants on explicit detach and disposal', async () => {
    await manager.attach(1);
    fireChildAttached('child-1');
    const eventHandler = vi.fn();
    manager.onEvent(eventHandler);

    await manager.detach(1);
    onEvent.fire(
      { tabId: 1, sessionId: 'child-1' },
      'Runtime.consoleAPICalled',
      { type: 'log', args: [] },
    );
    expect(eventHandler).not.toHaveBeenCalled();

    await manager.attach(1);
    manager.dispose();
    manager.dispose();

    expect(onEvent.count).toBe(0);
    expect(onDetach.count).toBe(0);
    expect(detach.mock.calls.filter((call) => call[0].tabId === 1)).toHaveLength(2);
  });

  it('swallows a child target-closed failure without affecting the root', async () => {
    await manager.attach(1);
    const rootDetach = vi.fn();
    manager.onDetach(rootDetach);
    sendCommand.mockImplementation((target, method, params, callback) => {
      lastError = target.sessionId === 'child-1' && method === 'Network.enable'
        ? { message: 'Target closed' }
        : undefined;
      callback({});
    });

    fireChildAttached('child-1');
    await vi.waitFor(() => {
      expect(sendCommand.mock.calls.some(
        (call) => call[0].sessionId === 'child-1' && call[1] === 'Network.enable',
      )).toBe(true);
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(manager.isAttached(1)).toBe(true);
    expect(rootDetach).not.toHaveBeenCalled();
    expect(detach).not.toHaveBeenCalled();

    fireChildAttached('child-1');
    await vi.waitFor(() => {
      expect(sendCommand.mock.calls.filter(
        (call) => call[0].sessionId === 'child-1' && call[1] === 'Network.enable',
      )).toHaveLength(2);
    });
  });

  it('stops child initialization when the child detaches mid-enable', async () => {
    await manager.attach(1);
    let finishNetworkEnable: ((result?: object) => void) | undefined;
    sendCommand.mockImplementation((target, method, params, callback) => {
      lastError = undefined;
      if (target.sessionId === 'child-1' && method === 'Network.enable') {
        finishNetworkEnable = callback;
        return;
      }
      callback({});
    });

    fireChildAttached('child-1');
    await vi.waitFor(() => expect(finishNetworkEnable).toBeDefined());
    onEvent.fire(
      { tabId: 1 },
      'Target.detachedFromTarget',
      { sessionId: 'child-1' },
    );
    finishNetworkEnable?.({});
    await new Promise((resolve) => setTimeout(resolve, 0));

    const childMethods = sendCommand.mock.calls
      .filter((call) => call[0].sessionId === 'child-1')
      .map((call) => call[1]);
    expect(childMethods).toEqual(['Network.enable']);
  });

  it('keeps screenshot capture targeted at the root tab', async () => {
    await manager.attach(1);
    sendCommand.mockClear();
    sendCommand.mockImplementation((_target, _method, _params, callback) => {
      lastError = undefined;
      callback({ data: 'jpeg-data' });
    });

    await expect(manager.captureScreenshot(1, 80)).resolves.toEqual({ data: 'jpeg-data' });

    expect(sendCommand).toHaveBeenCalledWith(
      { tabId: 1 },
      'Page.captureScreenshot',
      { format: 'jpeg', quality: 80 },
      expect.any(Function),
    );
  });
});
