import { redactUrl, redactUrlsInText } from '@/lib/capture/redaction';
import type { Asset, AssetMeta, Session, SessionEvent } from '@/lib/session/types';
import { rewriteEventAssetReferences } from './event-assets';
import { apiBodyAssetIds, buildOpenApiSpec, type OpenApiResult } from './openapi';
import { validateSelectedReportScope, type SelectedReportScope } from './report-scope';

export type StartingPage = { tabId: number } & (
  | { status: 'unknown' }
  | { status: 'recorded'; url: string; title?: string; t: number }
);

export interface ScopeOmission {
  eventId: string;
  reason: 'unknown-span' | 'crosses-boundary' | 'outside-span' | 'media' | 'asset-unavailable' | 'unknown-image-time' | 'image-outside-range';
  assetId?: string;
}

export interface SelectedReportEvidence<A extends AssetMeta> {
  session: {
    id: string;
    startedAt: number;
    scope: SelectedReportScope;
    startingPages: StartingPage[];
  };
  events: SessionEvent[];
  assets: A[];
  omissions: ScopeOmission[];
  openApiEnabled: boolean;
}

type Span = { start: number; end: number };

function evidenceSpan(event: SessionEvent, startedAt: number): Span | undefined {
  if (event.type === 'voice-segment' || event.type === 'video-segment') {
    return { start: event.payload.tStart, end: event.payload.tEnd };
  }
  if (event.type === 'net-request') {
    const { timing } = event.payload;
    // Legacy records used the same field for browser and listener time.
    if (timing?.precision === 'unrounded' && typeof timing.startedAt === 'number' &&
        typeof timing.durationMs === 'number' && timing.durationMs >= 0) {
      const start = timing.startedAt - startedAt;
      return { start, end: start + timing.durationMs };
    }
  }
}

function startingPages(
  events: SessionEvent[],
  tabIds: Set<number>,
  startMs: number,
  rules: Session['settings']['customRedaction'],
): StartingPage[] {
  const history = new Map<number, StartingPage>();
  for (const event of events) {
    const { tabId, t, type } = event;
    if (t > startMs) break;
    if (tabId === undefined || !tabIds.has(tabId)) continue;
    if (type === 'tab-closed') {
      history.delete(tabId);
    } else if (type === 'nav' || type === 'spa-route' || type === 'tab-opened') {
      const { url, title } = event.payload;
      history.set(tabId, url ? {
        tabId, status: 'recorded', t, url: redactUrl(url, rules),
        ...(title === undefined ? {} : { title: redactUrlsInText(title, rules) }),
      } : { tabId, status: 'unknown' });
    }
  }
  return [...tabIds].map((tabId) => history.get(tabId) ?? { tabId, status: 'unknown' });
}

/** Select evidence before detail trimming. Point events use their recorded
 * timestamps. Requests and transcripts use their own spans because their
 * event may have been appended later. A span may end at the exclusive edge,
 * but must start inside the range. Unknown spans are omitted and reported
 * when their event timestamp falls inside the range. An empty projection is
 * valid for preview. All timeline timestamps remain unchanged.
 */
