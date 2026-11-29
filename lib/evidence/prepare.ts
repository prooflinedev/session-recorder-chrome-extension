import { isStaticAsset, isTelemetry } from '@/lib/export/trimmer';
import { isProtected } from '@/lib/session/events';
import type { Session, SessionEvent } from '@/lib/session/types';

const diagnosticTypes = new Set(['console', 'error', 'net-request', 'session-note']);
const narrationTypes = new Set(['note', 'marker', 'voice-segment']);

/** Preserve the L3 rendering inputs without copying diagnostic bodies or stacks. */
export function prepareSummaryEvents(session: Session, events: readonly SessionEvent[]) {
  const graphEvents: SessionEvent[] = [];
  const annotations: SessionEvent[] = [];
  const notes: SessionEvent[] = [];
  const timelineInput: SessionEvent[] = [];
  for (const event of events) {
    if (event?.sessionId !== session.id || !event.payload || !Number.isFinite(event.t)) continue;
    if (event.type === 'net-request') {
      const { method, url, status, failed, resourceType, mime, responseBody } = event.payload;
      if (typeof url !== 'string' || typeof method !== 'string') continue;
      const anomalous = failed === true || (typeof status === 'number' && status >= 400);
      if (!isProtected(event) && !anomalous &&
          (isStaticAsset({
            resourceType: typeof resourceType === 'string' ? resourceType : undefined,
            mime: typeof mime === 'string' ? mime : typeof responseBody?.mime === 'string' ? responseBody.mime : undefined,
          }) || (session.settings.filterTelemetry !== false && isTelemetry(event.payload)))) continue;
    }
    if (event.type === 'annotation' && !Array.isArray(event.payload.shapes)) continue;
    graphEvents.push(event);
    if (event.type === 'annotation') annotations.push(event);
    else if (narrationTypes.has(event.type)) notes.push(event);
    if (event.type === 'annotation' || narrationTypes.has(event.type) || diagnosticTypes.has(event.type)) {
      // Coalescing runs of scrolls in L3 observes intervening events. One
      // lightweight boundary preserves that behavior for the timeline.
      if (timelineInput.at(-1)?.type === 'scroll') {
        timelineInput.push({ ...event, type: 'session-note', payload: { text: '', kind: 'info' } });
      }
    } else {
      timelineInput.push(event);
    }
  }
  return { graphEvents, annotations, notes, timelineInput };
}
