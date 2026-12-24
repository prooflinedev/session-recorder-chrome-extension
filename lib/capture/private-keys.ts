// Tells by its name whether a value in a request, an answer or a message is private.
import { BANK_WORDS, CODE_WORDS, SECRET_WORDS, words } from '@/lib/privacy/private-words';

/** Keys (JSON/form) whose values are considered sensitive by default. An author is not. */
export const DEFAULT_KEY_PATTERN: RegExp =
  /token|secret|password|passwd|api[-_]?key|session|auth(?!or(?!i[sz]))|credential|bearer/i;

/**
 * Keys holding a sign-in name or email. Kept apart from DEFAULT_KEY_PATTERN,
 * which lists secrets; both always apply.
 */
export const PERSONAL_KEY_PATTERN: RegExp = /(?<!(?<!in)voic)e-?mail|user_?name|identifier|login_?hint/i;

/** More names of private values. They have to be whole words, so "spinner" and "businessName" are ordinary. */
const PRIVATE_WORDS = new RegExp(`\\b(?:${[
  ...SECRET_WORDS, ...CODE_WORDS, ...BANK_WORDS,
  'pwd', 'pswd', 'pass(?:code|phrase)', 'senha', 'contrasena', 'kennwort', 'wachtwoord', 'пароль', '密码', '密碼', 'パスワード', '비밀번호',
  'card ?(?:number|num|no|holder(?: name)?)', 'jwt', 'assertion', '[cx] ?srf', 'code verifier', 'uname',
  // Only at the end, or alone: a "pass rate", a "pin position" and a "last login" are ordinary.
  '(?:pass|pin(?: ?code)?|phone(?: ?(?:number|num|no))?)(?: \\d)?$', '^(?:user )?(?:login|mail)$',
].join('|')})(?![\\p{L}\\d])`, 'iu');

/** What is only said about a private value: how many, how long, of which kind, what is wrong with it. */
const ABOUT = /\b(?:counts?|limit|usage|used|remaining|budget|length|size|min|max|total|expir\w*(?: (?:in|at|on))?|ttl|timeout|lifetime|type|status|error(?: (?:code|message))?|errors)$/i;
/** Language models count tokens, and statistics count sessions. */
const COUNTED = /\b(?:tokens|sessions)$/i;

const PASSWORD = /\b(?:pass|pw|pwd|pswd|passwd|password|mdp|senha|contrasena|kennwort|wachtwoord)$/i;
/** With a password beside it, this is who signs in. */
const NAME_BESIDE_PASSWORD = /^(?:log|name|user|usr|u|uid|id|account|handle|nick ?name|mobile)$/i;

const CODE_BESIDE_STATE = 20;

/**
 * `secret`: everything under it is hidden. `personal`: strings and numbers are.
 * `value`: the value itself is, but an object of that name is about something else.
 */
export type Kind = 'secret' | 'personal' | 'value' | undefined;

/** Names that were judged before: a large answer repeats a few names thousands of times. */
const judged = new Map<string, Kind>();
const MAX_JUDGED = 5000;

function judge(name: string): Kind {
  if (judged.has(name)) return judged.get(name);
  const kind = DEFAULT_KEY_PATTERN.test(name) ? 'secret' : PERSONAL_KEY_PATTERN.test(name) ? 'personal' : PRIVATE_WORDS.test(words(name)) ? 'value' : undefined;
  if (judged.size >= MAX_JUDGED) judged.clear();
  judged.set(name, kind);
  return kind;
}

/** Turns extra patterns into tests. Malformed ones are skipped. */
function compile(sources: readonly string[]): RegExp[] {
  return sources.flatMap((source) => {
    try {
      return [new RegExp(source, 'i')];
    } catch {
      return [];
    }
  });
}

/** Judges names, with the patterns somebody added. */
export class PrivateKeys {
  private readonly added: RegExp[];
  constructor(added: readonly string[]) {
    this.added = compile(added);
  }

  /** Whether somebody asked to hide everything of this name. */
  isAdded(name: string): boolean {
    return this.added.some((pattern) => pattern.test(name));
  }

  /** `parent`: the name of the object it is in, as in `card: { number }`. */
  kind(name: string, parent = ''): Kind {
    if (this.isAdded(name)) return 'secret';
    return judge(name) ?? (parent && judge(`${parent} ${name}`) === 'value' ? 'value' : undefined);
  }

  /** The kind of one text or number, by its name: what is only said about something private is not private. */
  kindOf(name: string, value: unknown, parent?: string): Kind {
    const kind = this.kind(name, parent);
    if (!kind || this.isAdded(name)) return kind;
    const split = words(name);
    return ABOUT.test(split) || (COUNTED.test(split) && /^\d{1,9}$/.test(String(value))) ? undefined : kind;
  }

  /** The names in a form, or in one object, that say who signs in. */
  signsIn(names: readonly string[]): (name: string) => boolean {
    const beside = names.some((name) => PASSWORD.test(words(name)));
    return (name) => beside && NAME_BESIDE_PASSWORD.test(words(name));
  }
}

/** URL parameters that can carry API keys, temporary access signatures or sign-in codes. */
export function isUrlSecret(name: string, value: string, names: readonly string[]): boolean {
  const split = words(name);
  return /^key$/i.test(name) ||
    /\b(?:signature|sig|hmac|saml ?(?:request|response))$/i.test(split) ||
    (/^code$/i.test(split) && (value.length >= CODE_BESIDE_STATE || names.includes('state')));
}

/** A whole value that is an email address, whatever its key is called. */
export const isEmail = (value: string) => value.length <= 320 && /^[^\s@/?#&=]+@[^\s@/?#&=]+\.[a-z]{2,}$/i.test(value);
/** Email addresses within a sentence. */
export const EMAIL_IN_TEXT = /[^\s@/?#&=<>"'`(),;:]{1,64}@[^\s@/?#&=<>"'`(),;:]{1,255}\.[a-z]{2,}/gi;
/** Signed web tokens can be told by their form. */
export const WEB_TOKEN = /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g;

/** A number that the usual kinds of cards can have, with its check digit. */
export function isCardNumber(value: string): boolean {
  if (!/^(?:(?:4\d|5[1-5]|2[2-7]|6\d)\d{2}(?:[ -]?\d{4}){3}|3[47]\d{2}[ -]?\d{6}[ -]?\d{5})$/.test(value)) return false;
  const digits = [...value.replace(/\D/g, '')].reverse().map(Number);
  return digits.reduce((sum, digit, i) => sum + (i % 2 ? (digit * 2 > 9 ? digit * 2 - 9 : digit * 2) : digit), 0) % 10 === 0;
}

export const isPrivateValue = (value: string) => isEmail(value) || isCardNumber(value);
