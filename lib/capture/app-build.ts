/**
 * Pure detection of the deployed build of the recorded app.
 *
 * Builds come from response headers on captured `net-request` events and from
 * build meta tags carried by `app-build` events. No chrome, DOM or network
 * access; inputs are never mutated.
 */

import type {
  AppBuildPayload,
  CaptureSettings,
  NetRequestPayload,
  RawEvent,
  Session,
  SessionEvent,
} from '@/lib/session/types';
import { DEFAULT_KEY_PATTERN, REDACTED, buildKeyMatcher, redactUrl, redactUrlsInText } from './redaction';

/** Response header names, in priority order (lowercase). */
export const DEFAULT_BUILD_HEADER_NAMES: readonly string[] = [
  'x-commit-sha',
  'x-git-sha',
  'x-git-commit',
  'x-release',
  'x-app-version',
  'x-build-id',
  'x-build-version',
];

/** Meta tag names, in priority order (lowercase). */
export const DEFAULT_BUILD_META_NAMES: readonly string[] = [
  'app-version',
  'version',
  'build',
  'build-id',
  'commit',
  'commit-sha',
  'git-sha',
  'release',
];

export const MAX_BUILD_VALUE_LENGTH = 200;

/** Trim a build value; undefined when empty, too long or the redaction marker. */
export function cleanBuildValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.trim();
  if (!v || v.length > MAX_BUILD_VALUE_LENGTH || v.includes(REDACTED)) return undefined;
  return v;
}

/**
 * Clean an `app-build` payload before recording. Returns undefined when the
 * event should be dropped.
 */
export function sanitizeAppBuildEvent(
  payload: AppBuildPayload,
  settings: Pick<CaptureSettings, 'redactionEnabled' | 'customRedaction'>,
): AppBuildPayload | undefined {
  const name = typeof payload.name === 'string' ? payload.name.trim().toLowerCase() : '';
  if (!DEFAULT_BUILD_META_NAMES.includes(name)) return undefined;
  let value = cleanBuildValue(payload.value);
  if (value === undefined) return undefined;
  let url = payload.url;
  if (settings.redactionEnabled) {
    const rules = settings.customRedaction;
    if (DEFAULT_KEY_PATTERN.test(name) || buildKeyMatcher(rules)(name)) return undefined;
    value = cleanBuildValue(redactUrlsInText(value, rules));
    if (value === undefined) return undefined;
    url = redactUrl(url, rules);
  }
  return { source: 'meta', name, value, url };
}

/**
 * Background-side gate for a raw capture event: `app-build` events are
 * sanitized with the session settings (content scripts never see them) and
 * dropped when invalid; every other event passes through untouched.
 */
export function sanitizeRawAppBuild(
  raw: RawEvent,
  settings: Pick<CaptureSettings, 'redactionEnabled' | 'customRedaction'>,
): RawEvent | undefined {
  if (raw.type !== 'app-build') return raw;
  const payload = sanitizeAppBuildEvent(raw.payload as AppBuildPayload, settings);
  return payload ? ({ ...raw, payload } as RawEvent) : undefined;
}

export interface AppBuildValue {
  value: string;
  /** Session-relative ms when the value was first seen (in a run). */
  t: number;
  /** URL of the request or page it came from. */
  url: string;
}

export type AppBuildOutcome = 'single' | 'changed' | 'multiple';

export interface AppBuildResult {
  origin: string;
  signal: { source: 'header' | 'meta'; name: string };
  /** Ordered runs of distinct consecutive values. */
  values: AppBuildValue[];
  outcome: AppBuildOutcome;
}

function originOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return u.origin === 'null' ? undefined : u.origin;
  } catch {
    return undefined;
  }
}

interface Observation {
  origin: string;
  source: 'header' | 'meta';
  name: string;
  rank: number;
  value: string;
  t: number;
  url: string;
}

