/**
 * Past-sessions list for the idle view: name, date, duration and asset size for
 * each recorded session. Clicking a row opens the export/review panel; the
 * delete button removes the session (cascading its events + assets).
 *
 * When compareActive is true the list enters selection mode: each stopped
 * session becomes a toggle button that assigns itself to the baseline or
 * comparison slot. Normal open/delete actions are suspended during selection.
 */

import React from 'react';
import { formatClock } from '@/lib/export/markdown';
import type { Session } from '@/lib/session/types';

// ----------------------------------------------------------------------------
// Props
// ----------------------------------------------------------------------------

interface SessionListProps {
  sessions: Session[];
  loading: boolean;
  now: number;
  onOpen: (sessionId: string) => void;
  onDelete: (sessionId: string) => void;
  compareActive?: boolean;
  baselineId?: string | null;
  comparisonId?: string | null;
  onSelect?: (sessionId: string) => void;
}

interface SessionRowProps {
  session: Session;
  now: number;
  onOpen: (sessionId: string) => void;
  onDelete: (sessionId: string) => void;
  compareActive: boolean;
  baselineId: string | null;
  comparisonId: string | null;
  onSelect?: (sessionId: string) => void;
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

function durationOf(s: Session): number {
  return Math.max(0, (s.endedAt ?? s.startedAt) - s.startedAt);
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
function relativeTime(startedAt: number, now: number): string {
  const seconds = Math.max(0, (now - startedAt) / 1000);
  if (seconds < 60) return 'Just now';
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ['year', 31_536_000],
    ['month', 2_592_000],
    ['day', 86_400],
    ['hour', 3600],
    ['minute', 60],
  ];
  const [unit, scale] = units.find(([, scale]) => seconds >= scale)!;
  return relative.format(-Math.floor(seconds / scale), unit);
}

function selectLabel(
  session: Session,
  isBaseline: boolean,
  isComparison: boolean,
  baselineId: string | null,
): string {
  if (isBaseline) return `Deselect "${session.name}" as baseline`;
  if (isComparison) return `Deselect "${session.name}" as comparison`;
  if (baselineId === null) return `Select "${session.name}" as baseline`;
  return `Select "${session.name}" as comparison`;
}

// ----------------------------------------------------------------------------
// SessionRow
// ----------------------------------------------------------------------------

function SessionRow({
  session,
  now,
  onOpen,
  onDelete,
  compareActive,
  baselineId,
  comparisonId,
  onSelect,
}: SessionRowProps): React.JSX.Element {
  const isStopped = session.status === 'stopped';
  const isBaseline = session.id === baselineId;
  const isComparison = session.id === comparisonId;
  const bothSelected = baselineId !== null && comparisonId !== null;

  // A row is interactive in compare mode when: session is stopped AND
  // (a slot is still open OR this row is already selected).
  const selectEnabled =
    compareActive && isStopped && (!bothSelected || isBaseline || isComparison);

  let rowClass = 'session-row';
  if (compareActive) {
    if (isBaseline) rowClass += ' session-row--baseline';
    else if (isComparison) rowClass += ' session-row--comparison';
    else if (isStopped && !bothSelected) rowClass += ' session-row--selectable';
    else if (!isStopped || bothSelected) rowClass += ' session-row--compare-inert';
  }

  function handleMainClick() {
    if (compareActive) {
      if (selectEnabled && onSelect) onSelect(session.id);
    } else {
      onOpen(session.id);
    }
  }

  const mainAriaLabel = compareActive
    ? selectLabel(session, isBaseline, isComparison, baselineId)
    : undefined;

  const mainAriaDisabled =
    compareActive && (!isStopped || (bothSelected && !isBaseline && !isComparison))
      ? true
      : undefined;

  return (
    <li className={rowClass}>
      <button
        type="button"
        className="session-row__main"
        onClick={handleMainClick}
        aria-pressed={compareActive ? isBaseline || isComparison : undefined}
        aria-label={mainAriaLabel}
        aria-disabled={mainAriaDisabled}
      >
        <span className="session-row__title">
          {compareActive && (isBaseline || isComparison) && (
            <span className="session-row__slot-label" aria-hidden="true">
              {isBaseline ? 'Baseline' : 'Comparison'}
            </span>
          )}
          <span className="session-row__name">{session.name}</span>
          {compareActive && (isBaseline || isComparison) && (
            <span className="sr-only">
              {isBaseline ? '(baseline)' : '(comparison)'}
            </span>
          )}
        </span>
        <span className="session-row__meta">
          <time
            dateTime={new Date(session.startedAt).toISOString()}
            title={new Date(session.startedAt).toLocaleString()}
          >
            {relativeTime(session.startedAt, now)}
          </time>
          {' · '}
          {formatClock(durationOf(session))}
        </span>
      </button>

      {!compareActive && (
        <button
          type="button"
          className="session-row__delete"
          aria-label={`Delete ${session.name}`}
          title="Delete"
          onClick={() => void onDelete(session.id)}
        >
          ✕
        </button>
      )}
    </li>
  );
}

// ----------------------------------------------------------------------------
// SessionList
// ----------------------------------------------------------------------------

export function SessionList({
  sessions,
  loading,
  now,
  onOpen,
  onDelete,
  compareActive = false,
  baselineId = null,
  comparisonId = null,
  onSelect,
}: SessionListProps): React.JSX.Element {
  if (loading && sessions.length === 0) {
    return <p className="sessions__empty">Loading…</p>;
  }

  if (sessions.length === 0) {
    return <p className="sessions__empty">No recordings yet.</p>;
  }

  return (
    <div className="sessions">
      <ul
        className="sessions__list"
        aria-label={
          compareActive ? 'Sessions — select two to compare' : 'Recorded sessions'
        }
      >
        {sessions.map((s) => (
          <SessionRow
            key={s.id}
            session={s}
            now={now}
            onOpen={onOpen}
            onDelete={onDelete}
            compareActive={compareActive}
            baselineId={baselineId}
            comparisonId={comparisonId}
            onSelect={onSelect}
          />
        ))}
      </ul>
    </div>
  );
}
