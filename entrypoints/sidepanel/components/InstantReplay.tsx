import React, { useEffect, useState } from 'react';
import { sendMessage } from '@/lib/messaging';
import { SCREENSHOT_FPS, TARGET_FPS, type CaptureMode, type CapturePreference } from '@/lib/replay/quality';

const descriptions: Record<CapturePreference, string> = {
  auto: 'Uses smooth video and switches to screenshots if needed.',
  stream: 'Uses live video only. Gaps appear black if the feed drops.',
  screenshot: 'Combines masked screenshots into a video.',
};

const status: Record<CaptureMode, string> = {
  stream: `Smooth video · ${TARGET_FPS} fps`,
  screenshot: `Screenshot mode · up to ${SCREENSHOT_FPS} fps`,
  waiting: 'Smooth video unavailable. Retrying…',
};

export function InstantReplay(): React.JSX.Element {
  const [active, setActive] = useState(false);
  const [tabId, setTabId] = useState<number>();
  const [mode, setMode] = useState<CaptureMode>();
  const [preference, setPreference] = useState<CapturePreference>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    // Ignore an earlier poll if a user action has changed the recorder.
    if (busy) return;
    let mounted = true;
    const refresh = async () => {
      try {
        const state = await sendMessage({ kind: 'replay/state' });
        if (!mounted) return;
        setActive(state.active);
        setTabId(state.tabId);
        setMode(state.captureMode);
        setPreference(state.capturePreference);
        if (state.error) setError(state.error);
      } catch { /* worker may be restarting */ }
    };
    void refresh();
    const timer = window.setInterval(refresh, 1000);
    return () => { mounted = false; window.clearInterval(timer); };
  }, [busy]);

  async function choose(capturePreference: CapturePreference) {
    setBusy(true);
    setError('');
    try {
      const result = await sendMessage({ kind: 'replay/preference', capturePreference });
      if (!result.ok) throw new Error(result.error);
      setPreference(capturePreference);
      setMode(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  }
  async function act(action: 'start' | 'stop' | 'save') {
    setBusy(true); setError('');
    try {
      if (action === 'start') {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tab?.id === undefined) throw new Error('Select a website tab first.');
        const result = await sendMessage({ kind: 'replay/start', tabId: tab.id, capturePreference: preference });
        if (!result.ok) throw new Error(result.error);
        setActive(true); setTabId(tab.id);
      } else if (action === 'stop') {
        const result = await sendMessage({ kind: 'replay/stop' });
        if (!result.ok) throw new Error('Capture is busy. Please try again.');
        setActive(false);
        setMode(undefined);
      } else {
        const result = await sendMessage({ kind: 'replay/save' });
        if (!result.ok || !result.session) throw new Error(result.error);
        await chrome.tabs.create({ url: chrome.runtime.getURL(`report.html?session=${encodeURIComponent(result.session.id)}`) });
      }
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }
  return <section aria-label="Instant Replay" className="instant-replay">
    <strong>Instant Replay {active ? 'is on' : ''}</strong>
    <p>{active ? `Capturing tab ${tabId}. ` : ''}Keep up to the last 2 minutes of activity and silent video. Replay follows tabs opened from this one. Chrome shows a debugger warning.</p>
    <label className="instant-replay__choice">
      Capture mode
      <select
        value={preference ?? 'auto'}
        disabled={busy || !preference}
        aria-describedby="replay-mode-help"
        onChange={(e) => void choose(e.currentTarget.value as CapturePreference)}
      >
        <option value="auto">Auto (recommended)</option>
        <option value="stream">Smooth video · {TARGET_FPS} fps</option>
        <option value="screenshot">Screenshots · up to {SCREENSHOT_FPS} fps</option>
      </select>
    </label>
    {active && mode && <div className="instant-replay__mode" data-mode={mode} role="status">{status[mode]}</div>}
    <p id="replay-mode-help">{mode === 'waiting'
      ? 'Video is black while reconnecting. Choose Auto to allow screenshots. Your earlier footage stays in the buffer.'
      : descriptions[preference ?? 'auto']}</p>
    <div className="instant-replay__actions">
      {active ? <>
        <button className="btn btn--primary" disabled={busy} onClick={() => void act('save')}>Save last 2 minutes</button>
        <button className="btn" disabled={busy} onClick={() => void act('stop')}>Stop Instant Replay</button>
      </> : <button className="btn btn--primary" disabled={busy || !preference} onClick={() => void act('start')}>Turn on Instant Replay</button>}
    </div>
    <p>Saving keeps replay on. Stopping or an interruption clears unsaved activity. Memory limits may shorten the clip.</p>
    {error && <p role="alert">{error}</p>}
  </section>;
}
