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

/**
 * Show the recorder UI for a tab: the side panel where the browser has one,
 * else the same page in a small window that is told which tab to record.
 */
export async function openRecorderUI(tab: { id?: number; windowId?: number }): Promise<void> {
  if (tab.id === undefined) return;
  if (capabilities.sidePanel()) {
    await chrome.sidePanel.open({ tabId: tab.id });
    return;
  }
  const url = chrome.runtime.getURL(`${RECORDER_PAGE}?tabId=${tab.id}`);
  await chrome.windows.create({ url, type: 'popup', ...RECORDER_WINDOW });
}
