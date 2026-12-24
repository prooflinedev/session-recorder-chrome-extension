/**
 * Runs the real background script on a pretend Chrome, for tests.
 *
 * `pretendBrowser()` is what stays when Chrome restarts the extension's worker:
 * the open tabs, everything stored, and the recorder page. `startWorker()` runs
 * the background script in it from the beginning; a second call is a restart.
 */
import { vi } from 'vitest';
import { OFFSCREEN_MARKER, type AppState, type RequestMessage, type ResponseFor } from '@/lib/messaging';
import type { Session, SessionEvent } from '@/lib/session/types';

type Message = { kind: string; [field: string]: unknown };
type Tab = Partial<chrome.tabs.Tab> & {
  id: number;
  url: string;
  /** Done when the page and its frames have loaded. */
  loaded?: Promise<void>;
};

export function pretendBrowser(tabs: Tab[] = [{ id: 1, url: 'https://app.example/', title: 'App' }]) {
  return {
    tabs: new Map(tabs.map((tab) => [tab.id, { windowId: 1, active: true, ...tab }])),
    sessions: new Map<string, Session>(),
    events: [] as SessionEvent[],
    local: {} as Record<string, unknown>,
    session: {} as Record<string, unknown>,
    takePicture: async () => ({ data: 'picture' }),
    refuseDebugger: false,
    /** Tabs with the extension's debugger. Chrome keeps it when it restarts the worker. */
    debugged: new Set<number>(),
    recorderPage: {
      open: false,
      answer: (message: Message): unknown =>
        message.kind === 'replayvideo/save' ? { url: 'data:video/webm,', origin: Date.now() } : { ok: true },
    },
  };
}
export type PretendBrowser = ReturnType<typeof pretendBrowser>;

function chromeEvent() {
  type Listener = (...args: any[]) => unknown;
  const listeners = new Set<Listener>();
  return {
    addListener: (listener: Listener) => void listeners.add(listener),
    removeListener: (listener: Listener) => void listeners.delete(listener),
    fire: (...args: unknown[]) => [...listeners].forEach((listener) => listener(...args)),
  };
}

const storageArea = (values: Record<string, unknown>) => ({
  get: async () => ({ ...values }),
  set: async (added: object) => void Object.assign(values, added),
  remove: async (key: string) => void delete values[key],
  setAccessLevel: async () => {},
});

export async function startWorker(browser: PretendBrowser) {
  /** Every message the background sent, and where to. */
  const sent: { to: number | 'panel' | 'recorder'; message: Message }[] = [];
  const nothing = async () => {};
  const notAttached = (tabId: number) => `Debugger is not attached to the tab with id: ${tabId}.`;
  const answer = (done: () => void, error?: string) => {
    chrome.runtime.lastError = error ? { message: error } : undefined;
    done();
    chrome.runtime.lastError = undefined;
  };
  const chrome = {
    runtime: {
      lastError: undefined as { message: string } | undefined,
      ContextType: { OFFSCREEN_DOCUMENT: 'OFFSCREEN_DOCUMENT' },
      onMessage: chromeEvent(), onStartup: chromeEvent(), onInstalled: chromeEvent(),
      getURL: (path: string) => `chrome-extension://recorder/${path}`,
      getContexts: async () => (browser.recorderPage.open ? [{}] : []),
      sendMessage: async (message: Message) => {
        const to = OFFSCREEN_MARKER in message ? 'recorder' : 'panel';
        sent.push({ to, message });
        return to === 'recorder' && browser.recorderPage.open ? browser.recorderPage.answer(message) : undefined;
      },
    },
    tabs: {
      onCreated: chromeEvent(), onUpdated: chromeEvent(), onActivated: chromeEvent(), onRemoved: chromeEvent(),
      get: async (id: number) => {
        const tab = browser.tabs.get(id);
        if (!tab) throw new Error(`No tab with id: ${id}.`);
        return tab;
      },
      query: async () => [...browser.tabs.values()].filter((tab) => tab.active),
      sendMessage: async (to: number, message: Message) => void sent.push({ to, message }),
      create: async () => ({ id: 99 }),
    },
    windows: { WINDOW_ID_NONE: -1, onFocusChanged: chromeEvent(), getLastFocused: async () => ({ id: 1 }) },
    webNavigation: {
      onCreatedNavigationTarget: chromeEvent(), onCommitted: chromeEvent(),
      onHistoryStateUpdated: chromeEvent(), onReferenceFragmentUpdated: chromeEvent(),
    },
    scripting: {
      insertCSS: nothing, removeCSS: nothing,
      executeScript: async (script: { target: { tabId: number }; injectImmediately?: boolean }) => {
        if (!script.injectImmediately) await browser.tabs.get(script.target.tabId)?.loaded;
        return [];
      },
    },
    debugger: {
      onEvent: chromeEvent(), onDetach: chromeEvent(),
      attach: ({ tabId }: { tabId: number }, _version: string, done: () => void) => {
        const refused = browser.refuseDebugger ? 'Cannot attach to this target.'
          : browser.debugged.has(tabId) ? `Another debugger is already attached to the tab with id: ${tabId}.` : undefined;
        if (!refused) browser.debugged.add(tabId);
        answer(done, refused);
      },
      detach: ({ tabId }: { tabId: number }, done: () => void) => answer(done, browser.debugged.delete(tabId) ? undefined : notAttached(tabId)),
      sendCommand: ({ tabId }: { tabId: number }, _method: string, _params: object, done: (result: object) => void) =>
        answer(() => done({}), browser.debugged.has(tabId) ? undefined : notAttached(tabId)),
    },
    storage: { local: storageArea(browser.local), session: storageArea(browser.session), onChanged: chromeEvent() },
    offscreen: {
      Reason: { USER_MEDIA: 'USER_MEDIA' },
      createDocument: async () => { browser.recorderPage.open = true; },
      closeDocument: async () => { browser.recorderPage.open = false; },
    },
    alarms: { onAlarm: chromeEvent(), create: () => {}, clear: nothing },
    commands: { onCommand: chromeEvent() },
    action: { onClicked: chromeEvent() },
  };
  vi.stubGlobal('chrome', chrome);
  vi.stubGlobal('BroadcastChannel', class { postMessage() {} });

  const keep = async (session: Session) => void browser.sessions.set(session.id, structuredClone(session));
  vi.resetModules();
  vi.doMock('@/lib/storage', () => ({
    createSession: keep,
    updateSession: keep,
    listSessions: async () => structuredClone([...browser.sessions.values()]),
    getEvents: async () => browser.events,
    saveReplaySession: async (session: Session, events: SessionEvent[]) => {
      await keep(session);
      browser.events.push(...events);
    },
    EventWriter: class {
      add(event: SessionEvent) { browser.events.push(event); }
      async flush() {}
      async dispose() {}
      size() { return 0; }
    },
  }));
  vi.doMock('@/lib/privacy/frame', () => ({
    forgetTab: () => {},
    regionsFor: nothing,
    protectedFrame: () => browser.takePicture(),
  }));
  (await import('@/entrypoints/background')).default.main();

  /** Sends the background a message, from the panel or from the given page, and waits for the answer. */
  const ask = <K extends RequestMessage['kind']>(message: Extract<RequestMessage, { kind: K }>, page: object = {}) =>
    new Promise<ResponseFor[K]>((resolve) => chrome.runtime.onMessage.fire(message, page, resolve));
  /** What the panel was told last, without asking. */
  const shown = () =>
    sent.findLast(({ message }) => message.kind === 'state/update')?.message.state as AppState | undefined;
  return { chrome, sent, ask, shown };
}
