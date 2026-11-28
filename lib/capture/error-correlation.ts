/**
 * Deterministic correlation between browser `error` events and the
 * `net-request` events that caused them.
 *
 * CDP `Log.entryAdded` (`networkRequestId`) and `Runtime.exceptionThrown`
 * (`exceptionMetaData.requestId`) populate `linkedRequestId` directly at
 * capture time when Chromium supplies them. This module handles the remaining
 * unlinked cases (e.g. CORS `Log.entryAdded` entries before `loadingFailed`,
 * exceptions naming a request URL, or unhandled network-failure rejections)
 * and resolves `linkedRequestId` to the right hop when a redirect chain shares
 * one CDP `requestId`. Pure and side-effect free.
 */

import type { NetRequestPayload, SessionEvent } from '@/lib/session/types';

export type NetRequestEvent = Extract<SessionEvent, { type: 'net-request' }>;
export type ErrorEvent = Extract<SessionEvent, { type: 'error' }>;

/** Max window (ms) for matching an error's explicit URL to a request. */
const URL_CORRELATION_WINDOW_MS = 10_000;
/** Tighter window (ms) for matching an un-URL'd "Failed to fetch" rejection. */
const NETWORK_EXCEPTION_BEFORE_MS = 2_000;
const NETWORK_EXCEPTION_AFTER_MS = 500;

const URL_RE = /https?:\/\/[^\s"'<>()[\]]+/gi;
const NETWORK_FAILURE_RE =
  /\b(?:failed to fetch|networkerror|load failed|network request failed)\b/i;
const PASSIVE_RESOURCE_TYPES = new Set([
  'script',
  'stylesheet',
  'image',
  'font',
  'media',
]);

/** True when a request failed at the transport layer or returned HTTP 4xx/5xx. */
export function isAnomalousRequest(
  p: Pick<NetRequestPayload, 'failed' | 'status'>,
): boolean {
  return p.failed === true || (typeof p.status === 'number' && p.status >= 400);
}

/**
 * Resolve `error.payload.linkedRequestId` against `events`, picking the best
 * matching hop when redirect chains reuse a single CDP `requestId`.
 */
export function resolveLinkedRequest(
  error: ErrorEvent,
  events: readonly SessionEvent[],
): NetRequestEvent | undefined {
  const id = error.payload.linkedRequestId;
  if (!id) return undefined;

  const candidates: NetRequestEvent[] = [];
  for (const e of events) {
    if (e.type !== 'net-request' || e.payload.requestId !== id) continue;
    if (
      error.tabId !== undefined &&
      e.tabId !== undefined &&
      error.tabId !== e.tabId
    ) {
      continue;
    }
    candidates.push(e);
  }
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];

  const msgUrls = extractUrls(error.payload.message);
  if (msgUrls.length > 0) {
    const exact = candidates.find((c) => msgUrls.includes(c.payload.url));
    if (exact) return exact;
    const byPath = candidates.find((c) => {
      const key = originPathOf(c.payload.url);
      return key !== undefined && msgUrls.some((u) => originPathOf(u) === key);
    });
    if (byPath) return byPath;
  }

  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    if (isAnomalousRequest(candidates[i]!.payload)) return candidates[i];
  }
  return candidates[candidates.length - 1];
}

/**
 * Populate missing `linkedRequestId` fields on `error` events using grounded,
 * deterministic matches against `net-request` events in the same session.
 * Never overwrites an existing `linkedRequestId` and never mutates input.
 */
export function correlateErrorRequests(
  events: readonly SessionEvent[],
): SessionEvent[] {
  const netEvents = events.filter(
    (e): e is NetRequestEvent => e.type === 'net-request',
  );
  if (netEvents.length === 0) return [...events];

  const hasUnlinkedError = events.some(
    (e) => e.type === 'error' && !e.payload.linkedRequestId,
  );
  if (!hasUnlinkedError) return [...events];

  return events.map((e) => {
    if (e.type !== 'error' || e.payload.linkedRequestId) return e;
    const matched = matchErrorToRequest(e, netEvents);
    if (!matched) return e;
    return {
      ...e,
      payload: {
        ...e.payload,
        linkedRequestId: matched.payload.requestId,
      },
    };
  });
}