export function projectSelectedReport<A extends AssetMeta>(
  session: Session,
  events: readonly SessionEvent[],
  assets: readonly A[],
  scope: SelectedReportScope,
): SelectedReportEvidence<A> {
  validateSelectedReportScope(scope, session);
  const { startMs, endMs } = scope;
  const contains = (t: number) => t >= startMs && t < endMs;
  function imageOmission(start: number | undefined, end: number | undefined) {
    if (start === undefined || end === undefined || !Number.isFinite(start) ||
        !Number.isFinite(end) || start < 0 || end < start) return 'unknown-image-time';
    return contains(start) && contains(end) ? undefined : 'image-outside-range';
  }
  const ordered = events.filter((event) =>
    event.sessionId === session.id && Number.isFinite(event.t) && event.t >= 0,
  ).sort((a, b) => a.t - b.t);
  const available = new Map(assets.filter((asset) => asset.sessionId === session.id).map((asset) => [asset.id, asset]));
  const eligible = new Map<string, A>();
  const included: SessionEvent[] = [];
  const omissions: ScopeOmission[] = [];
  const tabIds = new Set<number>();
  const rules = session.settings.customRedaction;

  for (const event of ordered) {
    const omit = (reason: ScopeOmission['reason'], assetId?: string) => {
      omissions.push({ eventId: event.id, reason, ...(assetId === undefined ? {} : { assetId }) });
    };
    if (event.type === 'net-request' || event.type === 'voice-segment') {
      const span = evidenceSpan(event, session.startedAt);
      if (!span || !Number.isFinite(span.start) || !Number.isFinite(span.end) ||
          span.start < 0 || span.end < span.start ||
          (event.type === 'voice-segment' && span.end === span.start)) {
        if (contains(event.t)) omit('unknown-span');
        continue;
      }
      if (!contains(span.start) || span.end > endMs) {
        if (span.start < endMs && span.end > startMs) omit('crosses-boundary');
        else if (contains(event.t)) omit('outside-span');
        continue;
      }
    } else if (event.type === 'video-segment') {
      const span = evidenceSpan(event, session.startedAt);
      if (contains(event.t) || (span && span.start < endMs && span.end > startMs)) omit('media');
      continue;
    } else if (!contains(event.t)) {
      continue;
    }

    // WebSocket records may contain messages across the socket lifetime.
    // Capture does not store a trustworthy interval for these messages.
    if (event.type === 'net-request' && (event.payload.websocket || event.payload.wsFrames?.length)) {
      omit('unknown-span');
      continue;
    }

    if (event.type === 'screenshot') {
      const capture = event.payload.capture;
      const reason = capture ? imageOmission(capture.startedAt - session.startedAt, capture.endedAt - session.startedAt) : 'unknown-image-time';
      if (reason) {
        omit(reason, event.payload.assetId);
        continue;
      }
    }
    const copy = structuredClone(event);
    if (copy.type === 'voice-segment') {
      const { assetId, transcript } = copy.payload;
      if (assetId !== undefined) omit('media');
      if (!transcript?.trim()) continue;
      const { tStart, tEnd, dictation } = copy.payload;
      copy.payload = { tStart, tEnd, transcript, ...(dictation === undefined ? {} : { dictation }) };
    }

    if (copy.type === 'nav' || copy.type === 'spa-route' || copy.type === 'tab-opened') {
      if (copy.payload.url) copy.payload.url = redactUrl(copy.payload.url, rules);
      if (copy.payload.title) copy.payload.title = redactUrlsInText(copy.payload.title, rules);
    }

    if (copy.type === 'annotation' && copy.payload.screenshotAssetId) {
      const { screenshotAssetId, screenshotCapture } = copy.payload;
      const reason = imageOmission(screenshotCapture?.startMs, screenshotCapture?.endMs);
      if (reason) {
        omit(reason, screenshotAssetId);
        delete copy.payload.screenshotAssetId;
        delete copy.payload.screenshotCapture;
      }
    }

    if (!rewriteEventAssetReferences(copy, (id, kind) => {
      const asset = available.get(id);
      if (asset && (asset.kind === 'audio' || asset.kind === 'video' || /^(audio|video)\//i.test(asset.mime))) {
        omit('media');
        return;
      }
      if (asset?.kind !== kind) {
        omit('asset-unavailable', id);
        return;
      }
      eligible.set(id, asset);
      return id;
    })) continue;

    included.push(copy);
    if (copy.tabId !== undefined) tabIds.add(copy.tabId);
  }

  return {
    session: {
      id: session.id,
      startedAt: session.startedAt,
      scope: { ...scope },
      startingPages: startingPages(ordered, tabIds, startMs, rules),
    },
    events: included,
    assets: [...eligible.values()].map((asset) => ({ ...asset })),
    omissions,
    openApiEnabled: session.settings.captureApiSpec === true,
  };
}

/** Compile from the pre-detail projection. Blob reads are restricted to body
 * references on the same eligible API requests the compiler can use.
 */
export async function buildSelectedReportOpenApi(
  evidence: Pick<SelectedReportEvidence<Asset>, 'events' | 'assets' | 'openApiEnabled'>,
): Promise<OpenApiResult | null> {
  if (!evidence.openApiEnabled) return null;
  const bodyIds = new Set(apiBodyAssetIds(evidence.events));
  const bodies = new Map<string, string>();
  let unreadableBodyCount = 0;
  for (const asset of evidence.assets) {
    if (asset.kind !== 'net-body' || !bodyIds.has(asset.id)) continue;
    try {
      bodies.set(asset.id, await asset.blob.text());
    } catch {
      unreadableBodyCount++; // The compiler can still use an intact inline body.
    }
  }
  return buildOpenApiSpec(evidence.events, (id) => bodies.get(id), {
    name: 'Selected recording range',
    partial: true,
    unreadableBodyCount,
  });
}
