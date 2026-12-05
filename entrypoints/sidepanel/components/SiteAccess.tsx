import React, { useEffect, useState } from 'react';
import { addListenerIfPresent, capabilities, recorderTargetTabId, removeListenerIfPresent } from '@/lib/platform';

const ALL_SITES: chrome.permissions.Permissions = { origins: ['<all_urls>'] };
/** storage.local: the user chose to allow sites one at a time. */
const DISMISSED_KEY = 'siteAccessDismissed';

/** Whether the extension may run on the tab this recorder records. */
async function targetAllowed(): Promise<boolean> {
  const tabId = recorderTargetTabId();
  if (tabId === undefined) return false;
  try {
    const { url } = await chrome.tabs.get(tabId);
    if (!url || !/^https?:/i.test(url)) return false;
    return await chrome.permissions.contains({ origins: [`${new URL(url).origin}/*`] });
  } catch {
    return false;
  }
}

/**
 * Safari asks the user to allow an extension on websites, per site or for all
 * of them; until then nothing can be recorded. Shown only where there is no
 * side panel (Safari).
 */
export function SiteAccess(): React.JSX.Element | null {
  // Chrome users may restrict site access on purpose; leave that to Chrome.
  const relevant = !capabilities.sidePanel();
  const [granted, setGranted] = useState<boolean | undefined>(undefined);

  useEffect(() => {
    if (!relevant) return;
    let live = true;
    // Nothing to ask when all sites are allowed, when the recorded site is
    // (the user allows sites one at a time), or after the user said not now.
    const check = () =>
      void (async () => {
        try {
          const dismissed = (await chrome.storage.local.get(DISMISSED_KEY))[DISMISSED_KEY] === true;
          const ok = dismissed || (await chrome.permissions.contains(ALL_SITES)) || (await targetAllowed());
          if (live) setGranted(ok);
        } catch {
          if (live) setGranted(true);
        }
      })();
    check();
    const onChange = () => check();
    type Ev = { addListener(f: () => void): void; removeListener(f: () => void): void } | undefined;
    const added = chrome.permissions?.onAdded as unknown as Ev;
    const removed = chrome.permissions?.onRemoved as unknown as Ev;
    addListenerIfPresent(added, onChange);
    addListenerIfPresent(removed, onChange);
    window.addEventListener('focus', onChange);
    return () => {
      live = false;
      removeListenerIfPresent(added, onChange);
      removeListenerIfPresent(removed, onChange);
      window.removeEventListener('focus', onChange);
    };
  }, [relevant]);

  if (granted !== false) return null;

  // permissions.request must run directly in the click: Safari ignores it after an await.
  const allow = () => {
    void chrome.permissions
      .request(ALL_SITES)
      .then((ok) => setGranted(ok))
      .catch(() => {});
  };

  const dismiss = () => {
    setGranted(true);
    void chrome.storage.local.set({ [DISMISSED_KEY]: true }).catch(() => {});
  };

  return (
    <div className="site-access" role="status">
      <p>
        Allow Session Recorder on websites so it can record the pages you test. You can also allow
        single sites from the toolbar button.
      </p>
      <div className="site-access__actions">
        <button type="button" className="btn" onClick={allow}>
          Allow on all websites
        </button>
        <button type="button" className="btn btn--ghost" onClick={dismiss}>
          Not now
        </button>
      </div>
    </div>
  );
}
