// What the background script tells the panel about a running recording.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RecorderState } from '../messaging';
import { pretendBrowser, startWorker, type PretendBrowser } from '../fixtures/pretend-browser';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a recording that lost Chrome\'s debugger', () => {
  const sentence = 'Network requests and console messages will not be recorded until you start a new recording.';
  const record = async () => {
    const browser = pretendBrowser();
    const worker = await startWorker(browser);
    await worker.ask({ kind: 'session/start', tabId: 1 });
    expect(worker.shown()).toMatchObject({ recording: true, attachedTabIds: [1], error: undefined });
    const cancel = (tabId: number) => {
      browser.debugged.delete(tabId);
      worker.chrome.debugger.onDetach.fire({ tabId }, 'canceled_by_user');
    };
    return { ...worker, browser, cancel };
  };

  it('says so after Cancel on the debugging bar, in the panel and in the timeline', async () => {
    const { browser, cancel, shown } = await record();
    cancel(1);
    expect(shown()).toMatchObject({ recording: true, attachedTabIds: [], error: sentence });
    expect(browser.events.at(-1)).toMatchObject({ type: 'session-note', payload: { kind: 'warning', text: sentence } });
  });

  it('says so after its only tab was closed', async () => {
    const { browser, chrome, shown } = await record();
    browser.tabs.delete(1);
    chrome.tabs.onRemoved.fire(1);
    expect(shown()).toMatchObject({ recording: true, error: sentence });
  });

  it.each([
    ['its tab is gone after Chrome was started again', (browser: PretendBrowser) => browser.tabs.clear()],
    ['Chrome does not attach it again', (browser: PretendBrowser) => { browser.refuseDebugger = true; }],
  ])('says so when %s', async (_name, happens) => {
    const { browser } = await record();
    browser.debugged.clear();
    happens(browser);
    const { shown } = await startWorker(browser);
    await vi.waitFor(() => expect(shown()).toMatchObject({ recording: true, attachedTabIds: [], error: sentence }));
  });

  it('goes on saying so after the microphone was turned on', async () => {
    const { ask, browser, cancel, shown } = await record();
    browser.local.micGranted = true;
    cancel(1);
    expect(await ask({ kind: 'mic/toggle', on: true })).toEqual({ ok: true, micOn: true });
    expect(shown()).toMatchObject({ micOn: true, error: sentence });
  });

  it('says nothing while another tab is attached, and nothing after it was stopped', async () => {
    const { ask, browser, cancel, chrome, shown } = await record();
    const openTab = async (id: number) => {
      const url = 'https://app.example/help';
      browser.tabs.set(id, { id, windowId: 1, active: false, url });
      chrome.webNavigation.onCreatedNavigationTarget.fire({ sourceTabId: 1, tabId: id, url });
      await vi.waitFor(() => expect(shown()?.attachedTabIds).toContain(id));
    };
    await openTab(2);
    cancel(1);
    expect(shown()).toMatchObject({ attachedTabIds: [2], error: undefined });
    cancel(2);
    expect(shown()).toMatchObject({ attachedTabIds: [], error: sentence });
    await openTab(3);
    expect(shown()).toMatchObject({ attachedTabIds: [3], error: undefined });
    cancel(3);
    await ask({ kind: 'session/stop' });
    expect(shown()).toMatchObject({ recording: false, error: undefined });
  });
});

it('shows at once that it records a page that has not come yet, and does not wait for it', async () => {
  const browser = pretendBrowser([{ id: 1, url: '', pendingUrl: 'https://slow.example/orders', title: '' }]);
  const { ask, chrome, shown } = await startWorker(browser);
  // Before there is a page, Chrome does not say that the scripts are in it.
  chrome.scripting.executeScript = () => new Promise(() => {});
  vi.useFakeTimers();
  const started = vi.fn();
  void ask({ kind: 'session/start', tabId: 1 }).then(started);
  await vi.advanceTimersByTimeAsync(100);
  expect(shown()).toMatchObject({ recording: true, attachedTabIds: [1], error: undefined });
  await vi.advanceTimersByTimeAsync(3000);
  vi.useRealTimers();
  expect(started).toHaveBeenCalledWith(expect.objectContaining({
    ok: true, session: expect.objectContaining({ name: 'slow.example', initialUrl: 'https://slow.example/orders' }),
  }));
});

