/**
 * Export panel for a single session. Reads the session's events + assets
 * directly from IndexedDB, shows the four verbosity levels (L0..L3) with their
 * estimated token counts and a one-line "omits…" note, and on Download builds
 * the bundle, zips it, and hands the blob to `chrome.downloads`.
 *
 * Everything here runs against the full-fidelity data in IndexedDB, so a session
 * can be re-exported at any level after the fact.
 */

import React, { useEffect, useRef, useState } from 'react';
import {
  getAssets,
  getAssetsMeta,
  getEvents,
  getSession,
} from '@/lib/storage';
import { prepareReportData, rangeLabel, requireReportEvidence } from '@/lib/export/report-data';
import { parseReportScope, serializeReportScope } from '@/lib/export/report-scope';
import { buildBundle, estimateForLevels } from '@/lib/export/bundle';
import { zipFiles } from '@/lib/export/zip';
import DOMPurify from 'dompurify';
import { applyLevel } from '@/lib/export/trimmer';
import { buildReportHtml } from '@/lib/export/report-html';
import { broadcast, onBroadcast, type TokenEstimate } from '@/lib/messaging';
import type { VerbosityLevel } from '@/lib/session/types';
import { fileToDataUrl, sessionFolderName } from '../store';

interface ExportPanelProps {
  sessionId: string;
  initialScope?: import('@/lib/export/report-scope').SelectedReportScope;
  initialLevel?: VerbosityLevel;
}

/** Above this token estimate a level is flagged as risky for model context. */
const TOKEN_WARN_LIMIT = 180_000;

const LEVEL_ORDER: VerbosityLevel[] = ['L0', 'L1', 'L2', 'L3'];
const LEVEL_LABELS: Record<VerbosityLevel, string> = {
  L0: 'Full',
  L1: 'Standard',
  L2: 'Compact',
  L3: 'Minimal',
};

