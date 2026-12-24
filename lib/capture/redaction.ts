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
import { DEFAULT_KEY_PATTERN, isEmail, isPrivateValue, isUrlSecret, PrivateKeys, WEB_TOKEN } from './private-keys';
import { REDACTED, redactJson } from './redact-json';

export { DEFAULT_KEY_PATTERN, REDACTED };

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

/** Headers that carry an address: redacted like any other URL. */
const URL_HEADER = /^(?:referer|refresh|:path)$|(?:^|-)(?:url|uri|location|redirect)$/;
/** Their names sound private, but they hold names of headers, a host or permissions. */
const ORDINARY_HEADER = /^access-control-|^:?authority$|-scopes$/;

/** Decode a URL/form component for matching, tolerating malformed encodings. */
function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

/** Encodes a value again that was cleaned. The marker stays readable. */
const encode = (value: string) => encodeURIComponent(value).replaceAll(encodeURIComponent(REDACTED), REDACTED);

/**
 * Build a predicate that matches a body key against the default key pattern plus
 * any custom `bodyKeyPatterns` from the rules.
 */
export function buildKeyMatcher(rules: RedactionRules): (key: string) => boolean {
  const keys = new PrivateKeys(rules.bodyKeyPatterns);
  return (key) => keys.kind(key) !== undefined;
}

/**
 * Return a new header array with blocklisted (and custom) header values masked,
 * and those whose name says that they are a secret. Comparison is
 * case-insensitive on the header name. Input is never mutated.
 */
export function redactHeaders(
  headers: NetHeader[],
  rules: RedactionRules,
): NetHeader[] {
  const blocked = new Set<string>([
    ...DEFAULT_HEADER_BLOCKLIST,
    ...rules.headerNames.map((n) => n.toLowerCase()),
  ]);
  const keys = new PrivateKeys([]);
  return headers.map(({ name, value }) => {
    const lower = name.toLowerCase();
    if (blocked.has(lower) || (!ORDINARY_HEADER.test(lower) && keys.kindOf(lower, value))) return { name, value: REDACTED };
    if (lower === 'link') return { name, value: value.replace(/(?<=<)[^>]+(?=>)/g, (address) => redactUrl(address, rules)) };
    return { name, value: URL_HEADER.test(lower) ? redactUrl(value, rules) : value };
  });
}

