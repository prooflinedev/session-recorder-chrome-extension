/**
 * Browser capability checks and the few helpers that differ between browsers.
 *
 * Chrome has every API the recorder was written against. Safari lacks
 * `chrome.debugger`, `sidePanel`, `offscreen`, `tabCapture`, `downloads`,
 * `storage.local.setAccessLevel` and several `webNavigation` events, and calling
 * `addListener` on a missing event throws. Every Chrome-only call goes through
 * this module so one build runs in both browsers.
 *
 * Checks run at call time (not at import) so tests can stub `chrome` per case.
 */

type MaybeEvent<F> = { addListener(fn: F): void; removeListener(fn: F): void } | undefined;

function api(): typeof chrome | undefined {
  return typeof chrome === 'undefined' ? undefined : chrome;
}

export const capabilities = {
  /** Chrome DevTools Protocol access (network, console, screenshots). */
  debugger: (): boolean => typeof api()?.debugger?.attach === 'function',
  /** A side panel the toolbar button can open. */
  sidePanel: (): boolean => typeof api()?.sidePanel?.open === 'function',
  /** Offscreen documents (microphone and video hosts). */
  offscreen: (): boolean => typeof api()?.offscreen?.createDocument === 'function',
  /** Tab capture stream ids (tab video). */
  tabCapture: (): boolean => typeof api()?.tabCapture?.getMediaStreamId === 'function',
  /** The downloads API. */
  downloads: (): boolean => typeof api()?.downloads?.download === 'function',
  /** `storage.local.setAccessLevel`, which hides storage from content scripts. */
  storageAccessLevel: (): boolean =>
    typeof api()?.storage?.local?.setAccessLevel === 'function',
  /**
   * fflate's worker-based async zip finishes. It never does in Safari extension
   * pages (Phase 0 spike S7); no API reveals that, so this follows Chrome's
   * debugger API as the marker of a Chromium browser.
   */
  workerZip: (): boolean => typeof api()?.debugger?.attach === 'function',
};

/**
 * Keep `storage.local` (API keys, tokens) out of content scripts' reach where
 * the browser supports it. Resolves `false` where it doesn't.
 */
export async function restrictStorageToTrustedContexts(): Promise<boolean> {
  if (!capabilities.storageAccessLevel()) return false;
  await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
  return true;
}

/** How long a Blob URL handed to a download stays valid. */
const REVOKE_AFTER_MS = 60_000;

/**
 * Save a Blob as a file from an extension page: through the downloads API
 * where it exists, else through a temporary `<a download>` link.
 */
export async function saveBlob(blob: Blob, filename: string): Promise<void> {
  const url = URL.createObjectURL(blob);
  try {
    if (capabilities.downloads()) {
      await chrome.downloads.download({ url, filename });
    } else {
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.rel = 'noopener';
      a.style.display = 'none';
      document.body.append(a);
      a.click();
      a.remove();
    }
  } finally {
    // Give the download a moment to start reading the blob before revoking.
    setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
  }
}

/**
 * Add a listener to an extension event that may not exist in this browser.
 * Returns whether it was added.
 */
export function addListenerIfPresent<F>(event: MaybeEvent<F>, fn: F): boolean {
  if (!event || typeof event.addListener !== 'function') return false;
  event.addListener(fn);
  return true;
}

/** Counterpart of `addListenerIfPresent`. */
export function removeListenerIfPresent<F>(event: MaybeEvent<F>, fn: F): void {
  if (!event || typeof event.removeListener !== 'function') return;
  event.removeListener(fn);
}

export const RECORDER_PAGE = 'sidepanel.html';
const RECORDER_WINDOW = { width: 400, height: 760 };
/** storage.session key: the recorder window, where there is no side panel. */
const RECORDER_WINDOW_KEY = 'recorderWindow';
/** Broadcast kind telling an open recorder window which tab to record. */
export const RECORDER_TARGET_KIND = 'recorder/target';

/**
 * Show the recorder UI for a tab: the side panel where the browser has one,
 * else the same page in a small window that is told which tab to record. A
 * second click focuses the open window and points it at the new tab.
 */
let opening: Promise<void> = Promise.resolve();

export function openRecorderUI(tab: { id?: number; windowId?: number }): Promise<void> {
  if (tab.id === undefined) return Promise.resolve();
  // Chrome allows sidePanel.open only synchronously inside the toolbar click:
  // call it before anything is awaited or queued.
  if (capabilities.sidePanel()) return chrome.sidePanel.open({ tabId: tab.id });
  // Safari: one click at a time, so a quick second click finds the window the
  // first one opened rather than open another (each window hosts a microphone).
  opening = opening.catch(() => {}).then(() => openRecorderWindow(tab as { id: number; windowId?: number }));
  return opening;
}

