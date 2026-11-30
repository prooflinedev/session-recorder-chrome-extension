import type { Session } from '@/lib/session/types';

export type ReportScope =
  | { kind: 'full' }
  | { kind: 'range'; startMs: number; endMs: number };

export type SelectedReportScope = Extract<ReportScope, { kind: 'range' }>;

type RecordingBounds = Pick<Session, 'status' | 'startedAt' | 'endedAt'>;

/** A selected range uses integer elapsed milliseconds in [startMs, endMs).
 * Bounds come from the stored stop time. Invalid ranges throw, while valid
 * ranges containing no evidence are allowed so callers can show an empty preview.
 */
export function validateSelectedReportScope(scope: SelectedReportScope, session: RecordingBounds): void {
  const { startMs, endMs } = scope;
  const { startedAt, endedAt } = session;
  if (session.status !== 'stopped' || endedAt === undefined ||
      !Number.isSafeInteger(startedAt) || !Number.isSafeInteger(endedAt)) {
    throw new RangeError('Selected reports require a completed recording with known bounds.');
  }
  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) ||
      startMs < 0 || endMs <= startMs || endMs > endedAt - startedAt) {
    throw new RangeError('Select an increasing range within the recording in whole milliseconds.');
  }
}

/** No scope parameters means legacy full recording. Partial, duplicate or
 * malformed parameters throw so an invalid scoped link cannot open a full report.
 */
export function parseReportScope(params: URLSearchParams, session: RecordingBounds): ReportScope {
  const scope = parseReportScopeParams(params);
  if (scope.kind === 'range') validateSelectedReportScope(scope, session);
  return scope;
}

/** Parse an identity without authorizing an export. Used only to locate an
 * existing issue checkpoint when the recording no longer exists.
 */
export function parseReportScopeParams(params: URLSearchParams): ReportScope {
  const kind = params.getAll('scope');
  const start = params.getAll('startMs');
  const end = params.getAll('endMs');
  if (kind.length === 0 && start.length === 0 && end.length === 0) return { kind: 'full' };
  if (kind.length !== 1 || kind[0] !== 'range' || start.length !== 1 || end.length !== 1 ||
      !start[0] || !end[0] || /[^0-9]/.test(start[0]) || /[^0-9]/.test(end[0])) {
    throw new RangeError('Invalid selected report parameters.');
  }
  const scope: SelectedReportScope = { kind: 'range', startMs: Number(start[0]), endMs: Number(end[0]) };
  if (!Number.isSafeInteger(scope.startMs) || !Number.isSafeInteger(scope.endMs) ||
      scope.startMs < 0 || scope.endMs <= scope.startMs) {
    throw new RangeError('Select an increasing range within the recording in whole milliseconds.');
  }
  return scope;
}

export function serializeReportScope(scope: ReportScope, session: RecordingBounds): URLSearchParams {
  if (scope.kind === 'full') return new URLSearchParams();
  validateSelectedReportScope(scope, session);
  return new URLSearchParams({ scope: 'range', startMs: String(scope.startMs), endMs: String(scope.endMs) });
}
