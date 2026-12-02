/**
 * Finds and loads the source maps of scripts named in recorded stacks, then
 * adds resolved stacks to the session's error and console events.
 *
 * Runs once when a recording stops. Each script is requested again without
 * credentials, the way any visitor would load it, and its map is located from
 * the `SourceMap` (or legacy `X-SourceMap`) response header or the script's
 * last `sourceMappingURL` comment. Inline `data:` maps are read directly.
 * Every failure (no map, timeout, oversized or malformed map) leaves that
 * script's frames as recorded; resolution never blocks a stop for longer than
 * its budget.
 */

import type { ConsolePayload, ErrorPayload, SessionEvent } from '@/lib/session/types';
import { frameUrls, parseSourceMap, symbolicateStack, type SourceMap } from './sourcemap';

/** Total time a stop waits for maps before keeping the recorded stacks. */
export const RESOLVE_BUDGET_MS = 5_000;
/** Scripts looked up per session; stacks rarely name more. */
export const MAX_SCRIPTS = 20;
/** Largest script read while looking for its `sourceMappingURL` comment. */
export const MAX_SCRIPT_BYTES = 20 * 1024 * 1024;
/** Largest source map read. */
export const MAX_MAP_BYTES = 50 * 1024 * 1024;

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** The last `//# sourceMappingURL=` (or legacy `//@`) comment of a script. */
export function sourceMappingUrl(script: string): string | undefined {
  // Only the tail can hold the comment that applies; bundles may embed others.
  const tail = script.slice(-4096);
  const matches = [...tail.matchAll(/\/[/*][#@]\s*sourceMappingURL=([^\s'"*]+)/g)];
  return matches.at(-1)?.[1];
}

/** Decode a `data:` source map URL, or return undefined. */
export function decodeDataUrl(url: string): string | undefined {
  const match = /^data:([^,]*),(.*)$/s.exec(url);
  if (!match) return undefined;
  const meta = match[1]!.toLowerCase();
  if (!meta.startsWith('application/json')) return undefined;
  try {
    if (meta.endsWith(';base64')) {
      const binary = atob(match[2]!);
      const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
      return new TextDecoder().decode(bytes);
    }
    return decodeURIComponent(match[2]!);
  } catch {
    return undefined;
  }
}

/** Read a response body as text, refusing bodies over `limit` bytes. */
async function boundedText(response: Response, limit: number): Promise<string | undefined> {
  if (!response.ok) return undefined;
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) return undefined;
  const text = await response.text();
  return text.length > limit ? undefined : text;
}

/** Load and parse one script's source map, or undefined. */
export async function loadSourceMap(
  scriptUrl: string,
  fetchImpl: Fetch,
  signal?: AbortSignal,
): Promise<SourceMap | undefined> {
  // Redacted URLs no longer name the script that ran.
  if (!/^https?:\/\//i.test(scriptUrl) || scriptUrl.includes('«redacted»')) return undefined;
  const init: RequestInit = { credentials: 'omit', signal };
  try {
    const script = await fetchImpl(scriptUrl, init);
    const header = script.headers.get('sourcemap') ?? script.headers.get('x-sourcemap');
    let reference = header?.trim() || undefined;
    if (reference === undefined) {
      const text = await boundedText(script, MAX_SCRIPT_BYTES);
      if (text === undefined) return undefined;
      reference = sourceMappingUrl(text);
    }
    if (reference === undefined) return undefined;

    let json: string | undefined;
    if (reference.startsWith('data:')) {
      json = decodeDataUrl(reference);
    } else {
      const mapUrl = new URL(reference, script.url || scriptUrl);
      if (mapUrl.protocol !== 'https:' && mapUrl.protocol !== 'http:') return undefined;
      json = await boundedText(await fetchImpl(mapUrl.href, init), MAX_MAP_BYTES);
    }
    return json === undefined ? undefined : parseSourceMap(JSON.parse(json));
  } catch {
    return undefined;
  }
}

/** The stack text of an event that may carry one, if any. */
function stackText(event: SessionEvent): string | undefined {
  if (event.type === 'error') return (event.payload as ErrorPayload).stack;
  if (event.type === 'console') return (event.payload as ConsolePayload).text;
  return undefined;
}

/**
 * Resolve the stacks of `events` through their scripts' source maps.
 * Returns only the events that gained a `sourceStack`, as new objects.
 */
export async function resolveEventStacks(
  events: SessionEvent[],
  fetchImpl: Fetch = (input, init) => fetch(input, init),
  budgetMs = RESOLVE_BUDGET_MS,
): Promise<SessionEvent[]> {
  const candidates = events.filter((e) => {
    const text = stackText(e);
    return text !== undefined && !(e.payload as { sourceStack?: string }).sourceStack &&
      frameUrls(text).length > 0;
  });
  const urls = [...new Set(candidates.flatMap((e) => frameUrls(stackText(e)!)))].slice(0, MAX_SCRIPTS);
  if (urls.length === 0) return [];

  const controller = new AbortController();
  const maps = new Map<string, SourceMap>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve();
    }, budgetMs);
  });
  const loads = Promise.all(
    urls.map(async (url) => {
      const map = await loadSourceMap(url, fetchImpl, controller.signal);
      if (map) maps.set(url, map);
    }),
  );
  await Promise.race([loads, deadline]);
  clearTimeout(timer);
  controller.abort();
  if (maps.size === 0) return [];

  const updated: SessionEvent[] = [];
  for (const event of candidates) {
    const sourceStack = symbolicateStack(stackText(event)!, (url) => maps.get(url));
    if (sourceStack === undefined) continue;
    updated.push({ ...event, payload: { ...event.payload, sourceStack } } as SessionEvent);
  }
  return updated;
}
