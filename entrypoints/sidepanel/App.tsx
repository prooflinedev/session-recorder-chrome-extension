import { useProoflineSettings } from './components/useProoflineSettings';
import { ProoflineMark } from '@/lib/ui/ProoflineMark';
import { PRODUCT_WEBSITE, PRODUCT_REPOSITORY } from '@/lib/proofline/settings';
import React from 'react';
import { Settings, X } from 'lucide-react';
import { GitHubIcon } from '@/lib/ui/GitHubIcon';
import { useSidepanel } from './store';
import { usePanelView } from './usePanelView';
import { useOnboarding } from './components/useOnboarding';
import { saveSetup } from '@/lib/onboarding';
import { RecordButton } from './components/RecordButton';
import { RecordingControls } from './components/RecordingControls';
import { CaptureBar } from './components/CaptureBar';
import { Timeline } from './components/Timeline';
import { useSessionList } from './components/useSessionList';
import { OnboardingChecklist } from './components/OnboardingChecklist';
import { SessionList } from './components/SessionList';

export function App(): React.JSX.Element {
  const {
    ready,
    error,
    dismissError,
    openSettings,
    live,
    openReport,
  } = usePanelView();
  const history = useSessionList();
  const recorded = history.sessions.some((session) => session.status === 'stopped');
  const { snapshot, navigate, error: setupError } = useOnboarding(recorded);
  const screen = snapshot?.preference.screen;
  const readyForDashboard = snapshot && (
    (screen === 'new' && (snapshot.connected || recorded)) ||
    (screen === 'setup' && snapshot.steps.every((step) => step.done || step.action === 'record'))
  );
  React.useEffect(() => {
    if (ready && !live && !history.loading && readyForDashboard) {
      void saveSetup({ screen: 'dashboard' }).catch(() => {});
    }
  }, [ready, live, history.loading, readyForDashboard]);

  if (!live && (!ready || history.loading || snapshot === undefined)) {
    return <p className="app__loading">Loading…</p>;
  }
  if (!live && snapshot && !readyForDashboard && screen !== 'dashboard') {
    return <OnboardingChecklist {...snapshot} navigate={navigate} error={setupError} />;
  }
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
        {live ? (
          <div className="view view--recording">
            <RecordingControls />
            <TabChips />
            <Timeline />
            <CaptureBar />
          </div>
        ) : (
          <div className="view view--idle">
            <RecordButton />
            <SessionList history={history} onOpen={openReport} />
            <IdleFooter />
          </div>
        )}
      </main>
    </div>
  );
}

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
