// What the background script does with the pages of the tabs it records.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pretendBrowser, startWorker } from '../fixtures/pretend-browser';

afterEach(() => vi.unstubAllGlobals());

describe('a title that is really the address of the page', () => {
  // Chrome gives a page its address as the title until it has one of its own.
  const url = 'https://app.example/invite?email=jane@x.com&token=abc123';
  const title = 'app.example/invite?email=jane@x.com&token=abc123';
  const cleaned = 'app.example/invite?email=«redacted»&token=«redacted»';

  it('is cleaned like the address when a recording starts', async () => {
    const browser = pretendBrowser([{ id: 1, url, title }]);
    const { ask } = await startWorker(browser);
    const { session } = await ask({ kind: 'session/start', tabId: 1 });
    expect(session).toMatchObject({ name: cleaned, tabs: [{ title: cleaned }] });
    expect(JSON.stringify([...browser.sessions.values()])).not.toMatch(/jane|abc123/);
  });

  it('is cleaned in a tab the page opens', async () => {
    const browser = pretendBrowser();
    const { ask, chrome } = await startWorker(browser);
    await ask({ kind: 'session/start', tabId: 1 });
    browser.tabs.set(2, { id: 2, windowId: 1, active: true, url, title });
    chrome.webNavigation.onCreatedNavigationTarget.fire({ sourceTabId: 1, tabId: 2, url });
    await vi.waitFor(() => expect(browser.events.map((e) => e.type)).toContain('tab-opened'));
    chrome.tabs.onActivated.fire({ tabId: 2 });
    chrome.tabs.onRemoved.fire(2);
    expect(browser.events).toMatchObject([
      { type: 'tab-opened', payload: { title: cleaned } },
      { type: 'tab-switch', payload: { toTitle: cleaned } },
      { type: 'tab-closed', payload: { title: cleaned } },
    ]);
    expect(JSON.stringify([[...browser.sessions.values()], browser.events])).not.toMatch(/jane|abc123/);
  });

  // Mail programs write whose mail it is.
  it('keeps no email address in any title', async () => {
    const browser = pretendBrowser([{ id: 1, url, title: 'Inbox (3) - jane@x.com - Mail' }]);
    const { ask } = await startWorker(browser);
    const { session } = await ask({ kind: 'session/start', tabId: 1 });
    expect(session).toMatchObject({ name: 'Inbox (3) - «redacted» - Mail', tabs: [{ title: 'Inbox (3) - «redacted» - Mail' }] });
  });

  it('does not change other titles', async () => {
    const browser = pretendBrowser([{ id: 1, url, title: 'Forgot your password? Ticket #12: a=b' }]);
    const { ask } = await startWorker(browser);
    const { session } = await ask({ kind: 'session/start', tabId: 1 });
    expect(session).toMatchObject({ name: 'Forgot your password? Ticket #12: a=b' });
  });
});

describe('a page that belongs to no tab, as in the side panel of another extension', () => {
  const page = { url: 'https://assistant.example/', frameId: 0 };
  const typed = { type: 'input', payload: { descriptor: { tag: 'input', selector: 'input' }, value: 'my private question', redacted: false } } as const;

  it('is told that it is not recorded', async () => {
    const { ask } = await startWorker(pretendBrowser());
    expect(await ask({ kind: 'content/hello' }, page)).toMatchObject({ active: false });
    await ask({ kind: 'session/start', tabId: 1 });
    expect(await ask({ kind: 'content/hello' }, page)).toMatchObject({ active: false });
    expect(await ask({ kind: 'content/hello' }, { ...page, tab: { id: 1 } })).toMatchObject({ active: true });
  });

  it('adds nothing to a recording', async () => {
    const browser = pretendBrowser();
    const { ask } = await startWorker(browser);
    await ask({ kind: 'session/start', tabId: 1 });
    await ask({ kind: 'capture/event', event: typed }, page);
    expect(browser.events).toEqual([]);
    await ask({ kind: 'capture/event', event: typed }, { ...page, tab: { id: 1 } });
    expect(browser.events).toMatchObject([{ type: 'input', tabId: 1 }]);
  });
});

