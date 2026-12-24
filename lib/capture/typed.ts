// Takes what somebody typed into private fields out of everything else that is
// recorded: a page sends it in requests under any name, gets it back in answers
// and writes it into messages. It is kept in memory only, and forgotten when the
// recording ends.
import type { EventPayloadMap, EventType, NetRequestPayload } from '@/lib/session/types';
import { REDACTED } from './redact-json';

/** `settled`: the person went on to something else. Before, it is only a part of what they type. */
export type TypedValue = { value: string; settled: boolean };

/** After it was typed, an ordinary word is looked for in sentences too, and a short number everywhere. */
const RECENT_MS = 10_000;
/** A page asks for suggestions a moment after the text changed. */
const TYPING_MS = 3000;
/** The message with a value can come this much later than the request with it. */
const CLOCK_MS = 100;
/** Replay looks back two minutes, and an answer can take a while. */
const KEEP_MS = 150_000;
const MAX_VALUES = 200;
/** A long text is looked for in pieces. */
const PIECE = /[^\r\n]{1,2000}/g;
/** Shorter ones tell nothing, and are everywhere. See `lengthOf`. */
const MIN_LENGTH = 3;
/** Shorter numbers are in every answer. */
const LONG_NUMBER = 6;
/** From this many digits on, a number is found with a country code in front too. */
const PHONE_NUMBER = 8;
/** Longer ones are pages, not messages. */
const MAX_MESSAGE = 5000;

/** Names of test accounts that are also ordinary parts of paths and sentences. */
const EVERYDAY = new RegExp(`^(?:${[
  'admin\\w*', 'root', 'users?', 'tests?', 'testing', 'tester', 'demo', 'guest', 'info', 'support', 'help', 'login', 'sign(?:in|up)', 'accounts?', 'auth',
  'api', 'app', 'web', 'www', 'https?', 'home', 'blog', 'docs?', 'shop', 'store', 'search', 'settings', 'profile', 'dashboard', 'password', 'name', 'email',
].join('|')})$`, 'i');

/** What says what an event is, unlike text of the page. */
const STRUCTURE = new Set(['tag', 'role', 'type', 'inputType', 'method', 'resourceType', 'transitionType', 'level', 'origin', 'trigger', 'tool', 'mime', 'dir',
  'initiator', 'requestId', 'linkedRequestId', 'assetId', 'screenshotAssetId', 'key', 'modifiers', 'color']);
/** The person who records says these. */
const OWN_WORDS: ReadonlySet<EventType> = new Set(['note', 'marker', 'session-note', 'voice-segment', 'video-segment']);

/** One of these characters says as much as several letters. */
const SYLLABLE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const lengthOf = (value: string) => value.length + (value.match(SYLLABLE)?.length ?? 0);

const escape = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

