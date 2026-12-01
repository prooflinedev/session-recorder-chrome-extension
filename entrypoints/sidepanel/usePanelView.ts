import { useEffect, useRef } from 'react';
import { useSidepanel } from './store';
import { getSession } from '@/lib/storage/index';

/** The background owns recording; settings and reports open in their own tabs. */
export function usePanelView() {
  const init = useSidepanel((s) => s.init);
  const ready = useSidepanel((s) => s.ready);
  const session = useSidepanel((s) => s.session);
  const error = useSidepanel((s) => s.error);
  const dismissError = useSidepanel((s) => s.dismissError);
  useEffect(() => {
    void init();
  }, [init]);

  // Guard against duplicate launches while validation is in progress.
  const launchingRef = useRef(false);

  return {
    ready,
    session,
    error,
    dismissError,
    openSettings: () => {
      void chrome.tabs.create({ url: chrome.runtime.getURL('options.html') });
    },
    live: !!session && ['recording', 'paused', 'stopping'].includes(session.status),
    openReport: (id: string) => {
      void chrome.tabs.create({
        url: `${chrome.runtime.getURL('share.html')}?session=${encodeURIComponent(id)}`,
      });
    },
    /**
     * Revalidates both sessions against storage before opening the comparison
     * tab. Guards against deleted sessions, non-stopped sessions, and duplicate
     * launches during the async validation window.
     */
    openComparison: async (baselineId: string, comparisonId: string): Promise<void> => {
      if (!baselineId || !comparisonId || baselineId === comparisonId) {
        useSidepanel.setState({
          error: 'Select two different sessions to compare.',
        });
        return;
      }

      if (launchingRef.current) return;
      launchingRef.current = true;
      try {
        const [baseline, comparison] = await Promise.all([
          getSession(baselineId),
          getSession(comparisonId),
        ]);

        if (!baseline || !comparison) {
          useSidepanel.setState({
            error:
              'One or both sessions could not be found. They may have been deleted.',
          });
          return;
        }
        if (baseline.status !== 'stopped' || comparison.status !== 'stopped') {
          useSidepanel.setState({
            error: 'One or both sessions are not yet complete.',
          });
          return;
        }

        const params = new URLSearchParams({
          baseline: baselineId,
          comparison: comparisonId,
        });
        const url = `${chrome.runtime.getURL('compare.html')}?${params.toString()}`;
        try {
          await chrome.tabs.create({ url });
        } catch (err) {
          useSidepanel.setState({
            error:
              err instanceof Error ? err.message : 'Could not open comparison tab.',
          });
        }
      } catch {
        useSidepanel.setState({
          error: 'Could not validate sessions. Please try again.',
        });
      } finally {
        launchingRef.current = false;
      }
    },
  };
}
