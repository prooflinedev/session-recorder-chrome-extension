import { PROTECTED_TYPES, scoreEvent } from './events';
import type { RawEvent, Session, SessionEvent } from './types';

export const BROWSER_CLOSED_NOTE = 'Recording ended because the browser was closed.';

/**
 * End a session that was still live when the browser closed. Tab ids do not
 * survive a browser restart, so it can never capture again; it ends at the
 * last moment there is evidence of (the latest event, or the end of a voice or
 * video segment), not when the browser came back. Counts are recounted from
 * the stored events because the saved ones can be a heartbeat old. Returns a
 * copy of the session and the note to store with it.
 */
export function endInterruptedSession(
  session: Session,
  events: SessionEvent[],
  noteId: string,
): { session: Session; note: SessionEvent } {
  let end = 0;
  for (const e of events) {
    end = Math.max(end, e.t);
    if (e.type === 'voice-segment' || e.type === 'video-segment') {
      end = Math.max(end, e.payload.tEnd);
    }
  }
  const endedAt = session.startedAt + end;

  const raw: RawEvent<'session-note'> = {
    type: 'session-note',
    payload: { kind: 'warning', text: BROWSER_CLOSED_NOTE },
  };
  const note: SessionEvent = {
    id: noteId,
    sessionId: session.id,
    t: end,
    type: raw.type,
    payload: raw.payload,
    importance: scoreEvent(raw),
    protected: PROTECTED_TYPES.has(raw.type),
  };

  const counts: Session['counts'] = {};
  for (const e of [...events, note]) counts[e.type] = (counts[e.type] ?? 0) + 1;

  return {
    session: {
      ...session,
      tabs: session.tabs.map((t) => ({
        ...t,
        attached: false,
        detachedAt: t.detachedAt ?? endedAt,
      })),
      counts,
      endedAt,
      status: 'stopped',
    },
    note,
  };
}
