import React, { useEffect, useState } from 'react';
import {
  addListenerIfPresent,
  capabilities,
  openSafariExtensionSettings,
  recorderTargetTabId,
  removeListenerIfPresent,
} from '@/lib/platform';

const ALL_SITES: chrome.permissions.Permissions = { origins: ['<all_urls>'] };
/** How Safari records "Allow" for every website (http and https only). */
const ALL_WEB_SITES: chrome.permissions.Permissions = { origins: ['*://*/*'] };

/** All websites allowed, in either form the browser may record it. */
async function allSitesAllowed(): Promise<boolean> {
  const has = (p: chrome.permissions.Permissions) => chrome.permissions.contains(p).catch(() => false);
  return (await has(ALL_SITES)) || (await has(ALL_WEB_SITES));
}
/**
 * storage.session: the user said "Not now". It lasts until Safari quits, so
 * the banner comes back later if recording still can't reach the site.
 */
const DISMISSED_KEY = 'siteAccessDismissed';

async function dismissedForNow(): Promise<boolean> {
  const area = chrome.storage.session ?? chrome.storage.local;
  return (await area.get(DISMISSED_KEY))[DISMISSED_KEY] === true;
}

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
  const [help, setHelp] = useState(false);
  const [settingsFailed, setSettingsFailed] = useState(false);

  useEffect(() => {
    if (!relevant) return;
    let live = true;
    // Earlier builds kept "Not now" for good.
    void chrome.storage.local.remove(DISMISSED_KEY).catch(() => {});
    // Nothing to ask when all sites are allowed, when the recorded site is
    // (the user allows sites one at a time), or after the user said not now.
    const check = () =>
      void (async () => {
        try {
          const dismissed = await dismissedForNow();
          const ok = dismissed || (await allSitesAllowed()) || (await targetAllowed());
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

  // permissions.request must run directly in the click: Safari ignores it after
  // an await. Safari shows no prompt for access the manifest already requires,
  // so when nothing was granted, show where to allow it instead.
  const allow = () => {
    void chrome.permissions
      .request(ALL_SITES)
      .catch(() => false)
      .then(async () => {
        const ok = (await allSitesAllowed()) || (await targetAllowed());
        setGranted(ok);
        if (!ok) setHelp(true);
      });
  };

  const openSettings = () => {
    void openSafariExtensionSettings().then((opened) => setSettingsFailed(!opened));
  };

  const dismiss = () => {
    setGranted(true);
    void (chrome.storage.session ?? chrome.storage.local).set({ [DISMISSED_KEY]: true }).catch(() => {});
  };

  if (help) {
    return (
      <div className="site-access" role="status">
        <p>Safari asks you to allow website access in its settings:</p>
        <ol className="site-access__steps">
          <li>Open Safari Settings, then Extensions, and select Session Recorder.</li>
          <li>Click <b>Edit Websites…</b></li>
          <li>Set <b>Other Websites</b> (or <b>All Websites</b>) to <b>Allow</b>.</li>
        </ol>
        {settingsFailed && <p>Couldn't open Safari Settings. Open it from the Safari menu.</p>}
        <div className="site-access__actions">
          <button type="button" className="btn" onClick={openSettings}>
            Open Safari Settings
          </button>
          <button type="button" className="btn btn--ghost" onClick={dismiss}>
            Not now
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="site-access" role="status">
      <p>
        Allow Session Recorder on websites so it can record the pages you test.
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
