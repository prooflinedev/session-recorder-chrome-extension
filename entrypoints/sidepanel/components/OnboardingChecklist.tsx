import React from 'react';
import { ArrowLeft, ArrowRight, Check, ChevronRight, ExternalLink, SlidersHorizontal } from 'lucide-react';
import { ProoflineMark } from '@/lib/ui/ProoflineMark';
import type { SetupPreference } from '@/lib/onboarding';
import type { SetupStep } from '@/lib/sharing/onboarding';

interface Props {
  preference: SetupPreference;
  connected: boolean;
  steps: SetupStep[];
  navigate: (next: SetupPreference) => void;
  error: string;
}

const settings = (section: string) => chrome.runtime.getURL('options.html#' + section);

export function OnboardingChecklist({ preference, connected, steps, navigate, error }: Props) {
  const welcome = preference.screen !== 'setup';
  const managed = connected || preference.mode === 'proofline';
  const next = steps.find((step) => !step.done);
  const count = steps.filter((step) => step.done).length;
  const heading = React.useRef<HTMLHeadingElement>(null);
  React.useEffect(() => { heading.current?.focus(); }, [welcome, managed]);

  return (
    <main className="setup">
      <div className="setup-content">
        {welcome ? (
          <>
            <ProoflineMark size={32} />
            <h1 ref={heading} tabIndex={-1}>Welcome to Proofline</h1>
            <p>Record browser sessions, capture technical evidence, and create actionable bug reports.</p>
            <div className="setup-choices">
              <button type="button" onClick={() => navigate({ screen: 'setup', mode: 'proofline' })}>
                <ProoflineMark size={18} />
                <span>{connected ? 'Continue with Proofline' : 'Connect to Proofline'}
                  <small>Use your Proofline workspace and managed integrations.</small>
                </span>
                <ChevronRight size={16} />
              </button>
              {connected ? (
                <a href={settings('proofline')} target="_blank" rel="noreferrer">
                  <SlidersHorizontal size={18} />
                  <span>Continue in standalone mode
                    <small>Disconnect in Proofline settings to use your own integrations.</small>
                  </span>
                  <ExternalLink size={15} />
                </a>
              ) : (
                <button type="button" onClick={() => navigate({ screen: 'setup', mode: 'standalone' })}>
                  <SlidersHorizontal size={18} />
                  <span>Continue in standalone mode
                    <small>Configure and manage your own integrations.</small>
                  </span>
                  <ChevronRight size={16} />
                </button>
              )}
            </div>
          </>
        ) : (
          <>
            <button className="setup-back" type="button" onClick={() => navigate({ screen: 'welcome' })}>
              <ArrowLeft size={14} /> Back to welcome
            </button>
            <h1 ref={heading} tabIndex={-1}>{managed ? 'Set up Proofline' : 'Set up standalone mode'}</h1>
            <div className="setup-progress" role="status">
              {count} of {steps.length} completed
              <progress aria-label="Setup progress" value={count} max={steps.length} />
            </div>
            <ol>
              {steps.map((step, index) => {
                const current = step === next;
                const blocked = managed && step.action !== 'record' && !current;
                const content = (
                  <>
                    <span className="setup-index">{step.done ? <Check size={15} aria-label="Completed" /> : index + 1}</span>
                    <span>{step.label}{step.detail && <small>{step.detail}</small>}</span>
                  </>
                );
                return (
                  <li key={step.label} aria-current={current ? 'step' : undefined}>
                    {step.done || current || blocked ? (
                      <div className="setup-row">{content}</div>
                    ) : step.action === 'record' ? (
                      <button className="setup-row" type="button" onClick={() => navigate({ screen: 'dashboard', mode: preference.mode })}>
                        {content}<ChevronRight size={14} />
                      </button>
                    ) : (
                      <a className="setup-row" href={settings(step.action)} target="_blank" rel="noreferrer">
                        {content}<ChevronRight size={14} />
                      </a>
                    )}
                    {current && (
                      <a className="btn btn--primary" href={settings(step.action)} target="_blank" rel="noreferrer">
                        {step.action === 'github' ? 'Open GitHub settings' : step.action === 'publishing'
                          ? 'Open publishing settings' : 'Open Proofline settings'}
                        <ExternalLink size={13} />
                      </a>
                    )}
                  </li>
                );
              })}
            </ol>
          </>
        )}
        <button className="setup-skip" type="button" onClick={() => navigate({ ...preference, screen: 'dashboard' })}>
          Skip setup for now <ArrowRight size={14} />
        </button>
        {welcome && <small>Record and export sessions without connecting services.</small>}
        {error && <p role="alert">{error}</p>}
      </div>
    </main>
  );
}