it('takes over its debugger after Chrome restarted the worker, and gives it back at the end', async () => {
  const browser = pretendBrowser();
  await (await startWorker(browser)).ask({ kind: 'session/start', tabId: 1 });
  const { ask, shown } = await startWorker(browser);
  await vi.waitFor(() => expect(shown()).toMatchObject({ recording: true, attachedTabIds: [1], error: undefined }));
  await ask({ kind: 'session/stop' });
  expect(browser.debugged.size).toBe(0);
});

it('says why it cannot attach when the debugger is not its own', async () => {
  const browser = pretendBrowser();
  const { ask, chrome } = await startWorker(browser);
  const { sendCommand } = chrome.debugger;
  browser.debugged.add(1);
  chrome.debugger.sendCommand = (tab, ...rest) => { browser.debugged.delete(1); sendCommand(tab, ...rest); };
  await ask({ kind: 'session/start', tabId: 1 });
  expect(await ask({ kind: 'session/getState' })).toMatchObject({ error: expect.stringContaining('another debugger is already attached') });
});

describe('microphone and video after Chrome restarted the worker', () => {
  /** A recording whose worker is replaced by a new one. The recorder page goes on. */
  const restart = async (mic: RecorderState, video: RecorderState, { paused = false, streaming = false } = {}) => {
    const browser = pretendBrowser();
    const { ask } = await startWorker(browser);
    await ask({ kind: 'session/start', tabId: 1 });
    if (paused) await ask({ kind: 'session/pause' });
    browser.recorderPage.open = true;
    browser.recorderPage.answer = ({ kind }) =>
      kind === 'recorder/state' ? { mic, streaming, video, videoTabId: 1 } : { ok: true };
    const worker = await startWorker(browser);
    await vi.waitFor(() => expect(worker.shown()).toMatchObject({ recording: true, paused }));
    const told = () => worker.sent.filter(({ to }) => to === 'recorder').map(({ message }) => message.kind);
    return { ...worker, browser, told };
  };

  it('are shown as on while they are recorded', async () => {
    expect((await restart('recording', 'recording')).shown()).toMatchObject({ micOn: true, videoOn: true });
    expect((await restart('recording', 'idle')).shown()).toMatchObject({ micOn: true, videoOn: false });
  });

  it('are shown as off when the video ended by itself or the recorder page is gone', async () => {
    expect((await restart('idle', 'paused')).shown()).toMatchObject({ micOn: false, videoOn: false });
    const browser = pretendBrowser();
    await (await startWorker(browser)).ask({ kind: 'session/start', tabId: 1 });
    const { shown } = await startWorker(browser);
    await vi.waitFor(() => expect(shown()).toMatchObject({ recording: true, micOn: false, videoOn: false }));
  });

  it('come back with Resume when the recording was paused', async () => {
    const { ask, shown, told } = await restart('paused', 'paused', { paused: true });
    expect(shown()).toMatchObject({ micOn: true, videoOn: true });
    await ask({ kind: 'session/resume' });
    expect(told()).toEqual(expect.arrayContaining(['audio/resume', 'video/resume']));
  });

  // Speech that is transcribed live must not be transcribed a second time from short pieces.
  it.each([[true, false], [false, true]])('go on with live transcription as before (%s)', async (streaming, asked) => {
    const { ask, told } = await restart('recording', 'idle', { streaming });
    await ask({ kind: 'point-annotation/toggle' });
    await ask({ kind: 'dictation/focus', id: 'comment', context: '' }, { tab: { id: 1 }, frameId: 0 });
    expect(told().includes('audio/dictation')).toBe(asked);
  });

  it('still ends the video when the tab it shows is closed', async () => {
    const { browser, chrome, shown, told } = await restart('idle', 'recording');
    browser.tabs.delete(1);
    chrome.tabs.onRemoved.fire(1);
    await vi.waitFor(() => expect(shown()).toMatchObject({ videoOn: false }));
    expect(told()).toContain('video/stop');
  });
});
