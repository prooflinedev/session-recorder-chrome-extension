import type { Session, SessionEvent } from '@/lib/session/types';

/**
 * Header total for a report. The optimistic `session.counts` snapshot can differ
 * from the events that were actually stored, so it must not be used here.
 */
export function reportEventTotal(_session: Session, events: readonly SessionEvent[]): number {
  return events.length;
}
