// Snapshot of c1727d3:lib/sharing/summary.ts. Group IDs are returned for evaluation.
import { applyLevel } from '@/lib/export/trimmer';
import { formatClock, renderReport } from '@/lib/export/markdown';
import type { AssetMeta, Session, SessionEvent } from '@/lib/session/types';

const SUMMARY_INPUT_LIMIT = 60_000;

/** Separate reporter intent from background diagnostics so noisy pages cannot bury it. */
export function baselineEvidence(
  session: Session,
  events: SessionEvent[],
  assets: AssetMeta[],
): string {
  const trimmed = applyLevel(events, 'L3', {
    settings: session.settings,
    assetsById: new Map(assets.map((a) => [a.id, a])),
  });
  const render = (rows: SessionEvent[]) =>
    renderReport({
      session,
      events: rows,
      assets: [],
      level: 'L3',
      assetPath: () => undefined,
    });
  const excerpt = (s: string, limit: number) =>
    s.length <= limit
      ? s
      : `${s.slice(0, limit / 2)}\n[...excerpt omitted...]\n${s.slice(-limit / 2)}`;
  const annotations = trimmed.filter((e) => e.type === 'annotation');
  const notes = trimmed.filter((e) => ['note', 'marker', 'voice-segment'].includes(e.type));
  const timeline = trimmed.filter((e) => !['annotation', 'note', 'marker', 'voice-segment', 'console', 'error', 'net-request', 'session-note'].includes(e.type));
  return [
    'ANNOTATIONS — primary reported concerns', excerpt(render(annotations), 24_000),
    'NOTES AND NARRATION — reporter context', excerpt(render(notes), 12_000),
    'INTERACTION TIMELINE — reproduction context', excerpt(render(timeline), 14_000),
    'BACKGROUND DIAGNOSTICS — include only if related to the reported concern',
    excerpt(baselineDiagnostics(trimmed).text, 6_000),
  ].join('\n\n').slice(0, SUMMARY_INPUT_LIMIT);
}

export function baselineDiagnostics(events: SessionEvent[]) {
  const groups = new Map<string, { id: string; t: number; message: string; count: number }>();
  for (const event of events) {
    let message: string;
    let count = 1;
    if (event.type === 'error') {
      message = event.payload.message;
      count = event.payload.repeat ?? 1;
    } else if (event.type === 'console' && ['error', 'warn', 'warning'].includes(event.payload.level)) {
      message = event.payload.text;
      count = event.payload.repeat ?? 1;
    } else if (event.type === 'net-request' && (event.payload.failed || (event.payload.status ?? 0) >= 400)) {
      let url = event.payload.url;
      try { const parsed = new URL(url); url = `${parsed.origin}${parsed.pathname}`; } catch { url = '[invalid URL]'; }
      message = `${event.payload.method} ${url}: ${event.payload.status ?? 'failed'}`;
    } else continue;
    // CSP messages often differ only in a generated script hash.
    message = message.replace(/sha(?:256|384|512)-[A-Za-z0-9+/=_-]+/g, '[script hash]').replace(/\s+/g, ' ').trim();
    const existing = groups.get(message);
    if (existing) existing.count += count;
    else groups.set(message, { id: event.id, t: event.t, message, count });
  }
  const rows = [...groups.values()];
  const selected = rows.length > 12 ? [...rows.slice(0, 6), ...rows.slice(-6)] : rows;
  const lines = selected.map(({ t, message, count }) => `[${formatClock(t)}] ${message.slice(0, 350)}${message.length > 350 ? '…' : ''}${count > 1 ? ` (repeated ${count} times)` : ''}`);
  if (rows.length > selected.length) lines.push(`[${rows.length - selected.length} additional diagnostic groups omitted; full details are in the report.]`);
  return { ids: selected.map(({ id }) => id), lines: lines.slice(0, selected.length), text: lines.join('\n') || 'None recorded.' };
}
