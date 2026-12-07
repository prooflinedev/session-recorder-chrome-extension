/**
 * Pure redaction primitives for captured network traffic.
 *
 * Strips sensitive request/response headers, recursively scrubs values under
 * secret-looking keys in JSON, form-urlencoded, and multipart/form-data bodies,
 * and masks matching URL query-param values. Defaults ALWAYS apply; the
 * per-session master switch (`settings.redactionEnabled`) is handled by the
 * caller — this module is a side-effect-free transform that never touches
 * chrome/DOM/network and never mutates its inputs.
 */

import type { NetHeader, RedactionRules } from '@/lib/session/types';

/** Marker substituted for any redacted value. */
export const REDACTED = '«redacted»';

/**
 * Header names always stripped, lowercased for case-insensitive comparison.
 */
export const DEFAULT_HEADER_BLOCKLIST: string[] = [
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
  'proxy-authorization',
  'www-authenticate',
];

/**
 * Keys (JSON/form) whose values are considered sensitive by default.
 */
export const DEFAULT_KEY_PATTERN: RegExp =
  /token|secret|password|passwd|api[-_]?key|session|auth|credential|bearer/i;

/**
 * Compile a set of extra regex source strings into predicates. Invalid patterns
 * are skipped rather than throwing, keeping the module robust to bad user input.
 */
function compilePatterns(sources: readonly string[]): RegExp[] {
  const out: RegExp[] = [];
  for (const src of sources) {
    try {
      out.push(new RegExp(src, 'i'));
    } catch {
      /* ignore malformed user-supplied pattern */
    }
  }
  return out;
}

/** Decode a URL/form component for matching, tolerating malformed encodings. */
function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

/**
 * Build a predicate that matches a body key against the default key pattern plus
 * any custom `bodyKeyPatterns` from the rules.
 */
export function buildKeyMatcher(rules: RedactionRules): (key: string) => boolean {
  const extra = compilePatterns(rules.bodyKeyPatterns);
  return (key: string): boolean =>
    DEFAULT_KEY_PATTERN.test(key) || extra.some((re) => re.test(key));
}

/** Build a predicate for URL query-param names (default pattern + urlParamPatterns). */
function buildUrlMatcher(rules: RedactionRules): (name: string) => boolean {
  const extra = compilePatterns(rules.urlParamPatterns);
  return (name: string): boolean =>
    DEFAULT_KEY_PATTERN.test(name) || extra.some((re) => re.test(name));
}

/**
 * Return a new header array with blocklisted (and custom) header values masked.
 * Comparison is case-insensitive on the header name. Input is never mutated.
 */
export function redactHeaders(
  headers: NetHeader[],
  rules: RedactionRules,
): NetHeader[] {
  const blocked = new Set<string>([
    ...DEFAULT_HEADER_BLOCKLIST,
    ...rules.headerNames.map((n) => n.toLowerCase()),
  ]);
  return headers.map((h) =>
    blocked.has(h.name.toLowerCase())
      ? { name: h.name, value: REDACTED }
      : { name: h.name, value: h.value },
  );
}

/** Recursively clone a parsed JSON value, masking values under matching keys. */
function redactJsonValue(
  value: unknown,
  matcher: (key: string) => boolean,
): { value: unknown; redacted: boolean } {
  if (Array.isArray(value)) {
    let redacted = false;
    const arr = value.map((item) => {
      const r = redactJsonValue(item, matcher);
      if (r.redacted) redacted = true;
      return r.value;
    });
    return { value: arr, redacted };
  }
  if (value !== null && typeof value === 'object') {
    let redacted = false;
    const obj: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (matcher(key)) {
        obj[key] = REDACTED;
        redacted = true;
      } else {
        const r = redactJsonValue(val, matcher);
        if (r.redacted) redacted = true;
        obj[key] = r.value;
      }
    }
    return { value: obj, redacted };
  }
  return { value, redacted: false };
}

