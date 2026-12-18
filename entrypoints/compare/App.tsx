/**
 * Comparison dashboard: full-page side-by-side report for two recorded sessions.
 *
 * All comparison processing is local (IndexedDB only).
 * No Proofline authentication, no network requests, no analytics.
 * Captured URLs and error messages are rendered as plain text.
 */

import React from 'react';
import { Film, Settings, ArrowLeft, ChevronRight } from 'lucide-react';
import { formatClock } from '@/lib/export/markdown';
import { ProoflineBrand } from '@/lib/ui/ProoflineBrand';
import { computeSummary } from '@/lib/comparison/summary';
import type { EndpointDiff } from '@/lib/comparison/network';
import type { ErrorDiff } from '@/lib/comparison/console';
import type { Session } from '@/lib/session/types';
import { useComparisonData, type ComparisonData } from './useComparisonData';

// ----------------------------------------------------------------------------
// URL helpers (no network calls)
// ----------------------------------------------------------------------------

const optionsUrl = (section: string) =>
  chrome.runtime.getURL(`options.html#${section}`);

// ----------------------------------------------------------------------------
// App shell
// ----------------------------------------------------------------------------

export function App(): React.JSX.Element {
  const state = useComparisonData();

  if (state.status === 'loading') {
    return (
      <main className="cmp-screen cmp-screen--center" role="status">
        <p className="cmp-status">Loading comparison…</p>
      </main>
    );
  }

  if (state.status === 'error') {
    return (
      <main className="cmp-screen cmp-screen--center">
        <div className="cmp-error" role="alert">
          <p className="cmp-error__msg">{state.message}</p>
          <a
            href={optionsUrl('storage')}
            target="_blank"
            rel="noreferrer"
            className="btn btn--ghost btn--sm"
          >
            Back to sessions
          </a>
        </div>
      </main>
    );
  }

  return <ComparisonDashboard data={state.data} />;
}

// ----------------------------------------------------------------------------
// Dashboard layout
// ----------------------------------------------------------------------------

function ComparisonDashboard({ data }: { data: ComparisonData }): React.JSX.Element {
  return (
    <div className="cmp-workspace">
      <nav className="cmp-rail" aria-label="Comparison navigation">
        <a className="report-brand" href={optionsUrl('storage')}>
          <ProoflineBrand compact />
        </a>
        <a className="rail-link" href={optionsUrl('storage')}>
          <Film size={16} />
          Sessions
        </a>
        <div className="cmp-rail-sessions" aria-current="page">
          <span className="cmp-rail-label cmp-rail-label--b">B</span>
          <span className="cmp-rail-name">{data.baseline.name}</span>
          <span className="cmp-rail-label cmp-rail-label--c">C</span>
          <span className="cmp-rail-name">{data.comparison.name}</span>
        </div>
        <a className="rail-link rail-settings" href={optionsUrl('capture')}>
          <Settings size={16} />
          Settings
        </a>
      </nav>
      <div className="cmp-workarea">
        <header className="cmp-toolbar">
          <a
            href={optionsUrl('storage')}
            className="cmp-back"
            aria-label="Back to sessions"
          >
            <ArrowLeft size={16} />
          </a>
          <span className="cmp-toolbar-ctx">Sessions</span>
          <ChevronRight size={13} aria-hidden="true" />
          <span>Comparison</span>
        </header>
        <div className="cmp-document">
          <Legend />
          <SessionOverview data={data} />
          <SummarySection data={data} />
          <NetworkSection diffs={data.network.diffs} />
          <ErrorSection diffs={data.errors.diffs} />
        </div>
      </div>
    </div>
  );
}

// ----------------------------------------------------------------------------
// Legend
// ----------------------------------------------------------------------------

function Legend(): React.JSX.Element {
  return (
    <div className="cmp-legend">
      <span className="cmp-legend__item">
        <span className="cmp-label--b" aria-hidden="true">
          B
        </span>
        Baseline
      </span>
      <span className="cmp-legend__item">
        <span className="cmp-label--c" aria-hidden="true">
          C
        </span>
        Comparison
      </span>
      <span className="cmp-legend__item">
        <span className="cmp-legend__delta" aria-hidden="true">
          Δ
        </span>
        Difference (C − B)
      </span>
    </div>
  );
}

// ----------------------------------------------------------------------------
// Section: Session overview
// ----------------------------------------------------------------------------