export function ExportPanel({ sessionId, initialScope, initialLevel = 'L1' }: ExportPanelProps): React.JSX.Element {
  const [selected, setSelected] = useState(!!initialScope);
  const [start, setStart] = useState(String(initialScope?.startMs ?? 0));
  const [end, setEnd] = useState(initialScope ? String(initialScope.endMs) : '');
  const [duration, setDuration] = useState<number>();
  const [preview, setPreview] = useState<{ key: string; query: string; label: string; count: number; omissions: number }>();
  const key = JSON.stringify([sessionId, selected, start, end]);
  const ready = preview?.key === key;
  const evidenceCache = useRef<{ sessionId: string; read: Promise<[Awaited<ReturnType<typeof getEvents>>, Awaited<ReturnType<typeof getAssetsMeta>>]> }>();
  const [estimates, setEstimates] = useState<TokenEstimate[] | null>(null);
  const [loadError, setLoadError] = useState<string | undefined>();
  const [level, setLevel] = useState<VerbosityLevel>(initialLevel);
  useEffect(() => setLevel(initialLevel), [initialLevel]);

  // Follow level changes made in an open report tab, so the two choosers never
  // disagree (the radio onChange broadcasts the same event the other way).
  useEffect(
    () =>
      onBroadcast((evt) => {
        if (evt.kind === 'report/level' && evt.sessionId === sessionId && !selected) {
          setLevel(evt.level);
        }
      }),
    [sessionId, selected],
  );

  const [building, setBuilding] = useState(false);
  const [phase, setPhase] = useState('');
  const [buildError, setBuildError] = useState<string | undefined>();
  const [includeHtml, setIncludeHtml] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setPreview(undefined);
    setEstimates(null);
    setLoadError(undefined);
    (async () => {
      try {
        const session = await getSession(sessionId);
        if (!session) throw new Error('Session not found.');
        const durationMs = session.endedAt === undefined ? undefined : session.endedAt - session.startedAt;
        if (!cancelled) setDuration(durationMs);
        const params = selected
          ? new URLSearchParams({ scope: 'range', startMs: start, endMs: end })
          : new URLSearchParams();
        const scope = parseReportScope(params, session);
        if (cancelled) return;
        if (evidenceCache.current?.sessionId !== sessionId) {
          const read = Promise.all([getEvents(sessionId), getAssetsMeta(sessionId)]);
          evidenceCache.current = { sessionId, read };
          void read.catch(() => {
            if (evidenceCache.current?.read === read) evidenceCache.current = undefined;
          });
        }
        const [events, assets] = await evidenceCache.current.read;
        const data = prepareReportData(session, events, assets, scope);
        requireReportEvidence(data);
        const result = estimateForLevels(data.events, data.assets, data.session, data.selection);
        if (!cancelled) {
          setEstimates(result);
          setPreview({
            key,
            query: serializeReportScope(scope, session).toString(),
            label: data.selection ? rangeLabel(data.selection) : '',
            count: data.events.length,
            omissions: data.selection?.omissions.length ?? 0,
          });
        }
      } catch (err) {
        if (!cancelled) setLoadError(describe(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId, selected, start, end, key]);

  // Once estimates land, if the selected level is over the limit, nudge to L1.
  useEffect(() => {
    if (!estimates) return;
    const current = estimates.find((e) => e.level === level);
    if (current && current.tokens > TOKEN_WARN_LIMIT) setLevel('L1');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [estimates]);

  const openReport = async (page: 'report' | 'share') => {
    if (!ready || building) return;
    setBuildError(undefined);
    try {
      if (!(await getSession(sessionId))) {
        setPreview(undefined);
        throw new Error('Session not found.');
      }
      const params = new URLSearchParams(preview.query);
      params.set('session', sessionId);
      params.set('level', level);
      await chrome.tabs.create({ url: chrome.runtime.getURL(`${page}.html?${params}`) });
    } catch (error) {
      setBuildError(describe(error));
    }
  };

  const onDownload = async () => {
    if (building || !ready) return;
    setBuilding(true);
    setBuildError(undefined);
    setPhase('Preparing…');
    let url: string | undefined;
    try {
      const source = await getSession(sessionId);
      if (!source) { setPreview(undefined); throw new Error('Session not found.'); }
      const [storedEvents, storedAssets] = await Promise.all([
        getEvents(sessionId),
        getAssets(sessionId),
      ]);
      const data = prepareReportData(source, storedEvents, storedAssets, parseReportScope(new URLSearchParams(preview.query), source));
      const { session, events, assets, selection } = data;

      setPhase('Building report…');
      const files = await buildBundle({ ...data, level });

      if (includeHtml) {
        setPhase('Rendering HTML…');
        const meta = assets.map(({ blob: _b, ...m }) => m);
        const ctx = {
          assetsById: new Map(meta.map((m) => [m.id, m])),
          settings: session.settings,
        };
        const trimmed = applyLevel(events, level, ctx);
        const urls = new Map<string, string>();
        for (const a of assets) {
          // Images only, deliberately: embedding multi-MB video/audio blobs as
          // data URLs would explode the standalone HTML. Video-segment lines
          // render there without a link.
          if (a.kind === 'screenshot' || a.mime.startsWith('image/')) {
            urls.set(a.id, await fileToDataUrl(a.blob));
          }
        }
        const html = buildReportHtml({
          session,
          selection,
          events: trimmed,
          assets: meta,
          level,
          imageUrl: (id) => urls.get(id),
          sanitize: (h) =>
            DOMPurify.sanitize(h, {
              ADD_ATTR: ['target'],
              // Allow data: image URIs (our embedded screenshots).
              ALLOWED_URI_REGEXP:
                /^(?:data:image\/|https?:|mailto:|tel:|#|\/)/i,
            }),
        });
        files.push({ path: 'report.html', text: html });
      }

      setPhase('Zipping…');
      const folder = sessionFolderName(session);
      const bytes = await zipFiles(files, folder);

      setPhase('Downloading…');
      const blob = new Blob([bytes], { type: 'application/zip' });
      url = URL.createObjectURL(blob);
      await chrome.downloads.download({ url, filename: `${folder}.zip` });
      setPhase('Downloaded');
    } catch (err) {
      setBuildError(describe(err));
      setPhase('');
    } finally {
      setBuilding(false);
      // Give the download a moment to start reading the blob before revoking.
      if (url) {
        const toRevoke = url;
        setTimeout(() => URL.revokeObjectURL(toRevoke), 60_000);
      }
    }
  };

  const byLevel = new Map((estimates ?? []).map((e) => [e.level, e]));

  return (
    <div className="export">
      <div className="export__head">Export</div>

      {loadError && <p id="report-range-error" role="alert" className="export__error">{loadError}</p>}

      <fieldset disabled={building}>
        <legend>Report scope</legend>
        <label>
          <select aria-label="Report scope" value={selected ? 'range' : 'full'} onChange={(event) => {
            if (event.target.value === 'range') {
              setStart('0');
              setEnd(duration === undefined ? '' : String(duration));
            }
            setPreview(undefined);
            setSelected(event.target.value === 'range');
          }}>
            <option value="full">Full recording</option>
            <option value="range" disabled={!duration}>Selected range</option>
          </select>
        </label>
        {selected && <>
          <label>Start (ms) <input type="number" min={0} max={duration} step={1} value={start} aria-invalid={!!loadError} aria-describedby={loadError ? "report-range-error" : undefined} onChange={(event) => { setPreview(undefined); setStart(event.target.value); }} /></label>
          <label>End (ms) <input type="number" min={1} max={duration} step={1} value={end} aria-invalid={!!loadError} aria-describedby={loadError ? "report-range-error" : undefined} onChange={(event) => { setPreview(undefined); setEnd(event.target.value); }} /></label>
          <p>Audio and video files are omitted.</p>
          {ready && <p>{preview.label} · {Number(end) - Number(start)} ms · {preview.count} eligible events · {preview.omissions} omissions</p>}
        </>}
      </fieldset>
      {!estimates && !loadError && (
        <p className="export__loading">Estimating…</p>
      )}

      {estimates && (
        <fieldset className="levels">
          {LEVEL_ORDER.map((lvl) => {
            const est = byLevel.get(lvl);
            const checked = level === lvl;
            return (
              <label
                key={lvl}
                className={`level ${checked ? 'level--selected' : ''}`}
              >
                <input
                  type="radio"
                  name="verbosity"
                  value={lvl}
                  checked={checked}
                  onChange={() => {
                    setLevel(lvl);
                    // Re-render an open report tab for this session at the new level.
                    if (!selected) broadcast({ kind: 'report/level', sessionId, level: lvl });
                  }}
                />
                <span className="level__body">
                  <span className="level__title">
                    <span className="level__name">{LEVEL_LABELS[lvl]}</span>
                    <span className="level__tokens">
                      {est ? `~${formatTokens(est.tokens)}` : '—'}
                    </span>
                  </span>
                  <span className="level__omits">{omitNote(est)}</span>
                  {est && est.tokens > TOKEN_WARN_LIMIT && (
                    <span className="level__warn">
                      large: may exceed model limits
                    </span>
                  )}
                </span>
              </label>
            );
          })}
        </fieldset>
      )}

      <label className="export__opt">
        <input
          type="checkbox"
          checked={includeHtml}
          onChange={(e) => setIncludeHtml(e.target.checked)}
        />
        <span>Also include a rendered HTML page</span>
      </label>

      <button
        type="button"
        className="btn btn--primary export__download"
        onClick={() => void onDownload()}
        disabled={building || !ready || !estimates}
      >
        {building ? phase || 'Working…' : selected ? 'Download selected range .zip' : 'Download .zip'}
      </button>

      {building && (
        <div className="export__progress" role="status">
          {phase}
        </div>
      )}
      {!building && phase === 'Downloaded' && (
        <div className="export__done" role="status">
          Saved to your downloads.
        </div>
      )}
      {buildError && <p className="export__error">{buildError}</p>}
      <button type="button" className="btn" disabled={!ready || building} onClick={() => void openReport('report')}>Preview timeline</button>
      <button type="button" className="btn export__share" disabled={!ready || building} onClick={() => void openReport('share')}>
        {selected ? 'Share selected range' : 'Share full recording'}
      </button>
    </div>
  );
}

function omitNote(est: TokenEstimate | undefined): string {
  if (!est) return '';
  if (est.omitted.length === 0) return 'Full fidelity, nothing omitted';
  return `Omits: ${est.omitted.join(', ')}`;
}

function formatTokens(n: number): string {
  if (n >= 1000) {
    const k = n / 1000;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1)}k`;
  }
  return String(n);
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
