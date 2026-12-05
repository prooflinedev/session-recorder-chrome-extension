import React, { useEffect, useState } from 'react';
import { addListenerIfPresent, capabilities, removeListenerIfPresent } from '@/lib/platform';

const ALL_SITES: chrome.permissions.Permissions = { origins: ['<all_urls>'] };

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
    const check = () =>
      void chrome.permissions
        ?.contains(ALL_SITES)
        .then((ok) => live && setGranted(ok))
        .catch(() => live && setGranted(true));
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

  return (
    <div className="site-access" role="status">
      <p>
        Allow Session Recorder on websites so it can record the pages you test. You can also allow
        single sites from the toolbar button.
      </p>
      <button type="button" className="btn" onClick={allow}>
        Allow on all websites
      </button>
    </div>
  );
}
