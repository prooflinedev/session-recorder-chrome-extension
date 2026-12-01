import { useProoflineSettings } from './components/useProoflineSettings';
import { ProoflineMark } from '@/lib/ui/ProoflineMark';
import { PRODUCT_WEBSITE, PRODUCT_REPOSITORY } from '@/lib/proofline/settings';
import React, { useEffect, useState } from 'react';
import { Settings, X } from 'lucide-react';
import { GitHubIcon } from '@/lib/ui/GitHubIcon';
import { useSidepanel } from './store';
import { usePanelView } from './usePanelView';
import { RecordButton } from './components/RecordButton';
import { RecordingControls } from './components/RecordingControls';
import { CaptureBar } from './components/CaptureBar';
import { Timeline } from './components/Timeline';
import { SessionList } from './components/SessionList';
import { CompareBar } from './components/CompareBar';
import { useSessionList } from './components/useSessionList';

export function App(): React.JSX.Element {
  const {
    ready,
    error,
    dismissError,
    openSettings,
    live,
    openReport,
    openComparison,
  } = usePanelView();
  return (
    <div className="app">
      <div className="app__actions">
        <AccountLink />
        <button
          type="button"
          className="icon-btn"
          aria-label="Settings"
          onClick={openSettings}
        >
          <Settings size={16} />
        </button>
      </div>
      {error && (
        <div className="app__error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={dismissError} aria-label="Dismiss">
            <X size={14} />
          </button>
        </div>
      )}
      <main className="app__body">
        {!ready ? (
          <p className="app__loading">Loading…</p>
        ) : live ? (
          <div className="view view--recording">
            <RecordingControls />
            <TabChips />
            <Timeline />
            <CaptureBar />
          </div>
        ) : (
          // IdleView is a separate component so React destroys its local state
          // (including comparison selections) whenever recording starts and
          // live becomes true, then remounts it cleanly when recording stops.
          <IdleView onOpen={openReport} onCompare={openComparison} />
        )}
      </main>
    </div>
  );
}

// ----------------------------------------------------------------------------
// IdleView — owns comparison selection state
// ----------------------------------------------------------------------------

/**
 * The idle-state view: record button, comparison bar, session list and footer.
 *
 * Comparison state lives here rather than in App or the global store so that
 * React automatically resets it when this component unmounts (i.e. whenever
 * the user starts a recording and `live` becomes true).
 */
function IdleView({
  onOpen,
  onCompare,
}: {
  onOpen: (sessionId: string) => void;
  onCompare: (baselineId: string, comparisonId: string) => void;
}): React.JSX.Element {
  const { sessions, loading, now, remove } = useSessionList();

  // --- comparison selection state ---
  const [compareActive, setCompareActive] = useState(false);
  const [baselineId, setBaselineId] = useState<string | null>(null);
  const [comparisonId, setComparisonId] = useState<string | null>(null);

  // Revalidate selections whenever the session list changes.
  // Skip while loading to avoid clearing valid IDs on a transient empty list.
  // Functional setters read the current value without adding them as deps,
  // which prevents a feedback loop where clearing baselineId re-triggers the effect.
  useEffect(() => {
    if (loading) return;
    const stoppedIds = new Set(
      sessions.filter((s) => s.status === 'stopped').map((s) => s.id),
    );
    setBaselineId((prev) => (prev !== null && !stoppedIds.has(prev) ? null : prev));
    setComparisonId((prev) => (prev !== null && !stoppedIds.has(prev) ? null : prev));
  }, [sessions, loading]);

  // --- selection handlers ---

  function handleSelect(id: string): void {
    if (!compareActive) return;
    const session = sessions.find((s) => s.id === id);
    if (!session || session.status !== 'stopped') return;

    if (id === baselineId) {
      setBaselineId(null);
      return;
    }
    if (id === comparisonId) {
      setComparisonId(null);
      return;
    }
    if (baselineId === null) {
      setBaselineId(id);
      return;
    }
    if (comparisonId === null) {
      setComparisonId(id);
      return;
    }
    // Both slots are filled and the clicked session is neither — ignore.
  }

  function handleSwap(): void {
    setBaselineId(comparisonId);
    setComparisonId(baselineId);
  }

  function handleClear(): void {
    setBaselineId(null);
    setComparisonId(null);
  }

  function handleCancel(): void {
    setCompareActive(false);
    setBaselineId(null);
    setComparisonId(null);
  }

  // Only surface the Compare entry button when at least two stopped sessions exist.
  const stoppedCount = sessions.filter((s) => s.status === 'stopped').length;
  const showCompareBar = compareActive || stoppedCount >= 2;

  return (
    <div className="view view--idle">
      <RecordButton />
      {showCompareBar && (
        <CompareBar
          active={compareActive}
          baselineId={baselineId}
          comparisonId={comparisonId}
          onEnter={() => setCompareActive(true)}
          onSwap={handleSwap}
          onClear={handleClear}
          onCancel={handleCancel}
          onLaunch={onCompare}
        />
      )}
      <SessionList
        sessions={sessions}
        loading={loading}
        now={now}
        onOpen={onOpen}
        onDelete={remove}
        compareActive={compareActive}
        baselineId={baselineId}
        comparisonId={comparisonId}
        onSelect={compareActive ? handleSelect : undefined}
      />
      <IdleFooter />
    </div>
  );
}

// ----------------------------------------------------------------------------
// Supporting components (unchanged)
// ----------------------------------------------------------------------------

function IdleFooter(): React.JSX.Element {
  const repository = PRODUCT_REPOSITORY;
  return (
    <footer className="idle-foot">
      <a href={repository} target="_blank" rel="noreferrer">
        <GitHubIcon size={13} /> GitHub
      </a>
      <span aria-hidden="true">·</span>
      <a href={PRODUCT_WEBSITE} target="_blank" rel="noreferrer">
        Website
      </a>
      <span aria-hidden="true">·</span>
      <a href={`${repository}/issues/new`} target="_blank" rel="noreferrer">
        Feedback
      </a>
    </footer>
  );
}

function TabChips(): React.JSX.Element | null {
  const attachedTabIds = useSidepanel((s) => s.attachedTabIds);
  const session = useSidepanel((s) => s.session);
  if (attachedTabIds.length === 0) return null;

  const titleFor = (tabId: number): string => {
    const info = session?.tabs.find((t) => t.tabId === tabId);
    if (!info) return `Tab ${tabId}`;
    if (info.title) return info.title;
    try {
      return new URL(info.url).host || `Tab ${tabId}`;
    } catch {
      return `Tab ${tabId}`;
    }
  };

  return (
    <div className="tab-chips">
      {attachedTabIds.map((id) => (
        <span key={id} className="tab-chip" title={titleFor(id)}>
          <span className="tab-chip__dot" />
          {truncateLabel(titleFor(id))}
        </span>
      ))}
    </div>
  );
}

function truncateLabel(s: string): string {
  return s.length > 22 ? `${s.slice(0, 21)}…` : s;
}

function AccountLink(): React.JSX.Element | null {
  const { state } = useProoflineSettings();
  if (state.status === 'loading') return null;
  const connection = state.settings.connection;
  return (
    <a className="proofline-account-link" href={chrome.runtime.getURL('options.html#proofline')} target="_blank" rel="noreferrer">
      <ProoflineMark size={16} />
      <span>{connection ? (connection.expiresAt <= Date.now() ? 'Reconnect to Proofline' : connection.account.organization.login) : 'Connect to Proofline'}</span>
    </a>
  );
}
