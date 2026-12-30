/**
 * Pure redaction primitives for captured network traffic.
 *
 * Strips sensitive request/response headers, recursively scrubs values under
 * secret-looking keys in JSON and form-urlencoded bodies, and masks matching
 * URL query-param values. Defaults ALWAYS apply; the per-session master switch
 * (`settings.redactionEnabled`) is handled by the caller — this module is a
 * side-effect-free transform that never touches chrome/DOM/network and never
 * mutates its inputs.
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
  /token|secret|password|passwd|private[-_]?key|api[-_]?key|session|auth|credential|bearer/i;

/**
 * Whole key names that are sensitive without matching inside ordinary words.
 */
const DEFAULT_WHOLE_KEY_NAMES = new Set(['otp']);

/**
 * Query parameter names that carry signing credentials as whole names. Short
 * names like `key` and `sig` are URL-only so body fields such as `key` stay
 * readable.
 */
const DEFAULT_URL_WHOLE_PARAM_NAMES = new Set([
  'sig',
  'signature',
  'key',
  'x-amz-signature',
  'x-goog-signature',
]);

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
    DEFAULT_KEY_PATTERN.test(key) ||
    DEFAULT_WHOLE_KEY_NAMES.has(key.toLowerCase()) ||
    extra.some((re) => re.test(key));
}

