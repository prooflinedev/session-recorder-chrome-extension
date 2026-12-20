// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sendMessage = vi.hoisted(() => vi.fn());

vi.mock('@/lib/messaging', () => ({
  sendMessage: (msg: unknown) => sendMessage(msg),
  onBroadcast: () => () => {},
}));

vi.mock('../store', () => ({
  useSidepanel: (select: (s: unknown) => unknown) =>
    select({ session: undefined, recording: false }),
}));

import { useSessionList } from './useSessionList';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const SESSIONS = [
  { id: 'a', name: 'Recording A', startedAt: 1 },
  { id: 'b', name: 'Recording B', startedAt: 2 },
];

let latest: ReturnType<typeof useSessionList>;

function Harness() {
  latest = useSessionList();
  return null;
}

function callsOfKind(kind: string) {
  return sendMessage.mock.calls
    .map((call) => call[0])
    .filter((msg) => msg.kind === kind);
}

describe('useSessionList undo delete', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    vi.useFakeTimers();
    sendMessage.mockReset();
    sendMessage.mockImplementation(async (msg: { kind: string }) =>
      msg.kind === 'session/list' ? { sessions: SESSIONS } : { ok: true },
    );

    container = document.createElement('div');
    root = createRoot(container);
    await act(async () => {
      root.render(<Harness />);
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    vi.useRealTimers();
  });

  it('hides the row and asks the background to delete it after 5 seconds', async () => {
    await act(async () => {
      await latest.remove('a');
    });

    expect(latest.pending).toBe(true);
    expect(latest.sessions.map((s) => s.id)).toEqual(['b']);
    expect(callsOfKind('session/deleteLater')).toEqual([
      { kind: 'session/deleteLater', sessionId: 'a', delayMs: 5000 },
    ]);
    // The panel never deletes by itself: the background owns the timer.
    expect(callsOfKind('session/delete')).toHaveLength(0);

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });

    expect(latest.pending).toBe(false);
    expect(latest.sessions.map((s) => s.id)).toEqual(['b']);
    expect(callsOfKind('session/delete')).toHaveLength(0);
  });

  it('undo brings the row back and tells the background to cancel', async () => {
    await act(async () => {
      await latest.remove('a');
    });
    await act(async () => {
      await latest.undo();
    });

    expect(latest.pending).toBe(false);
    expect(latest.sessions.map((s) => s.id)).toEqual(['a', 'b']);
    expect(callsOfKind('session/undoDelete')).toEqual([
      { kind: 'session/undoDelete', sessionId: 'a' },
    ]);

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });

    expect(latest.sessions.map((s) => s.id)).toEqual(['a', 'b']);
    expect(callsOfKind('session/delete')).toHaveLength(0);
  });

  it('keeps the row visible when the background cannot schedule the delete', async () => {
    sendMessage.mockImplementation(async (msg: { kind: string }) => {
      if (msg.kind === 'session/list') return { sessions: SESSIONS };
      if (msg.kind === 'session/deleteLater') throw new Error('no connection');
      return { ok: true };
    });

    await act(async () => {
      await latest.remove('a');
    });

    expect(latest.pending).toBe(false);
    expect(latest.sessions.map((s) => s.id)).toEqual(['a', 'b']);
  });
});