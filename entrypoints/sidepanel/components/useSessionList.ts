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
  const bannerTimer = useRef<number | null>(null);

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

  function clearBanner() {
    if (bannerTimer.current !== null) window.clearTimeout(bannerTimer.current);
    bannerTimer.current = null;
    setPendingId(null);
  }

  // The background owns the real delete; this timer only controls the banner.
  async function remove(id: string) {
    if (pendingId === id) return;

    try {
      const res = await sendMessage({
        kind: 'session/deleteLater',
        sessionId: id,
        delayMs: UNDO_MS,
      });
      if (!res?.ok) return; // not scheduled, so keep the row visible
    } catch {
      return;
    }

    clearBanner();
    setPendingId(id);
    bannerTimer.current = window.setTimeout(() => {
      dispatch({ type: 'removed', id });
      clearBanner();
    }, UNDO_MS);
  }

  // Cancel the pending deletion and bring the row back.
  async function undo() {
    const id = pendingId;
    if (!id) return;
    clearBanner();
    try {
      await sendMessage({ kind: 'session/undoDelete', sessionId: id });
    } catch {
      /* the row stays visible either way */
    }
  }

  // Leaving the list only stops the banner timer. The background still finishes the delete.
  useEffect(
    () => () => {
      if (bannerTimer.current !== null) window.clearTimeout(bannerTimer.current);
    },
    [],
  );

  return {
    ...state,
    // Hide the row that is waiting to be deleted.
    sessions: state.sessions.filter((s) => s.id !== pendingId),
    pending: pendingId !== null,
    remove,
    undo,
  };
}