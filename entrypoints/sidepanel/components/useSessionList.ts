import { useEffect, useReducer, useRef, useState } from 'react';
import { onBroadcast, sendMessage } from '@/lib/messaging';
import type { Session } from '@/lib/session/types';
import { useSidepanel } from '../store';

const UNDO_MS = 5_000;

interface State {
  sessions: Session[];
  loading: boolean;
  now: number;
}

type Action =
  | { type: 'loaded'; sessions: Session[] }
  | { type: 'removed'; id: string }
  | { type: 'clock'; now: number };

function reducer(state: State, action: Action): State {
  if (action.type === 'clock') {
    return { ...state, now: action.now };
  }

  if (action.type === 'loaded') {
    return { ...state, sessions: action.sessions, loading: false };
  }

  return {
    ...state,
    sessions: state.sessions.filter((session) => session.id !== action.id),
  };
}

export function useSessionList() {
  const [state, dispatch] = useReducer(
    reducer,
    undefined,
    () => ({ sessions: [], loading: true, now: Date.now() }),
  );

  const liveSessionId = useSidepanel((s) => s.session?.id);
  const recording = useSidepanel((s) => s.recording);

  // Id of the recording whose delete is waiting for the Undo countdown.
  const [pendingId, setPendingId] = useState<string | null>(null);

  const waiting = useRef<{
    id: string;
    timer: number;
  } | null>(null);

  // Load saved recordings and listen for external updates.
  useEffect(() => {
    let active = true;
    let revision = 0;

    async function load() {
      const request = ++revision;

      try {
        const response = await sendMessage({ kind: 'session/list' });

        if (active && request === revision) {
          dispatch({
            type: 'loaded',
            sessions: Array.isArray(response?.sessions)
              ? response.sessions
              : [],
          });
        }
      } catch {
        if (active && request === revision) {
          dispatch({ type: 'loaded', sessions: [] });
        }
      }
    }

    const unsubscribe = onBroadcast((event) => {
      if (event.kind === 'session/updated') {
        void load();
      }
    });

    void load();

    const clock = window.setInterval(() => {
      dispatch({ type: 'clock', now: Date.now() });
    }, 30_000);

    return () => {
      active = false;
      unsubscribe();
      window.clearInterval(clock);
    };
  }, [liveSessionId, recording]);

  // Cancel an existing countdown without deleting its recording.
  function cancelTimer() {
    const current = waiting.current;

    if (current) {
      window.clearTimeout(current.timer);
    }

    waiting.current = null;
    setPendingId(null);
  }

  // Permanently delete the recording after the countdown.
  function commit() {
    const current = waiting.current;

    if (!current) return;

    window.clearTimeout(current.timer);
    waiting.current = null;
    setPendingId(null);

    dispatch({ type: 'removed', id: current.id });

    void sendMessage({
      kind: 'session/delete',
      sessionId: current.id,
    });
  }

  // Start a five-second Undo period. The row is hidden right away,
  // but the real delete is only sent when the countdown ends.
  function remove(id: string) {
    // Ignore a duplicate invoke for the same id (StrictMode / event bubbling).
    if (waiting.current?.id === id) return;

    // Finish any previous pending deletion before starting another.
    commit();

    const timer = window.setTimeout(() => {
      commit();
    }, UNDO_MS);

    waiting.current = { id, timer };
    setPendingId(id);
  }

  // Cancel the pending deletion and bring the row back.
  function undo() {
    cancelTimer();
  }

  // Finish a pending deletion when leaving the list.
  useEffect(() => {
    return () => {
      const current = waiting.current;

      if (current) {
        window.clearTimeout(current.timer);
        waiting.current = null;

        void sendMessage({
          kind: 'session/delete',
          sessionId: current.id,
        });
      }
    };
  }, []);

  return {
    ...state,
    // Hide the row that is waiting to be deleted.
    sessions: state.sessions.filter((s) => s.id !== pendingId),
    pending: pendingId !== null,
    remove,
    undo,
  };
}