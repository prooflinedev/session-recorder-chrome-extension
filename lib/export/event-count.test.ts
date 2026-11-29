import { describe, expect, it } from 'vitest';
import { makeDefaultSettings } from '@/lib/session/settings';
import type { Session, SessionEvent } from '@/lib/session/types';
import { reportEventTotal } from './event-count';

const stored: SessionEvent[] = [
  { id: 'e1', sessionId: 'ses_1', t: 1000, type: 'marker', importance: 90,
    payload: { name: 'one' } },
  { id: 'e2', sessionId: 'ses_1', t: 2000, type: 'marker', importance: 90,
    payload: { name: 'two' } },
];

const session: Session = {
  id: 'ses_1', name: 'Checkout', startedAt: 0, endedAt: 3000,
  initialUrl: 'https://app.example.com', tabs: [], settings: makeDefaultSettings(),
  status: 'stopped',
  counts: { marker: 7, 'net-request': 3 },
  assetBytes: 0,
};

describe('reportEventTotal', () => {
  it('counts stored events, not the optimistic counts snapshot', () => {
    // The snapshot and the stored events really do disagree here.
    expect(Object.values(session.counts).reduce((sum, count) => sum + (count ?? 0), 0)).toBe(10);
    expect(reportEventTotal(session, stored)).toBe(2);
  });
});