function matchErrorToRequest(
  error: ErrorEvent,
  netEvents: readonly NetRequestEvent[],
): NetRequestEvent | undefined {
  const tabCandidates = netEvents.filter(
    (n) =>
      error.tabId === undefined ||
      n.tabId === undefined ||
      n.tabId === error.tabId,
  );
  if (tabCandidates.length === 0) return undefined;

  // 1) Explicit URL cited in the error message (never stack frames, so normal
  //    script source locations don't falsely link to 200 script fetches).
  const msgUrls = extractUrls(error.payload.message);
  if (msgUrls.length > 0) {
    const urlMatch = bestUrlMatch(error, tabCandidates, msgUrls);
    if (urlMatch) return urlMatch;
  }

  // 2) Unhandled browser network-failure rejection (e.g. "TypeError: Failed to
  //    fetch") alongside an unambiguous failed request on the same tab.
  if (
    error.payload.origin === 'exception' &&
    NETWORK_FAILURE_RE.test(error.payload.message)
  ) {
    const failedNear = tabCandidates.filter((n) => {
      if (n.payload.failed !== true) return false;
      const delta = error.t - n.t;
      return (
        delta >= -NETWORK_EXCEPTION_AFTER_MS &&
        delta <= NETWORK_EXCEPTION_BEFORE_MS
      );
    });
    const distinctIds = new Set(failedNear.map((n) => n.payload.requestId));
    if (distinctIds.size === 1) return failedNear[failedNear.length - 1];
  }

  return undefined;
}

function bestUrlMatch(
  error: ErrorEvent,
  candidates: readonly NetRequestEvent[],
  msgUrls: readonly string[],
): NetRequestEvent | undefined {
  const msgPaths = new Set(
    msgUrls.map(originPathOf).filter((p): p is string => p !== undefined),
  );

  interface Scored {
    event: NetRequestEvent;
    tier: number;
    anomalous: boolean;
    dist: number;
    prior: boolean;
  }

  let best: Scored | undefined;
  for (const n of candidates) {
    const dist = Math.abs(error.t - n.t);
    if (dist > URL_CORRELATION_WINDOW_MS) continue;

    const anomalous = isAnomalousRequest(n.payload);
    const rt = (n.payload.resourceType ?? '').toLowerCase();
    // Healthy static resources (e.g. a script/page URL echoed in a generic log)
    // shouldn't be treated as the failing request.
    if (!anomalous && PASSIVE_RESOURCE_TYPES.has(rt)) continue;

    let tier = 0;
    if (msgUrls.includes(n.payload.url)) {
      tier = 2;
    } else {
      const nPath = originPathOf(n.payload.url);
      if (nPath !== undefined && msgPaths.has(nPath)) tier = 1;
    }
    if (tier === 0) continue;

    const cur: Scored = {
      event: n,
      tier,
      anomalous,
      dist,
      prior: n.t <= error.t,
    };
    if (!best || compareScored(cur, best) < 0) best = cur;
  }
  return best?.event;
}

function compareScored(
  a: { tier: number; anomalous: boolean; dist: number; prior: boolean },
  b: { tier: number; anomalous: boolean; dist: number; prior: boolean },
): number {
  if (a.anomalous !== b.anomalous) return a.anomalous ? -1 : 1;
  if (a.tier !== b.tier) return b.tier - a.tier;
  if (a.dist !== b.dist) return a.dist - b.dist;
  if (a.prior !== b.prior) return a.prior ? -1 : 1;
  return 0;
}

/** Extract candidate HTTP(S) URLs from message text, including redacted URLs. */
function extractUrls(text: string): string[] {
  const found = new Set<string>();
  for (const raw of text.match(URL_RE) ?? []) {
    const cleaned = raw.replace(/[.,;:!?"']+$/, '');
    if (!cleaned) continue;
    found.add(cleaned);
    // Strip trailing `:line` or `:line:col` if appended after a path segment.
    const withoutLine = stripPathLineSuffix(cleaned);
    if (withoutLine !== cleaned) found.add(withoutLine);
  }
  return [...found];
}

function stripPathLineSuffix(url: string): string {
  const schemeEnd = url.indexOf('://');
  if (schemeEnd < 0) return url;
  const slashAfterHost = url.indexOf('/', schemeEnd + 3);
  if (slashAfterHost < 0) return url;
  return url.replace(/:\d+(?::\d+)?$/, '');
}

function originPathOf(url: string): string | undefined {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return undefined;
  }
}