/** Unlike a word such as "admin", this is only ever what somebody typed. */
const isDistinct = (value: string) => value.length >= 12 || (value.length >= 6 && /[\s\d@._+$#!?*&%=~^|\\/-]/.test(value));

/** The digits of a number, however it is written. */
function digitsOf(value: string): string | undefined {
  return /^\+?[\d\s()./-]+$/.test(value) ? value.replace(/\D/g, '').replace(/^0+(?=\d{7})/, '') : undefined;
}

/** How a text looks in an address, in JSON and in a page. */
function forms(value: string): string[] {
  const json = JSON.stringify(value).slice(1, -1);
  const encoded = encodeURIComponent(value);
  return [
    value, json, JSON.stringify(json).slice(1, -1), value.replace(/[^\x20-\x7e]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`),
    encoded, encodeURIComponent(encoded), new URLSearchParams({ v: value }).toString().slice(2), encoded.replaceAll('%20', '+'),
    value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;'),
  ];
}

/** Where a word is a whole value: in quotes, after `=`, between tags. */
const VALUE = ['(?<=^|[\\n\\r"\'`=>:,(\\[] ?|%3D|%22|%3A)', '(?=$|\\\\*["\'`](?![\\\\"\'`]*\\s*:)|[\\n\\r&<#;,)\\]}]|%26|%22|%23)'] as const;
/** Where it is one part of a path. The name of a host is not. */
const PATH = ['(?<=(?:(?:^|[^/:])/|%2F)@?)', '(?=$|[/?#&"\'\\s<>\\\\,;)]|%2F|%3F|%23|%26)'] as const;
/** Where it is a word of a sentence. */
const SENTENCE = ['(?<![\\p{L}\\d_.@/-])', '(?![\\p{L}\\d_-]|\\.[\\p{L}\\d])'] as const;
/** Where a request can have the text that suggestions are asked for: as a word, or a single letter as a value, perhaps with a wildcard. */
const ASKED = ['(?<![\\p{L}\\d_])', '(?![\\p{L}\\d_])'] as const;
const ASKED_LETTER = ['(?<=[=:."\'(\\[,*%])', '(?=$|\\\\*["\'](?!\\s*:)|[&),*%\\]}\\n#;])'] as const;
/** The name in front of a value. */
const NAME = /([\p{L}\d_.[\]-]{1,60})\\*["']?\s*[=:]\s*\\*["']?$/u;
/** Nobody gets suggestions for these. The answer says what is wrong with them. */
const CHECKED = /(?:code|pin|otp|token|pass(?:word|code|phrase)?|cv[cv])\d*$/i;
const HOST = /^[a-z][\w+.-]*:\/\/[^/?#\n]*/i;

/** A text with everything readable that an address has encoded. */
function decode(text: string): string {
  return text.replace(/(?:%[\da-f]{2})+/gi, (part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  });
}

function find(values: readonly string[], [before, after]: readonly [string, string] = ['', '']): RegExp[] {
  if (!values.length) return [];
  // Longer ones first: jane@x.com before jane.
  const all = [...new Set(values.flatMap((value) => [value, ...(/^@../.test(value) ? [value.slice(1)] : [])]).flatMap(forms))].sort((a, b) => b.length - a.length);
  return [new RegExp(`${before}(?:${all.map(escape).join('|')})${after}`, 'giu')];
}

function findNumbers(numbers: readonly string[]): RegExp[] {
  if (!numbers.length) return [];
  const all = numbers.map((digits) => (digits.length < PHONE_NUMBER ? digits : `\\d{0,4}?${[...digits].join('[ ./-]?')}`));
  return [new RegExp(`(?<![\\d.])(?:${all.join('|')})(?!\\d|\\.\\d)`, 'g')];
}

type Entry = TypedValue & { at: number; until: number };
type Patterns = { texts: RegExp[]; numbers: RegExp[]; sentences: RegExp[] };

function patterns(settled: readonly string[], recent: readonly Entry[]): Patterns {
  const values = [...new Set([...settled, ...recent.map(({ value }) => value)])];
  const texts = values.filter((value) => digitsOf(value) === undefined);
  const words = texts.filter((value) => !isDistinct(value));
  const isRecent = (value: string) => recent.some((entry) => entry.value === value);
  const isTyped = (value: string) => settled.includes(value);
  const own = words.filter((value) => !EVERYDAY.test(value) && lengthOf(value) > (isTyped(value) ? 2 : 3));
  return {
    texts: [...find(texts.filter(isDistinct)), ...find(words, VALUE), ...find(own, PATH)],
    numbers: findNumbers([...new Set(values.flatMap((value) => {
      const digits = digitsOf(value) ?? '';
      return digits.length >= LONG_NUMBER || (digits.length >= MIN_LENGTH && isRecent(value)) ? [digits] : [];
    }))]),
    sentences: find(own.filter((value) => isTyped(value) && isRecent(value)), SENTENCE),
  };
}

export class TypedValues {
  /** What was typed and left, the newest last. */
  private values = new Set<string>();
  private recent: Entry[] = [];
  private known?: { for: string; patterns: Patterns };

  get settled(): string[] {
    return [...this.values];
  }

  /** What was known before the worker of the extension was restarted. */
  restore(settled: readonly string[]): void {
    this.values = new Set([...settled, ...this.values]);
    this.known = undefined;
  }

  /** Whether something new has settled. */
  add(typed: readonly TypedValue[], at: number): boolean {
    let isNew = false;
    this.recent = this.recent.filter((entry) => entry.until > at - KEEP_MS);
    for (const entry of this.recent) if (!entry.settled) entry.until = Math.min(entry.until, at + TYPING_MS);
    for (const { value: whole, settled } of typed) {
      for (const piece of whole.match(PIECE) ?? []) {
        const value = piece.trim();
        if (lengthOf(value) < (settled ? MIN_LENGTH : 1)) continue;
        this.recent.push({ value, settled, at, until: settled ? at + RECENT_MS : Infinity });
        if (!settled) continue;
        isNew ||= !this.values.has(value);
        this.values.delete(value);
        this.values.add(value);
      }
    }
    this.values = new Set([...this.values].slice(-MAX_VALUES));
    this.known = undefined;
    return isNew;
  }

  clear(): void {
    this.values.clear();
    this.recent = [];
    this.known = undefined;
  }

  /** A text without what was typed. `from` and `to`: when it was written, or asked for and answered. */
  clean(text: string, from: number, to = from): string {
    if (!text || (!this.values.size && !this.recent.length)) return text;
    const { texts, numbers, sentences } = this.patternsFor(from, to);
    let out = text;
    for (const pattern of texts) out = out.replace(pattern, REDACTED);
    if (text.length < MAX_MESSAGE) for (const pattern of sentences) out = out.replace(pattern, REDACTED);
    for (const pattern of numbers) {
      // A number in JSON stands without quotes.
      out = out.replace(pattern, (found, at: number, all: string) =>
        (/[:,[]\s*$/.test(all.slice(Math.max(0, at - 3), at)) && /^\s*[,}\]]/.test(all.slice(at + found.length, at + found.length + 3)) ? `"${REDACTED}"` : REDACTED));
    }
    return out;
  }

  /** The payload of an event without what was typed. `now`: when it is recorded. */
  cleanEvent<T extends EventType>(type: T, payload: EventPayloadMap[T], at: number, now = at): EventPayloadMap[T] {
    if (OWN_WORDS.has(type) || (!this.values.size && !this.recent.length)) return payload;
    const from = (type === 'net-request' && (payload as NetRequestPayload).timing?.startedAt) || at;
    const clean = (value: unknown, key = ''): unknown => {
      if (typeof value === 'string') return STRUCTURE.has(key) ? value : this.clean(value, from, Math.max(at, now));
      if (Array.isArray(value)) return value.map((item) => clean(item, key));
      if (!value || typeof value !== 'object') return value;
      return Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, clean(inner, name)]));
    };
    return clean(payload) as EventPayloadMap[T];
  }

  /** Whether a request sends what was still being typed: it asks for suggestions, and they are as private as the field. */
  typing(request: string, at: number): boolean {
    const open = new Map<string, Entry>(), done = new Map<string, Entry>();
    for (const entry of this.recent) {
      if (entry.at > at + (entry.settled ? 0 : CLOCK_MS) || (!entry.settled && at > entry.until)) continue;
      const [to, from] = entry.settled ? [done, open] : [open, done];
      from.delete(entry.value);
      to.set(entry.value, entry);
    }
    if (!open.size) return false;
    // What was finished begins with what was typed before it was.
    const all = patterns([], [...done.values()]).texts.reduce((left, pattern) => left.replace(pattern, ' '), decode(request));
    const text = all.replace(HOST, '');
    const values = [...open.keys()].filter((value) => digitsOf(value) === undefined);
    const [letters, words] = [values.filter((value) => value.length === 1 && /[\p{L}@]/u.test(value)), values.filter((value) => value.length > 1)];
    if (find(words.filter(isDistinct)).some((pattern) => pattern.test(all))) return true;
    if ([
      ...find(words, VALUE), ...find(words.filter((value) => !EVERYDAY.test(value)), ASKED), ...find(letters, ASKED_LETTER),
    ].some((pattern) => pattern.test(text))) return true;
    const numbers = [...open.keys()].map((value) => digitsOf(value) ?? '').filter((digits) => digits.length > 1);
    return findNumbers(numbers).some((pattern) => [...text.matchAll(pattern)].some(({ index }) =>
      !CHECKED.test(NAME.exec(text.slice(Math.max(0, index - 80), index))?.[1] ?? '')));
  }

  private patternsFor(from: number, to: number): Patterns {
    // A single letter is only good for telling what the page asks for.
    const recent = this.recent.filter((entry) => entry.at <= to + CLOCK_MS && from <= entry.until && lengthOf(entry.value) > 1);
    const key = JSON.stringify(recent.map(({ value }) => value));
    if (this.known?.for !== key) this.known = { for: key, patterns: patterns([...this.values], recent) };
    return this.known.patterns;
  }
}

/** An answer with suggestions keeps only its structure. */
export function hideAnswer(text: string): string {
  if (!text) return text;
  try {
    return JSON.stringify(JSON.parse(text, (_key, value: unknown) => (typeof value === 'string' || typeof value === 'number' ? REDACTED : value)));
  } catch {
    return REDACTED;
  }
}