/** True if `text` plausibly looks like a `k=v&k=v` form-urlencoded body. */
function looksLikeForm(text: string): boolean {
  if (text.length === 0) return false;
  return /^[^=&#\s]+=[^&#\s]*(?:&[^=&#\s]+=[^&#\s]*)*$/.test(text);
}

/** The `)]}'` anti-hijacking prefix some servers put before a JSON reply. */
const XSSI_PREFIX = /^\s*\)\]\}',?\s*/;

/** True if `text` plausibly looks like a JSON object or array. */
function looksLikeJson(text: string): boolean {
  const t = text.replace(XSSI_PREFIX, '').trimStart();
  return t.startsWith('{') || t.startsWith('[');
}

/**
 * Redact JSON that doesn't parse as a whole: a reply behind the `)]}'` prefix,
 * or newline-delimited JSON (one value per line). The prefix is kept, and lines
 * that still don't parse are left as they are.
 */
function redactLooseJson(
  text: string,
  matcher: (key: string) => boolean,
): { text: string; redacted: boolean } {
  const prefix = XSSI_PREFIX.exec(text)?.[0] ?? '';
  const rest = text.slice(prefix.length);
  const chunks = prefix && isJson(rest) ? [rest] : rest.split('\n');
  let redacted = false;
  const out = chunks.map((chunk) => {
    if (!isJson(chunk)) return chunk;
    const r = redactJsonValue(JSON.parse(chunk), matcher);
    if (!r.redacted) return chunk;
    redacted = true;
    return chunks.length === 1 ? JSON.stringify(r.value, null, 2) : JSON.stringify(r.value);
  });
  return redacted ? { text: prefix + out.join('\n'), redacted: true } : { text, redacted: false };
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Redact matching keys' values in a form-urlencoded body, preserving structure. */
function redactForm(
  text: string,
  matcher: (key: string) => boolean,
): { text: string; redacted: boolean } {
  let redacted = false;
  const parts = text.split('&').map((part) => {
    const eq = part.indexOf('=');
    if (eq === -1) return part;
    const rawKey = part.slice(0, eq);
    if (matcher(safeDecode(rawKey))) {
      redacted = true;
      return `${rawKey}=${REDACTED}`;
    }
    return part;
  });
  return redacted ? { text: parts.join('&'), redacted: true } : { text, redacted: false };
}

function mediaTypeOf(mime: string | undefined): string {
  return (mime ?? '').split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

/** Extract the `boundary` parameter from a `multipart/form-data` Content-Type. */
function extractMultipartBoundary(mime: string | undefined): string | undefined {
  if (!mime || mediaTypeOf(mime) !== 'multipart/form-data') return undefined;
  const match = /;[ \t]*boundary=(?:"((?:\\.|[^"\\])*)"|([^;\s]+))/i.exec(mime);
  if (!match) return undefined;
  const raw = match[1] !== undefined ? match[1].replace(/\\(.)/g, '$1') : match[2];
  return raw && raw.length > 0 ? raw : undefined;
}

/**
 * Detect a `multipart/form-data` boundary from body text when `mime` omits it.
 * Requires a leading `--<boundary>` line, a `Content-Disposition: form-data`
 * header in the first part, and another `--<boundary>` delimiter later in the body.
 */
function sniffMultipartBoundary(text: string): string | undefined {
  const first = /^--([^\r\n]+?)[ \t]*\r?\n/.exec(text);
  if (!first) return undefined;
  const boundary = first[1]!;
  if (boundary.length === 0 || boundary.endsWith('--')) return undefined;
  const rest = text.slice(first[0].length);
  const sep = findHeaderBodySeparator(rest);
  if (!sep) return undefined;
  const headers = rest.slice(0, sep.index);
  if (!/^content-disposition:[ \t]*form-data\b/im.test(headers)) return undefined;
  return text.includes(`\n--${boundary}`) ? boundary : undefined;
}

function findHeaderBodySeparator(
  part: string,
): { index: number; length: number } | null {
  const crlf = part.indexOf('\r\n\r\n');
  const lf = part.indexOf('\n\n');
  if (crlf === -1 && lf === -1) return null;
  if (crlf !== -1 && (lf === -1 || crlf < lf)) return { index: crlf, length: 4 };
  return { index: lf, length: 2 };
}

