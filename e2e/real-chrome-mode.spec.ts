import { existsSync } from 'node:fs';
import { test, expect } from '@playwright/test';
import { CHROME, Chrome, loadExtension, REFUSE_LIVE_PICTURES } from './real-chrome';

test.skip(!existsSync(CHROME), 'Google Chrome is not installed');

/** Opens the side panel in a tab behind the recorded one, and reads the mode it shows. */
async function openPanel(chrome: Chrome, worker: string) {
  const url = await chrome.evaluate<string>(worker, "chrome.runtime.getURL('sidepanel.html')");
  await chrome.evaluate(worker, `chrome.tabs.create({ active: false, url: ${JSON.stringify(url)} }).then(t => t.id)`);
  const panel = await chrome.attach((t) => t.type === 'page' && t.url === url);
  const status = () => chrome.evaluate<string>(panel, "document.querySelector('.instant-replay [role=status]')?.textContent ?? ''");
  return { panel, status };
}

test('replay is smooth video without a toolbar click, also on a linked tab', async ({ baseURL }) => {
  const chrome = new Chrome();
  try {
    const { worker, request, openTab } = await loadExtension(chrome);
    const url = baseURL + '/';
    const tabId = await openTab(url);
    expect(await request({ kind: 'replay/start', tabId })).toMatchObject({ ok: true });
    const { status } = await openPanel(chrome, worker);
    await expect.poll(status).toBe('Smooth video · 30 fps');

    const first = await chrome.attach((t) => t.type === 'page' && t.url === url);
    await chrome.send('Runtime.evaluate', { expression: "window.open('/?linked-tab'); 1", userGesture: true }, first);
    await expect.poll(() => request<{ tabId?: number }>({ kind: 'replay/state' }).then((s) => s.tabId)).not.toBe(tabId);
    await expect.poll(() => request({ kind: 'replay/state' })).toMatchObject({ captureMode: 'stream' });
    expect(await status()).toBe('Smooth video · 30 fps');

    expect(await request({ kind: 'replay/stop' })).toMatchObject({ ok: true });
    await expect.poll(status).toBe('');
  } finally {
    await chrome.close();
  }
});

test('replay takes screenshots only for as long as Chrome refuses live pictures', async ({ baseURL }) => {
  const chrome = new Chrome();
  try {
    const { worker, request, openTab } = await loadExtension(chrome);
    const tabId = await openTab(baseURL + '/');
    await chrome.evaluate(worker, REFUSE_LIVE_PICTURES);
    expect(await request({ kind: 'replay/start', tabId })).toMatchObject({ ok: true });
    const { status } = await openPanel(chrome, worker);
    await expect.poll(status).toBe('Screenshot mode · up to 12 fps');

    await chrome.evaluate(worker, '__allowLivePictures()');
    await expect.poll(status).toBe('Smooth video · 30 fps');
    expect(await request({ kind: 'replay/stop' })).toMatchObject({ ok: true });
  } finally {
    await chrome.close();
  }
});

