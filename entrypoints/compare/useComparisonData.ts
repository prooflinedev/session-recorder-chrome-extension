/**
 * Data loading hook for the comparison dashboard.
 *
 * Loading sequence:
 *   1. Parse and validate URL parameters.
 *   2. Load both sessions in parallel.
 *   3. Validate session existence and stopped status.
 *   4. Load both event arrays in parallel.
 *   5. Revalidate sessions to detect deletion during loading.
 *   6. Run compareNetwork and compareErrors.
 *   7. Return the computed comparison data.
 *
 * Separate IndexedDB reads do not constitute an atomic snapshot.
 * No polling or storage schema changes.
 * Stale async updates are suppressed using the active flag.
 */

import { useEffect, useState } from 'react';
import { getSession, getEvents } from '@/lib/storage/index';
import { compareNetwork } from '@/lib/comparison/network';
import { compareErrors } from '@/lib/comparison/console';
import { parseComparisonParams } from '@/lib/comparison/params';

import type { Session, SessionEvent } from '@/lib/session/types';
import type { NetworkComparisonResult } from '@/lib/comparison/network';
import type { ErrorComparisonResult } from '@/lib/comparison/console';

export interface ComparisonData {
  baseline: Session;
  comparison: Session;
  baselineEvents: SessionEvent[];
  comparisonEvents: SessionEvent[];
  network: NetworkComparisonResult;
  errors: ErrorComparisonResult;
}

export type ComparisonState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: ComparisonData };

export function useComparisonData(): ComparisonState {
  const [state, setState] = useState<ComparisonState>({
    status: 'loading',
  });

  useEffect(() => {
    let active = true;

    async function load(): Promise<void> {
      // 1. Parse and validate URL parameters.
      const parsed = parseComparisonParams(location.search);

      if (!parsed.valid) {
        if (active) {
          setState({
            status: 'error',
            message: parsed.message,
          });
        }

        return;
      }

      const { baselineId, comparisonId } = parsed;

      // 2. Load both sessions in parallel.
      let baselineSession: Session | undefined;
      let comparisonSession: Session | undefined;

      try {
        [baselineSession, comparisonSession] = await Promise.all([
          getSession(baselineId),
          getSession(comparisonId),
        ]);
      } catch {
        if (active) {
          setState({
            status: 'error',
            message: 'Could not read sessions from storage.',
          });
        }

        return;
      }

      if (!active) return;

      // 3. Validate session existence and stopped status.
      if (!baselineSession || !comparisonSession) {
        setState({
          status: 'error',
          message:
            'One or both sessions could not be found. They may have been deleted.',
        });

        return;
      }

      if (
        baselineSession.status !== 'stopped' ||
        comparisonSession.status !== 'stopped'
      ) {
        setState({
          status: 'error',
          message: 'One or both sessions are not yet complete.',
        });

        return;
      }

      let baseline: Session = baselineSession;
      let comparison: Session = comparisonSession;

      // 4. Load both event arrays in parallel.
      let baselineEvents: SessionEvent[];
      let comparisonEvents: SessionEvent[];

      try {
        [baselineEvents, comparisonEvents] = await Promise.all([
          getEvents(baselineId),
          getEvents(comparisonId),
        ]);
      } catch {
        if (active) {
          setState({
            status: 'error',
            message: 'Could not read session events from storage.',
          });
        }

        return;
      }

      if (!active) return;

      // 5. Revalidate sessions after loading events.
      try {
        const [b2, c2] = await Promise.all([
          getSession(baselineId),
          getSession(comparisonId),
        ]);

        if (!active) return;

        if (!b2 || !c2) {
          setState({
            status: 'error',
            message: 'One or both sessions were deleted while loading.',
          });

          return;
        }

        if (b2.status !== 'stopped' || c2.status !== 'stopped') {
          setState({
            status: 'error',
            message: 'One or both sessions are no longer complete.',
          });

          return;
        }

        // Use the latest validated session metadata.
        baseline = b2;
        comparison = c2;
      } catch {
        if (active) {
          setState({
            status: 'error',
            message: 'Could not revalidate sessions. Please try again.',
          });
        }

        return;
      }

      // 6. Run comparison engines.
      try {
        const network = compareNetwork(baselineEvents, comparisonEvents);

        const errors = compareErrors(baselineEvents, comparisonEvents);

        // 7. Set comparison result.
        if (active) {
          setState({
            status: 'ready',
            data: {
              baseline,
              comparison,
              baselineEvents,
              comparisonEvents,
              network,
              errors,
            },
          });
        }
      } catch {
        if (active) {
          setState({
            status: 'error',
            message: 'Could not compare session data.',
          });
        }
      }
    }

    void load();

    return () => {
      active = false;
    };
  }, []);

  return state;
}
