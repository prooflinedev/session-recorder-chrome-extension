/**
 * Runs the real background script on a pretend Chrome with an in-memory database,
 * so tests can start, pause and stop a recording without a browser.
 *
 * What a test wants to see or to go wrong is a `vi.fn`: `attach`, `sendCommand`,
 * `sendMessage` (to a page), `takePicture`, `removeCSS` and `write` (to the database).
 */

import { vi } from 'vitest';

import type { ContentMessage, RequestMessage, ResponseFor } from '@/lib/messaging';
import type { Asset, EventType, Session, SessionEvent } from '@/lib/session/types';

type Listener = (...args: any[]) => void;
type Target = { tabId: number };

/** Every listener of the running background script. */
const heard: Set<Listener>[] = [];

/** A Chrome event: the background listens, the test fires it. */
function chromeEvent() {
  const listeners = new Set<Listener>();
  heard.push(listeners);
  return {
    addListener: (listener: Listener) => void listeners.add(listener),
    removeListener: (listener: Listener) => void listeners.delete(listener),
    fire: (...args: any[]) => [...listeners].forEach((listener) => listener(...args)),
  };
}

function storageArea() {
  const values: Record<string, unknown> = {};
  return {
    get: async (keys: string | string[]) =>
      Object.fromEntries([keys].flat().filter((k) => k in values).map((k) => [k, values[k]])),
    set: async (more: Record<string, unknown>) => void Object.assign(values, more),
    remove: async (key: string) => void delete values[key],
    setAccessLevel: async () => {},
  };
}

/** The background script with two open web pages, tabs 1 and 2. */
export async function runBackground() {
  const stores = {
    sessions: new Map<string, Session>(),
    events: new Map<string, SessionEvent>(),
    assets: new Map<string, Asset>(),
  };
  type Store = keyof typeof stores;
  const write = vi.fn(async (store: Store, value: Session | SessionEvent | Asset) => {
    (stores[store] as Map<string, unknown>).set(value.id, structuredClone(value));
  });
  const all = (store: Store) => structuredClone([...stores[store].values()]);
  const database = {
    put: write,
    get: async (store: Store, id: string) => structuredClone(stores[store].get(id)),
    getAll: async (store: Store) => all(store),
    getAllFromIndex: async (store: Store, _index: string, sessionId: string) =>
      all(store).filter((value) => 'sessionId' in value && value.sessionId === sessionId),
    transaction: (store: Store) => ({
      objectStore: () => ({ put: (value: SessionEvent) => write(store, value) }),
      done: Promise.resolve(),
    }),
  };

  const tabs = [1, 2].map((id) => ({
    id,
    windowId: 1,
    active: id === 1,
    title: `Page ${id}`,
    url: `https://app.example/${id}`,
  }));
  /** Tabs that have the debugger attached. */
  const attached = new Set<number>();
  const attach = vi.fn(({ tabId }: Target, _version: string, done: () => void) => {
    attached.add(tabId);
    done();
  });
  const sendCommand = vi.fn(
    (_tab: Target, _method: string, _params: unknown, done: (result: object) => void) => done({}),
  );
  const sendMessage = vi.fn(async (_tabId: number, _msg: ContentMessage): Promise<unknown> => undefined);
  const removeCSS = vi.fn(async () => {});
  const chrome = {
    action: { onClicked: chromeEvent() },
    alarms: { create: () => {}, clear: async () => true, onAlarm: chromeEvent() },
    commands: { onCommand: chromeEvent() },
    debugger: {
      onEvent: chromeEvent(),
      onDetach: chromeEvent(),
      attach,
      detach: ({ tabId }: Target, done: () => void) => {
        attached.delete(tabId);
        done();
      },
      sendCommand,
    },
    runtime: {
      ContextType: {},
      getContexts: async () => [],
      getURL: (path: string) => `chrome-extension://recorder/${path}`,
      onInstalled: chromeEvent(),
      onMessage: chromeEvent(),
      onStartup: chromeEvent(),
      sendMessage: async () => undefined,
    },
    scripting: { executeScript: vi.fn(async () => []), insertCSS: async () => {}, removeCSS },
    storage: { local: storageArea(), session: storageArea() },
    tabs: {
      create: vi.fn(async () => ({})),
      get: async (id: number) => {
        const tab = tabs.find((t) => t.id === id);
        if (!tab) throw new Error(`No tab with id: ${id}.`);
        return tab;
      },
      query: async () => tabs.filter((t) => t.active),
      onActivated: chromeEvent(),
      onCreated: chromeEvent(),
      onRemoved: chromeEvent(),
      onUpdated: chromeEvent(),
      sendMessage,
    },
    webNavigation: {
      onCommitted: chromeEvent(),
      onCreatedNavigationTarget: chromeEvent(),
      onHistoryStateUpdated: chromeEvent(),
      onReferenceFragmentUpdated: chromeEvent(),
    },
    windows: { WINDOW_ID_NONE: -1, onFocusChanged: chromeEvent() },
  };
  vi.stubGlobal('chrome', chrome);
  vi.stubGlobal('BroadcastChannel', class { postMessage() {} });
  // The whole range of a recording's events, as `getAllFromIndex` above takes it.
  vi.stubGlobal('IDBKeyRange', { bound: ([sessionId]: [string]) => sessionId });
  vi.doMock('idb', () => ({ openDB: async () => database }));
  // Pictures need a real page to look at.
  const takePicture = vi.fn(async () => ({ data: '' }));
  vi.doMock('@/lib/privacy/frame', async (original) => ({
    ...(await original<object>()),
    protectedFrame: takePicture,
  }));
  const boot = async () => {
    for (const listeners of heard) listeners.clear();
    vi.resetModules();
    const { default: background } = await import('@/entrypoints/background');
    background.main();
  };
  await boot();

  return {
    attach,
    attached,
    chrome,
    removeCSS,
    sendCommand,
    sendMessage,
    takePicture,
    write,
    /** Starts the background script again, as Chrome does after it was put to sleep. */
    restart: boot,
    /** Sends a message as the side panel, or as the page in a tab. */
    send: <K extends RequestMessage['kind']>(
      msg: Extract<RequestMessage, { kind: K }>,
      tabId?: number,
    ): Promise<ResponseFor[K]> =>
      new Promise((resolve) => {
        const sender = tabId === undefined ? {} : { tab: { id: tabId } };
        chrome.runtime.onMessage.fire(msg, sender, resolve);
      }),
    /** Fires a debugger event of a tab, such as a request. */
    cdp: (tabId: number, method: string, params: object) =>
      chrome.debugger.onEvent.fire({ tabId }, method, params),
    /** The stored events of one type, in the order of the report. */
    stored: <T extends EventType>(type: T) =>
      [...stores.events.values()]
        .filter((e): e is Extract<SessionEvent, { type: T }> => e.type === type)
        .sort((a, b) => a.t - b.t),
    sessions: () => [...stores.sessions.values()],
    assets: () => [...stores.assets.values()],
  };
}
