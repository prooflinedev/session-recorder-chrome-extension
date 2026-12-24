import { afterEach, expect, it, vi } from 'vitest';
import { pretendBrowser, startWorker } from '../fixtures/pretend-browser';

afterEach(() => vi.unstubAllGlobals());

it('defaults to Auto and remembers the selected mode across worker restarts without starting capture', async () => {
  const browser = pretendBrowser();
  const { ask } = await startWorker(browser);
  expect(await ask({ kind: 'replay/state' })).toMatchObject({ active: false, capturePreference: 'auto' });
  expect(await ask({ kind: 'replay/preference', capturePreference: 'screenshot' })).toEqual({ ok: true });
  expect(browser.recorderPage.open).toBe(false);
  const next = await startWorker(browser);
  expect(await next.ask({ kind: 'replay/state' })).toMatchObject({ active: false, capturePreference: 'screenshot' });
  await next.ask({ kind: 'replay/start', tabId: 1 });
  expect(next.sent.some(({ message }) => message.kind === 'replayvideo/start' && message.capturePreference === 'screenshot')).toBe(true);
  await next.ask({ kind: 'replay/stop' });
});

it('changes modes in the running recorder without clearing the buffer or starting a second recorder', async () => {
  const browser = pretendBrowser();
  const { ask, sent } = await startWorker(browser);
  await ask({ kind: 'replay/start', tabId: 1 });
  for (const capturePreference of ['stream', 'screenshot', 'auto'] as const) {
    expect(await ask({ kind: 'replay/preference', capturePreference })).toEqual({ ok: true });
    expect(await ask({ kind: 'replay/state' })).toMatchObject({ active: true, capturePreference });
    expect(sent.at(-1)?.message).toMatchObject({ kind: 'replayvideo/preference', capturePreference });
  }
  expect(sent.filter(({ message }) => message.kind === 'replayvideo/start')).toHaveLength(1);
  expect(sent.some(({ message }) => message.kind === 'replayvideo/stop')).toBe(false);
  await ask({ kind: 'replay/stop' });
});

it('keeps the current choice if the recorder does not accept the switch', async () => {
  const browser = pretendBrowser();
  const { ask } = await startWorker(browser);
  await ask({ kind: 'replay/start', tabId: 1 });
  browser.recorderPage.answer = () => ({ ok: false });
  expect(await ask({ kind: 'replay/preference', capturePreference: 'stream' })).toMatchObject({ ok: false });
  expect(await ask({ kind: 'replay/state' })).toMatchObject({ active: true, capturePreference: 'auto' });
  await ask({ kind: 'replay/stop' });
});