describe('page changes during Instant Replay', () => {
  const startReplay = async () => {
    const browser = pretendBrowser();
    const worker = await startWorker(browser);
    expect(await worker.ask({ kind: 'replay/start', tabId: 1 })).toEqual({ ok: true });
    /** The user goes to a tab, and replay with them. */
    const follow = async (tabId: number) => {
      worker.chrome.tabs.onActivated.fire({ tabId });
      await vi.waitFor(async () => expect(await worker.ask({ kind: 'replay/state' })).toMatchObject({ tabId }));
    };
    const savedPages = async () => {
      expect(await worker.ask({ kind: 'replay/save' })).toMatchObject({ ok: true });
      return browser.events.filter((e) => e.type === 'nav' || e.type === 'spa-route')
        .map(({ type, tabId, payload }) => ({ type, tabId, payload }));
    };
    return { ...worker, browser, follow, savedPages };
  };

  it('are saved with cleaned addresses, as in a recording', async () => {
    const { chrome, savedPages } = await startReplay();
    const { onCommitted, onHistoryStateUpdated, onReferenceFragmentUpdated } = chrome.webNavigation;
    const page = { tabId: 1, frameId: 0, transitionType: 'link' };
    onCommitted.fire({ ...page, url: 'https://app.example/orders?token=abc123' });
    onHistoryStateUpdated.fire({ ...page, url: 'https://app.example/orders/7?email=jane@x.com' });
    onReferenceFragmentUpdated.fire({ ...page, url: 'https://app.example/orders/7#access_token=abc123' });
    expect(await savedPages()).toEqual([
      { type: 'nav', tabId: 1, payload: { url: 'https://app.example/orders?token=«redacted»', transitionType: 'link' } },
      { type: 'spa-route', tabId: 1, payload: { url: 'https://app.example/orders/7?email=«redacted»', method: 'pushState' } },
      { type: 'spa-route', tabId: 1, payload: { url: 'https://app.example/orders/7#access_token=«redacted»', method: 'replaceState' } },
    ]);
  });

  it.each([
    ['an embedded page', { tabId: 1, frameId: 4, url: 'https://ads.example/' }],
    ['another tab', { tabId: 5, frameId: 0, url: 'https://bank.example/' }],
    ['a file on the computer', { tabId: 1, frameId: 0, url: 'file:///Users/jane/salary.html' }],
  ])('leave out %s', async (_name, page) => {
    const { chrome, savedPages } = await startReplay();
    chrome.webNavigation.onCommitted.fire(page);
    chrome.webNavigation.onHistoryStateUpdated.fire(page);
    chrome.webNavigation.onReferenceFragmentUpdated.fire(page);
    expect(await savedPages()).toEqual([]);
  });

  it('go on in a tab the page opens, beginning with its first page', async () => {
    const { browser, chrome, follow, savedPages } = await startReplay();
    browser.tabs.set(2, { id: 2, windowId: 1, active: true, url: 'https://app.example/help?token=abc123' });
    chrome.webNavigation.onCreatedNavigationTarget.fire({ sourceTabId: 1, tabId: 2 });
    await follow(2);
    chrome.webNavigation.onCommitted.fire({ tabId: 1, frameId: 0, url: 'https://app.example/behind' });
    chrome.webNavigation.onCommitted.fire({ tabId: 2, frameId: 0, url: 'https://app.example/help/2' });
    expect(await savedPages()).toMatchObject([
      { type: 'nav', tabId: 2, payload: { url: 'https://app.example/help?token=«redacted»' } },
      { type: 'nav', tabId: 2, payload: { url: 'https://app.example/help/2' } },
    ]);
  });

  it('are saved each time the user goes to another tab, also when nothing changed there', async () => {
    const { browser, chrome, follow, savedPages } = await startReplay();
    browser.tabs.set(2, { id: 2, windowId: 1, active: true, url: 'https://login.example/' });
    chrome.webNavigation.onCreatedNavigationTarget.fire({ sourceTabId: 1, tabId: 2 });
    await follow(2);
    await follow(1);
    await follow(2);
    browser.tabs.get(1)!.url = 'https://app.example/welcome?token=abc123';
    await follow(1);
    expect(await savedPages()).toMatchObject([
      { type: 'nav', tabId: 2, payload: { url: 'https://login.example/' } },
      { type: 'nav', tabId: 1, payload: { url: 'https://app.example/' } },
      { type: 'nav', tabId: 2, payload: { url: 'https://login.example/' } },
      { type: 'nav', tabId: 1, payload: { url: 'https://app.example/welcome?token=«redacted»' } },
    ]);
  });
});