function findNextBoundary(
  text: string,
  delimiter: string,
  from: number,
): { lineBreakStart: number; afterDelimiter: number; isClosing: boolean } | null {
  let pos = from;
  while (pos < text.length) {
    const idx = text.indexOf(delimiter, pos);
    if (idx === -1) return null;
    if (idx > 0 && text[idx - 1] === '\n') {
      const lineBreakStart = idx >= 2 && text[idx - 2] === '\r' ? idx - 2 : idx - 1;
      const tailIdx = idx + delimiter.length;
      if (text.startsWith('--', tailIdx)) {
        return { lineBreakStart, afterDelimiter: tailIdx + 2, isClosing: true };
      }
      const lineEnd = /^[ \t]*\r?\n/.exec(text.slice(tailIdx));
      if (lineEnd) {
        return {
          lineBreakStart,
          afterDelimiter: tailIdx + lineEnd[0].length,
          isClosing: false,
        };
      }
    }
    pos = idx + delimiter.length;
  }
  return null;
}

function findFirstPartStart(text: string, delimiter: string): number | null {
  if (text.startsWith(delimiter)) {
    const lineEnd = /^[ \t]*\r?\n/.exec(text.slice(delimiter.length));
    return lineEnd ? delimiter.length + lineEnd[0].length : null;
  }
  const first = findNextBoundary(text, delimiter, 0);
  return first && !first.isClosing ? first.afterDelimiter : null;
}

function parseMultipartHeaders(headerText: string): {
  fieldName?: string;
  hasFilename: boolean;
  contentType?: string;
} {
  let fieldName: string | undefined;
  let hasFilename = false;
  let contentType: string | undefined;

  const lines = headerText.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/);
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name === 'content-disposition') {
      const param = /(?:^|;)\s*name=(?:"((?:\\.|[^"\\])*)"|([^;\s]+))/i.exec(value);
      if (param) {
        fieldName =
          param[1] !== undefined ? param[1].replace(/\\(.)/g, '$1') : param[2];
      } else {
        const ext = /(?:^|;)\s*name\*=(?:utf-8''|)([^;\s]+)/i.exec(value);
        if (ext?.[1]) {
          try {
            fieldName = decodeURIComponent(ext[1]);
          } catch {
            fieldName = ext[1];
          }
        }
      }
      hasFilename = /(?:^|;)\s*filename\*?=/i.test(value);
    } else if (name === 'content-type') {
      contentType = value;
    }
  }

  return { fieldName, hasFilename, contentType };
}

/**
 * Redact matching fields inside a `multipart/form-data` body while preserving
 * exact boundaries, part headers, line endings, ordinary fields, and file uploads.
 */
function redactMultipart(
  text: string,
  boundary: string,
  matcher: (key: string) => boolean,
  rules: RedactionRules,
): { text: string; redacted: boolean } {
  const delimiter = `--${boundary}`;
  let partStart = findFirstPartStart(text, delimiter);
  if (partStart === null) return { text, redacted: false };

  let redacted = false;
  let cursor = 0;
  const chunks: string[] = [];

  while (partStart <= text.length) {
    const next = findNextBoundary(text, delimiter, partStart);
    const bodyEnd = next ? next.lineBreakStart : text.length;

    const part = text.slice(partStart, bodyEnd);
    const sep = findHeaderBodySeparator(part);
    if (sep) {
      const bodyStart = partStart + sep.index + sep.length;
      const bodyText = text.slice(bodyStart, bodyEnd);
      const { fieldName, hasFilename, contentType } = parseMultipartHeaders(
        part.slice(0, sep.index),
      );

      let replacement: string | undefined;
      if (fieldName !== undefined && matcher(fieldName)) {
        replacement = REDACTED;
      } else if (!hasFilename) {
        const inner = redactBody(bodyText, contentType, rules);
        if (inner.redacted) replacement = inner.text;
      }

      if (replacement !== undefined) {
        chunks.push(text.slice(cursor, bodyStart), replacement);
        cursor = bodyEnd;
        redacted = true;
      }
    }

    if (!next || next.isClosing) break;
    partStart = next.afterDelimiter;
  }

  if (!redacted) return { text, redacted: false };
  chunks.push(text.slice(cursor));
  return { text: chunks.join(''), redacted: true };
}

