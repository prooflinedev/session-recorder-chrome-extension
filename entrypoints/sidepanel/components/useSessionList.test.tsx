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

function deleteCalls() {
  return sendMessage.mock.calls
    .map((call) => call[0])
    .filter((msg) => msg.kind === 'session/delete');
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

  it('hides the row, waits 5 seconds, then deletes', async () => {
    await act(async () => {
      latest.remove('a');
    });

    expect(latest.pending).toBe(true);
    expect(latest.sessions.map((s) => s.id)).toEqual(['b']);
    expect(deleteCalls()).toHaveLength(0);

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });

    expect(latest.pending).toBe(false);
    expect(deleteCalls()).toEqual([
      { kind: 'session/delete', sessionId: 'a' },
    ]);
  });

  it('undo brings the row back and never deletes', async () => {
    await act(async () => {
      latest.remove('a');
    });
    await act(async () => {
      latest.undo();
    });

    expect(latest.pending).toBe(false);
    expect(latest.sessions.map((s) => s.id)).toEqual(['a', 'b']);

    await act(async () => {
      vi.advanceTimersByTime(5000);
    });

    expect(deleteCalls()).toHaveLength(0);
  });
});