describe('a page that loads later', () => {
  const page = { tab: { id: 1 }, frameId: 0 };

  it.each(['session/start', 'replay/start'] as const)('learns after %s how long the pointer rests for a hover', async (kind) => {
    const browser = pretendBrowser();
    browser.local.defaultSettings = { hoverDwellMs: 400 };
    const { ask } = await startWorker(browser);
    expect(await ask({ kind, tabId: 1 })).toMatchObject({ ok: true });
    expect(await ask({ kind: 'content/hello' }, page)).toMatchObject({ active: true, hoverDwellMs: 400 });
  });
});

it('starts to record a page that is still loading', async () => {
  const { ask } = await startWorker(pretendBrowser([{ id: 1, url: 'https://app.example/', loaded: new Promise(() => {}) }]));
  const answered = vi.fn();
  void ask({ kind: 'session/start', tabId: 1 }).then(answered);
  await vi.waitFor(() => expect(answered).toHaveBeenCalled());
});

describe('a page that loads while the markup editor is open', () => {
  const openEditor = async () => {
    const browser = pretendBrowser();
    const worker = await startWorker(browser);
    await worker.ask({ kind: 'session/start', tabId: 1 });
    expect(await worker.ask({ kind: 'annotation/toggle' })).toEqual({ ok: true, annotating: true });
    const hello = (tabId: number, frameId = 0) => worker.ask({ kind: 'content/hello' }, { tab: { id: tabId }, frameId });
    const load = (tabId: number, frameId = 0) =>
      worker.chrome.webNavigation.onCommitted.fire({ tabId, frameId, url: 'https://app.example/' });
    return { ...worker, browser, hello, load };
  };

  it('is recorded, because the editor went away with the page before', async () => {
    const { hello, load, shown } = await openEditor();
    // It may ask before Chrome reports it.
    expect(await hello(1)).toMatchObject({ active: true, annotating: false });
    load(1);
    expect(shown()).toMatchObject({ annotating: false });
    expect(await hello(1, 3)).toMatchObject({ active: true, annotating: false });
  });

  it('waits for the editor when it is embedded in the page under it', async () => {
    const { hello, load, shown } = await openEditor();
    load(1, 3);
    expect(await hello(1, 3)).toMatchObject({ active: true, annotating: true });
    expect(shown()).toMatchObject({ annotating: true });
  });

  it('is recorded in another tab, and the editor stays open', async () => {
    const { browser, chrome, hello, load, shown } = await openEditor();
    browser.tabs.set(2, { id: 2, windowId: 1, active: false, url: 'https://app.example/help' });
    chrome.webNavigation.onCreatedNavigationTarget.fire({ sourceTabId: 1, tabId: 2 });
    await vi.waitFor(() => expect(shown()?.attachedTabIds).toContain(2));
    load(2);
    expect(await hello(2)).toMatchObject({ active: true, annotating: false });
    expect(shown()).toMatchObject({ annotating: true });
  });
});

describe('the markup editor, while the picture for it is taken', () => {
  const openSlowly = async () => {
    const browser = pretendBrowser();
    const worker = await startWorker(browser);
    await worker.ask({ kind: 'session/start', tabId: 1 });
    let taken = () => {};
    const taking = new Promise<void>((started) => {
      browser.takePicture = () => new Promise((resolve) => { taken = () => resolve({ data: 'picture' }); started(); });
    });
    const opened = worker.ask({ kind: 'annotation/toggle' });
    await taking;
    const finish = async () => { taken(); await opened; };
    /** What the page was told about the editor. */
    const told = () => worker.sent.filter(({ to, message }) => to === 1 && message.kind === 'content/annotate').map(({ message }) => message.on);
    return { ...worker, finish, told };
  };

  it('opens when it is ready', async () => {
    const { finish, told } = await openSlowly();
    await finish();
    expect(told()).toEqual([true]);
  });

  it('does not open on a page that loaded meanwhile', async () => {
    const { chrome, finish, shown, told } = await openSlowly();
    chrome.webNavigation.onCommitted.fire({ tabId: 1, frameId: 0, url: 'https://app.example/next' });
    await finish();
    expect(told()).toEqual([]);
    expect(shown()).toMatchObject({ annotating: false });
  });

  it('stays closed when it was closed again meanwhile', async () => {
    const { ask, finish, told } = await openSlowly();
    expect(await ask({ kind: 'annotation/toggle' })).toEqual({ ok: true, annotating: false });
    await finish();
    expect(told()).toEqual([false]);
  });
});
