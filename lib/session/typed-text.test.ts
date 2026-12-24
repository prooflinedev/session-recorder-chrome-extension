// What somebody types into a private field is taken out of everything the background records.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pretendBrowser, startWorker, type PretendBrowser } from '../fixtures/pretend-browser';

afterEach(() => vi.unstubAllGlobals());

const page = { url: 'https://app.example/', frameId: 0, tab: { id: 1 } };
const handle = 'demo-person.example';

async function start(browser: PretendBrowser = pretendBrowser()) {
  const worker = await startWorker(browser);
  const { chrome, ask } = worker;
  const debug = (method: string, params: object) => chrome.debugger.onEvent.fire({ tabId: 1 }, method, params);
  let requests = 0;
  return {
    ...worker, browser,
    type: (value: string, settled = true, from: object = page) => ask({ kind: 'capture/typed', values: [{ value, settled }], at: Date.now() }, from),
    request: (url: string) => {
      const requestId = String(++requests);
      debug('Network.requestWillBeSent', { requestId, wallTime: Date.now() / 1000, request: { method: 'GET', url } });
      debug('Network.loadingFailed', { requestId, errorText: 'net::ERR_ABORTED' });
    },
    fail: (message: string) => debug('Runtime.exceptionThrown', { exceptionDetails: { exception: { description: message } } }),
    recorded: () => JSON.stringify([browser.events, [...browser.sessions.values()]]),
  };
}

describe('in a recording', () => {
  const record = async (browser?: PretendBrowser) => {
    const worker = await start(browser);
    await worker.ask({ kind: 'session/start', tabId: 1 });
    return worker;
  };

  it('is taken out of requests, errors, clicks and pages', async () => {
    const { ask, type, request, fail, chrome, browser, recorded } = await record();
    await type(handle);
    request(`https://${handle}/.well-known/did?name=_a.${handle}`);
    fail(`No account ${handle}`);
    await ask({ kind: 'capture/event', event: { type: 'click', payload: { descriptor: { tag: 'a', text: handle }, modifiers: [], button: 0 } } }, page);
    chrome.webNavigation.onCommitted.fire({ tabId: 1, frameId: 0, url: `https://${handle}/oauth`, transitionType: 'link' });
    browser.tabs.set(2, { id: 2, windowId: 1, active: true, url: `https://${handle}/`, title: handle });
    chrome.webNavigation.onCreatedNavigationTarget.fire({ sourceTabId: 1, tabId: 2, url: `https://${handle}/` });
    await vi.waitFor(() => expect(browser.events.map((e) => e.type)).toEqual(expect.arrayContaining(['net-request', 'error', 'click', 'nav', 'tab-opened'])));
    await ask({ kind: 'session/stop' });
    expect(recorded()).not.toContain('demo-person');
    expect(browser.events.find((e) => e.type === 'net-request')!.payload).toMatchObject({ url: 'https://«redacted»/.well-known/did?name=_a.«redacted»' });
  });

  it('stays in what the person says about the recording', async () => {
    const { ask, type, browser } = await record();
    await type(handle);
    await ask({ kind: 'note/add', text: `${handle} cannot sign in` });
    expect(browser.events).toMatchObject([{ type: 'note', payload: { text: `${handle} cannot sign in` } }]);
  });

  it('is known again after Chrome restarted the worker, and forgotten after Stop', async () => {
    const { type, browser } = await record();
    await type(handle);
    const again = await start(browser);
    await vi.waitFor(() => expect(browser.events.map((e) => e.type)).toContain('session-note'));
    again.fail(`No account ${handle}`);
    await again.ask({ kind: 'session/stop' });
    expect(JSON.stringify(browser.events)).toContain('No account «redacted»');
    expect(JSON.stringify(browser.session)).not.toContain('demo-person');
    await again.ask({ kind: 'session/start', tabId: 1 });
    again.fail(`Hello ${handle}`);
    await again.ask({ kind: 'session/stop' });
    expect(JSON.stringify(browser.events)).toContain(`Hello ${handle}`);
  });

  // People pause to sign in.
  it('is also learned during a pause, from a page that was opened then', async () => {
    const { ask, type, fail, browser } = await record();
    await ask({ kind: 'session/pause' });
    expect(await ask({ kind: 'content/hello' }, page)).toMatchObject({ active: false, recorded: true });
    await type(handle);
    await ask({ kind: 'session/resume' });
    fail(`Welcome ${handle}`);
    await ask({ kind: 'session/stop' });
    expect(browser.events.filter((e) => e.type === 'error').map((e) => e.payload)).toMatchObject([{ message: 'Welcome «redacted»' }]);
    expect(await ask({ kind: 'content/hello' }, page)).toMatchObject({ active: false, recorded: false });
  });

  it('is learned when Chrome starts the worker for it', async () => {
    const { browser } = await record();
    const again = await start(browser);
    await again.type(handle);
    again.fail(`Welcome ${handle}`);
    await again.ask({ kind: 'session/stop' });
    expect(JSON.stringify(browser.events)).toContain('Welcome «redacted»');
  });

  it('is not listened to from a page that is not recorded, or without redaction', async () => {
    const { ask, type, fail, browser } = await start();
    await ask({ kind: 'session/start', tabId: 1 });
    await type(handle, true, { ...page, tab: { id: 7 } });
    fail(`a ${handle}`);
    await ask({ kind: 'session/stop' });
    await ask({ kind: 'session/start', tabId: 1, settings: { redactionEnabled: false } });
    await type(handle);
    fail(`b ${handle}`);
    await ask({ kind: 'session/stop' });
    expect(browser.events.filter((e) => e.type === 'error').map((e) => e.payload)).toMatchObject([{ message: `a ${handle}` }, { message: `b ${handle}` }]);
    expect(JSON.stringify(browser.session)).not.toContain('demo-person');
  });
});

describe('in Instant Replay', () => {
  it('is taken out when it is saved, also when the request was noticed first', async () => {
    const { ask, type, request, fail, browser, recorded } = await start();
    await ask({ kind: 'replay/start', tabId: 1 });
    request('https://app.example/find?q=alice');
    await type('alice', false);
    request(`https://${handle}/x`);
    fail(`No account ${handle}`);
    await type(handle);
    expect(await ask({ kind: 'replay/save' })).toMatchObject({ ok: true });
    expect(browser.events.filter((e) => e.type === 'net-request').map((e) => (e.payload as { url: string }).url)).toEqual([
      'https://app.example/find?q=«redacted»', 'https://«redacted»/x',
    ]);
    expect(recorded()).not.toMatch(/demo-person|alice/);
  });
});