/** Detect the app build per app origin. */
export function detectAppBuild(
  session: Pick<Session, 'initialUrl' | 'tabs'>,
  events: readonly SessionEvent[],
): AppBuildResult[] {
  const primary = session.tabs.find((tb) => tb.role === 'primary') ?? session.tabs[0];
  const primaryId = primary?.tabId;
  const appOrigins = new Map<number | undefined, Set<string>>();
  const addOrigin = (tabId: number | undefined, url: string | undefined) => {
    const o = originOf(url);
    if (!o) return;
    let set = appOrigins.get(tabId);
    if (!set) appOrigins.set(tabId, (set = new Set()));
    set.add(o);
  };
  addOrigin(primaryId, session.initialUrl);

  const headerRank = new Map(DEFAULT_BUILD_HEADER_NAMES.map((n, i) => [n, i]));
  const metaRank = new Map(DEFAULT_BUILD_META_NAMES.map((n, i) => [n, i]));
  const obs: Observation[] = [];

  const ordered = events
    .map((e, i) => ({ e, i }))
    .sort((a, b) => a.e.t - b.e.t || a.i - b.i)
    .map((x) => x.e);

  for (const e of ordered) {
    switch (e.type) {
      case 'tab-opened':
        addOrigin(e.tabId, e.payload.url);
        break;
      case 'nav':
      case 'spa-route':
        addOrigin(e.tabId ?? primaryId, e.payload.url);
        break;
      case 'net-request': {
        const p: NetRequestPayload = e.payload;
        if (p.fromCache) break;
        const origin = originOf(p.url);
        if (!origin || !appOrigins.get(e.tabId ?? primaryId)?.has(origin)) break;
        for (const h of p.responseHeaders ?? []) {
          const name = h.name.toLowerCase();
          const rank = headerRank.get(name);
          const value = cleanBuildValue(h.value);
          if (rank === undefined || value === undefined) continue;
          obs.push({ origin, source: 'header', name, rank, value, t: e.t, url: p.url });
        }
        break;
      }
      case 'app-build': {
        const p = e.payload;
        const origin = originOf(p.url);
        const name = p.name.toLowerCase();
        const rank = metaRank.get(name);
        const value = cleanBuildValue(p.value);
        if (!origin || rank === undefined || value === undefined) break;
        obs.push({ origin, source: 'meta', name, rank: 100 + rank, value, t: e.t, url: p.url });
        break;
      }
      default:
        break;
    }
  }

  const byOrigin = new Map<string, Observation[]>();
  for (const o of obs) {
    const list = byOrigin.get(o.origin);
    if (list) list.push(o);
    else byOrigin.set(o.origin, [o]);
  }

  const results: AppBuildResult[] = [];
  for (const [origin, list] of byOrigin) {
    const best = list.reduce((a, b) => (b.rank < a.rank ? b : a));
    const same = list.filter((o) => o.source === best.source && o.name === best.name);
    const values: AppBuildValue[] = [];
    for (const o of same) {
      if (values[values.length - 1]?.value === o.value) continue;
      values.push({ value: o.value, t: o.t, url: o.url });
    }
    const distinct = new Set(values.map((v) => v.value)).size;
    const outcome: AppBuildOutcome =
      distinct <= 1 ? 'single' : distinct === values.length ? 'changed' : 'multiple';
    results.push({
      origin,
      signal: { source: best.source, name: best.name },
      values: outcome === 'multiple' ? firstSeen(values) : values,
      outcome,
    });
  }
  return results;
}

/** For interleaved values, list each distinct value once at its first sighting. */
function firstSeen(values: AppBuildValue[]): AppBuildValue[] {
  const seen = new Set<string>();
  return values.filter((v) => (seen.has(v.value) ? false : (seen.add(v.value), true)));
}

// ----------------------------------------------------------------------------
// Wording shared by report.md, the report page and the GitHub issue
// ----------------------------------------------------------------------------

export interface AppBuildFormatOptions {
  /** Format a session-relative time, e.g. `formatClock`. */
  clock: (ms: number) => string;
  /** Wrap a value as code. Defaults to a Markdown code span; the page passes plain text. */
  code?: (text: string) => string;
  /** Shorten long lists. Without it, every value of every origin is listed. */
  limit?: AppBuildLimit;
}

export interface AppBuildLimit {
  /** Most values listed for one origin; longer lists keep the first and last half. */
  maxValues: number;
  /** Most origins listed; the rest become one closing line. */
  maxOrigins: number;
}