function SessionOverview({ data }: { data: ComparisonData }): React.JSX.Element {
  return (
    <section className="cmp-section">
      <h2 className="cmp-section__heading">Sessions</h2>
      <div className="cmp-overview">
        <SessionCard label="Baseline" session={data.baseline} />
        <SessionCard label="Comparison" session={data.comparison} />
      </div>
    </section>
  );
}

function SessionCard({
  label,
  session,
}: {
  label: string;
  session: Session;
}): React.JSX.Element {
  const duration = (session.endedAt ?? session.startedAt) - session.startedAt;
  const recorded = new Date(session.startedAt).toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
  return (
    <div className="cmp-session-card">
      <div className="cmp-session-card__role">{label}</div>
      <div className="cmp-session-card__name">{session.name}</div>
      <dl className="cmp-session-card__meta">
        <div>
          <dt>Recorded</dt>
          <dd>{recorded}</dd>
        </div>
        <div>
          <dt>Duration</dt>
          <dd>{formatClock(duration)}</dd>
        </div>
      </dl>
    </div>
  );
}

// ----------------------------------------------------------------------------
// Section: Summary
// ----------------------------------------------------------------------------

function SummarySection({ data }: { data: ComparisonData }): React.JSX.Element {
  const s = computeSummary(data.network, data.errors);
  return (
    <section className="cmp-section">
      <h2 className="cmp-section__heading">Summary</h2>
      <div className="cmp-summary">
        <StatCard
          label="Captured HTTP requests"
          baseline={s.baselineTotalRequests}
          comparison={s.comparisonTotalRequests}
          deltaKind="neutral"
        />
        <StatCard
          label="Failed requests"
          baseline={s.baselineTotalFails}
          comparison={s.comparisonTotalFails}
          deltaKind="error"
        />
        <StatCard
          label="Error occurrences"
          baseline={s.baselineTotalErrors}
          comparison={s.comparisonTotalErrors}
          deltaKind="error"
        />
        <div className="cmp-stat">
          <div className="cmp-stat__label">Endpoints new in comparison</div>
          <div className="cmp-stat__value">{s.newEndpointCount}</div>
        </div>
        <div className="cmp-stat">
          <div className="cmp-stat__label">Endpoints absent from comparison</div>
          <div className="cmp-stat__value">{s.removedEndpointCount}</div>
        </div>
        <div className="cmp-stat">
          <div className="cmp-stat__label">Unique endpoints observed</div>
          <div className="cmp-stat__value">{s.uniqueEndpointCount}</div>
        </div>
      </div>
    </section>
  );
}

function StatCard({
  label,
  baseline,
  comparison,
  deltaKind,
}: {
  label: string;
  baseline: number;
  comparison: number;
  deltaKind: 'error' | 'neutral';
}): React.JSX.Element {
  const delta = comparison - baseline;
  return (
    <div className="cmp-stat">
      <div className="cmp-stat__label">{label}</div>
      <div className="cmp-stat__row">
        <span className="cmp-stat__pair">
          <span className="cmp-label--b">B</span>
          {baseline}
        </span>
        <span className="cmp-stat__pair">
          <span className="cmp-label--c">C</span>
          {comparison}
        </span>
        <Delta value={delta} kind={deltaKind} />
      </div>
    </div>
  );
}

// ----------------------------------------------------------------------------
// Section: Network comparison
// ----------------------------------------------------------------------------

