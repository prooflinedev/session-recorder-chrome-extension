import React, { useEffect, useState } from 'react';
export function VisualMasks() {
  const [message, setMessage] = useState('');
  /** The tab where the user was asked to choose what to hide. */
  const [choosing, setChoosing] = useState<number>();

  // The panel keeps the keyboard after its button is clicked, so Escape
  // arrives here until the user clicks the page.
  useEffect(() => {
    if (choosing === undefined) return;
    const onKey = async (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setChoosing(undefined);
      const reply = await chrome.tabs
        .sendMessage(choosing, { kind: 'privacy/cancel' }, { frameId: 0 })
        .catch(() => undefined);
      if (reply?.cancelled) setMessage('Cancelled.');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [choosing]);
  async function choose(mode: 'element' | 'rectangle' | 'clear') {
    setMessage('');
    try {
      const tabs = await chrome.tabs.query({ currentWindow: true });
      const active = tabs.find((t) => t.active && /^https?:/.test(t.url ?? ''));
      const websites = tabs.filter((t) => /^https?:/.test(t.url ?? ''));
      const tab = active ?? (websites.length === 1 ? websites[0] : undefined);
      if (tab?.id === undefined) throw Error('Select the website tab first.');
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['content-scripts/privacy.js'],
      });
      await chrome.tabs.sendMessage(
        tab.id,
        {
          kind: mode === 'clear' ? 'privacy/clear' : 'privacy/pick',
          rectangle: mode === 'rectangle',
        },
        { frameId: 0 },
      );
      setChoosing(mode === 'clear' ? undefined : tab.id);
      if (mode === 'clear') await chrome.storage.session.remove('privacy-document-' + tab.id);
      setMessage(
        mode === 'clear'
          ? 'Manual masks cleared.'
          : mode === 'element'
            ? 'Click the element to hide. Escape cancels.'
            : 'Drag across the area to hide. Escape cancels.',
      );
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    }
  }
  return (
    <section aria-label="Visual privacy">
      <strong>Visual privacy</strong>
      <p>
        Recognized fields and private regions are masked. Preview saved footage before
        sharing.
      </p>
      <button onClick={() => void choose('element')}>Mask element</button>{' '}
      <button onClick={() => void choose('rectangle')}>Draw mask</button>{' '}
      <button onClick={() => void choose('clear')}>Clear manual masks</button>
      {message && <p role="status">{message}</p>}
    </section>
  );
}