test('the panel can force screenshots, then switch to smooth video without silently falling back', async ({ baseURL }) => {
  const chrome = new Chrome();
  try {
    const { worker, request, openTab } = await loadExtension(chrome);
    const tabId = await openTab(baseURL + '/');
    const { panel, status } = await openPanel(chrome, worker);
    const state = () => request({ kind: 'replay/state' });
    const selected = () => chrome.evaluate<string>(panel, "document.querySelector('.instant-replay select:enabled')?.value");
    const choose = (value: 'screenshot' | 'stream') => chrome.evaluate(panel, `(() => {
      const select = document.querySelector('.instant-replay select:enabled');
      select.value = '${value}';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    // Count actual capture requests. A status label alone cannot prove that
    // the recorder stopped taking screenshots while retrying the live feed.
    await chrome.evaluate(worker, `(() => {
      const send = chrome.debugger.sendCommand.bind(chrome.debugger);
      globalThis.shots = 0;
      globalThis.streams = 0;
      chrome.debugger.sendCommand = (target, method, ...rest) => {
        if (method === 'Page.captureScreenshot') shots++;
        if (method === 'Page.startScreencast' || method === 'Page.refused') streams++;
        return send(target, method, ...rest);
      };
    })()`);
    const shots = () => chrome.evaluate<number>(worker, 'shots');
    const streams = () => chrome.evaluate<number>(worker, 'streams');
    await expect.poll(selected).toBe('auto');
    await choose('screenshot');
    await expect.poll(selected).toBe('screenshot');
    await chrome.evaluate(panel, `[...document.querySelectorAll('.instant-replay button')].find(b => b.textContent === 'Turn on Instant Replay').click()`);
    await expect.poll(state).toMatchObject({ active: true, tabId, capturePreference: 'screenshot', captureMode: 'screenshot' });
    await expect.poll(status).toBe('Screenshot mode · up to 12 fps');
    await expect.poll(shots).toBeGreaterThan(1);
    expect(await streams()).toBe(0);

    await chrome.evaluate(worker, REFUSE_LIVE_PICTURES);
    await choose('stream');
    await expect.poll(state).toMatchObject({ active: true, tabId, capturePreference: 'stream', captureMode: 'waiting' });
    const beforeRetry = await shots();
    await expect.poll(status).toMatch(/wait|retry|unavailable|paused|reconnect/i);
    await expect.poll(streams).toBeGreaterThan(1);
    expect(await shots()).toBe(beforeRetry);

    await chrome.evaluate(worker, '__allowLivePictures()');
    await expect.poll(status).toBe('Smooth video · 30 fps');
    expect(await state()).toMatchObject({ active: true, tabId, capturePreference: 'stream', captureMode: 'stream' });
    expect(await shots()).toBe(beforeRetry);
    expect(await request({ kind: 'replay/stop' })).toMatchObject({ ok: true });
  } finally {
    await chrome.close();
  }
});

test('starting in smooth video mode gives an actionable error if Chrome refuses the live feed', async ({ baseURL }) => {
  const chrome = new Chrome();
  try {
    const { worker, request, openTab } = await loadExtension(chrome);
    const tabId = await openTab(baseURL + '/');
    await chrome.evaluate(worker, REFUSE_LIVE_PICTURES);
    expect(await request({ kind: 'replay/start', tabId, capturePreference: 'stream' })).toMatchObject({
      ok: false, error: expect.stringMatching(/auto|screenshots?|try again/i),
    });
    expect(await request({ kind: 'replay/state' })).toMatchObject({ active: false, videoOn: false });
    // A failed attempt must release the debugger so a different mode can start.
    expect(await request({ kind: 'replay/start', tabId, capturePreference: 'screenshot' })).toMatchObject({ ok: true });
    expect(await request({ kind: 'replay/stop' })).toMatchObject({ ok: true });
  } finally {
    await chrome.close();
  }
});

test('the page is as it was before once the user ends debugging', async ({ baseURL }) => {
  const chrome = new Chrome();
  try {
    const { worker, request, openTab } = await loadExtension(chrome);
    const url = baseURL + '/';
    const tabId = await openTab(url);
    const page = await chrome.attach((t) => t.type === 'page' && t.url === url);
    const bounce = () => chrome.evaluate<string>(page, 'getComputedStyle(document.documentElement).overscrollBehaviorY');
    expect(await bounce()).toBe('auto');
    expect(await request({ kind: 'replay/start', tabId })).toMatchObject({ ok: true });
    await expect.poll(bounce).toBe('none');

    // Cancel on Chrome's "started debugging this browser" bar.
    await chrome.evaluate(worker, `chrome.debugger.detach({ tabId: ${tabId} })
      .then(() => void chrome.debugger.onDetach.dispatch({ tabId: ${tabId} }, 'canceled_by_user'))`);
    await expect.poll(() => request({ kind: 'replay/state' })).toMatchObject({ active: false });
    await expect.poll(bounce).toBe('auto');
  } finally {
    await chrome.close();
  }
});
