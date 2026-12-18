/**
 * Call `listener` each time this document becomes the visible page again
 * without reloading: restored from the back/forward cache, or activated after
 * a prerender. A content script loaded before then holds recording state that
 * may have changed while the document was hidden, so it must ask again.
 * Returns a function that removes the listeners.
 */
export function onDocumentResumed(listener: () => void, win: Window = window): () => void {
  const onPageShow = (e: PageTransitionEvent): void => {
    if (e.persisted) listener();
  };
  const onActivated = (): void => listener();
  win.addEventListener('pageshow', onPageShow);
  win.document.addEventListener('prerenderingchange', onActivated);
  return () => {
    win.removeEventListener('pageshow', onPageShow);
    win.document.removeEventListener('prerenderingchange', onActivated);
  };
}