/**
 * Redact secret-looking values inside a body.
 * - multipart/form-data: mask values of parts whose field `name` matches, plus
 *   nested structured non-file parts, preserving boundaries and file uploads.
 * - JSON (mime includes `json`, or the text looks like JSON): parse, recursively
 *   mask values under matching keys, re-stringify pretty (2-space).
 * - form-urlencoded (mime includes `x-www-form-urlencoded`, or `k=v&k=v` shape):
 *   mask matching keys' values in place.
 * - JSON that doesn't parse whole: strip a `)]}'` prefix or go line by line.
 * - anything else: return the text unchanged.
 * Never throws. `redacted` is true iff a replacement actually happened.
 */
export function redactBody(
  text: string,
  mime: string | undefined,
  rules: RedactionRules,
): { text: string; redacted: boolean } {
  const matcher = buildKeyMatcher(rules);
  const mediaType = mediaTypeOf(mime);

  const multipartBoundary =
    extractMultipartBoundary(mime) ??
    (!mime || mediaType === 'multipart/form-data'
      ? sniffMultipartBoundary(text)
      : undefined);
  if (multipartBoundary !== undefined) {
    return redactMultipart(text, multipartBoundary, matcher, rules);
  }

  const isJsonMime = mediaType.includes('json');
  const isFormMime = mediaType.includes('x-www-form-urlencoded');

  if (isFormMime || (!isJsonMime && !looksLikeJson(text) && looksLikeForm(text))) {
    return redactForm(text, matcher);
  }

  if (isJsonMime || looksLikeJson(text)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return redactLooseJson(text, matcher);
    }
    const r = redactJsonValue(parsed, matcher);
    if (!r.redacted) return { text, redacted: false };
    return { text: JSON.stringify(r.value, null, 2), redacted: true };
  }

  return { text, redacted: false };
}

/**
 * Redact matching query-param VALUES in a URL while preserving the rest of its
 * structure (scheme/host/path/hash/param order/encoding). Works on absolute and
 * relative URLs; a URL without a query string is returned unchanged.
 */
export function redactUrl(url: string, rules: RedactionRules): string {
  const matcher = buildUrlMatcher(rules);

  const hashIdx = url.indexOf('#');
  const hash = hashIdx === -1 ? '' : url.slice(hashIdx);
  const base = hashIdx === -1 ? url : url.slice(0, hashIdx);

  const qIdx = base.indexOf('?');
  if (qIdx === -1) return url;

  const head = base.slice(0, qIdx);
  const query = base.slice(qIdx + 1);
  if (query.length === 0) return url;

  let changed = false;
  const parts = query.split('&').map((part) => {
    const eq = part.indexOf('=');
    if (eq === -1) return part; // flag param, no value to redact
    const rawKey = part.slice(0, eq);
    if (matcher(safeDecode(rawKey))) {
      changed = true;
      return `${rawKey}=${REDACTED}`;
    }
    return part;
  });

  return changed ? `${head}?${parts.join('&')}${hash}` : url;
}

/** Apply the same URL rules to web/socket URLs embedded in browser diagnostics. */
export function redactUrlsInText(text: string, rules: RedactionRules): string {
  const redactText = (value: string) =>
    value.replace(/\b(?:https?|wss?):\/\/[^\s"'<>`]+/gi, (url) => redactUrl(url, rules));

  return text.split('\n').map((line) => {
    // V8's text stack frames append coordinates outside the URL. Only split
    // that suffix in a stack frame: colons and parentheses elsewhere can be
    // part of a sensitive query value and must be redacted with that value.
    const frame = /^([ \t]*at (?:[^\r\n]* \()?)(https?:\/\/[^\r\n]+)(:\d+:\d+\)?)(\r?)$/.exec(line);
    if (!frame) return redactText(line);
    return `${redactText(frame[1]!)}${redactUrl(frame[2]!, rules)}${frame[3]}${frame[4]}`;
  }).join('\n');
}