async function openRecorderWindow(tab: { id: number; windowId?: number }): Promise<void> {
  const stored = (await chrome.storage.session.get(RECORDER_WINDOW_KEY).catch(() => ({}))) as Record<string, unknown>;
  const existing = stored[RECORDER_WINDOW_KEY] as number | undefined;
  if (existing !== undefined) {
    try {
      await chrome.windows.update(existing, { focused: true });
      // Clicked from the recorder window itself: just bring it forward.
      if (existing === tab.windowId) return;
      await chrome.runtime
        // Marked as a broadcast (lib/messaging) so the background's own request
        // handler ignores it; the recorder page's initRecorderTarget reads it.
        .sendMessage({ kind: RECORDER_TARGET_KIND, tabId: tab.id, __sr_broadcast__: true })
        .catch(() => {});
      return;
    } catch {
      /* closed: open a new one */
    }
  }
  const url = chrome.runtime.getURL(`${RECORDER_PAGE}?tabId=${tab.id}`);
  const win = await chrome.windows.create({ url, type: 'popup', ...RECORDER_WINDOW });
  if (win?.id !== undefined) await chrome.storage.session.set({ [RECORDER_WINDOW_KEY]: win.id }).catch(() => {});
}

/**
 * Safari: open Safari's settings at this extension, through the app that
 * carries it (native message -> the app's sessionrecorder:// link). Resolves
 * whether the app said it opened them.
 */
export async function openSafariExtensionSettings(): Promise<boolean> {
  try {
    const reply = (await chrome.runtime.sendNativeMessage('sh.proofline.session-recorder', { type: 'open-settings' })) as
      | { opened?: boolean }
      | undefined;
    return reply?.opened === true;
  } catch {
    return false;
  }
}

/** Whether a recorder window is open (Safari). */
export async function recorderWindowOpen(): Promise<boolean> {
  const stored = (await chrome.storage.session.get(RECORDER_WINDOW_KEY).catch(() => ({}))) as Record<string, unknown>;
  const id = stored[RECORDER_WINDOW_KEY];
  if (typeof id !== 'number') return false;
  try {
    await chrome.windows.get(id);
    return true;
  } catch {
    return false;
  }
}

/** Whether `windowId` was the recorder window; forgets it if so. */
export async function recorderWindowClosed(windowId: number): Promise<boolean> {
  const stored = (await chrome.storage.session.get(RECORDER_WINDOW_KEY).catch(() => ({}))) as Record<string, unknown>;
  if (stored[RECORDER_WINDOW_KEY] !== windowId) return false;
  await chrome.storage.session.remove(RECORDER_WINDOW_KEY).catch(() => {});
  return true;
}

// ----------------------------------------------------------------------------
// Recorder page side: which tab to record, and where to open other pages.
// ----------------------------------------------------------------------------

let targetTabId: number | undefined;

/** The tab the recorder window was opened for (`?tabId=`), if any. */
export function recorderTargetFromSearch(search: string): number | undefined {
  const raw = new URLSearchParams(search).get('tabId');
  const n = raw === null ? NaN : Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

/** In the recorder page: remember the target and follow retargeting. */
export function initRecorderTarget(): void {
  if (typeof location === 'undefined') return;
  targetTabId = recorderTargetFromSearch(location.search);
  if (targetTabId === undefined) return;
  chrome.runtime.onMessage.addListener((msg: { kind?: string; tabId?: unknown }) => {
    if (msg?.kind === RECORDER_TARGET_KIND && typeof msg.tabId === 'number') targetTabId = msg.tabId;
    return false;
  });
}

/** The tab this recorder window records, if it runs in a window. */
export function recorderTargetTabId(): number | undefined {
  return targetTabId;
}

/**
 * The tab Record applies to: the window's target where the recorder runs in a
 * window, else the active tab next to the side panel.
 */
export async function resolveRecordTarget(): Promise<number | undefined> {
  if (targetTabId !== undefined) {
    try {
      const tab = await chrome.tabs.get(targetTabId);
      if (tab.id !== undefined) return tab.id;
    } catch {
      /* closed */
    }
    return undefined;
  }
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0]?.id;
}

/**
 * Open a page in a new tab. From the recorder window, put it in the recorded
 * tab's browser window rather than the small recorder window.
 */
export async function openTab(url: string): Promise<chrome.tabs.Tab | undefined> {
  if (targetTabId !== undefined) {
    try {
      const { windowId } = await chrome.tabs.get(targetTabId);
      const tab = await chrome.tabs.create({ url, windowId });
      await chrome.windows.update(windowId, { focused: true }).catch(() => {});
      return tab;
    } catch {
      /* target gone: fall through */
    }
  }
  return chrome.tabs.create({ url });
}