/** True if `text` plausibly looks like a `k=v&k=v` form-urlencoded body. */
function looksLikeForm(text: string): boolean {
  if (text.length === 0) return false;
  return /^[^=&#\s]+=[^&#\s]*(?:&[^=&#\s]+=[^&#\s]*)*$/.test(text);
}

/** How deep a value inside a value is looked into: JSON in a string of JSON, an address in an address. */
const MAX_DEPTH = 4;

/** `data:image/png;base64,…` is no address but the thing itself, such as a picture. Only its kind is told. */
function kindOfData(url: string): string {
  const comma = url.indexOf(',');
  if (comma === -1) return `data:${REDACTED}`;
  const about = url.slice('data:'.length, comma);
  return `data:${about.split(';')[0]}${/;\s*base64\s*$/i.test(about) ? ';base64' : ''},${comma < url.length - 1 ? REDACTED : ''}`;
}

/** Hides private values in texts of any kind, by one set of rules. */
class Redactor {
  private readonly keys: PrivateKeys;
  private readonly urlKeys: PrivateKeys;
  /** `lines`: the text can have one name and value in each line. In a program that means something else. */
  constructor(rules: RedactionRules, private readonly lines = true) {
    this.keys = new PrivateKeys(rules.bodyKeyPatterns);
    this.urlKeys = new PrivateKeys(rules.urlParamPatterns);
  }

  isPrivate = (key: string, value: string): boolean => this.keys.kindOf(key, value) !== undefined;

  /** Private values in `key=value` pairs, whose layout stays as it is. */
  private pairs(parts: string[], url: boolean, depth: number): string[] {
    const names = parts.map((part) => safeDecode(part.slice(0, Math.max(0, part.indexOf('=')))));
    const keys = url ? this.urlKeys : this.keys;
    const signsIn = keys.signsIn(names);
    return parts.map((part, i) => {
      const eq = part.indexOf('=');
      const name = names[i]!, value = part.slice(eq + 1), plain = safeDecode(value);
      if (isPrivateValue(plain)) return part.slice(0, eq + 1) + REDACTED;
      if (eq === -1) return part; // flag param or delimiter, no value to redact
      if (keys.kindOf(name, plain) || signsIn(name) || (url && isUrlSecret(name, plain, names))) return `${part.slice(0, eq)}=${REDACTED}`;
      const clean = this.value(plain, depth);
      return clean === plain ? part : `${part.slice(0, eq)}=${encode(clean)}`;
    });
  }

  form(text: string, depth = 0): string {
    return this.pairs(text.split('&'), false, depth).join('&');
  }

  /** A single value that can itself hold an address, a form, JSON or other text with names in it. */
  private value(text: string, depth: number): string {
    if (depth >= MAX_DEPTH || !/[=:<]|eyJ/.test(text) || text.includes(REDACTED)) return text;
    if (/^(?:[a-z][\w+.-]*:\/\/|[/?#])\S*$|^[^\s=&]*\?\S*$/i.test(text)) return this.url(text, depth + 1);
    return looksLikeForm(text) ? this.form(text, depth + 1) : this.text(text, depth + 1);
  }

  url(url: string, depth = 0): string {
    if (/^data:/i.test(url)) return kindOfData(url);
    const hashIdx = url.indexOf('#');
    const base = hashIdx === -1 ? url : url.slice(0, hashIdx);
    const hash = hashIdx === -1 ? '' : url.slice(hashIdx + 1);
    const qIdx = base.indexOf('?');
    const query = qIdx === -1 ? '' : base.slice(qIdx + 1);
    return (
      this.path(qIdx === -1 ? base : base.slice(0, qIdx)) +
      (qIdx === -1 ? '' : `?${this.pairs(query.split('&'), true, depth).join('&')}`) +
      // Some sites keep their whole address behind the #.
      (hashIdx === -1 ? '' : `#${this.pairs(hash.split(/([?&])/), true, depth).map((part, i) => (i || part.includes('=') ? part : this.path(part))).join('')}`)
    ).replace(WEB_TOKEN, REDACTED);
  }

  /** What comes before the parameters: a name and password for the host, and parts that are an address. */
  private path(text: string): string {
    const host = /^(?:[a-z][\w+.-]*:)?\/\/[^/]*/i.exec(text)?.[0] ?? '';
    return host.replace(/(?<=\/\/).+@/, `${REDACTED}@`) + text.slice(host.length)
      .replace(/^(mailto:)\S+/i, `$1${REDACTED}`)
      .split(/([/;])/).map((part) => (/@|%40/.test(part) && isAddressInPath(safeDecode(part)) ? REDACTED : part)).join('')
      .replace(/(;[^/;=]+=)([^/;]+)/g, (all, name: string, value: string) => (this.urlKeys.kindOf(name.slice(1, -1), value) ? name + REDACTED : all));
  }

  /** JSON, also behind a short prefix or in several lines, and any other text with names and values in it. */
  text(text: string, depth = 0): string {
    const whole = this.json(text, depth, depth === 0);
    if (whole !== undefined) return whole;
    const out: string[] = [];
    let rest = '';
    const flush = () => {
      if (rest) out.push(this.loose(rest));
      rest = '';
    };
    // Lines, and the messages of SignalR.
    for (const chunk of text.split(/(?<=[\n\x1e])/)) {
      const json = this.json(chunk, depth, false);
      if (json === undefined) rest += chunk;
      else {
        flush();
        out.push(json);
      }
    }
    flush();
    return out.join('');
  }

  /** Undefined when it is not JSON. A prefix can be a packet number (42/chat,), `data: `, `)]}'` or `callback(`. */
  private json(text: string, depth: number, pretty: boolean): string | undefined {
    // Only what starts like JSON is tried: style sheets and programs are full of brackets.
    const start = /^[^{[]{0,200}?(?=\{\s*["}]|\[\s*["{[\]\dtfn-])/.exec(text)?.[0].length;
    if (start === undefined) return undefined;
    const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']')) + 1;
    if (!/^[\s\0\x1e);]*$/.test(text.slice(end))) return undefined;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text.slice(start, end));
    } catch {
      return undefined;
    }
    const { value, redacted } = redactJson(parsed, this.keys, (inner) => this.value(inner, depth));
    if (!redacted) return text;
    return this.loose(text.slice(0, start)) + JSON.stringify(value, null, pretty ? 2 : undefined) + text.slice(end);
  }

  /** Text that is no JSON as a whole: XML, GraphQL, programs, pages, messages, or JSON that was cut off. */
  private loose(text: string): string {
    if (!/[=:<]|eyJ/.test(text)) return text;
    const out = this.quoted(text)
      // Numbers: pin: 4711
      .replace(/([\w$-]{2,64})(\s*[:=]\s*)(\d{3,})(?![\w.])/g, (all, name: string, sep: string, value: string) => (this.isPrivate(name, value) ? name + sep + REDACTED : all))
      // XML: <Password>…</Password>
      .replace(/<((?:[\w.-]+:)?([\w.-]{2,64}))((?:\s[^<>]*)?)>((?:[^<]|<!\[CDATA\[.*?\]\]>){1,4000}?)<\/\1>/gs, (all, tag: string, name: string, attributes: string, value: string) =>
        (this.isPrivate(name, value) ? `<${tag}${attributes}>${REDACTED}</${tag}>` : all))
      // Fields and settings of a page that say their name beside the value.
      .replace(/<(?:input|meta)\b[^>]{0,4000}>/gi, (tag) => this.field(tag))
      // Parameters of an address without a host.
      .replace(/([?&;])([\w.%[\]-]{1,64})=(?!«)([^&\s"'<>#;\\]+)/g, (all, before: string, name: string, value: string) =>
        (this.isPrivate(safeDecode(name), value) || isEmail(safeDecode(value)) ? `${before}${name}=${REDACTED}` : all))
      .replace(WEB_TOKEN, REDACTED);
    // passcode:hunter2
    return !this.lines ? out : out.replace(/^([ \t]*[\w-][\w .-]{0,40}?[ \t]*[:=][ \t]*)(\S+)[ \t]*$/gm, (all, name: string, value: string) =>
      (looksSecret(value) && this.isPrivate(name.replace(/[:=\s]+$/, ''), value) ? name + REDACTED : all));
  }

  /** `name: "value"` and `name="value"`, with any quotes, also when they are escaped themselves. */
  private quoted(text: string): string {
    const opening = /(?:(\\{0,15}["'`])|(?<![\w$-]))([\w$][\w$.:[\]-]{0,63})\1\s*(?:=>|[:=])\s*(\\{0,15})(["'`])/g;
    let out = '';
    let from = 0;
    for (let found = opening.exec(text); found; found = opening.exec(text)) {
      if (!this.isPrivate(found[2]!, '')) continue;
      const start = opening.lastIndex;
      const end = closingQuote(text, start, found[3]!.length, found[4]!);
      // What follows an opening quote without an end was cut off.
      out += text.slice(from, start) + (end > start ? REDACTED : '');
      from = opening.lastIndex = end;
    }
    return out + text.slice(from);
  }

  private field(tag: string): string {
    const attribute = (name: string) => new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag)?.slice(1).find((v) => v !== undefined) ?? '';
    const isField = /^<input/i.test(tag);
    if (![attribute('name'), attribute('id'), attribute('property'), isField ? attribute('type') : ''].some((name) => this.isPrivate(name, ''))) return tag;
    return tag.replace(new RegExp(`(\\s${isField ? 'value' : 'content'}\\s*=\\s*)(?:"[^"]+"|'[^']+'|[^\\s"'>]+)`, 'i'), `$1"${REDACTED}"`);
  }
}

/** Where the text in quotes ends. The closing quote is escaped as often as the opening one. */
function closingQuote(text: string, from: number, escapes: number, quote: string): number {
  for (let at = text.indexOf(quote, from); at !== -1; at = text.indexOf(quote, at + 1)) {
    let slashes = 0;
    while (at - slashes > from && text[at - slashes - 1] === '\\') slashes++;
    if (slashes === escapes || (escapes === 0 && slashes % 2 === 0)) return at - escapes;
  }
  return text.length;
}

/** `hunter2`, but not a word such as `expired`. */
const looksSecret = (value: string) => value.length >= 4 && (/\d|[^\w.,;-]/.test(value) || /[a-z][A-Z]/.test(value)) && !/^["'`{[(<]/.test(value);

/** An email address in the path. The @ in logo@2x.png and react@18.2.0 does not make one. */
const isAddressInPath = (part: string) =>
  isEmail(part) && /@(?:.*\.)?[^.]*[a-z][^.]*\.[a-z]+$/i.test(part) && !/@\dx\.|\.(?:png|jpe?g|gif|webp|avif|svg|js|css|json|html?|map|tgz|zip)$/i.test(part);

/** The first lines of a multipart form: its separator, then a field. */
const MULTIPART_START = /^--([^\r\n]+)\r?\ncontent-disposition:\s*form-data/i;

/**
 * Redact matching fields in a multipart form, keeping its layout readable.
 * A form that cannot be read is hidden whole.
 */
function redactMultipart(text: string, mime: string, redactor: Redactor): string {
  const declared = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(mime);
  const separator = `--${declared?.[1] ?? declared?.[2] ?? MULTIPART_START.exec(text)?.[1] ?? ''}`;
  if (separator === '--' || !text.includes(separator)) return REDACTED;
  return text.split(separator).map((part) => {
    const field = /^(\r?\n[\s\S]*?\r?\n\r?\n)([\s\S]*?)(\r?\n)?$/.exec(part);
    const name = /[;\s]name[ \t]*=[ \t]*(?:"([^"]*)"|([^;\s]+))/i.exec(field?.[1] ?? '');
    if (!field || !name) return part;
    const value = field[2]!;
    const hidden = redactor.isPrivate(safeDecode(name[1] ?? name[2] ?? ''), value) || isPrivateValue(value);
    // GraphQL uploads send the whole request as JSON in one field.
    const clean = hidden ? REDACTED : redactor.text(value);
    return clean === value ? part : `${field[1]}${clean}${field[3] ?? ''}`;
  }).join(separator);
}

/** Redact the data of each event in an event stream. It can go over several lines. */
function redactEventStream(text: string, redactor: Redactor): string {
  return text.replace(/(?<![^\r\n])data:[^\r\n]*(?:(?:\r\n?|\n)data:[^\r\n]*)*/g, (lines) => {
    const data = lines.split(/\r\n?|\n/).map((line) => line.replace(/^data: ?/, '')).join('\n');
    const clean = redactor.text(data, 1);
    return clean === data ? lines : clean.split('\n').map((line) => `data: ${line}`).join('\n');
  });
}

/**
 * Redact secret-looking values inside a body.
 * - multipart form (by mime, or its first lines): mask matching fields in place.
 * - form-urlencoded (mime includes `x-www-form-urlencoded`, or `k=v&k=v` shape):
 *   mask matching keys' values in place.
 * - event stream (by mime): the data of each event is a text of its own.
 * - anything else: as in `redactText`. JSON as a whole becomes pretty (2-space).
 * Never throws. `redacted` is true iff a replacement actually happened.
 */
export function redactBody(
  text: string,
  mime: string | undefined,
  rules: RedactionRules,
): { text: string; redacted: boolean } {
  const m = (mime ?? '').toLowerCase();
  const redactor = new Redactor(rules, !/javascript|ecmascript|css|html/.test(m));
  const isMultipart = m.includes('multipart/form-data') || (!m && MULTIPART_START.test(text));
  const isForm = m.includes('x-www-form-urlencoded') || (!m.includes('json') && looksLikeForm(text));
  const out = isMultipart ? redactMultipart(text, mime ?? '', redactor)
    : m.includes('event-stream') ? redactEventStream(text, redactor)
    : isForm ? redactor.form(text) : redactor.text(text);
  return { text: out, redacted: out !== text };
}

/**
 * Hide private values in a message: in JSON (also behind a prefix, or one value
 * in each line), in addresses, and wherever a private name stands before a
 * value, as in XML, GraphQL or a page. Other text is returned unchanged.
 */
export function redactText(text: string, rules: RedactionRules): string {
  return new Redactor(rules).text(redactUrlsInText(text, rules), 1);
}

/**
 * Redact matching param VALUES in a URL while preserving the rest of its
 * structure (scheme/host/path/param order/encoding). Works on absolute and
 * relative URLs. Params after the `#` count too: sign-in redirects put tokens
 * there and some sites keep their whole address there. A plain `#section` and
 * a URL without params are returned unchanged. An address or JSON inside a param
 * is redacted the same way, and so are the parts of a path that are an email
 * address, and a name and password before the host.
 */
export function redactUrl(url: string, rules: RedactionRules): string {
  return new Redactor(rules).url(url);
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
