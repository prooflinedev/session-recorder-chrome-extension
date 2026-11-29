import { makeDefaultSettings } from '@/lib/session/settings';
import type { AssetMeta, Session, SessionEvent } from '@/lib/session/types';
import { parseReportScope, type ReportScope } from './report-scope';
import { projectSelectedReport, type SelectedReportEvidence } from './selected-report';

export type SelectionMetadata = SelectedReportEvidence<AssetMeta>['session'] & {
  omissions: SelectedReportEvidence<AssetMeta>['omissions'];
};

export interface ReportData<A extends AssetMeta> {
  session: Session;
  events: SessionEvent[];
  assets: A[];
  selection?: SelectionMetadata;
}

/** Adapt scoped data for existing renderers without carrying source-session fields. */
export function prepareReportData<A extends AssetMeta>(
  session: Session, events: SessionEvent[], assets: A[], scope: ReportScope,
): ReportData<A> {
  if (scope.kind === 'full') return { session, events, assets };
  const evidence = projectSelectedReport(session, events, assets, scope);
  return {
    session: {
      id: evidence.session.id,
      name: 'Selected recording range',
      startedAt: evidence.session.startedAt,
      endedAt: evidence.session.startedAt + scope.endMs - scope.startMs,
      status: 'stopped',
      initialUrl: '',
      tabs: [],
      settings: {
        ...makeDefaultSettings(),
        captureApiSpec: evidence.openApiEnabled,
        filterTelemetry: session.settings.filterTelemetry,
      },
      counts: {},
      assetBytes: 0,
    },
    events: evidence.events,
    assets: evidence.assets,
    selection: { ...evidence.session, omissions: evidence.omissions },
  };
}

export function prepareReportFromParams<A extends AssetMeta>(
  session: Session, events: SessionEvent[], assets: A[], params: URLSearchParams,
): ReportData<A> {
  const data = prepareReportData(session, events, assets, parseReportScope(params, session));
  if (data.selection && !data.events.length) throw new Error('The selected range contains no eligible evidence.');
  return data;
}

export function scopeDraftKey(session: Session, scope: ReportScope): string {
  return scope.kind === 'full'
    ? `shareDraft:${session.id}`
    : `shareDraft:${session.id}:range:${scope.startMs}:${scope.endMs}`;
}

export function rangeLabel(selection: SelectionMetadata): string {
  return `Selected range: ${selection.scope.startMs}–${selection.scope.endMs} ms`;
}
