import { afterEach, expect, it, vi } from 'vitest';
import { DebuggerManager } from './debugger';

afterEach(() => vi.unstubAllGlobals());

it('detaches a cancelled browser attachment before a new recording reuses the tab', async () => {
  const operations: string[] = [];
  const callbacks: Array<() => void> = [];
  vi.stubGlobal('chrome', {
    runtime: {},
    debugger: {
      onEvent: { addListener: vi.fn() },
      onDetach: { addListener: vi.fn() },
      attach: (_target: chrome.debugger.Debuggee, _version: string, done: () => void) => {
        operations.push('attach');
        callbacks.push(done);
      },
      detach: (_target: chrome.debugger.Debuggee, done: () => void) => {
        operations.push('detach');
        done();
      },
      sendCommand: (
        _target: chrome.debugger.Debuggee,
        method: string,
        _params: object | undefined,
        done: (result: object) => void,
      ) => {
        operations.push(method);
        done({});
      },
    },
  });

  const manager = new DebuggerManager();
  const controller = new AbortController();
  const oldRecording = expect(manager.attach(7, controller.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
  controller.abort();

  const newRecording = manager.attach(7);
  expect(operations).toEqual(['attach']);
  callbacks.shift()?.();
  await oldRecording;
  await vi.waitFor(() => expect(operations).toEqual(['attach', 'detach', 'attach']));
  callbacks.shift()?.();
  await newRecording;
  expect(operations).toEqual([
    'attach', 'detach', 'attach', 'Network.enable', 'Page.enable', 'Runtime.enable', 'Log.enable',
  ]);
  expect(manager.isAttached(7)).toBe(true);
});