/** Build a predicate for URL query-param names (default pattern + urlParamPatterns). */
function buildUrlMatcher(rules: RedactionRules): (name: string) => boolean {
  const extra = compilePatterns(rules.urlParamPatterns);
  return (name: string): boolean => {
    const lower = name.toLowerCase();
    return (
      DEFAULT_KEY_PATTERN.test(name) ||
      DEFAULT_WHOLE_KEY_NAMES.has(lower) ||
      DEFAULT_URL_WHOLE_PARAM_NAMES.has(lower) ||
      extra.some((re) => re.test(name))
    );
  };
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
    const obj = Object.create(null) as Record<string, unknown>;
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

/**
 * Redact secret-looking values inside a body.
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
  const m = (mime ?? '').toLowerCase();

  const isJsonMime = m.includes('json');
  const isFormMime = m.includes('x-www-form-urlencoded');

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
 * Replace a URL password in `scheme://user:password@host` (or a protocol-relative
 * `//user:password@host`) with the redacted marker, keeping the username and the
 * rest of the URL unchanged.
 */
function redactUrlPassword(url: string): string {
  let start: number;
  if (url.startsWith('//')) {
    start = 2;
  } else {
    const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.exec(url);
    if (!scheme) return url;
    start = scheme[0].length;
  }

  let end = url.length;
  for (const delimiter of ['/', '?', '#']) {
    const index = url.indexOf(delimiter, start);
    if (index !== -1 && index < end) end = index;
  }
  const at = url.lastIndexOf('@', end - 1);
  if (at < start) return url;
  const colon = url.indexOf(':', start);
  if (colon === -1 || colon >= at) return url;

  const password = url.slice(colon + 1, at);
  if (password.length === 0 || password === REDACTED) return url;
  return `${url.slice(0, colon + 1)}${REDACTED}${url.slice(at)}`;
}

/**
 * Redact matching query-param VALUES and URL passwords while preserving the rest
 * of the URL's structure (scheme/host/path/hash/param order/encoding). Works on
 * absolute and relative URLs; a URL with nothing to redact is returned unchanged.
 */
export function redactUrl(url: string, rules: RedactionRules): string {
  const matcher = buildUrlMatcher(rules);
  const safeUrl = redactUrlPassword(url);

  const hashIdx = safeUrl.indexOf('#');
  const hash = hashIdx === -1 ? '' : safeUrl.slice(hashIdx);
  const base = hashIdx === -1 ? safeUrl : safeUrl.slice(0, hashIdx);

  const qIdx = base.indexOf('?');
  if (qIdx === -1) return safeUrl;

  const head = base.slice(0, qIdx);
  const query = base.slice(qIdx + 1);
  if (query.length === 0) return safeUrl;

  let changed = safeUrl !== url;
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

/**
 * URLs in text. Single quotes are excluded except in authority userinfo, where
 * a password may contain one before `@`; quotes around the URL stay outside,
 * and an apostrophe before a delimiter such as `,` cannot cross that boundary.
 */
const URL_IN_TEXT =
  /\b(?:https?|wss?):\/\/(?:(?:[^\s"'<>`\/?#]|'(?![,\s"'<>`;:.!?()[\]{}]))*@)?[^\s"'<>`]+|(?<![\w:/])\/\/(?:(?:[^\s"'<>`\/?#]|'(?![,\s"'<>`;:.!?()[\]{}]))*@)?[^\s"'<>`]+/gi;

/** Apply the same URL rules to web/socket URLs embedded in browser diagnostics. */
export function redactUrlsInText(text: string, rules: RedactionRules): string {
  const redactText = (value: string) =>
    value.replace(URL_IN_TEXT, (url) => redactUrl(url, rules));

  return text.split('\n').map((line) => {
    // V8's text stack frames append coordinates outside the URL. Only split
    // that suffix in a stack frame: colons and parentheses elsewhere can be
    // part of a sensitive query value and must be redacted with that value.
    const frame = /^([ \t]*at (?:[^\r\n]* \()?)(https?:\/\/[^\r\n]+)(:\d+:\d+\)?)(\r?)$/.exec(line);
    if (!frame) return redactText(line);
    return `${redactText(frame[1]!)}${redactUrl(frame[2]!, rules)}${frame[3]}${frame[4]}`;
  }).join('\n');
}

/** `Bearer`/`Basic` credentials; short values are left alone so prose stays readable. */
const AUTH_SCHEME_TOKEN = /\b(Bearer|Basic)(\s+)[A-Za-z0-9\-._~+/]{16,}=*/g;

/** A JSON Web Token: base64url header (always `eyJ`), payload, optional signature. */
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;

/** A full PEM block, masked before `KEY_VALUE` so multi-line bodies don't leak. */
const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g;

/**
 * `key=value`, `key: value` or `"key": "value"`. The key must not follow a word
 * character, `.`, `/` or `-`, so file names in stack frames (`auth.js:12:5`) are
 * never read as keys. An unquoted value runs to whitespace or a delimiter, so
 * `=` inside values (including base64 padding) is kept.
 */
const KEY_VALUE =
  /(?<![\w$./-])(["']?)([A-Za-z_$][\w$-]*)\1(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;&"'`{}[\]()<>]+)/g;

/**
 * Values left alone: bare literals (`token: null`) and an auth scheme word, whose
 * credential the scheme rule masks (`Authorization: Bearer «redacted»`).
 */
const NON_SECRET_VALUE = /^(?:true|false|null|undefined|Bearer|Basic)$/;

/**
 * Replace secret assignments while resuming inside non-secret ones, so an outer
 * key such as `failed:` cannot swallow a nested `otp:` or `password=` pair.
 */
function redactKeyValueText(
  text: string,
  matcher: (key: string) => boolean,
): string {
  let out = '';
  let cursor = 0;
  let search = 0;
  while (true) {
    KEY_VALUE.lastIndex = search;
    const match = KEY_VALUE.exec(text);
    if (!match) break;
    const whole = match[0];
    const q = match[1]!;
    const key = match[2]!;
    const sep = match[3]!;
    const value = match[4]!;
    const prefixLength = whole.length - value.length;
    const quote = value[0] === '"' || value[0] === "'" ? value[0] : '';
    const inner = quote ? value.slice(1, -1) : value;
    if (!matcher(key)) {
      // URLs were already handled by redactUrlsInText; resuming inside one
      // would treat already-redacted query values as fresh key/value pairs.
      const isUrl = /^(?:https?|wss?)$/i.test(key) && value.startsWith('//');
      search = isUrl ? match.index + whole.length : match.index + prefixLength;
      continue;
    }
    if (inner === REDACTED || NON_SECRET_VALUE.test(inner)) {
      search = match.index + prefixLength;
      continue;
    }
    // Defer to a nested secret assignment (e.g. `Authentication: password= x`)
    // so the outer match does not consume only `password=` and leave its value.
    const nestedKey = quote
      ? null
      : /^([A-Za-z_$][\w$-]*)\s*[:=]/.exec(value)?.[1];
    if (nestedKey && matcher(nestedKey)) {
      search = match.index + prefixLength;
      continue;
    }
    out +=
      text.slice(cursor, match.index) +
      `${q}${key}${q}${sep}${quote}${REDACTED}${quote}`;
    cursor = match.index + whole.length;
    search = cursor;
  }
  return out + text.slice(cursor);
}

/**
 * Redact credentials in free-form diagnostic text such as console messages and
 * exception text. Masks `Bearer`/`Basic` credentials, JSON Web Tokens and values
 * under secret-looking keys (the same key rules as bodies). Text that is a whole
 * JSON value is redacted structurally, so a secret key hides its whole subtree.
 */
export function redactSecretsInText(text: string, rules: RedactionRules): string {
  const matcher = buildKeyMatcher(rules);
  let out = text;

  if (looksLikeJson(out) && isJson(out)) {
    const r = redactJsonValue(JSON.parse(out), matcher);
    if (r.redacted) {
      out = out.includes('\n')
        ? JSON.stringify(r.value, null, 2)
        : JSON.stringify(r.value);
    }
  }

  out = out.replace(
    AUTH_SCHEME_TOKEN,
    (_m, scheme: string, space: string) => `${scheme}${space}${REDACTED}`,
  );

  out = out.replace(PEM_BLOCK, REDACTED);

  out = redactKeyValueText(out, matcher);

  return out.replace(JWT, REDACTED);
}
