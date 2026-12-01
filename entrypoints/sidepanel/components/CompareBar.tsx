/**
 * CompareBar — the sticky strip that controls comparison mode in the idle view.
 *
 * Two visual states:
 *  - inactive: a single ghost "Compare two sessions" entry button.
 *  - active:   guidance label + swap + Compare + Cancel controls.
 *
 * The `onLaunch` prop is the Phase 5 integration boundary.  When it is
 * undefined the Compare button is rendered but kept disabled so it is never
 * an enabled button that silently does nothing.
 */

import React from 'react';
import { ArrowLeftRight } from 'lucide-react';

export interface CompareBarProps {
  active: boolean;
  baselineId: string | null;
  comparisonId: string | null;
  onEnter: () => void;
  onSwap: () => void;
  onCancel: () => void;
  /** Clears both selections without exiting compare mode. */
  onClear: () => void;
  /**
   * Phase 5 integration boundary.
   * Provide a handler to open the comparison dashboard.
   * When undefined, the Compare button is disabled with an explanatory title.
   */
  onLaunch?: (baselineId: string, comparisonId: string) => void;
}

function guidanceText(baselineId: string | null, comparisonId: string | null): string {
  if (!baselineId && !comparisonId) return 'Select a baseline session';
  if (baselineId && !comparisonId) return 'Now select a comparison session';
  if (!baselineId && comparisonId) return 'Now select the baseline session';
  return 'Ready — swap if needed';
}

export function CompareBar({
  active,
  baselineId,
  comparisonId,
  onEnter,
  onSwap,
  onCancel,
  onClear,
  onLaunch,
}: CompareBarProps): React.JSX.Element {
  if (!active) {
    return (
      <button
        type="button"
        className="btn btn--ghost btn--sm cmp-bar__enter"
        onClick={onEnter}
      >
        Compare two sessions
      </button>
    );
  }

  const bothSelected = baselineId !== null && comparisonId !== null;
  const noneSelected = baselineId === null && comparisonId === null;
  const launchEnabled = bothSelected && onLaunch !== undefined;

  let compareTitle: string | undefined;
  if (!bothSelected) {
    compareTitle = 'Select two sessions first';
  } else if (!onLaunch) {
    compareTitle = 'Comparison dashboard coming in a future update';
  }

  return (
    <div className="cmp-bar">
      <span className="cmp-bar__label" aria-live="polite">
        {guidanceText(baselineId, comparisonId)}
      </span>
      <div className="cmp-bar__actions">
        {bothSelected && (
          <button
            type="button"
            className="icon-btn cmp-bar__swap"
            onClick={onSwap}
            aria-label="Swap baseline and comparison sessions"
            title="Swap baseline and comparison"
          >
            <ArrowLeftRight size={14} />
          </button>
        )}
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={onClear}
          disabled={noneSelected}
          aria-disabled={noneSelected}
          title={noneSelected ? 'No sessions selected' : 'Clear selections'}
        >
          Clear
        </button>
        <button
          type="button"
          className="btn btn--primary btn--sm"
          onClick={
            launchEnabled ? () => onLaunch!(baselineId!, comparisonId!) : undefined
          }
          disabled={!launchEnabled}
          aria-disabled={!launchEnabled}
          title={compareTitle}
        >
          Compare
        </button>
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={onCancel}
          aria-label="Exit comparison mode and clear all selections"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