function NetworkSection({
  diffs,
}: {
  diffs: readonly EndpointDiff[];
}): React.JSX.Element {
  const sorted = [...diffs].sort(
    (a, b) =>
      Math.abs(b.countDelta) +
        Math.abs(b.failDelta) -
        (Math.abs(a.countDelta) + Math.abs(a.failDelta)) ||
      b.baseline.count + b.comparison.count - (a.baseline.count + a.comparison.count),
  );

  return (
    <section className="cmp-section">
      <h2 className="cmp-section__heading">
        Network requests
        <span className="cmp-section__count">{diffs.length}</span>
      </h2>
      {diffs.length === 0 ? (
        <p className="cmp-empty">No network requests recorded in either session.</p>
      ) : (
        <>
          <p className="cmp-section__note">
            Counts and durations are recorded observations. Sample counts may differ
            between sessions; duration changes do not confirm performance regressions.
          </p>
          <div className="cmp-table-wrap">
            <table className="cmp-table" aria-label="Network request comparison">
              <thead>
                <tr>
                  <th rowSpan={2} className="cmp-th cmp-th--endpoint">
                    Endpoint
                  </th>
                  <th colSpan={3} className="cmp-th cmp-th--group">
                    Requests
                  </th>
                  <th colSpan={3} className="cmp-th cmp-th--group">
                    Failures
                  </th>
                  <th colSpan={2} className="cmp-th cmp-th--group">
                    Status codes
                  </th>
                  <th colSpan={4} className="cmp-th cmp-th--group">
                    Avg duration
                  </th>
                  <th colSpan={2} className="cmp-th cmp-th--group">
                    Timing samples
                  </th>
                  <th colSpan={2} className="cmp-th cmp-th--group">
                    Cached
                  </th>
                </tr>
                <tr>
                  <th className="cmp-th cmp-th--num">B</th>
                  <th className="cmp-th cmp-th--num">C</th>
                  <th className="cmp-th cmp-th--num">Δ</th>
                  <th className="cmp-th cmp-th--num">B</th>
                  <th className="cmp-th cmp-th--num">C</th>
                  <th className="cmp-th cmp-th--num">Δ</th>
                  <th className="cmp-th cmp-th--codes">B</th>
                  <th className="cmp-th cmp-th--codes">C</th>
                  <th className="cmp-th cmp-th--num">B</th>
                  <th className="cmp-th cmp-th--num">C</th>
                  <th className="cmp-th cmp-th--num">Δ time</th>
                  <th className="cmp-th cmp-th--num">Δ %</th>
                  <th className="cmp-th cmp-th--num">B</th>
                  <th className="cmp-th cmp-th--num">C</th>
                  <th className="cmp-th cmp-th--num">B</th>
                  <th className="cmp-th cmp-th--num">C</th>
                </tr>
              </thead>
              <tbody>
                {sorted.map((diff) => (
                  <NetworkRow key={`${diff.method} ${diff.url}`} diff={diff} />
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

function NetworkRow({ diff }: { diff: EndpointDiff }): React.JSX.Element {
  const { baseline: b, comparison: c } = diff;
  return (
    <tr className="cmp-tr">
      <td className="cmp-td cmp-td--endpoint">
        <div className="cmp-endpoint-content">
          <span className="cmp-method">{diff.method}</span>
          <span className="cmp-url" title={diff.url}>
            {diff.url}
          </span>
        </div>
      </td>
      <td className="cmp-td cmp-td--num">{b.count}</td>
      <td className="cmp-td cmp-td--num">{c.count}</td>
      <td className="cmp-td cmp-td--num">
        <Delta value={diff.countDelta} kind="neutral" />
      </td>
      <td className="cmp-td cmp-td--num">{b.failCount}</td>
      <td className="cmp-td cmp-td--num">{c.failCount}</td>
      <td className="cmp-td cmp-td--num">
        <Delta value={diff.failDelta} kind="error" />
      </td>
      <td className="cmp-td cmp-td--codes">
        <StatusCodes counts={b.statusCounts} />
      </td>
      <td className="cmp-td cmp-td--codes">
        <StatusCodes counts={c.statusCounts} />
      </td>
      <td className="cmp-td cmp-td--num">
        <Duration ms={b.averageDurationMs} />
      </td>
      <td className="cmp-td cmp-td--num">
        <Duration ms={c.averageDurationMs} />
      </td>
      <td className="cmp-td cmp-td--num">
        <DurationDelta ms={diff.durationDeltaMs} />
      </td>
      <td className="cmp-td cmp-td--num">
        <DurationPct pct={diff.durationDeltaPercent} />
      </td>
      <td className="cmp-td cmp-td--num">{b.timingSampleCount}</td>
      <td className="cmp-td cmp-td--num">{c.timingSampleCount}</td>
      <td className="cmp-td cmp-td--num">{b.cachedCount}</td>
      <td className="cmp-td cmp-td--num">{c.cachedCount}</td>
    </tr>
  );
}

// ----------------------------------------------------------------------------
// Section: Error comparison
// ----------------------------------------------------------------------------

function ErrorSection({ diffs }: { diffs: readonly ErrorDiff[] }): React.JSX.Element {
  const sorted = [...diffs].sort(
    (a, b) => Math.abs(b.countDelta) - Math.abs(a.countDelta),
  );

  return (
    <section className="cmp-section">
      <h2 className="cmp-section__heading">
        Console and runtime errors
        <span className="cmp-section__count">{diffs.length}</span>
      </h2>
      {diffs.length === 0 ? (
        <p className="cmp-empty">
          No console or runtime errors recorded in either session.
        </p>
      ) : (
        <>
          <p className="cmp-section__note">
            Counts reflect recorded occurrences, summing coalesced repeats. Changes are
            observations and do not confirm that errors were introduced or resolved.
          </p>
          <div className="cmp-table-wrap">
            <table className="cmp-table" aria-label="Error comparison">
              <thead>
                <tr>
                  <th className="cmp-th">Category</th>
                  <th className="cmp-th">Origin</th>
                  <th className="cmp-th cmp-th--message">Message</th>
                  <th className="cmp-th cmp-th--num">B</th>
                  <th className="cmp-th cmp-th--num">C</th>
                  <th className="cmp-th cmp-th--num">Δ</th>
                </tr>
              </thead>
              <tbody>
                {sorted.map((diff) => (
                  <ErrorRow
                    key={JSON.stringify([
                      diff.category,
                      diff.origin ?? '',
                      diff.message,
                    ])}
                    diff={diff}
                  />
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

function ErrorRow({ diff }: { diff: ErrorDiff }): React.JSX.Element {
  return (
    <tr className="cmp-tr">
      <td className="cmp-td">
        <span
          className={`cmp-badge ${
            diff.category === 'console-error'
              ? 'cmp-badge--console'
              : 'cmp-badge--runtime'
          }`}
        >
          {diff.category === 'console-error' ? 'console' : 'runtime'}
        </span>
      </td>
      <td className="cmp-td cmp-td--muted">{diff.origin ?? '—'}</td>
      <td className="cmp-td cmp-td--message">
        <span className="cmp-message" title={diff.message}>
          {diff.message}
        </span>
      </td>
      <td className="cmp-td cmp-td--num">{diff.baseline.count}</td>
      <td className="cmp-td cmp-td--num">{diff.comparison.count}</td>
      <td className="cmp-td cmp-td--num">
        <Delta value={diff.countDelta} kind="error" />
      </td>
    </tr>
  );
}

// ----------------------------------------------------------------------------
// Shared display helpers
// ----------------------------------------------------------------------------

function Delta({
  value,
  kind,
}: {
  value: number;
  kind: 'error' | 'neutral';
}): React.JSX.Element {
  if (value === 0) {
    return <span className="cmp-delta cmp-delta--zero">—</span>;
  }
  const prefix = value > 0 ? '+' : '';
  const cls =
    kind === 'error'
      ? value > 0
        ? 'cmp-delta--danger'
        : 'cmp-delta--ok'
      : value > 0
        ? 'cmp-delta--up'
        : 'cmp-delta--down';
  return (
    <span className={`cmp-delta ${cls}`}>
      {prefix}
      {value}
    </span>
  );
}

function Duration({ ms }: { ms: number | null }): React.JSX.Element {
  if (ms === null) return <span className="cmp-na">N/A</span>;
  return <span>{formatDuration(ms)}</span>;
}

function DurationDelta({ ms }: { ms: number | null }): React.JSX.Element {
  if (ms === null) return <span className="cmp-na">N/A</span>;
  if (ms === 0) return <span className="cmp-delta cmp-delta--zero">—</span>;
  const prefix = ms > 0 ? '+' : '';
  const cls = ms > 0 ? 'cmp-delta--up' : 'cmp-delta--down';
  return (
    <span className={`cmp-delta ${cls}`}>
      {prefix}
      {formatDuration(ms)}
    </span>
  );
}

function DurationPct({ pct }: { pct: number | null }): React.JSX.Element {
  if (pct === null) return <span className="cmp-na">N/A</span>;
  if (pct === 0) return <span className="cmp-delta cmp-delta--zero">—</span>;
  const prefix = pct > 0 ? '+' : '';
  const cls = pct > 0 ? 'cmp-delta--up' : 'cmp-delta--down';
  return (
    <span className={`cmp-delta ${cls}`}>
      {prefix}
      {pct.toFixed(1)}%
    </span>
  );
}

function StatusCodes({
  counts,
}: {
  counts: Record<number, number>;
}): React.JSX.Element {
  const entries = Object.entries(counts).sort(([a], [b]) => Number(a) - Number(b));
  if (entries.length === 0) return <span className="cmp-na">—</span>;
  const text = entries.map(([s, n]) => `${s}×${n}`).join(', ');
  return (
    <span className="cmp-codes" title={text}>
      {text}
    </span>
  );
}

// ----------------------------------------------------------------------------
// Formatting utilities
// ----------------------------------------------------------------------------

function formatDuration(ms: number): string {
  if (Math.abs(ms) < 1000) return `${ms.toFixed(0)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}
