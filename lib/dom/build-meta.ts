/**
 * Reads build meta tags (`<meta name="app-version" content="...">`) from the
 * live page. DOM read only; nothing is injected into the page. The name list
 * lives in lib/capture/app-build; the background re-validates and redacts every
 * value, so this is only a cheap pre-filter.
 */

import { DEFAULT_BUILD_META_NAMES } from '@/lib/capture/app-build';
import type { AppBuildPayload } from '@/lib/session/types';

export interface BuildMetaReaderOptions {
  doc: Document;
  win: Window;
  /** True while capture is active; checked again once the DOM is ready. */
  isActive: () => boolean;
  post: (payload: AppBuildPayload) => void;
}

/**
 * One reader per document. `reset()` makes the next `read()` post every tag again
 * (a new recording on the same page). `read()` is safe to call repeatedly: a tag is posted
 * once per document for a given name and value, and a changed value posts again.
 */
export function createBuildMetaReader(opts: BuildMetaReaderOptions): { read: () => void; reset: () => void } {
  const { doc, win, isActive, post } = opts;
  const posted = new Set<string>();
  let waiting = false;
  // Bumped by reset() so a pending DOMContentLoaded callback becomes a no-op.
  let epoch = 0;

  function scan(): void {
    const found: { rank: number; name: string; value: string }[] = [];
    // One value per tag name: the first tag in document order with content.
    const seenNames = new Set<string>();
    for (const el of Array.from(doc.querySelectorAll('meta[name]'))) {
      const name = (el.getAttribute('name') ?? '').trim().toLowerCase();
      const rank = DEFAULT_BUILD_META_NAMES.indexOf(name);
      const value = (el.getAttribute('content') ?? '').trim();
      if (rank < 0 || !value || seenNames.has(name)) continue;
      seenNames.add(name);
      found.push({ rank, name, value });
    }
    found.sort((a, b) => a.rank - b.rank);
    for (const { name, value } of found) {
      const key = JSON.stringify([name, value]);
      if (posted.has(key)) continue;
      posted.add(key);
      post({ source: 'meta', name, value, url: win.location.href });
    }
  }

  function read(): void {
    if (win !== win.top) return;
    if (doc.readyState === 'loading') {
      // Runs at document_start: <head> is still empty, so wait for the DOM.
      if (waiting) return;
      waiting = true;
      const mine = epoch;
      doc.addEventListener(
        'DOMContentLoaded',
        () => {
          if (mine !== epoch) return;
          waiting = false;
          if (isActive()) scan();
        },
        { once: true },
      );
      return;
    }
    scan();
  }

  /** Call on deactivation: forget what was posted and drop any pending wait. */
  function reset(): void {
    posted.clear();
    waiting = false;
    epoch++;
  }

  return { read, reset };
}