/** Limits for the build text in a GitHub issue (the body is capped at 65,536 characters). */
export const ISSUE_APP_BUILD_LIMIT: AppBuildLimit = { maxValues: 10, maxOrigins: 5 };

/** Format values, keeping the first and last half with `… N more …` between when over the limit. */
function listValues(
  values: readonly AppBuildValue[],
  format: (v: AppBuildValue) => string,
  limit: AppBuildLimit | undefined,
): string {
  if (!limit || values.length <= limit.maxValues) return values.map(format).join(', ');
  const tail = Math.floor(limit.maxValues / 2);
  const head = limit.maxValues - tail;
  const hidden = values.length - head - tail;
  return [
    ...values.slice(0, head).map(format),
    `… ${hidden} more …`,
    ...values.slice(values.length - tail).map(format),
  ].join(', ');
}

const markdownCode = (s: string): string => `\`${s}\``;

/**
 * Make page-supplied text safe to show as code: control characters and
 * newlines become spaces, backticks are dropped, so it cannot close the code
 * span or start a mention, link or heading.
 */
export function safeBuildText(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/`/g, '').replace(/\s+/g, ' ').trim();
}

function signalText(r: AppBuildResult, code: (s: string) => string): string {
  const name = code(safeBuildText(r.signal.name));
  return r.signal.source === 'header' ? `${name} response header` : `${name} meta tag`;
}

function lineFor(r: AppBuildResult, opts: AppBuildFormatOptions): string {
  const code = opts.code ?? markdownCode;
  const val = (v: AppBuildValue) => code(safeBuildText(v.value));
  const signal = signalText(r, code);
  switch (r.outcome) {
    case 'single':
      return `${val(r.values[0]!)} (${signal})`;
    case 'changed':
      return `changed during the recording: ${listValues(
        r.values,
        (v) => `${val(v)} first seen at ${opts.clock(v.t)}`,
        opts.limit,
      )} (${signal})`;
    case 'multiple':
      return `several builds serving the app: ${listValues(r.values, val, opts.limit)} (${signal})`;
  }
}

function originLabel(r: AppBuildResult, code: (s: string) => string): string {
  return code(safeBuildText(r.origin));
}

/** One line per app origin (prefixed with the origin when there are several). */
export function appBuildLines(
  results: readonly AppBuildResult[],
  opts: AppBuildFormatOptions,
): string[] {
  if (results.length === 0) return ['not detected'];
  const code = opts.code ?? markdownCode;
  if (results.length === 1) return [lineFor(results[0]!, opts)];
  const max = opts.limit?.maxOrigins ?? results.length;
  const lines = results.slice(0, max).map((r) => `${originLabel(r, code)}: ${lineFor(r, opts)}`);
  const hidden = results.length - max;
  if (hidden > 0) lines.push(`${hidden} more ${hidden === 1 ? 'origin' : 'origins'} in the report`);
  return lines;
}

/** Timeline entries for builds that changed: one per first-seen value. */
export function appBuildChanges(
  results: readonly AppBuildResult[],
  opts: AppBuildFormatOptions,
): { t: number; text: string }[] {
  const code = opts.code ?? markdownCode;
  const out: { t: number; text: string }[] = [];
  for (const r of results) {
    if (r.outcome !== 'changed') continue;
    const where = results.length > 1 ? ` on ${originLabel(r, code)}` : '';
    for (const v of r.values)
      out.push({ t: v.t, text: `App build ${code(safeBuildText(v.value))} first seen${where}` });
  }
  return out.sort((a, b) => a.t - b.t);
}

/**
 * The issue's build text, or undefined when nothing was detected. Added when
 * the issue is sent, never stored in the draft.
 */
export function appBuildIssueLine(
  results: readonly AppBuildResult[],
  clock: (ms: number) => string,
): string | undefined {
  if (results.length === 0) return undefined;
  const lines = appBuildLines(results, { clock, limit: ISSUE_APP_BUILD_LIMIT });
  return lines.length === 1
    ? `**App build:** ${lines[0]}`
    : `**App build:**\n${lines.map((l) => `- ${l}`).join('\n')}`;
}
